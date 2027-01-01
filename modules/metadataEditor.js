/**
 * Metadata editor — the "Edit Metadata…" context-menu dialog.
 *
 * Writes through the existing WASM primitive `ipod_update_track`
 * (ipod_manager.c:1045). Its C semantics decide how untouched fields are
 * preserved, so the payload builder never has to read values back:
 *
 *   const char *title/artist/album/genre:
 *       NULL            → field left unchanged (`if (title) { … }`)
 *       "" (empty str)  → field cleared (sanitize_utf8_string("") returns "")
 *   int track_nr/year/rating:
 *       < 0             → field left unchanged (`if (track_nr >= 0)`)
 *       >= 0            → field set
 *
 * So "leave unchanged" is expressed as `null` for strings and `-1` for ints.
 *
 * Everything here is in-memory only: the itdb is not written to disk until
 * the user presses the existing "Save Database" button (ipod_write_db →
 * applyPending → sync), which is what the status line reminds them about.
 */

/** Hint shown under the (disabled) Title field in bulk mode. */
export const MULTI_TITLE_HINT = "Title can't be bulk-edited — it applies to a single track only.";

/** Placeholder for an Artist/Album field whose selected tracks disagree. */
export const MULTI_PLACEHOLDER = 'Multiple values — leave blank to keep existing';

/** Trim + coerce to string; null/undefined become ''. */
export function normalizeValue(value) {
    return String(value ?? '').trim();
}

/**
 * Value shared by every selected track for `field`, or null when the
 * tracks disagree (used to decide between a prefill and a placeholder).
 */
export function sharedFieldValue(tracks, field) {
    const values = [...new Set((tracks || []).map((track) => normalizeValue(track?.[field])))];
    return values.length === 1 ? values[0] : null;
}

/**
 * Build the per-track update payloads for one dialog submission.
 *
 * @param {object}   opts
 * @param {number[]} opts.trackIds      selected track indices (data-track-id)
 * @param {object[]} opts.currentTracks current {title, artist, album} per index,
 *                                      aligned with trackIds
 * @param {string}   opts.title         form value (single-select only)
 * @param {string}   opts.artist        form value
 * @param {string}   opts.album         form value
 * @returns {{error: string} | {updates: Array<{index: number, title: string|null,
 *          artist: string|null, album: string|null}>}}
 *
 * Rules:
 *  - single track: Title required (non-empty after trim); every field the
 *    user changed is included; a blank Artist/Album clears that field
 *    (explicit edit — the field was prefilled with the current value).
 *  - bulk: Title is never included (the input is disabled); a blank
 *    Artist/Album means "keep existing" for every track; a typed value is
 *    applied to every selected track, but only where it actually differs.
 *  - a field equal to the current value is passed through as `null`
 *    (unchanged), so nothing gets blanked or rewritten needlessly.
 *  - tracks where every field is unchanged are dropped from `updates`;
 *    an empty `updates` array means "nothing to change".
 */
export function buildTrackUpdates({ trackIds = [], currentTracks = [], title, artist, album } = {}) {
    const ids = [...new Set((trackIds || []).map(Number).filter(Number.isFinite))];
    if (ids.length === 0) return { error: 'No tracks selected.' };

    const multi = ids.length > 1;
    const newTitle = normalizeValue(title);
    const newArtist = normalizeValue(artist);
    const newAlbum = normalizeValue(album);

    if (!multi && !newTitle) {
        return { error: 'Title cannot be empty.' };
    }

    const updates = [];
    ids.forEach((index, i) => {
        const current = currentTracks?.[i] || {};
        const update = { index, title: null, artist: null, album: null };

        if (multi) {
            if (newArtist && newArtist !== normalizeValue(current.artist)) update.artist = newArtist;
            if (newAlbum && newAlbum !== normalizeValue(current.album)) update.album = newAlbum;
        } else {
            if (newTitle !== normalizeValue(current.title)) update.title = newTitle;
            if (newArtist !== normalizeValue(current.artist)) update.artist = newArtist;
            if (newAlbum !== normalizeValue(current.album)) update.album = newAlbum;
        }

        if (update.title !== null || update.artist !== null || update.album !== null) {
            updates.push(update);
        }
    });

    return { updates };
}

function lastWasmError(wasm) {
    try {
        const ptr = wasm.wasmCall('ipod_get_last_error');
        return (ptr && wasm.wasmGetString?.(ptr)) || null;
    } catch (_) {
        return null;
    }
}

