import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchImageFile } from '../modules/artworkUrl.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const HTML = new TextEncoder().encode('<!DOCTYPE html><html><body>nope</body></html>');

function resp(bytes, contentType, init = {}) {
    const headers = {};
    if (contentType) headers['content-type'] = contentType;
    return new Response(new Blob([bytes]), { status: 200, headers, ...init });
}

test('fetches an image and derives the File name from the URL', async () => {
    const file = await fetchImageFile('https://cdn.example.com/albums/My%20Cover.jpg', {
        fetchImpl: async () => resp(JPEG, 'image/jpeg'),
    });
    assert.equal(file.name, 'My Cover.jpg');
    assert.equal(file.type, 'image/jpeg');
    assert.equal(file.size, JPEG.length);
});

test('defaults a bare name when the URL has no file-looking path', async () => {
    const file = await fetchImageFile('https://cdn.example.com/image?id=42', {
        fetchImpl: async () => resp(PNG, 'image/png'),
    });
    assert.equal(file.name, 'image');
    assert.equal(file.type, 'image/png');
});

test('rejects non-image content types', async () => {
    await assert.rejects(
        fetchImageFile('https://example.com/page', {
            fetchImpl: async () => resp(HTML, 'text/html; charset=utf-8'),
        }),
        /not an image \(the server sent text\/html\)/);
});

test('sniffs magic bytes when the server sends no content type', async () => {
    const file = await fetchImageFile('https://example.com/raw', {
        fetchImpl: async () => resp(PNG, null),
    });
    assert.equal(file.type, 'image/jpeg'); // fallback type kept for the pipeline
    await assert.rejects(
        fetchImageFile('https://example.com/raw2', {
            fetchImpl: async () => resp(HTML, null),
        }),
        /does not return image data/);
});

test('maps CORS/network failures to a message with escape hatches', async () => {
    await assert.rejects(
        fetchImageFile('https://blocked.example.com/cover.jpg', {
            fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
        }),
        /CORS.*Choose file.*paste/s);
});

test('rejects http image URLs on an https page (mixed content)', async () => {
    await assert.rejects(
        fetchImageFile('http://example.com/cover.jpg', {
            fetchImpl: async () => resp(JPEG, 'image/jpeg'),
            pageProtocol: 'https:',
        }),
        /Mixed content/);
});

test('reports HTTP error statuses', async () => {
    await assert.rejects(
        fetchImageFile('https://example.com/missing.jpg', {
            fetchImpl: async () => new Response('gone', { status: 404, statusText: 'Not Found' }),
        }),
        /404 Not Found/);
});

test('rejects invalid URLs', async () => {
    await assert.rejects(fetchImageFile('not a url', { fetchImpl: async () => resp(JPEG, 'image/jpeg') }),
        /not a valid URL/);
});

test('rejects non-http(s) schemes', async () => {
    await assert.rejects(fetchImageFile('ftp://example.com/x.jpg', { fetchImpl: async () => resp(JPEG, 'image/jpeg') }),
        /http\(s\)/);
});

test('rejects empty responses', async () => {
    await assert.rejects(
        fetchImageFile('https://example.com/empty.jpg', {
            fetchImpl: async () => resp(new Uint8Array(0), 'image/jpeg'),
        }),
        /empty response/);
});
