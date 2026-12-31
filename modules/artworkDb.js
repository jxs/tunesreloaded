/**
 * Pure artwork writer for the iPod nano 7G (SQLite-library devices).
 *
 * Direct port of ipodsync/src/ipodsync/artwork_writer.py (proven on real
 * nano 7G hardware). The device stores covers in `iPod_Control/Artwork/`:
 *
 *   - `ArtworkDB` — a binary container of atoms (mhfd → 3×mhsd →
 *     mhli/mhla/mhlf). The image list (mhsd index=1) contains one `mhii`
 *     (928 bytes) per track; each `mhii` describes 4 thumbnails (formats
 *     1010/1013/1015/1016) via mhod(type=2)→mhni→mhod(type=3, file name),
 *     plus a service mhod(type=6, mhaf).
 *   - `F<fmt>_1.ithmb` — raw RGB565-LE frames back to back, `slot` bytes
 *     per frame.
 *
 * Link to the SQLite library (iTunes Library.itlp/Library.itdb):
 * `item.artwork_status=1`, `item.artwork_cache_id = mhii.image_id`,
 * `mhii.song_id = unsigned(item.pid)`.
 *
 * Write strategy: **surgical incremental append** — existing mhii records
 * and album/format lists are kept byte-for-byte, new frames are appended to
 * the end of each `.ithmb`, and a new mhii is appended to the image list.
 * `Locations.itdb` is NOT touched, so no cbk re-signing is needed.
 *
 * Everything here is pure (Uint8Array in / Uint8Array out) so it can be
 * unit-tested with node.
 */

import {
    MHII_HEADER, MHOD_CONTAINER, MHOD_MHAF, MHFD_TEMPLATE, MHLI_TEMPLATE,
    MHLA_TEMPLATE, MHLF_TEMPLATE, MHIF_ALL, MHNI, STRMHOD,
} from './artTemplates.js';

export const U64 = 1n << 64n;

// --- nano 7G thumbnail formats (format_id, width, height, slot_bytes) ---------
// slot == width*height*2, except 1016 (57×57=6498, slot 6612 = 57×58: the
// device reads the top 57×57 rows with a 116-byte (58 px) stride — 2 zero
// bytes at the end of every row. Getting the stride wrong shears the image.)
export const FORMATS = [
    { id: 1010, width: 240, height: 240, slot: 115200 }, // Now Playing
    { id: 1013, width: 50, height: 50, slot: 5000 },
    { id: 1015, width: 58, height: 58, slot: 6728 },
    { id: 1016, width: 57, height: 57, slot: 6612 },
];
export const FORMAT_IDS = FORMATS.map(f => f.id);
export const FORMAT_BY_ID = Object.fromEntries(FORMATS.map(f => [f.id, f]));

export const MHFD_HDR = 132;
export const MHSD_HDR = 96;
export const MHL_HDR = 92;
export const MHII_LEN = 928;
export const FIRST_IMAGE_ID = 101;

// --- small binary helpers -----------------------------------------------------
export function readI32(b, o) {
    return new DataView(b.buffer, b.byteOffset + o, 4).getInt32(0, true);
}

export function readU16(b, o) {
    return new DataView(b.buffer, b.byteOffset + o, 2).getUint16(0, true);
}

export function writeI32(b, o, v) {
    new DataView(b.buffer, b.byteOffset + o, 4).setInt32(0, v | 0, true);
}

export function readU64(b, o) {
    return new DataView(b.buffer, b.byteOffset + o, 8).getBigUint64(0, true);
}

export function writeU64(b, o, v) {
    new DataView(b.buffer, b.byteOffset + o, 8).setBigUint64(0, BigInt(v) & (U64 - 1n), true);
}

/** Normalize a pid (signed or unsigned, number or BigInt or decimal string) to unsigned 64-bit BigInt. */
export function toUnsigned64(v) {
    let big = typeof v === 'bigint' ? v : BigInt(String(v).trim());
    big %= U64;
    if (big < 0n) big += U64;
    return big;
}

/** Interpret an unsigned 64-bit value as the signed int64 stored in SQLite `item.pid`. */
export function toSigned64(u) {
    const big = toUnsigned64(u);
    return big >= (1n << 63n) ? big - U64 : big;
}

