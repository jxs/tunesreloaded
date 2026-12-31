/**
 * SQLite linking for cover art: `iTunes Library.itlp/Library.itdb`.
 *
 * Ported from ipodsync's `ItlpLibrary.set_track_artwork` / `set_album_artwork`:
 *   item.artwork_status = 1
 *   item.artwork_cache_id = <mhii.image_id>
 *   album.artwork_status = 0, album.artwork_item_pid = <item.pid> (when empty)
 *
 * `Locations.itdb` is only ever OPENED FOR READ (pid fallback resolution) —
 * it is never written, so no hashAB/cbk re-signing is needed.
 *
 * Precision: `item.pid` is a random signed 64-bit integer, which cannot round-trip
 * through JS numbers (> 2^53). Every pid therefore travels as a DECIMAL STRING
 * and is bound/literal-compared as TEXT — SQLite applies the column's INTEGER
 * affinity and parses the digits exactly. Reads use CAST(pid AS TEXT).
 *
 * sql.js is loaded lazily (dynamic import) and its wasm is served from /public
 * (no CDN). Tests inject their own module via setSqlModule().
 */

let sqlPromise = null;

/** Inject a promise of an initialized sql.js module (used by node tests). */
export function setSqlModule(promise) {
    sqlPromise = promise;
}

async function getSql() {
    if (!sqlPromise) {
        sqlPromise = (async () => {
            const { default: initSqlJs } = await import('sql.js');
            return initSqlJs({
                // The glue requests its own basename (sql-wasm-browser.wasm),
                // but the wasm bytes are identical under both names (md5-checked
                // against node_modules/sql.js/dist), so always serve the single
                // file we ship in /public — otherwise it 404s on Pages.
                locateFile: () => new URL('sql-wasm.wasm', document.baseURI).href,
            });
        })();
    }
    return sqlPromise;
}

const PID_RE = /^-?\d{1,20}$/;

function assertPid(pid) {
    const s = String(pid);
    if (!PID_RE.test(s)) throw new Error(`invalid pid literal: ${s}`);
    return s;
}

function assertImageId(imageId) {
    const n = Number(imageId);
    if (!Number.isInteger(n) || n < 0 || n > 0x7fffffff) {
        throw new Error(`invalid image_id: ${imageId}`);
    }
    return n;
}

/**
 * Link artwork into a Library.itdb.
 *
 * @param {Uint8Array} libraryBytes current Library.itdb bytes
 * @param {Array<{pid: string, imageId: number}>} links decimal-string pids → mhii image_id
 * @returns {Promise<{changed: boolean, bytes: Uint8Array|null, linked: number, error?: string}>}
 *   `bytes` is the updated database (only when something changed — unchanged
 *   databases are never rewritten, so a no-op save leaves the file untouched).
 */
export async function updateArtworkLinks(libraryBytes, links) {
    if (!links || links.length === 0) {
        return { changed: false, bytes: null, linked: 0 };
    }
    const SQL = await getSql();
    const db = new SQL.Database(new Uint8Array(libraryBytes));
    let linked = 0;
    try {
        for (const { pid, imageId } of links) {
            const pidLit = assertPid(pid);
            const img = assertImageId(imageId);
            // Only touch rows that are actually out of sync.
            db.run(
                'UPDATE item SET artwork_status = 1, artwork_cache_id = ? ' +
                'WHERE pid = ? AND (artwork_status <> 1 OR artwork_cache_id <> ?)',
                [img, pidLit, img]
            );
            if (db.getRowsModified() > 0) {
                linked += 1;
                // Album cover (as iTunes does): point the album at this track,
                // but never clobber an album link that is already set.
                db.run(
                    `UPDATE album SET artwork_status = 0, artwork_item_pid = (SELECT pid FROM item WHERE pid = ${pidLit}) ` +
                    `WHERE pid = (SELECT album_pid FROM item WHERE pid = ${pidLit}) ` +
                    'AND (artwork_item_pid IS NULL OR artwork_item_pid = 0)'
                );
            }
        }
        if (linked === 0) {
            return { changed: false, bytes: null, linked: 0 };
        }
        const bytes = db.export();
        return { changed: true, bytes: new Uint8Array(bytes), linked };
    } catch (e) {
        return { changed: false, bytes: null, linked: 0, error: String(e?.message || e) };
    } finally {
        try { db.close(); } catch (_) { /* ignore */ }
    }
}

