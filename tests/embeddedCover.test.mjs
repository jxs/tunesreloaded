/**
 * Embedded cover art: extraction from an uploaded audio file (music-metadata)
 * → save-time queue keyed by device location → drain in applyPending() after
 * ipod_write_db links the fresh track in Locations.itdb.
 *
 * Pragmatic seam choices (both exercised here):
 *  - extraction is tested against a REAL crafted MP3 carrying an ID3v2.3 APIC
 *    frame with a tiny PNG (music-metadata parses it in node), and
 *  - picture selection (front-cover preference) is tested at the pure
 *    `pickEmbeddedPicture(pictures)` seam with mocked `common.picture` arrays.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createArtworkService, locationFromRelFsPath } from '../modules/artworkService.js';
import { pickEmbeddedPicture, extractEmbeddedPicture } from '../modules/embeddedArt.js';
import { setSqlModule } from '../modules/artworkSql.js';
import { FORMATS } from '../modules/artworkDb.js';
import { sqlModule, makeLibraryFixture, makeLocationsFixture, readItemRow } from './helpers.mjs';

setSqlModule(sqlModule());

const LIB_PATH = '/iPod/iPod_Control/iTunes/iTunes Library.itlp/Library.itdb';
const LOC_PATH = '/iPod/iPod_Control/iTunes/iTunes Library.itlp/Locations.itdb';
const ART_DIR = '/iPod/iPod_Control/Artwork';

// --- minimal MP3 crafting -----------------------------------------------------

/** 1×1 red PNG (67 bytes). */
const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

function syncsafe(n) {
    return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f];
}