/** Byte position of each format's ithmb_offset field inside a 928-byte mhii. */
export function offsetFieldPositions() {
    const pos = MHII_HEADER.length;
    const out = {};
    let p = pos;
    for (const fid of FORMAT_IDS) {
        p += MHOD_CONTAINER.length;
        out[fid] = p + 20; // ithmb_offset lives at byte 20 of the mhni
        p += MHNI[fid].length + STRMHOD[fid].length;
    }
    return out;
}

// --- encoding a cover to RGB565-LE ---------------------------------------------
/**
 * Pack a raw RGB888 buffer (width*height*3) into one RGB565-LE frame.
 *
 * Each row is padded to the device's row stride (`slot // height`), matching
 * iTunes: e.g. F1016 is 57×57 pixels but stored with a 116-byte (58 px)
 * stride — 2 zero bytes at the end of every row.
 *
 * @param {Uint8Array} rgb - width*height*3 bytes (R,G,B per pixel)
 * @returns {Uint8Array} exactly `slot` bytes
 */
export function toRgb565(rgb, width, height, slot) {
    const stride = Math.floor(slot / height); // bytes per row the device reads
    const out = new Uint8Array(height * stride); // zero-filled → row padding included
    let base = 0;
    for (let y = 0; y < height; y++) {
        let j = y * stride;
        for (let x = 0; x < width; x++) {
            const v = ((rgb[base] >> 3) << 11) | ((rgb[base + 1] >> 2) << 5) | (rgb[base + 2] >> 3);
            out[j] = v & 0xff;
            out[j + 1] = v >> 8;
            base += 3;
            j += 2;
        }
    }
    if (out.length < slot) {
        // safety (slot == height*stride for all known formats)
        const padded = new Uint8Array(slot);
        padded.set(out);
        return padded;
    }
    return out;
}

/**
 * Pack a raw RGBA8888 buffer (canvas ImageData) into one RGB565-LE frame.
 * Alpha is dropped (treated as opaque), matching the Python reference which
 * converts the image to RGB before packing.
 */
export function rgbaToRgb565(rgba, width, height, slot) {
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, j = 0; i < width * height; i++, j += 3) {
        const s = i * 4;
        rgb[j] = rgba[s];
        rgb[j + 1] = rgba[s + 1];
        rgb[j + 2] = rgba[s + 2];
    }
    return toRgb565(rgb, width, height, slot);
}

/**
 * Encode one already-decoded RGBA image into all 4 thumbnail frames.
 * @param {Uint8Array} rgba - full-size RGBA pixels (any dimensions)
 * @param {number} srcWidth
 * @param {number} srcHeight
 * @returns {Object< number, Uint8Array >} format_id → frame bytes (slot-sized)
 *
 * NOTE: resizing here uses nearest-neighbour sampling (pure JS so it works in
 * node tests); the browser path in artworkService.js uses Canvas scaling
 * (closer to the Python LANCZOS reference) and calls rgbaToRgb565 directly.
 */
export function encodeCoverFramesNN(rgba, srcWidth, srcHeight) {
    const frames = {};
    for (const { id, width, height, slot } of FORMATS) {
        const out = new Uint8Array(width * height * 4);
        for (let y = 0; y < height; y++) {
            const sy = Math.min(srcHeight - 1, Math.floor((y + 0.5) * srcHeight / height));
            for (let x = 0; x < width; x++) {
                const sx = Math.min(srcWidth - 1, Math.floor((x + 0.5) * srcWidth / width));
                const s = (sy * srcWidth + sx) * 4;
                const d = (y * width + x) * 4;
                out[d] = rgba[s];
                out[d + 1] = rgba[s + 1];
                out[d + 2] = rgba[s + 2];
                out[d + 3] = 255;
            }
        }
        frames[id] = rgbaToRgb565(out, width, height, slot);
    }
    return frames;
}

