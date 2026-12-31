/**
 * Cover-art service for modern (SQLite-layout) iPods — glue between the pure
 * artwork writer (artworkDb.js), the SQLite linker (artworkSql.js) and the
 * WASM virtual filesystem.
 *
 * Flow:
 *   1. "Set cover art…" (context menu) → resolve the track's `item.pid`,
 *      encode the image to the 4 RGB565 thumbnails, surgically append them to
 *      iPod_Control/Artwork (VFS) and link the item in Library.itdb (VFS).
 *   2. On every Save, `applyPending()` runs AFTER `ipod_write_db`: libgpod may
 *      regenerate the itlp SQLite from the binary DB (itdb_sqlite_generate_itdbs),
 *      which would reset artwork_status/artwork_cache_id. We therefore re-ensure
 *      this session's covers and reconcile EVERY mhii in ArtworkDB against
 *      `item` — ArtworkDB is treated as the source of truth for which pids have
 *      covers (also healing covers set in earlier sessions).
 *   3. fsSync then writes the Artwork/ dir and the itlp files back to the device.
 *   4. Uploads with embedded artwork (ID3 APIC / FLAC PICTURE / MP4 covr / …):
 *      `queueEmbeddedCover()` extracts + encodes the picture and queues a
 *      location-keyed op (`l:<Fxx/file>`), drained in step 2 once the freshly
 *      uploaded track exists in Locations.itdb.
 *
 * `Locations.itdb` is only read (pid fallback), never written → no cbk re-sign.
 */

import {
    ArtworkDB, FORMATS, FORMAT_BY_ID, attachCover, rgbaToRgb565,
    toUnsigned64, toSigned64, readI32, readU64, offsetFieldPositions,
} from './artworkDb.js';
import {
    updateArtworkLinks, findItemPidByCandidates, findItemPidByLocation,
    findItemPidByTitleDuration, fetchCoverItems,
} from './artworkSql.js';
import { buildCoverKeyIndex, MINI_THUMB_FORMAT } from './miniThumb.js';
import { extractEmbeddedPicture } from './embeddedArt.js';

/**
 * Convert a device-relative FS path into the Locations.itdb `location` form:
 * `iPod_Control/Music/F46/x.mp3` → `F46/x.mp3` (null when the path isn't
 * under iPod_Control/Music). Shared by the pid fallback and the embedded
 * cover queue so both build the key identically.
 */
export function locationFromRelFsPath(relFsPath) {
    const rel = String(relFsPath || '');
    const prefix = 'iPod_Control/Music/';
    const idx = rel.toLowerCase().indexOf(prefix.toLowerCase());
    return idx >= 0 ? rel.slice(idx + prefix.length) : null;
}

