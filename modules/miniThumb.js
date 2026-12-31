/**
 * Mini cover thumbnails — a tiny (~5×5 px) inline preview of a track's cover
 * art, shown in the track-list title cell when the track has one.
 *
 * Data source (read-only): the WASM VFS copy of `iPod_Control/Artwork/`
 *   - `ArtworkDB`  — one mhii per covered track: image_id @16, song_id @20
 *                    (uint64 → signed decimal = SQLite `item.pid`), and one
 *                    mhni `ithmb_offset` per thumbnail format.
 *   - `F1013_1.ithmb` — raw RGB565-LE frames, 50×50 px, `slot` 5000 bytes
 *                    (the smallest complete frame format).
 *
 * Identity: a row's binary `dbid` does NOT reliably equal `item.pid`, so the
 * cover is mapped to a row WITHOUT dbid: ArtworkDB song_ids → `item.pid` in
 * Library.itdb (read-only sql.js query) → `title + '\u0000' + total_time_ms`
 * key. The track list looks rows up by their own title + duration.
 * (Both sides are milliseconds — the binary `tracklen` and `total_time_ms`
 * are the same unit, as already assumed by findItemPidByTitleDuration.)
 *
 * The decode path is pure (bytes in → RGBA bytes out) and node-testable;
 * only the canvas scaling + data-URL step is browser-only.
 */

import { FORMATS, FORMAT_BY_ID } from './artworkDb.js';

/** Inline thumbnail edge length in pixels — trivially adjustable. */
export const MINI_THUMB_PX = 5; // legacy test scale; the DISPLAY size is CSS-driven (see .mini-thumb)

/** Thumbnail format used for the mini thumb: 50×50, slot 5000 (smallest frame). */
export const MINI_THUMB_FORMAT = 1013;

const MINI_FMT = FORMAT_BY_ID[MINI_THUMB_FORMAT] || FORMATS.find(f => f.id === MINI_THUMB_FORMAT);

/**
 * Bitmap edge length: the frame's NATIVE size (50×50) — rendered 1:1 with no
 * resampling, then scaled by CSS to fill the track row (.mini-thumb in
 * index.html, which pins the display size so row height never changes).
 */
export const MINI_THUMB_BITMAP_PX = MINI_FMT.width;

// --- pure: key building -------------------------------------------------------

/**
 * Row ↔ cover key: `title + '\u0000' + duration_ms`.
 * @param {string} title
 * @param {number|string|null} durationMs binary `tracklen` / `total_time_ms`
 * @returns {string|null} null when the row can't form a key (no title/duration)
 */
export function coverKey(title, durationMs) {
    if (typeof title !== 'string' || title === '') return null;
    if (durationMs === null || durationMs === undefined || durationMs === '') return null;
    const ms = Math.round(Number(durationMs));
    if (!Number.isFinite(ms)) return null;
    return `${title}\u0000${ms}`;
}

/**
 * Build the cover index from rows that have both a library entry and a frame.
 *
 * @param {Array<{title: string, totalTimeMs: number, imageId: number, frame: Uint8Array}>} entries
 * @returns {Map<string, {imageId: number, frame: Uint8Array}>} coverKey → entry
 *   (duplicate keys keep the first entry — harmless: same cover shown)
 */
export function buildCoverKeyIndex(entries) {
    const index = new Map();
    for (const e of entries || []) {
        const key = coverKey(e.title, e.totalTimeMs);
        if (!key || index.has(key)) continue;
        index.set(key, { imageId: e.imageId, frame: e.frame });
    }
    return index;
}

// --- pure: RGB565-LE decode ---------------------------------------------------

/**
 * Decode one raw RGB565-LE frame to RGBA8888.
 *
 * Honors the row stride: the device stores `slot // height` bytes per row,
 * which may exceed `width * 2` (e.g. format 1016 pads rows to 58 px) — only
 * the first `width * 2` bytes of each row are pixels.
 *
 * Channel expansion matches the spec / common practice:
 *   r = (v>>11)&0x1f → (<<3 | >>2),  g = (v>>5)&0x3f → (<<2 | >>4),
 *   b = v&0x1f       → (<<3 | >>2),  alpha = 255.
 *
 * @param {Uint8Array} frame at least `height * (slot // height)` bytes
 * @param {number} width
 * @param {number} height
 * @param {number} slot frame size in bytes (stride = slot // height)
 * @returns {Uint8Array} width*height*4 RGBA bytes
 */
