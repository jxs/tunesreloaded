/**
 * Tests for the mini-thumb feature (pure parts — no browser, no hardware):
 *
 *  - RGB565-LE → RGBA decode (known colors, channel expansion, row stride)
 *  - nearest-neighbour scaling output dimensions/sampling (canvas fallback)
 *  - title+duration cover-key building
 *  - read-only Library.itdb lookup of covered pids (fetchCoverItems)
 *  - end-to-end buildMiniThumbIndex against the REAL golden device ArtworkDB
 *    (mock VFS: ArtworkDB + synthetic F1013_1.ithmb + fixture Library.itdb)
 *  - graceful degradation (missing/corrupt ArtworkDB, unsupported device)
 *
 * Run with: npm test  (node --test tests/)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    ArtworkDB, FORMATS, FORMAT_BY_ID, toSigned64, readI32, readU64,
    offsetFieldPositions, toRgb565,
} from '../modules/artworkDb.js';
import { setSqlModule, fetchCoverItems } from '../modules/artworkSql.js';
import { createArtworkService } from '../modules/artworkService.js';
import {
    MINI_THUMB_PX, MINI_THUMB_BITMAP_PX, MINI_THUMB_FORMAT, coverKey, buildCoverKeyIndex,
    decodeRgb565Frame, scaleRgbaNN, renderFramePng, createMiniThumbController,
} from '../modules/miniThumb.js';
import { sqlModule, makeLibraryFixture } from './helpers.mjs';

setSqlModule(sqlModule());

const GOLDEN = new Uint8Array(readFileSync(fileURLToPath(new URL('./fixtures/ArtworkDB.golden', import.meta.url))));
const LIB_PATH = '/iPod/iPod_Control/iTunes/iTunes Library.itlp/Library.itdb';
const ART_DIR = '/iPod/iPod_Control/Artwork';

const MINI_FMT = FORMAT_BY_ID[MINI_THUMB_FORMAT];

// ------------------------------------------------------------- rgb565 decode --

test('MINI_THUMB_PX is the named adjustable constant', () => {
    assert.equal(MINI_THUMB_PX, 5);
    assert.equal(MINI_THUMB_FORMAT, 1013);
    assert.deepEqual([MINI_FMT.width, MINI_FMT.height, MINI_FMT.slot], [50, 50, 5000]);
    assert.equal(MINI_FMT.slot, MINI_FMT.width * MINI_FMT.height * 2); // no padding
});

test('MINI_THUMB_BITMAP_PX is the native frame size — display size lives in CSS', () => {
    // The bitmap is rendered 1:1 (no resampling); .mini-thumb in index.html
    // pins the on-screen size so the track row height never changes.
    assert.equal(MINI_THUMB_BITMAP_PX, MINI_FMT.width);
    assert.equal(MINI_THUMB_BITMAP_PX, 50);
});

test('decodeRgb565Frame expands known RGB565 values to exact RGBA', () => {
    // 2×2 frame: white, black, pure red, pure green (LE bytes)
    const frame = new Uint8Array([
        0xff, 0xff, 0x00, 0x00,
        0x00, 0xf8, 0xe0, 0x07,
    ]);
    const rgba = decodeRgb565Frame(frame, 2, 2, 8);
    assert.equal(rgba.length, 2 * 2 * 4);
    const px = (i) => Array.from(rgba.subarray(i * 4, i * 4 + 4));
    assert.deepEqual(px(0), [255, 255, 255, 255], 'white');
    assert.deepEqual(px(1), [0, 0, 0, 255], 'black');
    assert.deepEqual(px(2), [255, 0, 0, 255], 'red (r5=31 → 31<<3|31>>2)');
    assert.deepEqual(px(3), [0, 255, 0, 255], 'green (g6=63 → 63<<2|63>>4)');
});

test('decodeRgb565Frame uses the documented channel expansion', () => {
    // (25, 25, 6) → v = (25<<11)|(25<<5)|6 = 52006 = 0xCB26, stored LE
    const frame = new Uint8Array([0x26, 0xcb]);
    const rgba = decodeRgb565Frame(frame, 1, 1, 2);
    // r = 25<<3|25>>2 = 200|6 = 206, g = 25<<2|25>>4 = 100|1 = 101,
    // b = 6<<3|6>>2 = 48|1 = 49
    assert.deepEqual(Array.from(rgba), [206, 101, 49, 255]);
    // blue channel specifically: b5 = 6
    assert.equal(rgba[2], (6 << 3) | (6 >> 2));
});

test('decodeRgb565Frame honors the row stride (padding bytes never bleed in)', () => {
    // width 3, height 2, slot 16 → stride 8 bytes/row = 3 px + 2 pad bytes
    const width = 3, height = 2, slot = 16;
    const stride = slot / height;
    assert.equal(stride, 8);
    assert.equal(stride, width * 2 + 2);

    const px = (r5, g6, b5) => {
        const v = (r5 << 11) | (g6 << 5) | b5;
        return [v & 0xff, v >> 8];
    };
    const row0 = [...px(31, 0, 0), ...px(0, 63, 0), ...px(0, 0, 31), 0xaa, 0xbb];
    const row1 = [...px(1, 2, 3), ...px(4, 5, 6), ...px(7, 8, 9), 0xcc, 0xdd];
    const frame = new Uint8Array([...row0, ...row1]);
    assert.equal(frame.length, slot);

    const rgba = decodeRgb565Frame(frame, width, height, slot);
    assert.equal(rgba.length, width * height * 4);
    const at = (x, y) => Array.from(rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));

    // Row 0: pad bytes (0xaa,0xbb) ignored, pixels decoded at stride offsets
    assert.deepEqual(at(0, 0), [255, 0, 0, 255]);
    assert.deepEqual(at(1, 0), [0, 255, 0, 255]);
    assert.deepEqual(at(2, 0), [0, 0, 255, 255]);
    // Row 1 starts exactly at byte 8 — no shear from the padding
    // px(r5=1, g6=2, b5=3): r = 1<<3|1>>2 = 8, g = 2<<2|2>>4 = 8, b = 3<<3|3>>2 = 24
    assert.deepEqual(at(0, 1), [8, 8, 24, 255]);
    // garbage pad bytes never became pixels
    assert.notDeepEqual(at(2, 1).slice(0, 3), [0xaa, 0xbb, 0xaa]);
});

test('decodeRgb565Frame round-trips a toRgb565 encode (format 1016 padded rows)', () => {
    const { width, height, slot } = FORMATS.find(f => f.id === 1016); // 57×57, stride 116
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
        rgb[i * 3] = (i * 7) & 0xff;
        rgb[i * 3 + 1] = (i * 13) & 0xff;
        rgb[i * 3 + 2] = (i * 29) & 0xff;
    }
    const frame = toRgb565(rgb, width, height, slot);
    const rgba = decodeRgb565Frame(frame, width, height, slot);
    assert.equal(rgba.length, width * height * 4);
    // every decoded pixel equals the expansion of the packed source color
    for (let i = 0; i < width * height; i++) {
        const r5 = rgb[i * 3] >> 3, g6 = rgb[i * 3 + 1] >> 2, b5 = rgb[i * 3 + 2] >> 3;
        assert.equal(rgba[i * 4], (r5 << 3) | (r5 >> 2), `pixel ${i} red`);
        assert.equal(rgba[i * 4 + 1], (g6 << 2) | (g6 >> 4), `pixel ${i} green`);
        assert.equal(rgba[i * 4 + 2], (b5 << 3) | (b5 >> 2), `pixel ${i} blue`);
        assert.equal(rgba[i * 4 + 3], 255, `pixel ${i} alpha`);
    }
});

test('decodeRgb565Frame rejects a truncated frame', () => {
    assert.throws(() => decodeRgb565Frame(new Uint8Array(10), 50, 50, 5000), /too small/);
});

// ------------------------------------------------------------------- scaling --

test('scaleRgbaNN produces the requested output dimensions', () => {
    const rgba = new Uint8Array(50 * 50 * 4).fill(255);
    const out = scaleRgbaNN(rgba, 50, 50, MINI_THUMB_PX, MINI_THUMB_PX);
    assert.equal(MINI_THUMB_PX, 5);
    assert.equal(out.length, MINI_THUMB_PX * MINI_THUMB_PX * 4); // 5×5 RGBA
    // solid color survives
    assert.deepEqual(Array.from(out.subarray(0, 4)), [255, 255, 255, 255]);

    const small = scaleRgbaNN(rgba, 50, 50, 1, 1);
    assert.equal(small.length, 4);
});

test('scaleRgbaNN samples each 10×10 source block once (crisp 50→5 downscale)', () => {
    // 50×50 image: each 10×10 block a distinct color
    const colors = [
        [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 0, 255],
        [0, 255, 255], [128, 128, 128], [255, 128, 0], [128, 0, 255], [0, 128, 0],
        [64, 64, 64], [192, 192, 192], [10, 20, 30], [40, 50, 60], [70, 80, 90],
        [100, 110, 120], [130, 140, 150], [160, 170, 180], [190, 200, 210], [220, 230, 240],
        [1, 2, 3], [4, 5, 6], [7, 8, 9], [11, 12, 13], [14, 15, 16],
    ];
    const rgba = new Uint8Array(50 * 50 * 4);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            const block = Math.floor(y / 10) * 5 + Math.floor(x / 10);
            const [r, g, b] = colors[block];
            const o = (y * 50 + x) * 4;
            rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255;
        }
    }
    const out = scaleRgbaNN(rgba, 50, 50, 5, 5);
    for (let i = 0; i < 25; i++) {
        const [r, g, b] = colors[i];
        assert.deepEqual(Array.from(out.subarray(i * 4, i * 4 + 4)), [r, g, b, 255], `cell ${i}`);
    }
});

test('renderFramePng is browser-only (null without a DOM)', () => {
    const frame = new Uint8Array(MINI_FMT.slot);
    assert.equal(renderFramePng(frame, MINI_THUMB_PX), null);
});

// ------------------------------------------------------------- cover-key map --

test('coverKey builds title + NUL + duration_ms (normalizing the duration)', () => {
    assert.equal(coverKey('Song A', 200000), 'Song A\u0000200000');
    assert.equal(coverKey('Song A', '200000'), 'Song A\u0000200000');
    assert.equal(coverKey('Song A', 200000.4), 'Song A\u0000200000');
    // invalid rows can't form a key
    assert.equal(coverKey('', 1), null);
    assert.equal(coverKey(null, 1), null);
    assert.equal(coverKey('Song A', null), null);
    assert.equal(coverKey('Song A', undefined), null);
    assert.equal(coverKey('Song A', 'not-a-number'), null);
});

test('buildCoverKeyIndex maps title+duration rows to their frames', () => {
    const frameA = new Uint8Array([1, 2, 3]);
    const frameB = new Uint8Array([4, 5, 6]);
    const index = buildCoverKeyIndex([
        { title: 'Song A', totalTimeMs: 200000, imageId: 101, frame: frameA },
        { title: 'Song B', totalTimeMs: 300000, imageId: 102, frame: frameB },
        { title: 'Song A', totalTimeMs: 200000, imageId: 199, frame: new Uint8Array([9]) }, // dup key
        { title: null, totalTimeMs: 1, imageId: 103, frame: frameA },                       // invalid
    ]);
    assert.equal(index.size, 2, 'duplicate key + invalid row skipped');
    const a = index.get(coverKey('Song A', 200000));
    assert.equal(a.imageId, 101, 'first entry wins on collision (harmless: same cover)');
    assert.deepEqual(Array.from(a.frame), [1, 2, 3]);
    const b = index.get(coverKey('Song B', 300000));
    assert.equal(b.imageId, 102);
    // the key includes the duration: same title, other duration → miss
    assert.equal(index.get(coverKey('Song A', 200001)), undefined);
    assert.equal(index.get(coverKey('Song C', 200000)), undefined);
    assert.deepEqual(buildCoverKeyIndex(null), new Map());
});

// ------------------------------------------------------------ sql.js lookup ---

test('fetchCoverItems returns pid/title/total_time_ms for covered pids only', async () => {
    // makeLibraryFixture already contains: 42/'Song A'/200000 and
    // -9007199254740993/'Song B'/300000; add one pid beyond 2^53.
    const fixture = await makeLibraryFixture([
        ['1234567890123456789', 'Huge Pid Song', 123456],
    ]);
    const rows = await fetchCoverItems(fixture, [
        '42', '-9007199254740993', '999999999999999', // last one doesn't exist
    ]);
    assert.equal(rows.length, 2, 'missing pids are simply absent');
    const byPid = Object.fromEntries(rows.map(r => [r.pid, r]));
    assert.deepEqual(byPid['42'], { pid: '42', title: 'Song A', totalTimeMs: 200000 });
    assert.deepEqual(byPid['-9007199254740993'], { pid: '-9007199254740993', title: 'Song B', totalTimeMs: 300000 });

    // pids beyond the chunk size still resolve (chunked IN queries)
    const far = '1234567890123456789';
    const many = Array.from({ length: 450 }, (_, i) => String(1000000 + i)).concat([far]);
    const chunked = await fetchCoverItems(fixture, many);
    assert.equal(chunked.length, 1);
    assert.equal(chunked[0].pid, far);

    // no / invalid pids → [] without opening a connection
    assert.deepEqual(await fetchCoverItems(fixture, []), []);
    assert.deepEqual(await fetchCoverItems(fixture, ['1; DROP TABLE item;--']), []);
});

// ------------------------------------------- end-to-end index (golden device) --

/** Minimal mock-WASM-FS harness (same shape as artworkService.test.mjs). */
function makeHarness({ files = {}, sqliteLayout = true } = {}) {
    const store = new Map(Object.entries(files).map(([k, v]) => [k, new Uint8Array(v)]));
    const FS = {
        readFile(p) {
            if (!store.has(p)) throw new Error(`ENOENT: ${p}`);
            return store.get(p);
        },
        writeFile(p, d) { store.set(p, new Uint8Array(d)); },
        mkdir() { /* no-op */ },
    };
    const wasm = { getModule: () => ({ FS }), wasmCall: () => 0, wasmGetString: () => null };
    const logs = [];
    const service = createArtworkService({
        log: (message, type) => logs.push({ type, message }),
        wasm,
        fsSync: { hasSqliteLayout: () => sqliteLayout },
        paths: {},
        mountpoint: '/iPod',
    });
    return { store, service, logs };
}

