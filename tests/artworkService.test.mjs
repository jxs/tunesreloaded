/**
 * End-to-end test of the cover-art service against a mocked WASM filesystem:
 * virgin volume → set cover → simulate libgpod regenerating Library.itdb →
 * save-time reconcile restores the link.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { createArtworkService } from '../modules/artworkService.js';
import { setSqlModule } from '../modules/artworkSql.js';
import { ArtworkDB, FORMATS } from '../modules/artworkDb.js';
import { sqlModule, makeLibraryFixture, makeLocationsFixture, readItemRow } from './helpers.mjs';

setSqlModule(sqlModule());

const LIB_PATH = '/iPod/iPod_Control/iTunes/iTunes Library.itlp/Library.itdb';
const LOC_PATH = '/iPod/iPod_Control/iTunes/iTunes Library.itlp/Locations.itdb';
const ART_DIR = '/iPod/iPod_Control/Artwork';

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function makeHarness({ files = {}, trackJson = {} } = {}) {
    const store = new Map(Object.entries(files).map(([k, v]) => [k, new Uint8Array(v)]));
    let currentIdx = 0;

    const FS = {
        readFile(p) {
            if (!store.has(p)) throw new Error(`ENOENT: ${p}`);
            return store.get(p);
        },
        writeFile(p, d) {
            store.set(p, new Uint8Array(d));
        },
        mkdir() { /* treated as no-op: parent dirs always exist in the mock */ },
    };

    const wasm = {
        getModule: () => ({ FS }),
        wasmCall(name, ...args) {
            if (name === 'ipod_get_track_json') {
                currentIdx = Number(args[0]);
                return 4; // non-null pointer
            }
            return 0;
        },
        wasmGetString() {
            return trackJson[currentIdx] ?? null;
        },
    };

    const logs = [];
    const service = createArtworkService({
        log: (message, type) => logs.push({ type, message }),
        wasm,
        fsSync: { hasSqliteLayout: () => true },
        paths: { toRelFsPathFromIpodDbPath: (p) => p },
        mountpoint: '/iPod',
        // deterministic frame encoder (browser canvas replaced for tests)
        encodeFrames: async () => Object.fromEntries(
            FORMATS.map(({ id, slot }) => [id, new Uint8Array(slot).fill(0x42)])
        ),
    });

    return { store, service, logs };
}

test('setCoverArt on a virgin volume creates ArtworkDB + ithmb and links Library.itdb', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service, logs } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":9007199254740993,"title":"Song C","tracklen":400000,"ipod_path":"iPod_Control/Music/F00/c.mp3"}',
        },
    });

    const res = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(res.errors.length, 0, res.errors.join('; '));
    assert.equal(res.applied.length, 1);
    assert.equal(res.applied[0].method, 'dbid');
    assert.equal(res.applied[0].imageId, 101);

    // ArtworkDB created from templates + one mhii
    const artDb = store.get(`${ART_DIR}/ArtworkDB`);
    assert.ok(artDb, 'ArtworkDB written');
    assert.equal(Buffer.from(artDb.subarray(0, 4)).toString(), 'mhfd');
    // all four thumbnails exist with one slot each
    for (const { id, slot } of FORMATS) {
        const ithmb = store.get(`${ART_DIR}/F${id}_1.ithmb`);
        assert.ok(ithmb, `F${id}_1.ithmb written`);
        assert.equal(ithmb.length, slot);
    }
    // item linked with the exact 64-bit pid
    const row = await readItemRow(store.get(LIB_PATH), "'9007199254740993'");
    assert.deepEqual(row.row, ['9007199254740993', 1, '101']);
    // album 777 was empty → now points at the track
    assert.equal(row.album777, '9007199254740993');

    assert.ok(logs.some(l => l.message.includes('Press "Save Database"')),
        'user is told to press Save Database');
});

test('setCoverArt applies the same image to every selected track', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":9007199254740993,"title":"Song C","tracklen":400000,"ipod_path":"iPod_Control/Music/F00/c.mp3"}',
            3: '{"dbid":42,"title":"Song A","tracklen":200000,"ipod_path":"iPod_Control/Music/F00/a.mp3"}',
        },
    });

    const res = await service.setCoverArt([0, 3], { name: 'cover.png' });
    assert.equal(res.errors.length, 0, res.errors.join('; '));
    assert.equal(res.applied.length, 2);
    assert.deepEqual(res.applied.map(a => a.imageId), [101, 102], 'each track gets its own mhii');

    // both items linked to their own image_id
    const c = await readItemRow(store.get(LIB_PATH), "'9007199254740993'");
    assert.deepEqual(c.row, ['9007199254740993', 1, '101']);
    const a = await readItemRow(store.get(LIB_PATH), "'42'");
    assert.deepEqual(a.row, ['42', 1, '102']);

    // two frames appended per ithmb file (same image, per-track slots)
    for (const { id, slot } of FORMATS) {
        assert.equal(store.get(`${ART_DIR}/F${id}_1.ithmb`).length, slot * 2);
    }
    // save-time reconcile keeps both linked
    store.set(LIB_PATH, await makeLibraryFixture());
    const apply = await service.applyPending();
    assert.equal(apply.relinked, 2);
});