export function decodeRgb565Frame(frame, width, height, slot) {
    const stride = Math.floor(slot / height);
    if (!(frame instanceof Uint8Array)) frame = new Uint8Array(frame);
    if (stride < width * 2 || frame.length < height * stride) {
        throw new RangeError(
            `rgb565 frame too small: got ${frame.length} bytes, need ${height * stride} (stride ${stride})`
        );
    }
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
        const row = y * stride;
        for (let x = 0; x < width; x++) {
            const v = frame[row + x * 2] | (frame[row + x * 2 + 1] << 8);
            const r5 = (v >> 11) & 0x1f;
            const g6 = (v >> 5) & 0x3f;
            const b5 = v & 0x1f;
            const o = (y * width + x) * 4;
            out[o] = (r5 << 3) | (r5 >> 2);
            out[o + 1] = (g6 << 2) | (g6 >> 4);
            out[o + 2] = (b5 << 3) | (b5 >> 2);
            out[o + 3] = 255;
        }
    }
    return out;
}

/**
 * Nearest-neighbour RGBA resize (pure fallback / node tests; the browser
 * wrapper scales via Canvas with `imageSmoothingEnabled = false`).
 * @returns {Uint8Array} dstW*dstH*4 bytes
 */
export function scaleRgbaNN(rgba, srcW, srcH, dstW, dstH) {
    const out = new Uint8Array(dstW * dstH * 4);
    for (let y = 0; y < dstH; y++) {
        const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * srcH / dstH));
        for (let x = 0; x < dstW; x++) {
            const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * srcW / dstW));
            const s = (sy * srcW + sx) * 4;
            const d = (y * dstW + x) * 4;
            out[d] = rgba[s];
            out[d + 1] = rgba[s + 1];
            out[d + 2] = rgba[s + 2];
            out[d + 3] = rgba[s + 3];
        }
    }
    return out;
}

// --- browser-only: frame → PNG data URL ---------------------------------------

function makeCanvas(width, height) {
    // document canvas first: it has the synchronous toDataURL() we need for
    // string-based row rendering (OffscreenCanvas can only convert async).
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
}

/**
 * Decode one ithmb frame and scale it down to a `size`×`size` PNG data URL.
 * @returns {string|null} null when canvas APIs are unavailable
 */
export function renderFramePng(frame, size = null, fmt = MINI_FMT) {
    const out = size ?? fmt.width; // default: native frame size (no resampling)
    const { width, height, slot } = fmt;
    const rgba = decodeRgb565Frame(frame, width, height, slot);
    const src = makeCanvas(width, height);
    const dst = makeCanvas(out, out);
    if (!src || !dst) return null;
    const sctx = src.getContext('2d');
    const dctx = dst.getContext('2d');
    if (!sctx || !dctx) return null;
    const img = sctx.createImageData(width, height);
    img.data.set(rgba);
    sctx.putImageData(img, 0, 0);
    dctx.imageSmoothingEnabled = false; // crisp pixel-art downscale
    dctx.drawImage(src, 0, 0, width, height, 0, 0, out, out);
    return dst.toDataURL('image/png');
}

/**
 * Data-URL renderer with a per-image_id cache, so rows re-render cheaply.
 * @param {{size?: number}} [options]
 */
export function createMiniThumbRenderer({ size = null } = {}) {
    const cache = new Map(); // image_id → data URL (or null if canvas unavailable)

    function urlFor(imageId, frame) {
        if (cache.has(imageId)) return cache.get(imageId);
        let url = null;
        try {
            url = renderFramePng(frame, size);
        } catch (_) {
            url = null;
        }
        cache.set(imageId, url);
        return url;
    }

    return {
        urlFor,
        clear: () => cache.clear(),
        get size() { return size; },
        get cachedCount() { return cache.size; },
    };
}

// --- controller (index + lookup, wired up by main.js) --------------------------

/**
 * Holds the per-connect cover index and resolves track rows to thumb URLs.
 *
 * @param {{artworkService: object, log?: Function}} deps
 *   artworkService must expose `buildMiniThumbIndex()` (read-only) and
 *   `isSupported()`.
 */
export function createMiniThumbController({ artworkService, log } = {}) {
    let index = null;
    const renderer = createMiniThumbRenderer();

    /** Rebuild the index from the VFS (once per connect / after a save). */
    async function rebuild() {
        index = null;
        renderer.clear(); // image_ids are only unique per device
        try {
            const built = await artworkService?.buildMiniThumbIndex?.();
            index = built && built.size > 0 ? built : null;
        } catch (e) {
            log?.(`Mini thumb previews disabled: ${e?.message || e}`, 'warning');
            index = null;
        }
        return index;
    }

    /** Drop the index (disconnect). */
    function clear() {
        index = null;
        renderer.clear();
    }

    /** @returns {string|null} PNG data URL for the row's cover, or null */
    function urlForTrack(track) {
        if (!index || !track?.title) return null;
        if (typeof artworkService?.isSupported === 'function' && !artworkService.isSupported()) return null;
        const key = coverKey(track.title, track.tracklen);
        const entry = key ? index.get(key) : null;
        if (!entry) return null;
        return renderer.urlFor(entry.imageId, entry.frame);
    }

    return {
        rebuild,
        clear,
        urlForTrack,
        get index() { return index; },
        get renderer() { return renderer; },
    };
}
