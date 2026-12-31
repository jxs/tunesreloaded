/**
 * Unit tests for the pure cover-art logic (no browser, no hardware).
 *
 * Run with: npm test  (node --test tests/)
 *
 * Covers:
 *  - RGB565-LE encoding: slot sizes, row-stride padding (format 1016)
 *  - ArtworkDB atom building: mhii = 928 bytes, counts/offsets after appending
 *  - Surgical incremental append + re-parse consistency (incl. the real-device
 *    golden ArtworkDB fixture, byte-identical to the Python reference)
 *  - Library.itdb SQL linking with sql.js against a fixture database
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';

import {
    ArtworkDB, FORMATS, FORMAT_IDS, attachCover, toRgb565, rgbaToRgb565,
    encodeCoverFramesNN, offsetFieldPositions, toUnsigned64, toSigned64,
    readI32, readU64, MHII_LEN, FIRST_IMAGE_ID,
} from '../modules/artworkDb.js';
import {
    MHII_HEADER, MHOD_CONTAINER, MHOD_MHAF, MHFD_TEMPLATE, MHLI_TEMPLATE,
    MHLA_TEMPLATE, MHLF_TEMPLATE, MHIF_ALL, MHNI, STRMHOD,
} from '../modules/artTemplates.js';
import {
    setSqlModule, updateArtworkLinks, findItemPidByCandidates,
    findItemPidByLocation, findItemPidByTitleDuration,
} from '../modules/artworkSql.js';

// sql.js in node: point locateFile at the installed package.
setSqlModule(initSqlJs({
    locateFile: (f) => fileURLToPath(new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url)),
}));

const GOLDEN = new Uint8Array(readFileSync(fileURLToPath(new URL('./fixtures/ArtworkDB.golden', import.meta.url))));

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function solidRgba(width, height, [r, g, b, a = 255]) {
    const out = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = a;
    }
    return out;
}

function solidRgb(width, height, [r, g, b]) {
    const out = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
        out[i * 3] = r; out[i * 3 + 1] = g; out[i * 3 + 2] = b;
    }
    return out;
}

// ---------------------------------------------------------------- templates --

test('atom templates match the ipodsync reference byte-for-byte', () => {
    // sha256 over all 16 template hex blocks, in order — pinned to
    // ipodsync/src/ipodsync/_art_templates.py (verified against the source).
    const singles = { MHII_HEADER, MHOD_CONTAINER, MHOD_MHAF, MHFD_TEMPLATE,
        MHLI_TEMPLATE, MHLA_TEMPLATE, MHLF_TEMPLATE, MHIF_ALL };
    const parts = Object.values(singles).map(b => Buffer.from(b).toString('hex'));
    for (const fid of FORMAT_IDS) {
        parts.push(Buffer.from(MHNI[fid]).toString('hex'));
        parts.push(Buffer.from(STRMHOD[fid]).toString('hex'));
    }
    assert.equal(
        sha256(Buffer.from(parts.join('|'))),
        '7136b3cba2e8025271528c7e17b84b8ab8bd884787b866de471bd7b547a7d251'
    );
    // structural sanity
    assert.equal(MHII_HEADER.length, 152);
    assert.equal(MHOD_CONTAINER.length, 24);
    assert.equal(MHOD_MHAF.length, 120);
    assert.equal(MHFD_TEMPLATE.length, 132);
    assert.equal(MHLI_TEMPLATE.length, 92);
    assert.equal(MHLA_TEMPLATE.length, 92);
    assert.equal(MHLF_TEMPLATE.length, 92);
    assert.equal(MHIF_ALL.length, 744);
    assert.equal(MHNI[1016].length, 76);
    assert.equal(STRMHOD[1016].length, 64);
    // magic bytes
    assert.equal(Buffer.from(MHII_HEADER.subarray(0, 4)).toString(), 'mhii');
    assert.equal(Buffer.from(MHFD_TEMPLATE.subarray(0, 4)).toString(), 'mhfd');
    assert.equal(Buffer.from(MHLI_TEMPLATE.subarray(0, 4)).toString(), 'mhli');
    // mhii atom sizes: header + 4×(mhod container + mhni + strmhod) + mhaf == 928
    assert.equal(MHII_HEADER.length + 4 * (MHOD_CONTAINER.length + MHNI[1010].length + STRMHOD[1010].length) + MHOD_MHAF.length, MHII_LEN);
});

// ------------------------------------------------------------------ rgb565 ----

test('rgb565 frames have the exact slot size for every format', () => {
    for (const { id, width, height, slot } of FORMATS) {
        const rgb = solidRgb(width, height, [10, 20, 30]);
        const frame = toRgb565(rgb, width, height, slot);
        assert.equal(frame.length, slot, `format ${id} slot`);
        assert.equal(slot % height, 0, `format ${id} stride divides slot`);
    }
});

test('rgb565 packs colors little-endian like the Python reference', () => {
    // (200,100,50): r=200>>3=25, g=100>>2=25, b=50>>3=6
    const v = (25 << 11) | (25 << 5) | 6; // 52006 = 0xCB26
    const rgb = solidRgb(8, 8, [200, 100, 50]);
    for (const { id, width, height, slot } of FORMATS) {
        const frame = toRgb565(rgb, width, height, slot);
        assert.deepEqual([frame[0], frame[1]], [v & 0xff, v >> 8], `format ${id}`);
    }
    // rgba input must produce identical bytes
    const rgba = solidRgba(8, 8, [200, 100, 50]);
    const a = toRgb565(rgb, 8, 8, 128);
    const b = rgbaToRgb565(rgba, 8, 8, 128);
    assert.deepEqual(Array.from(b), Array.from(a));
});

test('format 1016 uses a 116-byte row stride (2 pad bytes per row), no shearing', () => {
    const { width, height, slot } = FORMATS.find(f => f.id === 1016);
    assert.equal(slot, 6612);
    const stride = slot / height; // 116 = 58 px worth of 2-byte pixels
    assert.equal(stride, 116);

    // Distinct color per row so row boundaries are detectable.
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const o = (y * width + x) * 3;
            rgb[o] = (y * 5) & 0xff;
            rgb[o + 1] = (x * 3) & 0xff;
            rgb[o + 2] = 7;
        }
    }
    const frame = toRgb565(rgb, width, height, slot);
    assert.equal(frame.length, slot);

    for (let y = 0; y < height; y++) {
        const rowStart = y * stride;
        // pixel (0, y) lands exactly at the start of each stride row
        const expect0 = (((rgb[(y * width) * 3] >> 3) << 11) | ((rgb[(y * width) * 3 + 1] >> 2) << 5) | (rgb[(y * width) * 3 + 2] >> 3));
        assert.equal(frame[rowStart] | (frame[rowStart + 1] << 8), expect0, `row ${y} first pixel`);
        // the 2 padding bytes at the end of every row are zero
        assert.equal(frame[rowStart + 114], 0, `row ${y} pad byte 0`);
        assert.equal(frame[rowStart + 115], 0, `row ${y} pad byte 1`);
    }
    // last row's padding is the tail of the slot
    assert.equal(frame.length, (height - 1) * stride + 116);
});

test('encodeCoverFramesNN resizes any input to all four slot-sized frames', () => {
    const frames = encodeCoverFramesNN(solidRgba(64, 48, [200, 100, 50]), 64, 48);
    for (const { id, slot } of FORMATS) {
        assert.equal(frames[id].length, slot, `format ${id}`);
        const v = (25 << 11) | (25 << 5) | 6;
        assert.deepEqual([frames[id][0], frames[id][1]], [v & 0xff, v >> 8], `format ${id} color`);
    }
});

// --------------------------------------------------------------- atom build ---

test('a virgin ArtworkDB serializes and re-parses (matches Python empty())', () => {
    const empty = ArtworkDB.empty().serialize();
    // sha pinned against ipodsync's ArtworkDB.empty().serialize() (cross-checked
    // with python3 during development): 1440 bytes
    assert.equal(sha256(empty), '3398958d548b034cf9fb5b873880e17a69dd7adc0acd0241d2928679280136f8');
    assert.equal(empty.length, 1440);
    assert.equal(Buffer.from(empty.subarray(0, 4)).toString(), 'mhfd');
    assert.equal(Buffer.from(empty.subarray(132 + 96, 132 + 96 + 4)).toString(), 'mhli');

    const again = ArtworkDB.parse(empty);
    assert.equal(again.mhiiBlocks.length, 0);
    assert.equal(again.nextId, FIRST_IMAGE_ID);
    assert.equal(Buffer.from(again.serialize()).toString('hex'), Buffer.from(empty).toString('hex'));
    // 6 mhif format descriptors survive
    assert.equal(empty.reduce((n, b, i) => (b === 0x6d && empty[i + 1] === 0x68 && empty[i + 2] === 0x69 && empty[i + 3] === 0x66 ? n + 1 : n), 0), 6);
});

test('buildMhii via attachCover: 928 bytes, patched image_id/song_id/offsets', () => {
    const frames = {};
    for (const { id, width, height, slot } of FORMATS) {
        frames[id] = toRgb565(solidRgb(width, height, [1, 2, 3]), width, height, slot);
    }
    const songId = 0x0123456789abcdefn;
    const res = attachCover({ artworkDb: null, ithmb: {}, songId, frames });
    assert.equal(res.added, true);
    assert.equal(res.imageId, FIRST_IMAGE_ID);

    const db = ArtworkDB.parse(res.artworkDb);
    assert.equal(db.mhiiBlocks.length, 1);
    assert.equal(db.nextId, FIRST_IMAGE_ID + 1);

    const mhii = db.mhiiBlocks[0];
    assert.equal(mhii.length, MHII_LEN);
    assert.equal(readI32(mhii, 16), FIRST_IMAGE_ID);
    assert.equal(readU64(mhii, 20), songId);

    // mhni ithmb_offset fields (virgin → 0)
    const pos = offsetFieldPositions();
    for (const fid of FORMAT_IDS) {
        assert.equal(readI32(mhii, pos[fid]), 0, `offset field format ${fid}`);
    }

    // mhfd header: total size, num_children=3, next image id
    const bytes = res.artworkDb;
    assert.equal(readI32(bytes, 8), bytes.length);
    assert.equal(readI32(bytes, 20), 3);
    assert.equal(readI32(bytes, 28), FIRST_IMAGE_ID + 1);

    // every ithmb grew by exactly one slot
    for (const { id, slot } of FORMATS) {
        assert.equal(res.ithmb[id].length, slot);
    }
});

test('song_id stores any pid as unsigned 64-bit (negative pids round-trip)', () => {
    const pid = '-9007199254740993'; // < -2^53: cannot survive a JS Number
    const u = toUnsigned64(pid);
    assert.equal(u, (1n << 64n) - 9007199254740993n);
    assert.equal(toSigned64(u), -9007199254740993n);
    assert.equal(String(toSigned64(u)), pid);

    const frames = {};
    for (const { id, width, height, slot } of FORMATS) {
        frames[id] = toRgb565(solidRgb(width, height, [0, 0, 0]), width, height, slot);
    }
    const res = attachCover({ artworkDb: null, ithmb: {}, songId: pid, frames });
    const stored = readU64(ArtworkDB.parse(res.artworkDb).mhiiBlocks[0], 20);
    assert.equal(stored, u);
    assert.equal(toSigned64(stored).toString(), pid);
});

// ------------------------------------------------------- incremental append ---

test('appending to an existing ArtworkDB keeps old records byte-identical', () => {
    const frames = {};
    for (const { id, width, height, slot } of FORMATS) {
        frames[id] = toRgb565(solidRgb(width, height, [80, 90, 100]), width, height, slot);
    }

    // Two covers already present.
    let state = attachCover({ artworkDb: null, ithmb: {}, songId: '111', frames });
    state = attachCover({ artworkDb: state.artworkDb, ithmb: state.ithmb, songId: '222', frames });
    const beforeDb = state.artworkDb;
    const beforeBlocks = ArtworkDB.parse(beforeDb).mhiiBlocks.map(b => Buffer.from(b).toString('hex'));

    // Existing ithmb files hold 3 frames each (e.g. written by iTunes).
    const existingIthmb = {};
    for (const { id, slot } of FORMATS) existingIthmb[id] = new Uint8Array(slot * 3);

    const res = attachCover({ artworkDb: beforeDb, ithmb: existingIthmb, songId: '-9007199254740993', frames });
    assert.equal(res.added, true);
    assert.equal(res.imageId, FIRST_IMAGE_ID + 2);

    const db = ArtworkDB.parse(res.artworkDb);
    assert.equal(db.mhiiBlocks.length, 3);
    assert.equal(db.nextId, FIRST_IMAGE_ID + 3);
    // old blocks untouched
    assert.deepEqual(db.mhiiBlocks.slice(0, 2).map(b => Buffer.from(b).toString('hex')), beforeBlocks);

    // new mhni offsets point at the previous end of each ithmb file
    const pos = offsetFieldPositions();
    const last = db.mhiiBlocks[2];
    for (const { id, slot } of FORMATS) {
        assert.equal(readI32(last, pos[id]), slot * 3, `offset format ${id}`);
        assert.equal(res.ithmb[id].length, slot * 4, `ithmb size format ${id}`);
        // frame appended verbatim at the old end
        assert.deepEqual(
            Array.from(res.ithmb[id].subarray(slot * 3)),
            Array.from(frames[id])
        );
    }

    // re-parse: counts and header fields stay consistent
    assert.deepEqual([...db.songIds].map(String).sort(), ['111', '222', String(toUnsigned64('-9007199254740993'))].sort());
    const bytes = res.artworkDb;
    assert.equal(readI32(bytes, 8), bytes.length);
    assert.equal(readI32(bytes, 28), FIRST_IMAGE_ID + 3);
});

test('attaching the same song twice is a no-op (idempotent)', () => {
    const frames = {};
    for (const { id, width, height, slot } of FORMATS) {
        frames[id] = toRgb565(solidRgb(width, height, [5, 5, 5]), width, height, slot);
    }
    const first = attachCover({ artworkDb: null, ithmb: {}, songId: '42', frames });
    const second = attachCover({ artworkDb: first.artworkDb, ithmb: first.ithmb, songId: '42', frames });
    assert.equal(second.added, false);
    assert.equal(second.imageId, first.imageId);
    assert.equal(Buffer.from(second.artworkDb).toString('hex'), Buffer.from(first.artworkDb).toString('hex'));
    for (const { id, slot } of FORMATS) assert.equal(second.ithmb[id].length, slot);
});

test('attachCover rejects frames of the wrong size', () => {
    const bad = Object.fromEntries(FORMAT_IDS.map(id => [id, new Uint8Array(10)]));
    assert.throws(() => attachCover({ artworkDb: null, ithmb: {}, songId: '1', frames: bad }), /must be \d+ bytes/);
});

// ------------------------------------------- golden (real device) ArtworkDB ---

test('golden device ArtworkDB round-trips byte-for-byte', () => {
    const db = ArtworkDB.parse(GOLDEN);
    assert.equal(db.mhiiBlocks.length, 716);
    assert.equal(db.nextId, 817);
    assert.equal(sha256(db.serialize()), sha256(GOLDEN));
});

test('golden device ArtworkDB + one appended cover matches the Python reference', () => {
    // sha256 cross-checked against ipodsync's ArtworkDB.add_record+serialize
    // run in python3 during development:
    //   c77e58bafc165f0ee50b1f9cb0306f3f884e9a69d63058d6fd340a473cf9ff19
    const db = ArtworkDB.parse(GOLDEN);
    const imageId = db.addRecord('0x0123456789ABCDEF', { 1010: 1000, 1013: 2000, 1015: 3000, 1016: 4000 });
    assert.equal(imageId, 817);
    const out = db.serialize();
    assert.equal(sha256(out), 'c77e58bafc165f0ee50b1f9cb0306f3f884e9a69d63058d6fd340a473cf9ff19');
    assert.equal(out.length, 666816);

    const again = ArtworkDB.parse(out);
    assert.equal(again.mhiiBlocks.length, 717);
    assert.equal(again.nextId, 818);
    // original 716 blocks preserved verbatim
    for (let i = 0; i < 716; i++) {
        assert.equal(Buffer.from(again.mhiiBlocks[i]).toString('hex'), Buffer.from(ArtworkDB.parse(GOLDEN).mhiiBlocks[i]).toString('hex'));
    }
    const last = again.mhiiBlocks[716];
    assert.equal(readI32(last, 16), 817);
    assert.equal(readU64(last, 20), 0x0123456789abcdefn);
});

// ------------------------------------------------------------------- sql.js ---

async function makeLibraryFixture() {
    const SQL = await initSqlJs({
        locateFile: (f) => fileURLToPath(new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url)),
    });
    const db = new SQL.Database();
    db.run(`CREATE TABLE item (
        pid INTEGER PRIMARY KEY,
        title TEXT,
        total_time_ms INTEGER,
        artwork_status INTEGER DEFAULT 0,
        artwork_cache_id INTEGER DEFAULT 0,
        album_pid INTEGER
    );`);
    db.run(`CREATE TABLE album (
        pid INTEGER PRIMARY KEY,
        artwork_status INTEGER DEFAULT 0,
        artwork_item_pid INTEGER
    );`);
    // pids that cannot survive a JS Number round-trip
    db.run(`INSERT INTO album VALUES (777, 0, NULL), (888, 0, 555);`);
    db.run(`INSERT INTO item (pid, title, total_time_ms, album_pid) VALUES
        ('42', 'Song A', 200000, 777),
        ('-9007199254740993', 'Song B', 300000, 888),
        ('9007199254740993', 'Song C', 400000, 777),
        ('43', 'Song A', 200000, 888);`);
    const bytes = new Uint8Array(db.export());
    db.close();
    return bytes;
}

async function readItemRow(bytes, pidLiteral) {
    const SQL = await initSqlJs({
        locateFile: (f) => fileURLToPath(new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url)),
    });
    const db = new SQL.Database(new Uint8Array(bytes));
    const rows = db.exec(
        `SELECT CAST(pid AS TEXT), artwork_status, CAST(artwork_cache_id AS TEXT) FROM item WHERE pid = ${pidLiteral}`
    );
    const album = db.exec(
        `SELECT CAST(artwork_item_pid AS TEXT) FROM album WHERE pid = 777`
    );
    db.close();
    return { row: rows?.[0]?.values?.[0] ?? null, album777: album?.[0]?.values?.[0]?.[0] ?? null };
}

test('updateArtworkLinks links items by exact 64-bit pid (string-bound)', async () => {
    const fixture = await makeLibraryFixture();
    const links = [
        { pid: '42', imageId: 101 },
        { pid: '-9007199254740993', imageId: 102 },
        { pid: '9007199254740993', imageId: 103 },
    ];
    const res = await updateArtworkLinks(fixture, links);
    assert.equal(res.error, undefined);
    assert.equal(res.changed, true);
    assert.equal(res.linked, 3);

    // verify through a fresh connection, reading pids as TEXT (no precision loss)
    const a = await readItemRow(res.bytes, "'42'");
    assert.deepEqual(a.row, ['42', 1, '101']);
    const b = await readItemRow(res.bytes, "'-9007199254740993'");
    assert.deepEqual(b.row, ['-9007199254740993', 1, '102']);
    const c = await readItemRow(res.bytes, "'9007199254740993'");
    assert.deepEqual(c.row, ['9007199254740993', 1, '103']);
    // album 777 was empty → filled with the first linked item of that album
    assert.equal(a.album777, '42');

    // Re-running with the same links is a no-op (no bytes produced).
    const again = await updateArtworkLinks(res.bytes, links);
    assert.equal(again.changed, false);
    assert.equal(again.bytes, null);
});

test('updateArtworkLinks leaves unrelated rows untouched', async () => {
    const fixture = await makeLibraryFixture();
    const res = await updateArtworkLinks(fixture, [{ pid: '43', imageId: 200 }]);
    assert.equal(res.linked, 1);
    const untouched = await readItemRow(res.bytes, "'42'");
    assert.deepEqual(untouched.row, ['42', 0, '0']);
    const linked = await readItemRow(res.bytes, "'43'");
    assert.deepEqual(linked.row, ['43', 1, '200']);
});

test('updateArtworkLinks tolerates an empty link list and bad input', async () => {
    const fixture = await makeLibraryFixture();
    const none = await updateArtworkLinks(fixture, []);
    assert.equal(none.changed, false);
    // pid that does not exist → no rows, no bytes
    const missing = await updateArtworkLinks(fixture, [{ pid: '123456789', imageId: 1 }]);
    assert.equal(missing.changed, false);
    // invalid pid literal is rejected, not interpolated
    const bad = await updateArtworkLinks(fixture, [{ pid: "1; DROP TABLE item;--", imageId: 1 }]);
    assert.equal(bad.changed, false);
    assert.match(bad.error || '', /invalid pid/);
});

test('findItemPidByCandidates resolves dbid candidates exactly', async () => {
    const fixture = await makeLibraryFixture();
    // positive pid > 2^53: only the exact literal matches
    assert.equal(
        await findItemPidByCandidates(fixture, ['9007199254740992', '9007199254740993']),
        '9007199254740993'
    );
    // negative pid: signed form matches, unsigned form of the same value is tried too
    const unsigned = toUnsigned64('-9007199254740993');
    assert.equal(
        await findItemPidByCandidates(fixture, [String(unsigned), '-9007199254740993']),
        '-9007199254740993'
    );
    assert.equal(await findItemPidByCandidates(fixture, ['999999999999']), null);
    assert.equal(await findItemPidByCandidates(fixture, ['not-a-pid']), null);
});

test('findItemPidByTitleDuration matches only when unique', async () => {
    const fixture = await makeLibraryFixture();
    // 'Song A' exists twice → ambiguous
    assert.equal(await findItemPidByTitleDuration(fixture, 'Song A', 200000), null);
    // 'Song B' is unique
    assert.equal(await findItemPidByTitleDuration(fixture, 'Song B', 300500), '-9007199254740993');
    assert.equal(await findItemPidByTitleDuration(fixture, 'Nope', 1), null);
});

test('findItemPidByLocation reads Locations.itdb without writing it', async () => {
    const SQL = await initSqlJs({
        locateFile: (f) => fileURLToPath(new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url)),
    });
    const db = new SQL.Database();
    db.run('CREATE TABLE location (item_pid INTEGER, location TEXT);');
    db.run(`INSERT INTO location VALUES ('-9007199254740993', 'F03/xyz.mp3');`);
    const bytes = new Uint8Array(db.export());
    const before = sha256(bytes);
    db.close();

    assert.equal(await findItemPidByLocation(bytes, 'F03/xyz.mp3'), '-9007199254740993');
    assert.equal(await findItemPidByLocation(bytes, 'F03/nope.mp3'), null);
    assert.equal(sha256(bytes), before, 'locations bytes never modified');
});