// --- ArtworkDB model (surgical parse/build) -----------------------------------
export class ArtworkDB {
    /**
     * @param {Uint8Array[]} mhiiBlocks raw mhii records (verbatim)
     * @param {Set<bigint>} songIds already-covered songs (unsigned)
     * @param {number} nextId next image_id to hand out
     * @param {Uint8Array} mhsdAlbum whole mhsd(index=2) verbatim (or synthesized)
     * @param {Uint8Array} mhsdFile whole mhsd(index=3) verbatim (or synthesized)
     */
    constructor(mhiiBlocks = [], songIds = new Set(), nextId = FIRST_IMAGE_ID, mhsdAlbum = null, mhsdFile = null) {
        this.mhiiBlocks = mhiiBlocks;
        this.songIds = songIds;
        this.nextId = nextId;
        this.mhsdAlbum = mhsdAlbum;
        this.mhsdFile = mhsdFile;
    }

    /** Build a virgin database (no ArtworkDB on the volume yet). */
    static empty() {
        const mhsdAlbum = concatBytes(
            _mhsd(2, MHSD_HDR + MHLA_TEMPLATE.length), MHLA_TEMPLATE);
        const mhlf = concatBytes(MHLF_TEMPLATE, MHIF_ALL);
        const mhsdFile = concatBytes(_mhsd(3, MHSD_HDR + mhlf.length), mhlf);
        return new ArtworkDB([], new Set(), FIRST_IMAGE_ID, mhsdAlbum, mhsdFile);
    }

    /**
     * Parse an existing ArtworkDB. Existing mhii records are kept as raw bytes.
     * @param {Uint8Array} data
     */
    static parse(data) {
        if (data.length < 4 || String.fromCharCode(data[0], data[1], data[2], data[3]) !== 'mhfd') {
            throw new Error('not an ArtworkDB (no mhfd header)');
        }
        const nextId = readI32(data, 28);
        const nMhsd = readI32(data, 20);
        let o = MHFD_HDR;
        const mhiiBlocks = [];
        const songIds = new Set();
        let mhsdAlbum = null;
        let mhsdFile = null;
        for (let i = 0; i < nMhsd && o + MHSD_HDR <= data.length; i++) {
            const total = readI32(data, o + 8);
            const index = readI16(data, o + 12);
            const block = data.subarray(o, o + total);
            if (index === 1) { // image list: mhsd → mhli → mhii*
                const mhliOff = MHSD_HDR;
                const num = readI32(block, mhliOff + 8);
                let q = mhliOff + MHL_HDR;
                for (let k = 0; k < num && q + 16 <= block.length; k++) {
                    const mTot = readI32(block, q + 8);
                    if (mTot <= 0 || q + mTot > block.length) break;
                    const mhii = block.slice(q, q + mTot);
                    mhiiBlocks.push(mhii);
                    songIds.add(readU64(mhii, 20));
                    q += mTot;
                }
            } else if (index === 2) {
                mhsdAlbum = block.slice();
            } else if (index === 3) {
                mhsdFile = block.slice();
            }
            o += total;
        }
        if (!mhsdAlbum) {
            mhsdAlbum = concatBytes(_mhsd(2, MHSD_HDR + MHLA_TEMPLATE.length), MHLA_TEMPLATE);
        }
        if (!mhsdFile) {
            const mhlf = concatBytes(MHLF_TEMPLATE, MHIF_ALL);
            mhsdFile = concatBytes(_mhsd(3, MHSD_HDR + mhlf.length), mhlf);
        }
        return new ArtworkDB(mhiiBlocks, songIds, nextId, mhsdAlbum, mhsdFile);
    }

    /** @param {bigint|string|number} songId (signed or unsigned) */
    has(songId) {
        return this.songIds.has(toUnsigned64(songId));
    }

    /** image_id of the mhii for a song, or null. */
    imageIdFor(songId) {
        const want = toUnsigned64(songId);
        for (const block of this.mhiiBlocks) {
            if (readU64(block, 20) === want) return readI32(block, 16);
        }
        return null;
    }

    /**
     * Add an mhii for a track.
     * @param {bigint|string|number} songId unsigned pid (any form normalized)
     * @param {Object<number, number>} offsets format_id → ithmb_offset
     * @returns {number} image_id
     */
    addRecord(songId, offsets) {
        const sid = toUnsigned64(songId);
        const imageId = this.nextId;
        this.mhiiBlocks.push(_buildMhii(imageId, sid, offsets));
        this.songIds.add(sid);
        this.nextId += 1;
        return imageId;
    }

