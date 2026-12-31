/** Shared helpers for the artwork tests (sql.js + Library.itdb fixture). */
import { fileURLToPath } from 'node:url';
import initSqlJs from 'sql.js';

let sqlModulePromise = null;

/** Memoized initialized sql.js module (node entry, wasm from node_modules). */
export function sqlModule() {
    if (!sqlModulePromise) {
        sqlModulePromise = initSqlJs({
            locateFile: (f) => fileURLToPath(new URL(`../node_modules/sql.js/dist/${f}`, import.meta.url)),
        });
    }
    return sqlModulePromise;
}

/**
 * Build a minimal but realistic Library.itdb fixture:
 *   item(pid, title, total_time_ms, artwork_status, artwork_cache_id, album_pid)
 *   album(pid, artwork_status, artwork_item_pid)
 *
 * Pids deliberately include values that cannot survive a JS Number round-trip.
 * `extraItems`: [pid, title, total_time_ms?] triples (duration defaults to 100000).
 */
export async function makeLibraryFixture(extraItems = []) {
    const SQL = await sqlModule();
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
    db.run(`INSERT INTO album VALUES (777, 0, NULL), (888, 0, 555);`);
    db.run(`INSERT INTO item (pid, title, total_time_ms, album_pid) VALUES
        ('42', 'Song A', 200000, 777),
        ('-9007199254740993', 'Song B', 300000, 888),
        ('9007199254740993', 'Song C', 400000, 777),
        ('43', 'Song A', 200000, 888);`);
    for (const [pid, title, durationMs = 100000] of extraItems) {
        db.run(`INSERT INTO item (pid, title, total_time_ms, album_pid)
            VALUES ('${pid}', '${title}', ${durationMs}, 777);`);
    }
    const bytes = new Uint8Array(db.export());
    db.close();
    return bytes;
}

/**
 * Build a Locations.itdb fixture: location table (item_pid, location).
 * @param {Array<[string|number, string]>} extraRows additional [item_pid, location]
 *   rows (e.g. a freshly uploaded track's `Fxx/file` entry) — defaults keep
 *   the original single-row fixture byte-compatible for existing tests.
 */
export async function makeLocationsFixture(extraRows = []) {
    const SQL = await sqlModule();
    const db = new SQL.Database();
    db.run('CREATE TABLE location (item_pid INTEGER, location TEXT);');
    db.run(`INSERT INTO location VALUES ('9007199254740993', 'F00/a.mp3');`);
    for (const [pid, location] of extraRows) {
        db.run(`INSERT INTO location VALUES ('${pid}', '${String(location).replace(/'/g, "''")}');`);
    }
    const bytes = new Uint8Array(db.export());
    db.close();
    return bytes;
}

/** Read one item row (pid as exact TEXT) + album 777's artwork_item_pid. */
export async function readItemRow(bytes, pidLiteral) {
    const SQL = await sqlModule();
    const db = new SQL.Database(new Uint8Array(bytes));
    const rows = db.exec(
        `SELECT CAST(pid AS TEXT), artwork_status, CAST(artwork_cache_id AS TEXT) FROM item WHERE pid = ${pidLiteral}`
    );
    const album = db.exec(`SELECT CAST(artwork_item_pid AS TEXT) FROM album WHERE pid = 777`);
    db.close();
    return {
        row: rows?.[0]?.values?.[0] ?? null,
        album777: album?.[0]?.values?.[0]?.[0] ?? null,
    };
}