/**
 * Call `ipod_update_track` for one payload.
 *
 * Signature (ipod_manager.c:1045):
 *   int ipod_update_track(int track_index, const char *title,
 *                         const char *artist, const char *album,
 *                         const char *genre, int track_nr,
 *                         int year, int rating)
 *
 * Strings are marshalled alloc → stringToUTF8 → call → free; `null` fields
 * are passed straight through as a NULL pointer (leave unchanged).
 * genre/track_nr/year/rating are not editable here → -1/-1/-1 (unchanged).
 *
 * @returns {number|null} 0 on success, -1 on C error, null when the
 *          WASM call itself was unavailable.
 */
export function callIpodUpdateTrack(wasm, { index, title = null, artist = null, album = null } = {}) {
    if (!wasm || typeof wasm.wasmCall !== 'function') return null;

    const allocated = [];
    const toPtr = (value) => {
        if (value === null || value === undefined) return null;
        const ptr = wasm.wasmAllocString?.(value);
        if (!ptr) return null;
        allocated.push(ptr);
        return ptr;
    };

    //        index, title, artist, album, genre, track_nr, year, rating
    const args = [index, toPtr(title), toPtr(artist), toPtr(album), null, -1, -1, -1];
    try {
        return wasm.wasmCall('ipod_update_track', ...args);
    } finally {
        for (const ptr of allocated) wasm.wasmFreeString?.(ptr);
    }
}

/**
 * Apply a list of payloads, collecting per-track results.
 * @returns {{applied: number, errors: string[]}}
 */
export function applyMetadataUpdates(wasm, updates = []) {
    let applied = 0;
    const errors = [];

    for (const update of updates) {
        let result = null;
        try {
            result = callIpodUpdateTrack(wasm, update);
        } catch (e) {
            errors.push(`Track #${update.index}: ${e?.message || e}`);
            continue;
        }

        if (result === 0) {
            applied++;
            continue;
        }
        const detail = result === null
            ? 'WASM not available'
            : (lastWasmError(wasm) || `ipod_update_track returned ${result}`);
        errors.push(`Track #${update.index}: ${detail}`);
    }

    return { applied, errors };
}

/**
 * Dialog wiring. Pure logic lives in the exported helpers above so it can be
 * unit-tested without a DOM; this factory only touches the page.
 */
