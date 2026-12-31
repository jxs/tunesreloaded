/**
 * Fetch a cover image from an http(s) URL and return it as a File, ready for
 * the same pipeline as a locally chosen file (canvas -> RGB565 frames).
 *
 * Browser reality checks handled here:
 *  - CORS: the image host must allow cross-origin reads. Most artwork CDNs do
 *    (Apple/mzstatic, Wikipedia, coverartarchive.org); many personal sites don't.
 *    On failure we suggest the escape hatches (file picker / clipboard paste).
 *  - Mixed content: an http:// URL cannot be fetched from an https:// page.
 *  - Content validation: check the Content-Type, and sniff magic bytes when the
 *    server sends no (or a generic) type, so we never feed HTML to the encoder.
 */

const IMAGE_MAGIC = [
    [0xff, 0xd8, 0xff],             // JPEG
    [0x89, 0x50, 0x4e, 0x47],       // PNG
    [0x47, 0x49, 0x46, 0x38],       // GIF
    [0x42, 0x4d],                   // BMP
];

function looksLikeImage(bytes) {
    // RIFF....WEBP
    if (bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return true;
    }
    return IMAGE_MAGIC.some((m) => m.every((b, i) => bytes[i] === b));
}

/**
 * @param {string} url
 * @param {{fetchImpl?: typeof fetch, pageProtocol?: string}} [opts]
 * @returns {Promise<File>}
 * @throws {Error} with a user-presentable message
 */
export async function fetchImageFile(url, opts = {}) {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const pageProtocol = opts.pageProtocol ?? globalThis.location?.protocol;

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        throw new Error('That is not a valid URL.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http(s) image URLs are supported.');
    }
    if (parsed.protocol === 'http:' && pageProtocol === 'https:') {
        throw new Error(
            'Mixed content: this page is HTTPS but the image URL is HTTP, ' +
            'so the browser blocks the fetch. Use an https:// URL, ' +
            '“Choose file…”, or paste the image instead.');
    }

    let res;
    try {
        res = await fetchImpl(parsed.href, { mode: 'cors' });
    } catch {
        throw new Error(
            'Could not fetch the image — the host likely blocked cross-origin ' +
            '(CORS) reads. Try another source (Apple/iTunes, Wikipedia and ' +
            'coverartarchive.org artwork URLs usually work), “Choose file…”, ' +
            'or paste the image (Ctrl+V).');
    }
    if (!res.ok) {
        throw new Error(`The server responded ${res.status}${res.statusText ? ` ${res.statusText}` : ''}.`);
    }

    const ctype = (res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
    if (ctype && ctype !== 'application/octet-stream' && !ctype.startsWith('image/')) {
        throw new Error(`That URL is not an image (the server sent ${ctype}).`);
    }

    const blob = await res.blob();
    if (!blob.size) {
        throw new Error('The server returned an empty response.');
    }
    if (!ctype || ctype === 'application/octet-stream') {
        const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
        if (!looksLikeImage(head)) {
            throw new Error('That URL does not return image data.');
        }
    }

    let name = 'cover.jpg';
    try {
        const base = decodeURIComponent(parsed.pathname).split('/').filter(Boolean).pop();
        if (base) name = base;
    } catch { /* keep default */ }

    const type = blob.type?.startsWith('image/') ? blob.type : (ctype || 'image/jpeg');
    return new File([blob], name, { type });
}