function id3v23Frame(id, payload) {
    const size = payload.length;
    return Buffer.concat([
        Buffer.from(id, 'latin1'),
        Buffer.from([(size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff]),
        Buffer.from([0x00, 0x00]), // flags
        payload,
    ]);
}

function id3v23Tag(frames) {
    const body = Buffer.concat(frames);
    return Buffer.concat([
        Buffer.from('ID3', 'latin1'),
        Buffer.from([0x03, 0x00, 0x00]), // v2.3.0, no flags
        Buffer.from(syncsafe(body.length)),
        body,
    ]);
}

function textFrame(id, text) {
    return id3v23Frame(id, Buffer.concat([Buffer.from([0x00]), Buffer.from(text, 'latin1')]));
}

/** A few MPEG-1 Layer III frames (44.1 kHz, 128 kbps → 417 bytes each). */
function mpegAudio(count = 8) {
    const frame = Buffer.alloc(417);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0x00;
    return Buffer.concat(Array.from({ length: count }, () => frame));
}

/** Minimal but REAL MP3 with an ID3v2.3 APIC frame (front cover, PNG). */
function makeMp3WithCover({ pictureType = 0x03 } = {}) {
    const apic = Buffer.concat([
        Buffer.from([0x00]), // latin-1 text encoding
        Buffer.from('image/png', 'latin1'),
        Buffer.from([0x00]),
        Buffer.from([pictureType]), // 3 = front cover
        Buffer.from([0x00]), // empty description
        TINY_PNG,
    ]);
    const tag = id3v23Tag([
        id3v23Frame('APIC', apic),
        textFrame('TIT2', 'Fresh Upload'),
        textFrame('TPE1', 'Someone'),
    ]);
    return new Blob([tag, mpegAudio()], { type: 'audio/mpeg' });
}

/** Minimal MP3 with tags but NO picture. */
function makeMp3WithoutCover() {
    const tag = id3v23Tag([
        textFrame('TIT2', 'Plain Song'),
        textFrame('TPE1', 'Someone'),
    ]);
    return new Blob([tag, mpegAudio()], { type: 'audio/mpeg' });
}

/**
 * Simulate a File that cannot be read (handle revoked / device I/O error):
 * music-metadata reads through `blob.slice(...).arrayBuffer()`, which rejects
 * here — the realistic "parser blew up" case (garbage bytes are handled
 * leniently by music-metadata and simply yield no picture).
 */
function makeUnreadableFile() {
    return {
        size: 10,
        type: 'audio/mpeg',
        slice: () => ({ arrayBuffer: () => Promise.reject(new Error('device read failed')) }),
    };
}

// --- harness (same shape as artworkService.test.mjs) --------------------------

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

// --- location key ---------------------------------------------------------------

test('locationFromRelFsPath yields the Locations.itdb location form', () => {
    assert.equal(locationFromRelFsPath('iPod_Control/Music/F46/idmix123456.mp3'), 'F46/idmix123456.mp3');
    // prefix match is case-insensitive, exactly like resolveDescriptorPid
    assert.equal(locationFromRelFsPath('iPod_Control/music/F00/a.mp3'), 'F00/a.mp3');
    assert.equal(locationFromRelFsPath('/iPod_Control/Music/F00/a.mp3'), 'F00/a.mp3');
    assert.equal(locationFromRelFsPath('Some/Other/Path.mp3'), null);
    assert.equal(locationFromRelFsPath(''), null);
});

// --- picture selection ----------------------------------------------------------

test('pickEmbeddedPicture prefers the front cover, else the first picture', () => {
    const back = { data: new Uint8Array([1]), format: 'image/png', type: 'Cover (back)' };
    const front = { data: new Uint8Array([2]), format: 'image/png', type: 'Cover (front)' };
    const other = { data: new Uint8Array([3]), format: 'image/jpeg', type: 'Other' };

    const picked = pickEmbeddedPicture([back, front, other]);
    assert.equal(picked.type, 'Cover (front)');
    assert.deepEqual([...picked.data], [2]);
    assert.equal(picked.format, 'image/png');

    // no front cover anywhere → first picture with bytes
    assert.deepEqual([...pickEmbeddedPicture([back, other]).data], [1]);
    // MP4 `covr` style: no type at all → first picture
    assert.deepEqual([...pickEmbeddedPicture([{ data: new Uint8Array([9]), format: 'image/png' }]).data], [9]);

    assert.equal(pickEmbeddedPicture([]), null);
    assert.equal(pickEmbeddedPicture(undefined), null);
    assert.equal(pickEmbeddedPicture([{ format: 'image/png' }]), null, 'picture without bytes is skipped');
    assert.equal(pickEmbeddedPicture([{ data: new Uint8Array(0), format: 'image/png' }]), null);
});

// --- extraction (real crafted MP3) ----------------------------------------------

test('extractEmbeddedPicture pulls the APIC picture out of a real MP3', async () => {
    const picture = await extractEmbeddedPicture(makeMp3WithCover());
    assert.ok(picture, 'picture extracted');
    assert.equal(picture.format, 'image/png');
    assert.equal(picture.type, 'Cover (front)');
    assert.deepEqual(Buffer.from(picture.data), TINY_PNG, 'bytes round-trip exactly');
});

test('extractEmbeddedPicture returns null for an MP3 without pictures', async () => {
    assert.equal(await extractEmbeddedPicture(makeMp3WithoutCover()), null);
});

// --- save-time queue + drain ----------------------------------------------------

test('embedded cover is queued by location and linked on the next Save', async () => {
    const fixture = await makeLibraryFixture();
    const { store, service, logs } = makeHarness({
        // Locations.itdb not regenerated yet: the fresh upload has no row.
        files: { [LIB_PATH]: fixture },
        trackJson: {},
    });

    const res = await service.queueEmbeddedCover(makeMp3WithCover(), {
        location: 'F01/new.mp3',
        title: 'Fresh Upload',
    });
    assert.deepEqual(res, { queued: true, reason: 'queued' });
    const pending = service._getPendingOps();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].key, 'l:F01/new.mp3');
    assert.equal(pending[0].location, 'F01/new.mp3');
    assert.equal(pending[0].title, 'Fresh Upload');
    for (const { id } of FORMATS) assert.ok(pending[0].frames[id], `frame ${id} encoded`);
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false, 'nothing written before Save');

    // A Save where Locations doesn't know the track yet → stays queued.
    const early = await service.applyPending();
    assert.equal(early.reattached, 0);
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false, 'never linked to a wrong pid');
    assert.equal(service._getPendingOps().length, 1, 'still queued for the next Save');
    assert.ok(logs.some(l => l.type === 'warning' && l.message.includes('not linkable yet')));

    // Simulate ipod_write_db committing the upload: Library + Locations now
    // contain the fresh track (64-bit pid as stored by libgpod).
    store.set(LIB_PATH, await makeLibraryFixture([['7777777777777777777', 'Fresh Upload']]));
    store.set(LOC_PATH, await makeLocationsFixture([['7777777777777777777', 'F01/new.mp3']]));

    const apply = await service.applyPending();
    assert.equal(apply.reattached, 1, 'cover attached after the commit');
    assert.ok(store.has(`${ART_DIR}/ArtworkDB`), 'ArtworkDB written');
    for (const { id, slot } of FORMATS) {
        assert.equal(store.get(`${ART_DIR}/F${id}_1.ithmb`).length, slot, `one slot in F${id}_1.ithmb`);
    }
    const row = await readItemRow(store.get(LIB_PATH), "'7777777777777777777'");
    assert.deepEqual(row.row, ['7777777777777777777', 1, '101'], 'item linked via its location');
    assert.equal(row.album777, '7777777777777777777', 'album cover set');
    assert.ok(logs.some(l => l.type === 'success' && l.message.includes('Linked queued cover')
        && l.message.includes('Fresh Upload')));
    assert.equal(service._getPendingOps().length, 0, 'queue drained');

    // Idempotent: a later Save must not double-append frames.
    const again = await service.applyPending();
    assert.equal(again.reattached, 0);
    assert.equal(again.relinked, 0);
    for (const { id, slot } of FORMATS) {
        assert.equal(store.get(`${ART_DIR}/F${id}_1.ithmb`).length, slot);
    }
});