export function createMetadataEditor({ log, wasm, refreshCurrentView } = {}) {
    let trackIds = [];
    let currentTracks = [];
    let busy = false;
    let readFailed = false;

    const id = (name) => (typeof document !== 'undefined' ? document.getElementById(name) : null);

    // Mirrors setCoverStatus() in contextMenu.js.
    function setStatus(message, isError = false) {
        const el = id('metadataStatus');
        if (!el) return;
        el.textContent = message || '';
        el.style.display = message ? 'block' : 'none';
        el.style.color = isError ? '#e57373' : '';
    }

    // value === null → the selected tracks disagree: blank field + hint placeholder.
    function prefill(input, value, mixedPlaceholder, defaultPlaceholder) {
        if (!input) return;
        input.value = value === null ? '' : value;
        input.placeholder = value === null ? mixedPlaceholder : defaultPlaceholder;
    }

    function open(ids) {
        const modal = id('metadataModal');
        if (!modal) return false;

        const selected = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite))];
        if (selected.length === 0) return false;

        trackIds = selected;
        currentTracks = [];
        readFailed = false;

        const missing = [];
        for (const trackId of selected) {
            let track = null;
            try {
                track = wasm?.wasmGetJson?.('ipod_get_track_json', trackId) || null;
            } catch (_) {
                track = null;
            }
            if (!track) missing.push(trackId);
            currentTracks.push(track);
        }
        readFailed = missing.length > 0;

        const multi = selected.length > 1;
        const titleInput = id('metadataTitle');
        const artistInput = id('metadataArtist');
        const albumInput = id('metadataAlbum');
        const titleHint = id('metadataTitleHint');

        const heading = id('metadataHeading');
        if (heading) heading.textContent = multi ? `Edit Metadata (${selected.length} tracks)` : 'Edit Metadata';

        const info = id('metadataTrackInfo');
        if (info) {
            info.textContent = multi
                ? `Editing ${selected.length} tracks — Artist and Album are applied to every selected track.`
                : 'Editing 1 track.';
        }

        const sharedTitle = sharedFieldValue(currentTracks, 'title');
        if (titleInput) {
            titleInput.disabled = multi;
            if (multi) {
                titleInput.value = '';
                titleInput.placeholder = "Title can't be bulk-edited";
            } else {
                titleInput.value = sharedTitle ?? '';
                titleInput.placeholder = 'Title';
            }
        }
        if (titleHint) {
            titleHint.style.display = multi ? 'block' : 'none';
            titleHint.textContent = multi ? MULTI_TITLE_HINT : '';
        }

        prefill(artistInput, sharedFieldValue(currentTracks, 'artist'), MULTI_PLACEHOLDER, 'Artist');
        prefill(albumInput, sharedFieldValue(currentTracks, 'album'), MULTI_PLACEHOLDER, 'Album');
        if (artistInput) artistInput.disabled = false;
        if (albumInput) albumInput.disabled = false;

        const applyBtn = id('metadataApplyBtn');
        if (applyBtn) applyBtn.disabled = readFailed;

        if (readFailed) {
            setStatus(`Couldn't read current metadata for ${missing.length} track(s) — close and try again.`, true);
            log?.(`Metadata editor: missing track JSON for index ${missing.join(', ')}`, 'error');
        } else {
            setStatus('');
        }

        modal.classList.add('show');
        if (!multi && !readFailed) titleInput?.focus();
        return true;
    }

    function close() {
        id('metadataModal')?.classList.remove('show');
        trackIds = [];
        currentTracks = [];
        readFailed = false;
        busy = false;
        setStatus('');
        const applyBtn = id('metadataApplyBtn');
        if (applyBtn) applyBtn.disabled = false;
    }

    async function apply() {
        if (busy || trackIds.length === 0) return;
        if (readFailed) {
            setStatus("Current values couldn't be read — nothing was changed.", true);
            return;
        }

        const plan = buildTrackUpdates({
            trackIds,
            currentTracks,
            title: id('metadataTitle')?.value,
            artist: id('metadataArtist')?.value,
            album: id('metadataAlbum')?.value,
        });

        if (plan.error) {
            setStatus(plan.error, true);
            return;
        }
        if (!plan.updates.length) {
            // Nothing to do — treat as success and dismiss (the info goes to
            // the log so the flow doesn't dead-end in an open dialog).
            log?.('Metadata edit: nothing to change — the fields already match.', 'info');
            close();
            return;
        }

        busy = true;
        const applyBtn = id('metadataApplyBtn');
        if (applyBtn) applyBtn.disabled = true;

        try {
            const { applied, errors } = applyMetadataUpdates(wasm, plan.updates);

            if (applied === 0) {
                setStatus(errors.join(' ') || 'Update failed — nothing was changed.', true);
                log?.(`Metadata update failed: ${errors.join('; ') || 'unknown error'}`, 'error');
                return;
            }

            // Reflect the new values so a second Apply is a clean no-op.
            for (const update of plan.updates) {
                const at = trackIds.indexOf(update.index);
                if (at < 0) continue;
                const current = { ...(currentTracks[at] || {}) };
                if (update.title !== null) current.title = update.title;
                if (update.artist !== null) current.artist = update.artist;
                if (update.album !== null) current.album = update.album;
                currentTracks[at] = current;
            }

            // Re-render the list so the new values show up right away.
            // A render failure must not mask the (already applied) result.
            try {
                await refreshCurrentView?.();
            } catch (e) {
                log?.(`Track list refresh failed: ${e?.message || e}`, 'warning');
            }

            if (errors.length) {
                // Partial failure: keep the dialog open so the red status is
                // visible and the failed tracks can be retried.
                setStatus(`Updated ${applied} of ${plan.updates.length} track(s), ${errors.length} failed — see the console.`, true);
            } else {
                // Success: dismiss like the cover dialog does — the
                // "press Save Database" reminder is logged below.
                close();
            }
            log?.(`Updated metadata for ${applied} track(s) — press Save Database to write to the iPod`, 'success');
        } catch (e) {
            setStatus(e?.message || String(e), true);
            log?.(`Metadata update failed: ${e?.message || e}`, 'error');
        } finally {
            busy = false;
            if (applyBtn) applyBtn.disabled = false;
        }
    }

    /** Open the existing cover-art picker for the same selection. */
    function openCoverDialog() {
        if (trackIds.length === 0) return;
        const hook = globalThis.__tr_openCoverModal;
        if (typeof hook === 'function') {
            hook([...trackIds]);
        } else {
            setStatus('The cover-art dialog is not available.', true);
            log?.('Metadata editor: __tr_openCoverModal hook is missing', 'error');
        }
    }

    function init() {
        const modal = id('metadataModal');
        if (!modal || modal.dataset.metadataHandler) return;
        modal.dataset.metadataHandler = 'true';

        id('metadataCancelBtn')?.addEventListener('click', close);
        id('metadataApplyBtn')?.addEventListener('click', apply);
        id('metadataCoverBtn')?.addEventListener('click', openCoverDialog);

        // Escape closes this dialog — unless the cover picker is stacked
        // on top of it, in which case that picker owns the Escape key.
        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            if (!modal.classList.contains('show')) return;
            if (id('coverArtModal')?.classList.contains('show')) return;
            close();
        });
    }

    return { init, open, close, apply, openCoverDialog };
}
