/**
 * Metadata editor — payload building, validation and the stub-WASM call
 * shape for `ipod_update_track` (ipod_manager.c:1045).
 *
 * The C contract these tests pin down:
 *   strings: NULL = leave unchanged, "" = clear
 *   ints:    < 0  = leave unchanged
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    buildTrackUpdates,
    sharedFieldValue,
    normalizeValue,
    callIpodUpdateTrack,
    applyMetadataUpdates,
    MULTI_TITLE_HINT,
    MULTI_PLACEHOLDER,
} from '../modules/metadataEditor.js';

/** Stub wasm exposing just what the editor uses: alloc/free/call/getString. */
function makeStubWasm({ updateResult = 0, lastError = 'Track not found' } = {}) {
    let nextPtr = 1000;
    const strings = new Map();
    const calls = [];
    const freed = [];

    return {
        calls,
        freed,
        wasmAllocString(value) {
            const ptr = nextPtr++;
            strings.set(ptr, String(value));
            return ptr;
        },
        wasmFreeString(ptr) {
            freed.push(ptr);
            strings.delete(ptr);
        },
        wasmGetString(ptr) {
            return strings.get(ptr) ?? null;
        },
        wasmCall(name, ...args) {
            if (name === 'ipod_update_track') {
                // Resolve pointer args to their strings while they are still alive
                // (the editor frees them right after the call returns).
                const resolved = args.map((a) => (typeof a === 'number' && strings.has(a) ? strings.get(a) : a));
                calls.push({ name, args, resolved });
                return updateResult;
            }
            if (name === 'ipod_get_last_error') {
                const ptr = nextPtr++;
                strings.set(ptr, lastError);
                calls.push({ name, args: [ptr], resolved: [lastError] });
                return ptr;
            }
            calls.push({ name, args, resolved: args });
            return 0;
        },
    };
}

// --- buildTrackUpdates: single track ---------------------------------------

test('single track: only changed fields are sent, unchanged pass through as null', () => {
    const plan = buildTrackUpdates({
        trackIds: [7],
        currentTracks: [{ title: 'Old Title', artist: 'Same', album: 'Same Album' }],
        title: 'New Title',
        artist: 'Same',
        album: 'Same Album',
    });

    assert.equal(plan.error, undefined);
    assert.deepEqual(plan.updates, [
        { index: 7, title: 'New Title', artist: null, album: null },
    ]);
});

test('single track: no-op when the form matches the current values', () => {
    const plan = buildTrackUpdates({
        trackIds: [0],
        currentTracks: [{ title: 'T', artist: 'A', album: 'B' }],
        title: '  T  ',
        artist: 'A',
        album: 'B',
    });

    assert.equal(plan.error, undefined);
    assert.deepEqual(plan.updates, [], 'nothing to change');
});

test('single track: empty or whitespace-only title is rejected', () => {
    for (const title of ['', '   ', null, undefined]) {
        const plan = buildTrackUpdates({
            trackIds: [0],
            currentTracks: [{ title: 'T', artist: '', album: '' }],
            title,
            artist: 'A',
            album: 'B',
        });
        assert.ok(plan.error, `title ${JSON.stringify(title)} must error`);
        assert.match(plan.error, /Title/);
        assert.equal(plan.updates, undefined, 'no payloads on validation failure');
    }
});

test('single track: a cleared Artist/Album field is an explicit empty string (clear), not null', () => {
    const plan = buildTrackUpdates({
        trackIds: [3],
        currentTracks: [{ title: 'T', artist: 'Someone', album: 'Something' }],
        title: 'T',
        artist: '',
        album: '',
    });

    assert.deepEqual(plan.updates, [
        { index: 3, title: null, artist: '', album: '' },
    ]);
});

test('single track: no selection is an error', () => {
    const plan = buildTrackUpdates({ trackIds: [], currentTracks: [], title: 'T' });
    assert.ok(plan.error);
});

// --- buildTrackUpdates: bulk ------------------------------------------------

test('bulk: title is never sent; artist/album apply to every selected index', () => {
    const plan = buildTrackUpdates({
        trackIds: [1, 2, 3],
        currentTracks: [
            { title: 'A', artist: 'Old One', album: 'Old Album' },
            { title: 'B', artist: 'Old Two', album: 'Old Album' },
            { title: 'C', artist: 'Old Three', album: 'Old Album' },
        ],
        title: 'Ignored', // the Title input is disabled in bulk mode
        artist: 'New Artist',
        album: 'New Album',
    });

    assert.equal(plan.error, undefined);
    assert.deepEqual(plan.updates, [
        { index: 1, title: null, artist: 'New Artist', album: 'New Album' },
        { index: 2, title: null, artist: 'New Artist', album: 'New Album' },
        { index: 3, title: null, artist: 'New Artist', album: 'New Album' },
    ]);
});