    /** Serialize back to ArtworkDB bytes. */
    serialize() {
        const mhiiAll = concatBytes(...this.mhiiBlocks);
        const n = this.mhiiBlocks.length;
        const mhli = MHLI_TEMPLATE.slice();
        writeI32(mhli, 8, n);
        const mhsdImg = concatBytes(_mhsd(1, MHSD_HDR + MHL_HDR + mhiiAll.length), mhli, mhiiAll);

        const total = MHFD_HDR + mhsdImg.length + this.mhsdAlbum.length + this.mhsdFile.length;
        const mhfd = MHFD_TEMPLATE.slice();
        writeI32(mhfd, 8, total);
        writeI32(mhfd, 20, 3); // num_children
        writeI32(mhfd, 28, this.nextId);
        return concatBytes(mhfd, mhsdImg, this.mhsdAlbum, this.mhsdFile);
    }
}

function readI16(b, o) {
    return new DataView(b.buffer, b.byteOffset + o, 2).getInt16(0, true);
}

export function concatBytes(...parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const out = new Uint8Array(len);
    let o = 0;
    for (const p of parts) {
        out.set(p, o);
        o += p.length;
    }
    return out;
}

function _mhsd(index, total) {
    const b = new Uint8Array(MHSD_HDR);
    b[0] = 0x6d; b[1] = 0x68; b[2] = 0x73; b[3] = 0x64; // "mhsd"
    writeI32(b, 4, MHSD_HDR);
    writeI32(b, 8, total);
    new DataView(b.buffer, b.byteOffset + 12, 2).setInt16(0, index, true);
    return b;
}

function _buildMhii(imageId, songId, offsets) {
    const hdr = MHII_HEADER.slice();
    writeI32(hdr, 16, imageId);
    writeU64(hdr, 20, songId);
    const parts = [hdr];
    for (const fid of FORMAT_IDS) {
        parts.push(MHOD_CONTAINER);
        const mhni = MHNI[fid].slice();
        writeI32(mhni, 20, offsets[fid]);
        parts.push(mhni);
        parts.push(STRMHOD[fid]);
    }
    parts.push(MHOD_MHAF);
    const out = concatBytes(...parts);
    if (out.length !== MHII_LEN) {
        throw new Error(`mhii len ${out.length} != ${MHII_LEN}`);
    }
    return out;
}

// --- incremental attach (the high-level pure operation) ------------------------
/**
 * Append one cover to an ArtworkDB + its .ithmb files, surgically.
 *
 * @param {Object} state
 * @param {Uint8Array|null} state.artworkDb existing ArtworkDB bytes (null → virgin)
 * @param {Object<number, Uint8Array|null>} state.ithmb existing F<fmt>_1.ithmb bytes (null/absent → missing)
 * @param {bigint|string|number} state.songId track pid (unsigned or signed)
 * @param {Object<number, Uint8Array>} frames format_id → slot-sized RGB565 frame
 * @returns {{ artworkDb: Uint8Array, ithmb: Object<number, Uint8Array>, imageId: number, added: boolean }}
 *   `added=false` when the song already has a cover (ithmb/artworkDb unchanged,
 *   `imageId` is the existing record's id) — mirrors ipodsync's attach_cover
 *   returning None for duplicates.
 */
export function attachCover({ artworkDb, ithmb, songId, frames }) {
    const db = artworkDb ? ArtworkDB.parse(artworkDb) : ArtworkDB.empty();
    if (db.has(songId)) {
        const existing = ithmb ? { ...ithmb } : {};
        return { artworkDb, ithmb: existing, imageId: db.imageIdFor(songId), added: false };
    }

    const offsets = {};
    const newIthmb = {};
    for (const { id, slot } of FORMATS) {
        const prev = ithmb?.[id] ?? null;
        offsets[id] = prev ? prev.length : 0;
        const frame = frames[id];
        if (!frame || frame.length !== slot) {
            throw new Error(`frame for format ${id} must be ${slot} bytes, got ${frame ? frame.length : 'missing'}`);
        }
        newIthmb[id] = prev ? concatBytes(prev, frame) : frame.slice();
    }

    const imageId = db.addRecord(songId, offsets);
    return { artworkDb: db.serialize(), ithmb: newIthmb, imageId, added: true };
}