test('a file without an embedded picture logs one info line and queues nothing', async () => {
    const { store, service, logs } = makeHarness({ files: { [LIB_PATH]: await makeLibraryFixture() } });

    const res = await service.queueEmbeddedCover(makeMp3WithoutCover(), {
        location: 'F01/plain.mp3',
        title: 'Plain Song',
    });
    assert.deepEqual(res, { queued: false, reason: 'none' });
    assert.equal(service._getPendingOps().length, 0, 'no queue entry');
    const infoLines = logs.filter(l => l.type === 'info' && l.message.includes('No embedded artwork'));
    assert.equal(infoLines.length, 1, 'exactly one info line');
    assert.ok(infoLines[0].message.includes('"Plain Song"'));

    const apply = await service.applyPending();
    assert.equal(apply.reattached, 0);
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false, 'nothing written');
});

test('unreadable metadata warns but never rejects (upload must continue)', async () => {
    const { store, service, logs } = makeHarness({ files: { [LIB_PATH]: await makeLibraryFixture() } });

    const res = await service.queueEmbeddedCover(makeUnreadableFile(), {
        location: 'F01/broken.mp3',
        title: 'Broken Tag',
    });
    assert.equal(res.queued, false);
    assert.equal(res.reason, 'parse-error', 'parser threw → surfaced as a warning');
    assert.ok(logs.some(l => l.type === 'warning' && l.message.includes('Embedded artwork unreadable')));
    assert.equal(service._getPendingOps().length, 0);

    // Garbage bytes are handled leniently by music-metadata → no picture, no
    // throw, still nothing queued.
    const garbage = await service.queueEmbeddedCover(new Blob(['not audio at all']), {
        location: 'F01/garbage.mp3',
        title: 'Garbage',
    });
    assert.equal(garbage.queued, false);
    assert.equal(service._getPendingOps().length, 0);

    await service.applyPending();
    assert.equal(store.has(`${ART_DIR}/ArtworkDB`), false);
});