/** Pick the first few covered songs from the real device ArtworkDB. */
function pickGoldenSongs(count) {
    const db = ArtworkDB.parse(GOLDEN);
    const field = offsetFieldPositions()[MINI_THUMB_FORMAT];
    const seen = new Set();
    const picks = [];
    for (const block of db.mhiiBlocks) {
        const pid = String(toSigned64(readU64(block, 20)));
        if (seen.has(pid)) continue;
        seen.add(pid);
        picks.push({
            pid,
            imageId: readI32(block, 16),
            offset: readI32(block, field),
        });
        if (picks.length >= count) break;
    }
    // largest frame offset across the whole file → synthetic ithmb size
    let maxOffset = 0;
    for (const block of db.mhiiBlocks) {
        maxOffset = Math.max(maxOffset, readI32(block, field));
    }
    return { picks, maxOffset, total: db.mhiiBlocks.length };
}

test('buildMiniThumbIndex maps the golden ArtworkDB + Library rows to frames', async () => {
    const { picks, maxOffset, total } = pickGoldenSongs(3);
    assert.ok(total > 100, 'golden has plenty of covers');
    assert.ok(picks.every(p => p.offset >= 0 && p.offset % MINI_FMT.slot === 0), 'slot-aligned offsets');

    // Synthetic F1013_1.ithmb big enough for every frame, with a position-
    // dependent byte pattern so a wrong offset is immediately visible.
    const ithmb = new Uint8Array(maxOffset + MINI_FMT.slot);
    for (let i = 0; i < ithmb.length; i++) ithmb[i] = i % 251;

    // Library rows for the picked songs (title + duration are the row identity)
    const extra = picks.map((p, i) => [p.pid, `Golden Song ${i}`, 100000 + i]);
    const library = await makeLibraryFixture(extra);

    const { service, logs } = makeHarness({
        files: {
            [`${ART_DIR}/ArtworkDB`]: GOLDEN,
            [`${ART_DIR}/F1013_1.ithmb`]: ithmb,
            [LIB_PATH]: library,
        },
    });

    const index = await service.buildMiniThumbIndex();
    assert.ok(index instanceof Map, 'index built');
    assert.equal(index.size, picks.length, 'one entry per covered library row');

    for (const [i, p] of picks.entries()) {
        const key = coverKey(`Golden Song ${i}`, 100000 + i);
        const entry = index.get(key);
        assert.ok(entry, `index has ${JSON.stringify(key)}`);
        assert.equal(entry.imageId, p.imageId);
        // the frame is the exact slot-sized slice at the mhii's ithmb_offset
        assert.equal(entry.frame.length, MINI_FMT.slot);
        assert.deepEqual(
            Buffer.from(entry.frame),
            Buffer.from(ithmb.subarray(p.offset, p.offset + MINI_FMT.slot)),
            `frame for "${`Golden Song ${i}`}" comes from offset ${p.offset}`
        );
        // and it decodes as a complete 50×50 RGBA image
        const rgba = decodeRgb565Frame(entry.frame, MINI_FMT.width, MINI_FMT.height, MINI_FMT.slot);
        assert.equal(rgba.length, MINI_FMT.width * MINI_FMT.height * 4);
        // first pixel matches the position pattern at the slice start
        const v = entry.frame[0] | (entry.frame[1] << 8);
        assert.equal(rgba[0], (((v >> 11) & 0x1f) << 3) | (((v >> 11) & 0x1f) >> 2));
    }

    // rows without a cover are simply absent
    assert.equal(index.get(coverKey('Song A', 200000)), undefined);
    // duration participates in the key
    assert.equal(index.get(coverKey(`Golden Song 0`, 999999)), undefined);
    // nothing was written: read-only feature
    assert.ok(logs.every(l => !/saved|written|updated/i.test(l.message)), 'no write logs');
});