export function createArtworkService({ log, wasm, fsSync, paths, mountpoint = '/iPod', encodeFrames = null }) {
    /** Covers applied this session: { songId: bigint, frames, title } — re-applied
     *  after each ipod_write_db in case libgpod rewrote ArtworkDB. */
    const appliedOps = [];
    // Covers queued at Apply time whose item.pid couldn't be resolved yet
    // (typical right after uploading a track: the DBs aren't regenerated
    // until Save). Drained by applyPending() once the databases are committed.
    let pendingOps = [];

    function getFS() {
        return wasm.getModule()?.FS || null;
    }

    function artVfsDir() {
        return `${mountpoint}/iPod_Control/Artwork`;
    }

    /** Candidate itlp dirs (same alternates fsSync syncs). */
    function itlpVfsDirs() {
        return [
            `${mountpoint}/iPod_Control/iTunes/iTunes Library.itlp`,
            `${mountpoint}/iPod_Control/iTunes/iTunes Library`,
            `${mountpoint}/iPod_Control/iTunes/iTunesControl`,
        ];
    }

    function readFile(path) {
        const FS = getFS();
        if (!FS) return null;
        try {
            return new Uint8Array(FS.readFile(path));
        } catch (_) {
            return null;
        }
    }

    function writeFile(path, bytes) {
        const FS = getFS();
        if (!FS) throw new Error('WASM FS not ready');
        FS.writeFile(path, bytes);
    }

    /** Ensure <mp>/iPod_Control/Artwork exists in the VFS (virgin volumes). */
    function ensureArtworkDir() {
        const FS = getFS();
        if (!FS) return;
        try { FS.mkdir(artVfsDir()); } catch (_) { /* exists */ }
    }

    function readArtworkDb() {
        return readFile(`${artVfsDir()}/ArtworkDB`);
    }

    /** Read every F<fmt>_1.ithmb that exists. */
    function readIthmbFiles() {
        const out = {};
        for (const { id } of FORMATS) {
            const bytes = readFile(`${artVfsDir()}/F${id}_1.ithmb`);
            if (bytes) out[id] = bytes;
        }
        return out;
    }

    function writeArtworkFiles(artworkDb, ithmb, previous) {
        const needsWrite = (artworkDb && (!previous?.artworkDb || !sameBytes(artworkDb, previous.artworkDb))) ||
            FORMATS.some(({ id }) => ithmb?.[id] && !sameBytes(ithmb[id], previous?.ithmb?.[id]));
        if (needsWrite) ensureArtworkDir();
        if (artworkDb && (!previous?.artworkDb || !sameBytes(artworkDb, previous.artworkDb))) {
            writeFile(`${artVfsDir()}/ArtworkDB`, artworkDb);
        }
        for (const { id } of FORMATS) {
            const bytes = ithmb?.[id];
            if (bytes && !sameBytes(bytes, previous?.ithmb?.[id])) {
                writeFile(`${artVfsDir()}/F${id}_1.ithmb`, bytes);
            }
        }
    }

    function sameBytes(a, b) {
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    function firstExistingVfsFile(candidates) {
        for (const p of candidates) {
            const bytes = readFile(p);
            if (bytes) return { path: p, bytes };
        }
        return null;
    }

    function readLibraryItdb() {
        const dirs = itlpVfsDirs();
        return firstExistingVfsFile(dirs.map(d => `${d}/Library.itdb`));
    }

    function readLocationsItdb() {
        const dirs = itlpVfsDirs();
        return firstExistingVfsFile(dirs.map(d => `${d}/Locations.itdb`));
    }

    /** True when the connected volume uses the SQLite (nano 6G/7G) layout. */
    function isSupported() {
        return Boolean(fsSync?.hasSqliteLayout?.() && getFS());
    }

    // --- pid resolution ---------------------------------------------------------

    /**
     * Fetch the raw track JSON for a global track index. The raw text matters:
     * `dbid` is a 64-bit id printed as a JSON number, and JSON.parse would lose
     * precision for ids > 2^53 — we regex the digits out of the raw string.
     * @returns {{ dbid: string|null, title: string, artist: string, tracklen: number, ipod_path: string }}
     */
    function fetchRawTrack(trackIndex) {
        const ptr = wasm.wasmCall('ipod_get_track_json', Number(trackIndex));
        if (!ptr) return null;
        const raw = wasm.wasmGetString(ptr);
        wasm.wasmCall('ipod_free_string', ptr);
        if (!raw) return null;
        const dbidMatch = raw.match(/"dbid":\s*"?(-?\d{1,20})"?/);
        let track = null;
        try { track = JSON.parse(raw); } catch (_) { /* ignore */ }
        return {
            dbid: dbidMatch ? dbidMatch[1] : null,
            title: track?.title || '',
            artist: track?.artist || '',
            tracklen: Number(track?.tracklen || 0),
            ipod_path: track?.ipod_path || '',
        };
    }

    /**
     * Resolve a track's `item.pid` (as exact decimal string).
     *
     * Order (each step verified against the Library/Locations bytes):
     *   1. dbid (the mhit's 64-bit id == item.pid, libgpod's own sqlite
     *      generator writes `item.pid = track->dbid`) — checked in BOTH signed
     *      and unsigned decimal form;
     *   2. file location (ipod_path → "Fxx/file" in Locations.itdb);
     *   3. unique title+duration match (fragile; only when exactly one row fits).
     *
     * @returns {Promise<{pid: string, method: string, title: string}|null>}
     */
    async function resolvePid(trackIndex, library) {
        const track = fetchRawTrack(trackIndex);
        if (!track) return null;
        return resolveDescriptorPid(track, library);
    }

    async function resolveDescriptorPid(track, library) {
        if (track.dbid && library) {
            const unsigned = toUnsigned64(track.dbid);
            const signed = toSigned64(unsigned);
            const pid = await findItemPidByCandidates(library.bytes, [String(signed), String(unsigned)]);
            if (pid) return { pid, method: 'dbid', title: track.title };
        }

        if (track.ipod_path) {
            try {
                const rel = paths.toRelFsPathFromIpodDbPath(track.ipod_path) || '';
                const location = locationFromRelFsPath(rel);
                if (location) {
                    const locations = readLocationsItdb();
                    if (locations) {
                        const pid = await findItemPidByLocation(locations.bytes, location);
                        if (pid) return { pid, method: 'location', title: track.title };
                    }
                }
            } catch (_) { /* fall through */ }
        }

        if (library && track.title) {
            const pid = await findItemPidByTitleDuration(library.bytes, track.title, track.tracklen);
            if (pid) return { pid, method: 'title+duration', title: track.title };
        }

        return null;
    }

    // --- image encoding (browser) ----------------------------------------------

    /**
     * Decode an image File/Blob and encode all 4 RGB565 thumbnails.
     * Uses Canvas for decoding + scaling (close to the Python LANCZOS path).
     * @returns {Promise<Object<number, Uint8Array>>} format_id → slot-sized frame
     */
    async function encodeCoverFrames(file) {
        if (typeof createImageBitmap !== 'function') {
            throw new Error('createImageBitmap is not available in this browser');
        }
        const bitmap = await createImageBitmap(file);
        try {
            const frames = {};
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) throw new Error('2D canvas is not available');
            for (const { id, width, height, slot } of FORMATS) {
                canvas.width = width;
                canvas.height = height;
                ctx.drawImage(bitmap, 0, 0, width, height);
                const rgba = ctx.getImageData(0, 0, width, height).data;
                frames[id] = rgbaToRgb565(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength), width, height, slot);
            }
            return frames;
        } finally {
            try { bitmap.close(); } catch (_) { /* ignore */ }
        }
    }

    // --- public operations -------------------------------------------------------

    /**
     * Set cover art for one or more tracks (fully applied in the VFS; the
     * regular Save flow writes everything to the device).
     *
     * @param {number[]} trackIndexes global track indices (data-track-id)
     * @param {Blob} imageFile picked image
     * @returns {Promise<{applied: object[], skipped: string[], errors: string[]}>}
     */
    async function setCoverArt(trackIndexes, imageFile) {
        const applied = [];
        const skipped = [];
        const errors = [];

        if (!isSupported()) {
            throw new Error('Cover art is only supported on modern (SQLite) iPods');
        }
        if (!imageFile) throw new Error('No image file given');

        const library = readLibraryItdb();
        if (!library) throw new Error('Library.itdb not found in the virtual filesystem');

        const frames = await (encodeFrames || encodeCoverFrames)(imageFile);
        const links = [];
        let deferred = 0;

        for (const trackIndex of trackIndexes) {
            let resolved = null;
            const desc = fetchRawTrack(trackIndex);
            if (!desc) {
                errors.push(`track #${trackIndex}: not in the parsed database yet — press "Save Database" first, then set the cover`);
                continue;
            }
            // Always queue a save-time retry: if the track was just uploaded
            // (still pending), item.pid doesn't exist in Library.itdb yet, so
            // resolution fails now but succeeds after Save regenerates the DBs.
            const qkey = desc.dbid ? `d:${desc.dbid}` : `t:${desc.title}|${desc.tracklen}`;
            const qop = { key: qkey, desc, frames, title: desc.title };
            const qi = pendingOps.findIndex((o) => o.key === qkey);
            if (qi >= 0) pendingOps[qi] = qop;
            else pendingOps.push(qop);

            try {
                resolved = await resolveDescriptorPid(desc, library);
                if (!resolved) {
                    deferred += 1;
                    continue;
                }

                const prevDb = readArtworkDb();
                const prevIthmb = readIthmbFiles();
                const result = attachCover({
                    artworkDb: prevDb,
                    ithmb: prevIthmb,
                    songId: resolved.pid,
                    frames,
                });

                if (result.added) {
                    writeArtworkFiles(result.artworkDb, result.ithmb, { artworkDb: prevDb, ithmb: prevIthmb });
                    const songId = toUnsigned64(resolved.pid);
                    const existingOp = appliedOps.findIndex(op => op.songId === songId);
                    const op = { songId, frames, title: resolved.title };
                    if (existingOp >= 0) appliedOps[existingOp] = op;
                    else appliedOps.push(op);
                    applied.push({ pid: resolved.pid, imageId: result.imageId, title: resolved.title, method: resolved.method });
                } else {
                    skipped.push(`${resolved.title || `track #${trackIndex}`} (already has cover, image_id ${result.imageId})`);
                }
                // Link in Library.itdb either way — the mhii exists, and the
                // item row may still be unlinked (e.g. cover from an earlier
                // session whose link was reset by a database regeneration).
                links.push({ pid: resolved.pid, imageId: result.imageId });
            } catch (e) {
                errors.push(`track #${trackIndex}: ${e?.message || e}`);
            }
        }

        // Link the new covers in Library.itdb (immediately, so the VFS is fully
        // consistent even before a Save; re-ensured after every ipod_write_db).
        if (links.length > 0) {
            const res = await updateArtworkLinks(library.bytes, links);
            if (res.error) errors.push(`Library.itdb link failed: ${res.error}`);
            else if (res.changed) writeFile(library.path, res.bytes);
        }

        for (const a of applied) {
            log?.(`Cover art set for "${a.title}" (image_id ${a.imageId}, pid via ${a.method})`, 'success');
        }
        for (const s of skipped) log?.(`Cover art skipped: ${s}`, 'warning');
        for (const e of errors) log?.(`Cover art error: ${e}`, 'error');
        if (deferred > 0) {
            log?.(`${deferred} cover(s) queued — they will be linked when you press "Save Database".`, 'info');
        }
        if (applied.length > 0) {
            log?.('Press "Save Database" to write the cover art to the iPod.', 'info');
        }

        return { applied, skipped, errors, queued: deferred };
    }

    /**
     * Extract the cover art embedded in an uploaded audio file (ID3v2 APIC,
     * FLAC PICTURE, MP4 covr, …) and queue it for save-time linking.
     *
     * Called from the upload step of Save, while the File/Blob is still in
     * hand. The track's `item.pid`/Locations row only exists after
     * `ipod_write_db`, so — exactly like a manual cover set right after an
     * upload — the entry is drained by `applyPending()` once the databases
     * are committed.
     *
     * Never throws: a missing picture is an info line, an unreadable tag or
     * an encode failure a warning — the upload/save flow always continues.
     *
     * @param {Blob|File} audioFile the file that was just written to the device
     * @param {{location: string, title?: string}} info
     *   `location`: device-relative path under iPod_Control/Music
     *   (e.g. `F46/idmix123456.mp3` — the Locations.itdb `location` form);
     *   `title`: track title, for the log lines.
     * @returns {Promise<{queued: boolean, reason: string}>}
     */
    async function queueEmbeddedCover(audioFile, { location, title = '' } = {}) {
        if (!location) return { queued: false, reason: 'no-location' };
        if (!isSupported()) return { queued: false, reason: 'unsupported' };

        const label = title || location;
        let picture = null;
        try {
            picture = await extractEmbeddedPicture(audioFile);
        } catch (e) {
            log?.(`Embedded artwork unreadable for "${label}": ${e?.message || e}`, 'warning');
            return { queued: false, reason: 'parse-error' };
        }
        if (!picture) {
            log?.(`No embedded artwork for "${label}"`, 'info');
            return { queued: false, reason: 'none' };
        }

        let frames;
        try {
            const image = typeof Blob !== 'undefined'
                ? new Blob([picture.data], { type: picture.format || 'application/octet-stream' })
                : picture.data;
            frames = await (encodeFrames || encodeCoverFrames)(image);
        } catch (e) {
            log?.(`Embedded artwork encode failed for "${label}": ${e?.message || e}`, 'warning');
            return { queued: false, reason: 'encode-error' };
        }

        const qop = { key: `l:${location}`, location, frames, title: label };
        const qi = pendingOps.findIndex((o) => o.key === qop.key);
        if (qi >= 0) pendingOps[qi] = qop;
        else pendingOps.push(qop);
        return { queued: true, reason: 'queued' };
    }

    /**
     * Re-apply artwork state after `ipod_write_db` and before the files are
     * copied to the device. Called by the sync pipeline on every save.
     *
     * - Re-appends this session's covers if libgpod rewrote ArtworkDB.
     * - Reconciles every mhii (ArtworkDB) against `item.artwork_status` /
     *   `item.artwork_cache_id` in Library.itdb — repairs links that libgpod's
     *   itlp regeneration reset to 0, including covers set in earlier sessions.
     *
     * @returns {Promise<{relinked: number, reattached: number}|null>} null when unsupported/no ArtworkDB
     */
    async function applyPending() {
        if (!isSupported()) return null;

        let reattached = 0;

        // 0) Drain covers queued at Apply time. Uploads are committed by now,
        //    so pid resolution runs against the final binary + SQLite state.
        if (pendingOps.length > 0) {
            const library0 = readLibraryItdb();
            const stillPending = [];
            const prevDb = readArtworkDb();
            const prevIthmb = readIthmbFiles();
            let currentDb = prevDb;
            let currentIthmb = prevIthmb;
            let changed = false;
            for (const op of pendingOps) {
                let resolved = null;
                try {
                    if (op.location) {
                        // Location-keyed op (embedded cover extracted during an
                        // upload): Locations.itdb is regenerated by the
                        // ipod_write_db that just ran — read-only lookup, no
                        // cbk re-sign. No fallback: an unknown location stays
                        // queued instead of risking a wrong pid.
                        const locations = readLocationsItdb();
                        const pid = locations ? await findItemPidByLocation(locations.bytes, op.location) : null;
                        if (pid) resolved = { pid, method: 'location', title: op.title || '' };
                    } else if (library0) {
                        resolved = await resolveDescriptorPid(op.desc, library0);
                    }
                } catch (_) { /* retried on the next Save */ }
                if (!resolved) {
                    stillPending.push(op);
                    log?.(`Cover for "${op.title || 'track'}" not linkable yet — will retry on the next Save.`, 'warning');
                    continue;
                }
                const result = attachCover({
                    artworkDb: currentDb,
                    ithmb: currentIthmb,
                    songId: resolved.pid,
                    frames: op.frames,
                });
                if (result.added) {
                    currentDb = result.artworkDb;
                    currentIthmb = result.ithmb;
                    changed = true;
                    reattached += 1;
                }
                const songId = toUnsigned64(resolved.pid);
                if (!appliedOps.some((o) => o.songId === songId)) {
                    appliedOps.push({ songId, frames: op.frames, title: resolved.title });
                }
                log?.(`Linked queued cover for "${resolved.title}" (image_id ${result.imageId}, pid via ${resolved.method})`, 'success');
            }
            if (changed) {
                writeArtworkFiles(currentDb, currentIthmb, { artworkDb: prevDb, ithmb: prevIthmb });
            }
            pendingOps = stillPending;
        }

        // 1) Re-ensure covers applied in this session (idempotent).
        if (appliedOps.length > 0) {
            const prevDb = readArtworkDb();
            const prevIthmb = readIthmbFiles();
            let currentDb = prevDb;
            let currentIthmb = prevIthmb;
            let dbChanged = false;
            for (const op of appliedOps) {
                const result = attachCover({
                    artworkDb: currentDb,
                    ithmb: currentIthmb,
                    songId: op.songId,
                    frames: op.frames,
                });
                if (result.added) {
                    currentDb = result.artworkDb;
                    currentIthmb = result.ithmb;
                    dbChanged = true;
                    reattached += 1;
                }
            }
            if (dbChanged) writeArtworkFiles(currentDb, currentIthmb, { artworkDb: prevDb, ithmb: prevIthmb });
        }

        // 2) Reconcile ArtworkDB → item links.
        const dbBytes = readArtworkDb();
        if (!dbBytes) return { reattached, relinked: 0 };

        let links;
        try {
            const db = ArtworkDB.parse(dbBytes);
            links = db.mhiiBlocks.map(block => ({
                pid: String(toSigned64(readU64(block, 20))),
                imageId: readI32(block, 16),
            }));
        } catch (e) {
            log?.(`ArtworkDB parse failed, skipping artwork reconcile: ${e?.message || e}`, 'warning');
            return { reattached, relinked: 0 };
        }
        if (links.length === 0) return { reattached, relinked: 0 };

        const library = readLibraryItdb();
        if (!library) return { reattached, relinked: 0 };

        const res = await updateArtworkLinks(library.bytes, links);
        if (res.error) {
            log?.(`Artwork link reconcile failed: ${res.error}`, 'warning');
        } else if (res.changed) {
            writeFile(library.path, res.bytes);
            log?.(`Re-linked ${res.linked} cover(s) in Library.itdb`, 'info');
        }

        return { reattached, relinked: res.linked || 0 };
    }

    // --- mini-thumb index (read-only) -------------------------------------------

    /**
     * Build the track-row cover index for the mini-thumb previews:
     * `title + '\u0000' + total_time_ms` → `{ imageId, frame }` where `frame`
     * is one format-1013 (50×50 RGB565, slot 5000) slice of F1013_1.ithmb.
     *
     * Purely read-only: ArtworkDB + F1013_1.ithmb + Library.itdb are only
     * read; nothing is written and the artwork write path is untouched.
     *
     * @returns {Promise<Map<string, {imageId: number, frame: Uint8Array}>|null>}
     *   null when artwork isn't supported, there are no covers, ArtworkDB is
     *   missing, or it fails to parse (one warning line then).
     */
    async function buildMiniThumbIndex() {
        if (!isSupported()) return null;

        const dbBytes = readArtworkDb();
        if (!dbBytes) return null; // no covers yet — feature silently absent

        let db;
        try {
            db = ArtworkDB.parse(dbBytes);
        } catch (e) {
            log?.(`Mini thumb previews disabled: ArtworkDB parse failed: ${e?.message || e}`, 'warning');
            return null;
        }
        if (db.mhiiBlocks.length === 0) return null;

        const fmt = FORMAT_BY_ID[MINI_THUMB_FORMAT];
        const ithmb = readFile(`${artVfsDir()}/F${MINI_THUMB_FORMAT}_1.ithmb`);
        if (!fmt || !ithmb || ithmb.length < fmt.slot) return null;

        // song_id (uint64 → signed decimal = item.pid) → { imageId, frame offset }
        const offsetField = offsetFieldPositions()[MINI_THUMB_FORMAT];
        const byPid = new Map();
        for (const block of db.mhiiBlocks) {
            const pid = String(toSigned64(readU64(block, 20)));
            if (byPid.has(pid)) continue;
            const offset = readI32(block, offsetField);
            if (!(offset >= 0) || offset + fmt.slot > ithmb.length) continue; // stale/corrupt — skip
            byPid.set(pid, { imageId: readI32(block, 16), offset });
        }
        if (byPid.size === 0) return null;

        // pids → row identity (title + duration) via Library.itdb (read-only)
        const library = readLibraryItdb();
        if (!library) return null;
        const rows = await fetchCoverItems(library.bytes, [...byPid.keys()]);

        const entries = [];
        for (const row of rows) {
            const src = byPid.get(row.pid);
            if (!src || !row.title) continue;
            entries.push({
                title: row.title,
                totalTimeMs: row.totalTimeMs,
                imageId: src.imageId,
                frame: ithmb.subarray(src.offset, src.offset + fmt.slot),
            });
        }
        return buildCoverKeyIndex(entries);
    }

    return {
        isSupported,
        setCoverArt,
        queueEmbeddedCover,
        applyPending,
        encodeCoverFrames,
        resolvePid,
        buildMiniThumbIndex,
        // exposed for tests / debugging
        _readArtworkDb: readArtworkDb,
        _readLibraryItdb: readLibraryItdb,
        _appliedOps: appliedOps,
        _getPendingOps: () => pendingOps,
    };
}
