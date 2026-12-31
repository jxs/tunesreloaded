import { fetchImageFile } from './artworkUrl.js';

export function createContextMenu({
    log,
    getAllPlaylists,
    getCurrentPlaylistIndex,
    getSelectedTrackIds,
    ensureTrackSelected,
    isArtworkSupported,
    actions
}) {
    const state = { type: null, playlistIndex: null, trackIds: [] };

    // Cover-art picker state ("Set Cover Art…")
    const cover = { trackIds: [], file: null, previewUrl: null, busy: false };

    function showContextMenu(x, y) {
        const menu = document.getElementById('contextMenu');
        if (!menu) return;
        menu.style.left = `${x}px`;
        menu.style.top = `${y}px`;
        menu.classList.add('show');
    }

    function hideContextMenu() {
        const menu = document.getElementById('contextMenu');
        if (menu) menu.classList.remove('show');
        state.type = null;
        state.playlistIndex = null;
        state.trackIds = [];
        const submenu = document.getElementById('playlistSubmenu');
        if (submenu) submenu.innerHTML = '';
    }

    function buildPlaylistSubmenu(trackIds) {
        const submenu = document.getElementById('playlistSubmenu');
        if (!submenu) return;
        submenu.innerHTML = '';

        const playlists = getAllPlaylists?.() || [];
        const currentIdx = getCurrentPlaylistIndex?.() ?? -1;

        const available = playlists
            .map((pl, idx) => ({ pl, idx }))
            .filter(({ pl, idx }) => !pl.is_master && !(currentIdx >= 0 && idx === currentIdx));

        if (available.length === 0) {
            const div = document.createElement('div');
            div.className = 'context-submenu-item';
            div.style.opacity = '0.5';
            div.textContent = 'No other playlists';
            submenu.appendChild(div);
            return;
        }

        for (const { pl, idx } of available) {
            const item = document.createElement('div');
            item.className = 'context-submenu-item';
            item.textContent = pl.name || 'Untitled';
            item.onclick = async () => {
                if (typeof actions?.addTracksToPlaylist === 'function') {
                    await actions.addTracksToPlaylist(trackIds, idx);
                } else {
                    for (const tid of trackIds) {
                        await actions?.addTrackToPlaylist?.(tid, idx);
                    }
                }
                hideContextMenu();
            };
            submenu.appendChild(item);
        }
    }

    function initContextMenu() {
        const menu = document.getElementById('contextMenu');
        if (!menu) {
            log?.('Context menu element not found', 'error');
            return;
        }

        const deletePlaylistBtn = document.getElementById('contextDeletePlaylist');
        const deleteTrackBtn = document.getElementById('contextDeleteTrack');
        const addToPlaylistBtn = document.getElementById('contextAddToPlaylist');
        const removeFromPlaylistBtn = document.getElementById('contextRemoveFromPlaylist');

        if (!deletePlaylistBtn || !deleteTrackBtn || !addToPlaylistBtn || !removeFromPlaylistBtn) {
            log?.('Context menu buttons not found', 'error');
            return;
        }

        deletePlaylistBtn.addEventListener('click', async () => {
            if (state.type === 'playlist' && state.playlistIndex != null) {
                await actions?.deletePlaylist?.(state.playlistIndex);
                hideContextMenu();
            }
        });

        deleteTrackBtn.addEventListener('click', async () => {
            if (state.type === 'track' && state.trackIds?.length) {
                if (typeof actions?.deleteTracks === 'function') {
                    await actions.deleteTracks(state.trackIds);
                } else {
                    // fallback
                    for (const tid of state.trackIds) {
                        await actions?.deleteTrack?.(tid);
                    }
                }
                hideContextMenu();
            }
        });

        removeFromPlaylistBtn.addEventListener('click', async () => {
            if (state.type === 'track' && state.trackIds?.length) {
                if (typeof actions?.removeTracksFromPlaylist === 'function') {
                    await actions.removeTracksFromPlaylist(state.trackIds);
                } else {
                    // fallback: remove first only
                    await actions?.removeTrackFromPlaylist?.(state.trackIds[0]);
                }
                hideContextMenu();
            }
        });

        // --- Edit metadata ("Edit Metadata…") ---------------------------------
        const editMetadataBtn = document.getElementById('contextEditMetadata');
        editMetadataBtn?.addEventListener('click', () => {
            if (state.type === 'track' && state.trackIds?.length) {
                actions?.openMetadataEditor?.(state.trackIds);
                hideContextMenu();
            }
        });

        // --- Cover art ("Set Cover Art…") -------------------------------------
        const setCoverBtn = document.getElementById('contextSetCoverArt');
        const coverFileInput = document.getElementById('coverFileInput');
        const coverModal = document.getElementById('coverArtModal');
        const coverPreview = document.getElementById('coverArtPreview');
        const coverTrackInfo = document.getElementById('coverArtTrackInfo');
        const coverApplyBtn = document.getElementById('coverArtApplyBtn');
        const coverCancelBtn = document.getElementById('coverArtCancelBtn');
        const coverUrlInput = document.getElementById('coverUrlInput');
        const coverUrlLoadBtn = document.getElementById('coverUrlLoadBtn');
        const coverPickFileBtn = document.getElementById('coverPickFileBtn');
        const coverArtStatus = document.getElementById('coverArtStatus');

        function setCoverStatus(message, isError = false) {
            if (!coverArtStatus) return;
            coverArtStatus.textContent = message || '';
            coverArtStatus.style.display = message ? 'block' : 'none';
            coverArtStatus.style.color = isError ? '#e57373' : '';
        }

        function closeCoverModal() {
            if (cover.previewUrl) {
                URL.revokeObjectURL(cover.previewUrl);
                cover.previewUrl = null;
            }
            cover.file = null;
            cover.trackIds = [];
            if (coverApplyBtn) coverApplyBtn.disabled = false;
            coverModal?.classList.remove('show');
            if (coverFileInput) coverFileInput.value = '';
            if (coverUrlInput) coverUrlInput.value = '';
            setCoverStatus('');
            if (coverPreview) coverPreview.innerHTML = '<span class="artwork-placeholder">No image<br>selected</span>';
        }

        function openCoverModal(trackIds) {
            // Explicit selection (e.g. the metadata editor's "Cover Art…"
            // button) wins; otherwise fall back to the context-menu state.
            const ids = Array.isArray(trackIds) && trackIds.length
                ? trackIds
                : (state.type === 'track' ? state.trackIds : []);
            if (!ids?.length) return;
            cover.trackIds = [...ids];
            hideContextMenu();
            cover.file = null;
            if (cover.previewUrl) {
                URL.revokeObjectURL(cover.previewUrl);
                cover.previewUrl = null;
            }
            if (coverPreview) coverPreview.innerHTML = '<span class="artwork-placeholder">No image<br>selected</span>';
            const n = cover.trackIds.length;
            if (coverTrackInfo) {
                coverTrackInfo.textContent = `Select an image… (${n} track${n !== 1 ? 's' : ''} selected)`;
            }
            if (coverUrlInput) coverUrlInput.value = '';
            setCoverStatus('');
            coverModal?.classList.add('show');
        }

        // Global hook (same convention as __tr_contextMenuClickHandler) so the
        // metadata editor can open this picker for an explicit selection.
        globalThis.__tr_openCoverModal = (trackIds) => openCoverModal(trackIds);

        // Shared entry point for all three image sources: file picker, URL, paste.
        function loadImageSource(file) {
            if (!file || cover.trackIds.length === 0) return;
            cover.file = file;
            if (cover.previewUrl) URL.revokeObjectURL(cover.previewUrl);
            cover.previewUrl = URL.createObjectURL(file);
            const n = cover.trackIds.length;
            if (coverTrackInfo) {
                coverTrackInfo.textContent = `${file.name} → ${n} track${n !== 1 ? 's' : ''}`;
            }
            if (coverPreview) coverPreview.innerHTML = '';
            const img = document.createElement('img');
            img.src = cover.previewUrl;
            img.alt = 'Cover preview';
            coverPreview?.appendChild(img);
            setCoverStatus('');
        }

        async function loadCoverFromUrl() {
            const url = (coverUrlInput?.value || '').trim();
            if (!url || cover.busy) return;
            setCoverStatus('Loading image…');
            try {
                const file = await fetchImageFile(url);
                loadImageSource(file);
            } catch (e) {
                setCoverStatus(e?.message || String(e), true);
                log?.(`Cover URL load failed: ${e?.message || e}`, 'error');
            }
        }

        if (setCoverBtn && coverFileInput && coverModal) {
            setCoverBtn.addEventListener('click', openCoverModal);

            coverFileInput.addEventListener('change', () => {
                loadImageSource(coverFileInput.files?.[0]);
            });

            // Source row inside the modal: file button + URL box.
            coverPickFileBtn?.addEventListener('click', () => {
                if (cover.busy) return;
                coverFileInput.value = '';
                coverFileInput.click();
            });
            coverUrlLoadBtn?.addEventListener('click', loadCoverFromUrl);

            // Clipboard paste while the modal is open: an image loads
            // directly; a URL only FILLS the box — loading happens
            // exclusively via the Load button.
            document.addEventListener('paste', (e) => {
                if (!coverModal.classList.contains('show') || cover.busy) return;
                const items = e.clipboardData?.items || [];
                for (const item of items) {
                    if (item.type?.startsWith('image/')) {
                        const file = item.getAsFile();
                        if (file) {
                            e.preventDefault();
                            loadImageSource(file);
                            return;
                        }
                    }
                }
                const text = (e.clipboardData?.getData('text/plain') || '').trim();
                if (text && /^https?:\/\//i.test(text)) {
                    e.preventDefault();
                    if (coverUrlInput) coverUrlInput.value = text;
                    setCoverStatus('URL pasted — press Load to fetch it.');
                }
            });

            // Click the preview to pick a different image.
            coverPreview?.addEventListener('click', () => {
                if (cover.busy) return;
                coverFileInput.value = '';
                coverFileInput.click();
            });

            coverCancelBtn?.addEventListener('click', closeCoverModal);
            coverApplyBtn?.addEventListener('click', async () => {
                if (cover.busy || !cover.file) return;
                cover.busy = true;
                if (coverApplyBtn) coverApplyBtn.disabled = true;
                try {
                    const res = await actions?.setCoverArt?.(cover.trackIds, cover.file);
                    const progress = (res?.applied?.length || 0) +
                        (res?.skipped?.length || 0) + (res?.queued || 0);
                    if (!res || progress === 0) {
                        // Nothing happened — surface it HERE instead of
                        // silently closing (the old behaviour hid failures).
                        const msg = res?.errors?.length
                            ? res.errors.join(' ')
                            : 'Nothing was applied — no matching tracks found.';
                        setCoverStatus(msg, true);
                        log?.(`Set cover art: ${msg}`, 'error');
                        return;
                    }
                    closeCoverModal();
                } catch (e) {
                    setCoverStatus(e?.message || String(e), true);
                    log?.(`Set cover art failed: ${e?.message || e}`, 'error');
                } finally {
                    cover.busy = false;
                    if (coverApplyBtn) coverApplyBtn.disabled = false;
                }
            });

            // Escape closes the picker (unless an apply is in flight).
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && coverModal.classList.contains('show') && !cover.busy) {
                    closeCoverModal();
                }
            });
        }

        // Close on outside click (install once)
        if (!globalThis.__tr_contextMenuClickHandler) {
            globalThis.__tr_contextMenuClickHandler = (e) => {
                if (!menu.contains(e.target)) hideContextMenu();
            };
            document.addEventListener('click', globalThis.__tr_contextMenuClickHandler);
        }

        // Close on escape (install once)
        if (!globalThis.__tr_contextMenuKeyHandler) {
            globalThis.__tr_contextMenuKeyHandler = (e) => {
                if (e.key === 'Escape' && menu.classList.contains('show')) hideContextMenu();
            };
            document.addEventListener('keydown', globalThis.__tr_contextMenuKeyHandler);
        }
    }

    function attachPlaylistContextMenus() {
        const playlistList = document.getElementById('playlistList');
        if (!playlistList) return;

        if (playlistList.dataset.contextMenuHandler) return;

        playlistList.addEventListener('contextmenu', (e) => {
            const item = e.target.closest('.playlist-item[data-playlist-index]');
            if (!item) return;

            const playlistIndex = parseInt(item.getAttribute('data-playlist-index'));
            const playlists = getAllPlaylists?.() || [];
            const playlist = playlists[playlistIndex];
            if (playlist && playlist.is_master) return;

            e.preventDefault();
            e.stopPropagation();

            const deletePlaylistBtn = document.getElementById('contextDeletePlaylist');
            const deleteTrackBtn = document.getElementById('contextDeleteTrack');
            const addToPlaylistBtn = document.getElementById('contextAddToPlaylist');
            const removeFromPlaylistBtn = document.getElementById('contextRemoveFromPlaylist');
            if (!deletePlaylistBtn || !deleteTrackBtn || !addToPlaylistBtn || !removeFromPlaylistBtn) return;

            state.type = 'playlist';
            state.playlistIndex = playlistIndex;
            state.trackIds = [];

            deletePlaylistBtn.style.display = 'block';
            deleteTrackBtn.style.display = 'none';
            addToPlaylistBtn.style.display = 'none';
            removeFromPlaylistBtn.style.display = 'none';
            const setCoverBtn = document.getElementById('contextSetCoverArt');
            if (setCoverBtn) setCoverBtn.style.display = 'none';
            const editMetadataBtn = document.getElementById('contextEditMetadata');
            if (editMetadataBtn) editMetadataBtn.style.display = 'none';

            showContextMenu(e.pageX, e.pageY);
        });

        playlistList.dataset.contextMenuHandler = 'true';
    }

    function attachTrackContextMenus() {
        const trackTable = document.getElementById('trackTableBody');
        if (!trackTable) return;

        if (trackTable.dataset.contextMenuHandler) return;

        trackTable.addEventListener('contextmenu', (e) => {
            const row = e.target.closest('tr[data-track-id]');
            if (!row) return;

            e.preventDefault();
            e.stopPropagation();

            const trackId = Number(row.getAttribute('data-track-id'));
            if (!Number.isFinite(trackId)) return;

            const deletePlaylistBtn = document.getElementById('contextDeletePlaylist');
            const deleteTrackBtn = document.getElementById('contextDeleteTrack');
            const addToPlaylistBtn = document.getElementById('contextAddToPlaylist');
            const removeFromPlaylistBtn = document.getElementById('contextRemoveFromPlaylist');
            if (!deletePlaylistBtn || !deleteTrackBtn || !addToPlaylistBtn || !removeFromPlaylistBtn) return;

            // Ensure right-clicked row is part of the selection
            try { ensureTrackSelected?.(trackId); } catch (_) {}

            const selected = (getSelectedTrackIds?.() || []).filter((n) => Number.isFinite(n));
            const trackIds = selected.length ? selected : [trackId];

            state.type = 'track';
            state.trackIds = trackIds;
            state.playlistIndex = getCurrentPlaylistIndex?.() ?? -1;

            deletePlaylistBtn.style.display = 'none';
            deleteTrackBtn.style.display = 'block';
            addToPlaylistBtn.style.display = 'block';

            // Update labels for multi-select
            deleteTrackBtn.textContent = trackIds.length > 1 ? `Delete ${trackIds.length} Tracks` : 'Delete Track';

            buildPlaylistSubmenu(trackIds);

            const playlists = getAllPlaylists?.() || [];
            const currentIdx = getCurrentPlaylistIndex?.() ?? -1;
            const showRemove = currentIdx >= 0 && currentIdx < playlists.length && !playlists[currentIdx].is_master;
            removeFromPlaylistBtn.style.display = showRemove ? 'block' : 'none';

            // Cover art: only on SQLite-layout devices (nano 6G/7G).
            const setCoverBtn = document.getElementById('contextSetCoverArt');
            if (setCoverBtn) {
                const showCover = Boolean(typeof isArtworkSupported === 'function' && isArtworkSupported());
                setCoverBtn.style.display = showCover ? 'block' : 'none';
                if (showCover) {
                    setCoverBtn.textContent = trackIds.length > 1
                        ? `Set Cover Art for ${trackIds.length} Tracks…`
                        : 'Set Cover Art…';
                }
            }

            // Edit metadata: same gating as the cover item (v1).
            const editMetadataBtn = document.getElementById('contextEditMetadata');
            if (editMetadataBtn) {
                const showEdit = Boolean(typeof isArtworkSupported === 'function' && isArtworkSupported());
                editMetadataBtn.style.display = showEdit ? 'block' : 'none';
                if (showEdit) {
                    editMetadataBtn.textContent = trackIds.length > 1
                        ? `Edit Metadata for ${trackIds.length} Tracks…`
                        : 'Edit Metadata…';
                }
            }

            showContextMenu(e.pageX, e.pageY);
        });

        trackTable.dataset.contextMenuHandler = 'true';
    }

    return {
        initContextMenu,
        attachPlaylistContextMenus,
        attachTrackContextMenus,
        hideContextMenu,
    };
}