test('buildMiniThumbIndex degrades gracefully (missing/corrupt/unsupported)', async () => {
    // 1) unsupported device (classic layout) → null, no logs
    const off = makeHarness({ files: {}, sqliteLayout: false });
    assert.equal(await off.service.buildMiniThumbIndex(), null);
    assert.equal(off.logs.length, 0);

    // 2) SQLite device without an ArtworkDB → null, silently absent
    const virgin = makeHarness({ files: { [LIB_PATH]: await makeLibraryFixture() } });
    assert.equal(await virgin.service.buildMiniThumbIndex(), null);
    assert.equal(virgin.logs.length, 0);

    // 3) corrupt ArtworkDB → null + exactly one warning line
    const corrupt = makeHarness({
        files: {
            [`${ART_DIR}/ArtworkDB`]: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
            [LIB_PATH]: await makeLibraryFixture(),
        },
    });
    assert.equal(await corrupt.service.buildMiniThumbIndex(), null);
    const warnings = corrupt.logs.filter(l => l.type === 'warning');
    assert.equal(warnings.length, 1, 'exactly one warning line');
    assert.match(warnings[0].message, /Mini thumb previews disabled/);

    // 4) ArtworkDB present but no F1013_1.ithmb → null, silently absent
    const noIthmb = makeHarness({
        files: {
            [`${ART_DIR}/ArtworkDB`]: GOLDEN,
            [LIB_PATH]: await makeLibraryFixture(),
        },
    });
    assert.equal(await noIthmb.service.buildMiniThumbIndex(), null);
    assert.equal(noIthmb.logs.length, 0);
});