test('bulk: blank Artist/Album means keep existing for every track (no-op)', () => {
    const plan = buildTrackUpdates({
        trackIds: [4, 5],
        currentTracks: [
            { title: 'A', artist: 'X', album: 'Y' },
            { title: 'B', artist: 'P', album: 'Q' },
        ],
        title: '',
        artist: '  ',
        album: '',
    });

    assert.equal(plan.error, undefined);
    assert.deepEqual(plan.updates, [], 'mixed values + blank form = nothing to change');
});

test('bulk: a field is only sent to indices where it actually differs', () => {
    const plan = buildTrackUpdates({
        trackIds: [10, 11, 12],
        currentTracks: [
            { title: 'A', artist: 'Same', album: 'Album X' },
            { title: 'B', artist: 'Same', album: 'Album Y' },
            { title: 'C', artist: 'Same', album: 'Album X' },
        ],
        title: '',
        artist: 'Same',
        album: 'Album X',
    });

    assert.deepEqual(plan.updates, [
        { index: 11, title: null, artist: null, album: 'Album X' },
    ], 'only the differing track is touched');
});

// --- prefill helpers --------------------------------------------------------

test('sharedFieldValue: value when all tracks agree, null when they differ', () => {
    assert.equal(sharedFieldValue([{ artist: 'A' }, { artist: 'A' }], 'artist'), 'A');
    assert.equal(sharedFieldValue([{ artist: 'A' }, { artist: 'B' }], 'artist'), null);
    assert.equal(sharedFieldValue([{ artist: '  A  ' }, { artist: 'A' }], 'artist'), 'A', 'trimmed before comparing');
    assert.equal(sharedFieldValue([{ artist: null }], 'artist'), '', 'missing values normalize to empty');
});

test('normalizeValue trims and coerces', () => {
    assert.equal(normalizeValue('  x  '), 'x');
    assert.equal(normalizeValue(null), '');
    assert.equal(normalizeValue(undefined), '');
});

test('bulk hints are defined for the UI', () => {
    assert.match(MULTI_TITLE_HINT, /single track/);
    assert.match(MULTI_TITLE_HINT, /bulk-edited/);
    assert.match(MULTI_PLACEHOLDER, /blank/);
});

// --- stub-WASM call shape ---------------------------------------------------

test('callIpodUpdateTrack marshals strings to pointers and passes NULL/-1 for untouched fields', () => {
    const wasm = makeStubWasm();

    const result = callIpodUpdateTrack(wasm, { index: 9, title: 'Hello', artist: null, album: '' });

    assert.equal(result, 0);
    assert.equal(wasm.calls.length, 1);
    const { name, args, resolved } = wasm.calls[0];
    assert.equal(name, 'ipod_update_track');
    assert.equal(args.length, 8, 'index, title, artist, album, genre, track_nr, year, rating');
    assert.equal(args[0], 9);
    assert.equal(typeof args[1], 'number', 'title passed as an allocated pointer');
    assert.equal(resolved[1], 'Hello');
    assert.equal(args[2], null, 'unchanged artist is a NULL pointer');
    assert.equal(typeof args[3], 'number', 'cleared album is a real pointer to ""');
    assert.equal(resolved[3], '');
    assert.equal(args[4], null, 'genre untouched → NULL');
    assert.deepEqual(args.slice(5), [-1, -1, -1], 'track_nr/year/rating untouched → -1');

    // every allocated string was freed again
    assert.deepEqual(wasm.freed, [args[1], args[3]]);
});

test('applyMetadataUpdates loops over the payload list (bulk edit)', () => {
    const wasm = makeStubWasm();

    const { applied, errors } = applyMetadataUpdates(wasm, [
        { index: 2, title: null, artist: 'X', album: null },
        { index: 8, title: null, artist: 'X', album: 'Y' },
    ]);

    assert.equal(applied, 2);
    assert.deepEqual(errors, []);
    assert.equal(wasm.calls.filter((c) => c.name === 'ipod_update_track').length, 2);
    assert.deepEqual(wasm.calls.map((c) => c.args[0]), [2, 8], 'one call per selected index');
    assert.deepEqual(wasm.calls.map((c) => c.resolved[2]), ['X', 'X'], 'bulk artist reaches every track');
});

test('applyMetadataUpdates surfaces the WASM error message per failed track', () => {
    const wasm = makeStubWasm({ updateResult: -1, lastError: 'Track not found at index: 5' });

    const { applied, errors } = applyMetadataUpdates(wasm, [
        { index: 5, title: 'T', artist: null, album: null },
    ]);

    assert.equal(applied, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Track #5/);
    assert.match(errors[0], /Track not found at index: 5/);
});

test('applyMetadataUpdates reports unavailable WASM without calling ipod_get_last_error', () => {
    const wasm = makeStubWasm();
    wasm.wasmCall = (name) => (name === 'ipod_update_track' ? null : 0);

    const { applied, errors } = applyMetadataUpdates(wasm, [
        { index: 1, title: 'T', artist: null, album: null },
    ]);

    assert.equal(applied, 0);
    assert.match(errors[0], /WASM not available/);
});
