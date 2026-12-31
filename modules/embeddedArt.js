/**
 * Embedded cover-art extraction (ID3v2 APIC / FLAC PICTURE / MP4 covr / ASF / …).
 *
 * `music-metadata` (already a dependency) parses every supported container and
 * exposes the embedded pictures as `metadata.common.picture[]` — no extra
 * dependencies needed. This module only picks the right picture; encoding it
 * to the 4 RGB565 thumbnails is artworkService's job.
 *
 * Everything except the lazy `music-metadata` import is pure, so tests can
 * drive the picture-selection seam without real audio files.
 */

/**
 * music-metadata labels the front-cover picture type "Cover (front)" (ID3,
 * FLAC, ASF). MP4 `covr` pictures carry no type at all — those fall back to
 * "first picture" below.
 */
function isFrontCover(picture) {
    const type = String(picture?.type || '').toLowerCase();
    return type.includes('front') && type.includes('cover');
}

function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
}

/**
 * Pick the picture to use as cover art: the front cover when one exists,
 * otherwise the first picture with actual bytes.
 *
 * @param {Array<{data: Uint8Array, format?: string, description?: string, type?: string}>|undefined} pictures
 * @returns {{data: Uint8Array, format: string, description: string, type: string}|null}
 */
export function pickEmbeddedPicture(pictures) {
    if (!Array.isArray(pictures) || pictures.length === 0) return null;
    const source = pictures.find(isFrontCover) || pictures[0];
    if (!source) return null;
    const data = toBytes(source.data);
    if (!data || data.length === 0) return null;
    return {
        data,
        format: String(source.format || ''),
        description: String(source.description || ''),
        type: String(source.type || ''),
    };
}

/**
 * Parse an audio File/Blob and return its embedded front-cover picture.
 *
 * Throws when the file's metadata cannot be parsed — callers must treat that
 * as a non-fatal warning (never abort an upload/save because of it).
 *
 * @param {Blob|File} file audio file as handed to the upload flow
 * @returns {Promise<{data: Uint8Array, format: string, description: string, type: string}|null>}
 *   null when the file has no embedded picture (or none with bytes).
 */
export async function extractEmbeddedPicture(file, options = {}) {
    if (!file) return null;
    const { parseBlob } = await import('music-metadata');
    // duration:false keeps this a cheap tag-only read (same choice
    // readAudioMetadata makes); covers are NOT skipped — that's the point —
    // and post-headers (APEv2/…) stay enabled so their pictures count too.
    const metadata = await parseBlob(file, { duration: false, ...options });
    return pickEmbeddedPicture(metadata?.common?.picture);
}