// ---------------------------------------------------------------- controller ---

test('controller: rebuild, row lookup, gating and render caching', async () => {
    const frame = new Uint8Array(MINI_FMT.slot);
    const index = new Map([[coverKey('Song', 1000), { imageId: 7, frame }]]);
    const warnings = [];
    const log = (message, type) => warnings.push({ type, message });

    // supported device, index present
    const c = createMiniThumbController({
        artworkService: { isSupported: () => true, buildMiniThumbIndex: async () => index },
        log,
    });
    assert.equal(await c.rebuild(), index);
    assert.equal(c.index, index);
    // covered row: lookup succeeds and the render result is cached per image_id
    // (no DOM in node → the renderer returns null, but the cache records it)
    assert.equal(c.urlForTrack({ title: 'Song', tracklen: 1000 }), null);
    assert.equal(c.renderer.cachedCount, 1);
    // repeat render hits the cache, no new entries
    c.urlForTrack({ title: 'Song', tracklen: 1000 });
    assert.equal(c.renderer.cachedCount, 1);
    // unknown row: no lookup, nothing cached
    assert.equal(c.urlForTrack({ title: 'Other', tracklen: 1000 }), null);
    assert.equal(c.urlForTrack({ title: 'Song', tracklen: 2000 }), null);
    assert.equal(c.urlForTrack(null), null);
    assert.equal(c.renderer.cachedCount, 1);

    // unsupported device → never renders, even with an index
    const off = createMiniThumbController({
        artworkService: { isSupported: () => false, buildMiniThumbIndex: async () => index },
        log,
    });
    await off.rebuild();
    assert.equal(off.urlForTrack({ title: 'Song', tracklen: 1000 }), null);
    assert.equal(off.renderer.cachedCount, 0);

    // failing build → one warning, index stays null
    const failing = createMiniThumbController({
        artworkService: { isSupported: () => true, buildMiniThumbIndex: async () => { throw new Error('boom'); } },
        log,
    });
    assert.equal(await failing.rebuild(), null);
    assert.equal(failing.index, null);
    assert.equal(warnings.filter(w => /boom/.test(w.message)).length, 1);

    // clear() drops everything (disconnect)
    await c.rebuild();
    c.clear();
    assert.equal(c.index, null);
    assert.equal(c.renderer.cachedCount, 0);
});