/**
 * Resolve a track pid by trying candidate decimal strings (e.g. the mhit's
 * 64-bit dbid in signed and unsigned form) against `item.pid`.
 * @returns {Promise<string|null>} the pid exactly as stored (signed decimal) or null
 */
export async function findItemPidByCandidates(libraryBytes, candidates) {
    const pids = (candidates || []).filter(p => PID_RE.test(String(p)));
    if (!pids.length) return null;
    const SQL = await getSql();
    const db = new SQL.Database(new Uint8Array(libraryBytes));
    try {
        for (const pid of pids) {
            const rows = db.exec(`SELECT CAST(pid AS TEXT) FROM item WHERE pid = ${pid}`);
            const val = rows?.[0]?.values?.[0]?.[0];
            if (val !== undefined && val !== null) return String(val);
        }
        return null;
    } catch {
        return null;
    } finally {
        try { db.close(); } catch (_) { /* ignore */ }
    }
}

/**
 * Resolve a track pid by file location (Locations.itdb `location` table,
 * read-only). `location` is the path relative to iPod_Control/Music,
 * e.g. "F03/xyz.mp3".
 * @returns {Promise<string|null>}
 */
export async function findItemPidByLocation(locationsBytes, location) {
    const loc = String(location || '');
    if (!loc) return null;
    const SQL = await getSql();
    const db = new SQL.Database(new Uint8Array(locationsBytes));
    try {
        const safe = loc.replace(/'/g, "''");
        const rows = db.exec(`SELECT CAST(item_pid AS TEXT) FROM location WHERE location = '${safe}'`);
        const val = rows?.[0]?.values?.[0]?.[0];
        return val === undefined || val === null ? null : String(val);
    } catch {
        return null;
    } finally {
        try { db.close(); } catch (_) { /* ignore */ }
    }
}

/**
 * Read-only: fetch `(pid, title, total_time_ms)` for a set of item pids —
 * used to map ArtworkDB song_ids to row identities (mini-thumb previews).
 * Never writes; the input bytes are only opened as a read-only SQLite db.
 *
 * @param {Uint8Array} libraryBytes Library.itdb bytes
 * @param {string[]} pids decimal-string pids (signed form as stored in `item`)
 * @returns {Promise<Array<{pid: string, title: string|null, totalTimeMs: number}>>}
 *   only pids that exist in `item`; [] on any error
 */
export async function fetchCoverItems(libraryBytes, pids) {
    const list = (pids || []).map(p => String(p)).filter(p => PID_RE.test(p));
    if (!list.length) return [];
    const SQL = await getSql();
    const db = new SQL.Database(new Uint8Array(libraryBytes));
    try {
        const out = [];
        const CHUNK = 400; // stay well under SQLite's bound-parameter limits
        for (let i = 0; i < list.length; i += CHUNK) {
            const chunk = list.slice(i, i + CHUNK);
            // pids are validated decimal literals (PID_RE) — safe to inline,
            // matching the literal-comparison style used above.
            const rows = db.exec(
                `SELECT CAST(pid AS TEXT), title, total_time_ms FROM item WHERE pid IN (${chunk.join(',')})`
            );
            for (const row of rows?.[0]?.values ?? []) {
                out.push({
                    pid: String(row[0]),
                    title: row[1] === null || row[1] === undefined ? null : String(row[1]),
                    totalTimeMs: Number(row[2] ?? 0),
                });
            }
        }
        return out;
    } catch {
        return [];
    } finally {
        try { db.close(); } catch (_) { /* ignore */ }
    }
}

/**
 * Last-resort pid resolution: unique (title, duration) match in `item`.
 * Fragile when the library has duplicates — only used when dbid/location
 * resolution failed, and only returns a pid when exactly one row matches.
 * @returns {Promise<string|null>}
 */
export async function findItemPidByTitleDuration(libraryBytes, title, durationMs) {
    const t = String(title ?? '').replace(/'/g, "''");
    const dur = Number(durationMs);
    if (!t || !Number.isFinite(dur)) return null;
    const SQL = await getSql();
    const db = new SQL.Database(new Uint8Array(libraryBytes));
    try {
        const rows = db.exec(
            `SELECT CAST(pid AS TEXT) FROM item WHERE title = '${t}' ` +
            `AND ABS(COALESCE(total_time_ms, 0) - ${Math.round(dur)}) < 1000`
        );
        const vals = rows?.[0]?.values ?? [];
        if (vals.length === 1 && vals[0][0] !== null) return String(vals[0][0]);
        return null;
    } catch {
        return null;
    } finally {
        try { db.close(); } catch (_) { /* ignore */ }
    }
}