test('applyPending re-links after a database regeneration (save flow)', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":9007199254740993,"title":"Song C","tracklen":400000,"ipod_path":"iPod_Control/Music/F00/c.mp3"}',
        },
    });

    const first = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(first.applied.length, 1);
    const artAfterSet = sha256(store.get(`${ART_DIR}/ArtworkDB`));

    // Simulate ipod_write_db → itdb_sqlite_generate_itdbs rebuilding Library.itdb
    // from the binary DB (artwork fields reset to 0), while ArtworkDB survives.
    store.set(LIB_PATH, await makeLibraryFixture());

    const apply1 = await service.applyPending();
    assert.equal(apply1.reattached, 0, 'ArtworkDB already has the mhii — nothing to re-append');
    assert.equal(apply1.relinked, 1, 'the reset item row is re-linked');
    const row = await readItemRow(store.get(LIB_PATH), "'9007199254740993'");
    assert.deepEqual(row.row, ['9007199254740993', 1, '101']);
    assert.equal(sha256(store.get(`${ART_DIR}/ArtworkDB`)), artAfterSet, 'ArtworkDB untouched');

    // A second save with nothing to change → no relink, no error.
    const apply2 = await service.applyPending();
    assert.equal(apply2.relinked, 0);
});

test('applyPending re-appends covers if ArtworkDB was rewritten by libgpod', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":9007199254740993,"title":"Song C","tracklen":400000,"ipod_path":"iPod_Control/Music/F00/c.mp3"}',
        },
    });

    await service.setCoverArt([0], { name: 'cover.png' });

    // Simulate libgpod rewriting ArtworkDB + ithmb from its in-memory (stale)
    // state, and regenerating Library.itdb at the same time.
    store.set(`${ART_DIR}/ArtworkDB`, ArtworkDB.empty().serialize());
    for (const { id } of FORMATS) store.delete(`${ART_DIR}/F${id}_1.ithmb`);
    store.set(LIB_PATH, await makeLibraryFixture());

    const apply = await service.applyPending();
    assert.equal(apply.reattached, 1, 'cover re-appended from the session op record');
    assert.equal(apply.relinked, 1);

    // back to one slot per ithmb + one mhii
    for (const { id, slot } of FORMATS) {
        assert.equal(store.get(`${ART_DIR}/F${id}_1.ithmb`).length, slot);
    }
    const row = await readItemRow(store.get(LIB_PATH), "'9007199254740993'");
    assert.deepEqual(row.row, ['9007199254740993', 1, '101']);
});

test('pid resolution falls back to Locations.itdb by file path', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: {
            [LIB_PATH]: fixture,
            [LOC_PATH]: await makeLocationsFixture(),
        },
        trackJson: {
            0: '{"dbid":12345,"title":"Whatever","tracklen":1,"ipod_path":"iPod_Control/Music/F00/a.mp3"}',
        },
    });

    const res = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(res.errors.length, 0, res.errors.join('; '));
    assert.equal(res.applied.length, 1);
    assert.equal(res.applied[0].method, 'location');
    assert.equal(res.applied[0].pid, '9007199254740993');
    const row = await readItemRow(store.get(LIB_PATH), "'9007199254740993'");
    assert.deepEqual(row.row, ['9007199254740993', 1, '101']);
});

test('pid resolution falls back to a unique title+duration match', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":12345,"title":"Song B","tracklen":300000,"ipod_path":""}',
        },
    });

    const res = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(res.errors.length, 0, res.errors.join('; '));
    assert.equal(res.applied.length, 1);
    assert.equal(res.applied[0].method, 'title+duration');
    assert.equal(res.applied[0].pid, '-9007199254740993');
    const row = await readItemRow(store.get(LIB_PATH), "'-9007199254740993'");
    assert.deepEqual(row.row, ['-9007199254740993', 1, '101']);
});

test('unresolvable tracks are queued, never linked to a wrong pid', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":12345,"title":"No Such Song","tracklen":1,"ipod_path":""}',
        },
    });

    const res = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(res.applied.length, 0);
    assert.equal(res.queued, 1, 'deferred for a save-time retry instead of failing');
    // nothing was written, nothing was linked to a wrong pid
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false);
    const row = await readItemRow(store.get(LIB_PATH), "'42'");
    assert.deepEqual(row.row, ['42', 0, '0']);

    // A Save while the track is still missing keeps it queued and writes nothing.
    await service.applyPending();
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false);
    const row2 = await readItemRow(store.get(LIB_PATH), "'42'");
    assert.deepEqual(row2.row, ['42', 0, '0']);
});

test('cover queued while the upload is pending links on the next Save', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service } = makeHarness({
        files: { [LIB_PATH]: fixture },
        trackJson: {
            0: '{"dbid":7777777777777777777,"title":"Fresh Upload","tracklen":123000,"ipod_path":"iPod_Control/Music/F01/new.mp3"}',
        },
    });

    // Apply right after uploading: the track is in the parsed binary list, but
    // its item.pid doesn't exist in Library.itdb until Save regenerates the DBs.
    const res = await service.setCoverArt([0], { name: 'cover.png' });
    assert.equal(res.applied.length, 0, 'cannot resolve yet');
    assert.equal(res.queued, 1, 'queued instead of lost');
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false, 'nothing written yet');

    // Save: the upload commits and the databases now contain the new item.
    store.set(LIB_PATH, await makeLibraryFixture([['7777777777777777777', 'Fresh Upload']]));
    await service.applyPending();

    assert.ok(store.has(`${ART_DIR}/ArtworkDB`), 'cover attached after Save');
    const row = await readItemRow(store.get(LIB_PATH), "'7777777777777777777'");
    assert.deepEqual(row.row, ['7777777777777777777', 1, '101'], 'linked to the correct pid');

    // Idempotent: a second Save must not double-append frames.
    await service.applyPending();
    for (const { id, slot } of FORMATS) {
        assert.equal(store.get(`${ART_DIR}/F${id}_1.ithmb`).length, slot);
    }
});
