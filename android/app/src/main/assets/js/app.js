/**
 * ClearScan Studio Controller v1.2
 * - High-res capture (3840x2160 ideal, ImageCapture.takePhoto, Native HD Mode fallback)
 * - Continuous focus & torch (capability-gated) + Laplacian blur & darkness check
 * - Immutable raw photo storage (<=3500px, JPEG 0.95) & raw-first non-destructive crop/rotate/filter
 * - 2500px perspective warp + aggressive canvas memory release for 10+ page iPhone stability
 */
(() => {
  'use strict';

  const MAX_RAW_SIDE = 3500;
  const RAW_JPEG_QUALITY = 0.95;
  const MAX_WARP_SIDE = 2500;
  const HD_MODE_KEY = 'clearscan_hd_mode';

  const FILTER_LABELS = {
    magic: 'Magic',
    lighten: 'Lighten',
    soft: 'Lighten',
    gray: 'Gray',
    bw: 'B&W',
    original: 'Original'
  };

  // ==================== STATE ====================
  const state = {
    docs: [], // [{ id, name, pageCount, thumbDataUrl, createdAt, updatedAt }]
    activeDocId: null,
    pages: [], // lightweight metadata + thumbDataUrl (blobs live in IndexedDB; no retained full-res canvases)
    editingIndex: -1,
    pendingQueue: [], // [{ rawBlob }]
    currentRawBlob: null,
    currentBaseRawCanvas: null,
    currentRawCanvas: null,
    currentRotation: 0,
    currentCorners: null,
    currentDetected: false,
    currentWarpedCanvas: null,
    currentPreviewCanvas: null, // fast <=780px preview canvas for snappy slider response
    currentFilter: 'magic',
    currentBrightness: 0,
    currentContrast: 0,
    currentFlattenFolds: false,
    isComparing: false,
    cameraStream: null,
    cameraTrack: null,
    torchOn: false,
    autoCapture: true,
    isCapturing: false,
    hdBannerDismissed: false,
    camCapturedCount: 0,
    retakeIndex: -1,
    insertAtIndex: -1,
    libSearchQuery: '',
    libSortBy: 'newest',
    pendingUndoDelete: null,
    exportFormat: 'pdf',
    exportPageSize: 'a4',
    exportQuality: 'balanced',
    activeView: 'library'
  };

  const $ = (id) => document.getElementById(id);
  const views = {
    library: $('view-library'),
    workspace: $('view-workspace'),
    camera: $('view-camera'),
    crop: $('view-crop'),
    filter: $('view-filter')
  };

  // ==================== AUTO-UPDATING SERVICE WORKER ====================
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    let swRefreshing = false;
    navigator.serviceWorker.register('./sw.js').then((reg) => {
      // Check for updates whenever the user brings the PWA back to foreground
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          reg.update().catch(() => {});
        }
      });
    }).catch(() => {});

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (swRefreshing) return;
      // Only auto-reload seamlessly if user isn't mid-scan
      if (state.pendingQueue.length === 0 && state.activeView === 'library') {
        swRefreshing = true;
        window.location.reload();
      } else {
        showToast('Updated! Reopen app for latest version');
      }
    });
  }

  // ==================== THEME & DYNAMIC THEME-COLOR ====================
  function getEffectiveDark() {
    const explicit = document.documentElement.getAttribute('data-theme');
    return explicit
      ? explicit === 'dark'
      : window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function syncThemeUI() {
    const isDark = getEffectiveDark();
    document.querySelectorAll('.icon-sun').forEach((el) => el.classList.toggle('hidden', !isDark));
    document.querySelectorAll('.icon-moon').forEach((el) => el.classList.toggle('hidden', isDark));

    const meta = $('meta-theme-color');
    if (meta) {
      if (state.activeView === 'camera') meta.content = '#000000';
      else if (state.activeView === 'crop' || state.activeView === 'filter') meta.content = '#11192c';
      else meta.content = isDark ? '#090e1a' : '#f4f7fa';
    }
  }

  function toggleTheme() {
    const isDark = getEffectiveDark();
    document.documentElement.setAttribute('data-theme', isDark ? 'light' : 'dark');
    syncThemeUI();
  }

  $('btn-theme-toggle').addEventListener('click', toggleTheme);
  $('btn-lib-theme-toggle').addEventListener('click', toggleTheme);

  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeUI);
  syncThemeUI();

  // ==================== MOBILE-ONLY INSTALL PILL ====================
  let deferredInstallPrompt = null;
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const isMobileUA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const isWebView = typeof window.AndroidBridge !== 'undefined';

  function maybeShowInstallPill() {
    if (isStandalone || isWebView || !isMobileUA) return;
    if (sessionStorage.getItem('clearscan_install_dismissed') === '1') return;
    if (deferredInstallPrompt || isIOS) {
      $('install-pill').classList.remove('hidden');
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    maybeShowInstallPill();
  });

  $('btn-install-app').addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('install-pill').classList.add('hidden');
    } else if (isIOS) {
      $('modal-ios-install').classList.remove('hidden');
    }
  });

  $('btn-install-dismiss').addEventListener('click', () => {
    sessionStorage.setItem('clearscan_install_dismissed', '1');
    $('install-pill').classList.add('hidden');
  });

  $('btn-ios-close').addEventListener('click', () => $('modal-ios-install').classList.add('hidden'));
  $('modal-ios-install').addEventListener('click', (e) => {
    if (e.target === $('modal-ios-install')) $('modal-ios-install').classList.add('hidden');
  });

  if (isIOS) setTimeout(maybeShowInstallPill, 600);

  // ==================== NAVIGATION & TOAST ====================
  function showView(name) {
    state.activeView = name;
    Object.entries(views).forEach(([k, el]) => {
      el.classList.toggle('active', k === name);
    });
    syncThemeUI();
  }

  let toastTimer = null;
  let toastUndoHandler = null;
  function showToast(msg, opts = {}) {
    const el = $('toast');
    const txt = $('toast-text');
    const undoBtn = $('btn-toast-undo');
    txt.textContent = msg;
    toastUndoHandler = typeof opts.undoFn === 'function' ? opts.undoFn : null;
    undoBtn.classList.toggle('hidden', !toastUndoHandler);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
      undoBtn.classList.add('hidden');
      toastUndoHandler = null;
      if (typeof opts.onExpire === 'function') opts.onExpire();
    }, opts.duration || 2400);
  }

  $('btn-toast-undo').addEventListener('click', () => {
    clearTimeout(toastTimer);
    const fn = toastUndoHandler;
    toastUndoHandler = null;
    $('toast').classList.add('hidden');
    $('btn-toast-undo').classList.add('hidden');
    if (fn) fn();
  });

  function showProgress(msg = 'Processing…') {
    $('global-progress-text').textContent = msg;
    $('global-progress').classList.remove('hidden');
  }

  function hideProgress() {
    $('global-progress').classList.add('hidden');
  }

  // ==================== IN-APP BOTTOM SHEETS (NO prompt / confirm) ====================
  let inputSheetResolver = null;
  function showInputSheet({ title = 'Enter Name', label = 'Name', value = '', okText = 'Save' }) {
    return new Promise((resolve) => {
      inputSheetResolver = resolve;
      $('input-sheet-title').textContent = title;
      $('input-sheet-label').textContent = label;
      $('btn-input-sheet-ok').textContent = okText;
      const field = $('input-sheet-field');
      field.value = value;
      $('modal-input-sheet').classList.remove('hidden');
      requestAnimationFrame(() => {
        field.focus();
        field.select();
      });
    });
  }

  function closeInputSheet(result) {
    $('modal-input-sheet').classList.add('hidden');
    const cb = inputSheetResolver;
    inputSheetResolver = null;
    if (cb) cb(result);
  }

  $('btn-input-sheet-close').addEventListener('click', () => closeInputSheet(null));
  $('btn-input-sheet-cancel').addEventListener('click', () => closeInputSheet(null));
  $('btn-input-sheet-ok').addEventListener('click', () => closeInputSheet($('input-sheet-field').value));
  $('input-sheet-field').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); closeInputSheet($('input-sheet-field').value); }
  });
  $('modal-input-sheet').addEventListener('click', (e) => {
    if (e.target === $('modal-input-sheet')) closeInputSheet(null);
  });

  let confirmSheetResolver = null;
  function showConfirmSheet({ title = 'Confirm', message = '', okText = 'Delete' }) {
    return new Promise((resolve) => {
      confirmSheetResolver = resolve;
      $('confirm-sheet-title').textContent = title;
      $('confirm-sheet-msg').textContent = message;
      $('btn-confirm-ok').textContent = okText;
      $('modal-confirm-sheet').classList.remove('hidden');
    });
  }

  function closeConfirmSheet(result) {
    $('modal-confirm-sheet').classList.add('hidden');
    const cb = confirmSheetResolver;
    confirmSheetResolver = null;
    if (cb) cb(result);
  }

  $('btn-confirm-cancel').addEventListener('click', () => closeConfirmSheet(false));
  $('btn-confirm-ok').addEventListener('click', () => closeConfirmSheet(true));
  $('modal-confirm-sheet').addEventListener('click', (e) => {
    if (e.target === $('modal-confirm-sheet')) closeConfirmSheet(false);
  });

  // ==================== IMAGE LOADING & CANVAS MEMORY MANAGEMENT ====================
  function releaseCanvas(c) {
    if (!c) return;
    try {
      c.width = 0;
      c.height = 0;
    } catch (_) {}
  }

  function releaseEditorCanvases(clearDisplay = false) {
    if (state.currentPreviewCanvas && state.currentPreviewCanvas !== state.currentWarpedCanvas) {
      releaseCanvas(state.currentPreviewCanvas);
    }
    releaseCanvas(state.currentWarpedCanvas);
    if (state.currentRawCanvas && state.currentRawCanvas !== state.currentBaseRawCanvas) {
      releaseCanvas(state.currentRawCanvas);
    }
    releaseCanvas(state.currentBaseRawCanvas);
    state.currentPreviewCanvas = null;
    state.currentWarpedCanvas = null;
    state.currentRawCanvas = null;
    state.currentBaseRawCanvas = null;
    state.currentRawBlob = null;
    state.currentRotation = 0;

    if (clearDisplay) {
      releaseCanvas($('crop-canvas'));
      releaseCanvas($('filter-canvas'));
    }
  }

  function blobToCanvasWithMeta(blob, maxSide = MAX_RAW_SIDE) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const origW = img.naturalWidth;
        const origH = img.naturalHeight;
        let w = origW;
        let h = origH;
        if (maxSide > 0 && Math.max(w, h) > maxSide) {
          const s = maxSide / Math.max(w, h);
          w = Math.round(w * s);
          h = Math.round(h * s);
        }
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve({ canvas: c, origW, origH });
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  function fileToCanvas(file, maxSide = MAX_RAW_SIDE) {
    return blobToCanvasWithMeta(file, maxSide).then((r) => r.canvas);
  }

  function canvasToJpgBlob(canvas, quality = 0.89, maxSide = 0) {
    if (window.ClearScanStore && ClearScanStore.canvasToBlob) {
      return ClearScanStore.canvasToBlob(canvas, quality, maxSide);
    }
    return new Promise((resolve) => {
      let target = canvas;
      let createdTemp = false;
      if (maxSide > 0 && Math.max(canvas.width, canvas.height) > maxSide) {
        const s = maxSide / Math.max(canvas.width, canvas.height);
        target = document.createElement('canvas');
        target.width = Math.max(32, Math.round(canvas.width * s));
        target.height = Math.max(32, Math.round(canvas.height * s));
        target.getContext('2d').drawImage(canvas, 0, 0, target.width, target.height);
        createdTemp = true;
      }
      const finish = (b) => {
        if (createdTemp) releaseCanvas(target);
        resolve(b);
      };
      if (target.toBlob) {
        target.toBlob(finish, 'image/jpeg', quality);
      } else {
        const dataUrl = target.toDataURL('image/jpeg', quality);
        const bin = atob(dataUrl.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        finish(new Blob([bytes], { type: 'image/jpeg' }));
      }
    });
  }

  function makeDownscaledCopy(canvas, maxSide) {
    const w = canvas.width, h = canvas.height;
    if (Math.max(w, h) <= maxSide) return canvas;
    const s = maxSide / Math.max(w, h);
    const out = document.createElement('canvas');
    out.width = Math.max(32, Math.round(w * s));
    out.height = Math.max(32, Math.round(h * s));
    out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
    return out;
  }

  function makeThumbDataUrl(canvas, maxSide = 360, quality = 0.74) {
    const copy = makeDownscaledCopy(canvas, maxSide);
    const url = copy.toDataURL('image/jpeg', quality);
    if (copy !== canvas) releaseCanvas(copy);
    return url;
  }

  function rotateCornersCW(corners) {
    const rotated = corners.map((p) => ({
      x: Math.max(0, Math.min(1, 1 - p.y)),
      y: Math.max(0, Math.min(1, p.x))
    }));
    return CVEngine.orderCorners(rotated);
  }

  function rebuildRotatedRawCanvas() {
    if (state.currentRawCanvas && state.currentRawCanvas !== state.currentBaseRawCanvas) {
      releaseCanvas(state.currentRawCanvas);
    }
    if (!state.currentBaseRawCanvas) {
      state.currentRawCanvas = null;
      return;
    }
    state.currentRawCanvas = state.currentRotation === 0
      ? state.currentBaseRawCanvas
      : CVEngine.rotateCanvas(state.currentBaseRawCanvas, state.currentRotation);
  }

  async function getPageBlobs(page) {
    if (window.ClearScanStore) {
      const stored = await ClearScanStore.loadPageBlobs(page.id);
      if (stored && (stored.rawBlob || stored.finalBlob)) return stored;
    }
    return {
      rawBlob: page._fallbackRawBlob || null,
      finalBlob: page._fallbackFinalBlob || null,
      thumbBlob: null
    };
  }

  // ==================== HD MODE PREFERENCE ====================
  function getHdModePref() {
    try {
      return localStorage.getItem(HD_MODE_KEY);
    } catch (_) {
      return null;
    }
  }

  function setHdModePref(val) {
    try {
      if (val === null) localStorage.removeItem(HD_MODE_KEY);
      else localStorage.setItem(HD_MODE_KEY, val);
    } catch (_) {}
    syncHdModeChips();
  }

  function syncHdModeChips() {
    const isHd = getHdModePref() === '1';
    $('btn-lib-hd-mode').classList.toggle('hidden', !isHd);
    $('btn-ws-hd-mode').classList.toggle('hidden', !isHd);
  }

  function disableHdModeFromChip() {
    setHdModePref('0');
    showToast('Switched back to Live Camera');
  }

  $('btn-lib-hd-mode').addEventListener('click', disableHdModeFromChip);
  $('btn-ws-hd-mode').addEventListener('click', disableHdModeFromChip);
  syncHdModeChips();

  // ==================== MULTI-DOCUMENT LIBRARY ====================
  function makeDefaultDocName() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    return `Scan_${y}${m}${d}_${hh}${mm}`;
  }

  function formatRelativeTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `Today ${timeStr}`;
    const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `${dateStr}, ${timeStr}`;
  }

  function getActiveDoc() {
    return state.docs.find((d) => d.id === state.activeDocId) || null;
  }

  function createDocRecord(customName) {
    const now = Date.now();
    const doc = {
      id: `doc_${now}_${Math.random().toString(36).slice(2, 6)}`,
      name: (customName || '').trim() || makeDefaultDocName(),
      pageCount: 0,
      thumbDataUrl: '',
      createdAt: now,
      updatedAt: now
    };
    state.docs.unshift(doc);
    state.activeDocId = doc.id;
    state.pages = [];
    if (window.ClearScanStore) ClearScanStore.saveDocMeta(doc, null);
    return doc;
  }

  function ensureActiveDoc() {
    let doc = getActiveDoc();
    if (!doc) doc = createDocRecord();
    return doc;
  }

  async function syncActiveDocMeta(coverSource = null) {
    const doc = getActiveDoc();
    if (!doc) return;
    doc.pageCount = state.pages.length;
    doc.updatedAt = Date.now();
    let firstSource = coverSource;
    if (state.pages.length > 0) {
      doc.thumbDataUrl = state.pages[0].thumbDataUrl || doc.thumbDataUrl || '';
      if (!firstSource && window.ClearScanStore) {
        const b = await getPageBlobs(state.pages[0]);
        firstSource = b.thumbBlob || b.finalBlob || null;
      }
    } else {
      doc.thumbDataUrl = '';
      firstSource = null;
    }
    // Keep most-recently updated document at the top
    state.docs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (window.ClearScanStore) {
      await ClearScanStore.saveDocMeta(doc, firstSource);
    }
  }

  async function openDocument(docId) {
    const doc = state.docs.find((d) => d.id === docId);
    if (!doc) return;
    state.activeDocId = doc.id;
    if (window.ClearScanStore) {
      state.pages = await ClearScanStore.loadDocPages(doc.id);
      if (doc.pageCount !== state.pages.length) {
        doc.pageCount = state.pages.length;
        const firstBlobs = state.pages[0] ? await getPageBlobs(state.pages[0]) : null;
        ClearScanStore.saveDocMeta(doc, firstBlobs ? (firstBlobs.thumbBlob || firstBlobs.finalBlob) : null);
      }
    }
    renderWorkspace();
    showView('workspace');
  }

  async function renameDocument(docId) {
    const doc = state.docs.find((d) => d.id === docId);
    if (!doc) return;
    const next = await showInputSheet({
      title: 'Rename Document',
      label: 'PDF Name',
      value: doc.name,
      okText: 'Rename'
    });
    if (next === null) return;
    const cleaned = next.trim().replace(/[\\/:*?"<>|]/g, '_');
    if (!cleaned) return;
    doc.name = cleaned;
    doc.updatedAt = Date.now();
    if (window.ClearScanStore) ClearScanStore.saveDocMeta(doc, null);
    renderLibrary();
    renderWorkspace();
    showToast('Renamed');
  }

  async function removeDocument(docId) {
    const doc = state.docs.find((d) => d.id === docId);
    if (!doc) return;
    const ok = await showConfirmSheet({
      title: 'Delete Document?',
      message: `Delete "${doc.name}" (${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}) permanently?`,
      okText: 'Delete'
    });
    if (!ok) return;
    state.docs = state.docs.filter((d) => d.id !== docId);
    if (state.activeDocId === docId) {
      state.activeDocId = null;
      state.pages = [];
    }
    if (window.ClearScanStore) await ClearScanStore.deleteDoc(docId);
    renderLibrary();
    showView('library');
    showToast('Document deleted');
  }

  async function quickExportFromLibrary(docId) {
    const doc = state.docs.find((d) => d.id === docId);
    if (!doc || !doc.pageCount) {
      showToast('Add pages to this PDF first');
      return;
    }
    await openDocument(docId);
    openExportModal();
  }

  function getFilteredSortedDocs() {
    const q = (state.libSearchQuery || '').trim().toLowerCase();
    let list = state.docs.slice();
    if (q) {
      list = list.filter((d) =>
        (d.name || '').toLowerCase().includes(q) ||
        (d.ocrText || '').toLowerCase().includes(q)
      );
    }
    if (state.libSortBy === 'oldest') {
      list.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    } else if (state.libSortBy === 'name') {
      list.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    } else if (state.libSortBy === 'pages') {
      list.sort((a, b) => (b.pageCount || 0) - (a.pageCount || 0));
    } else {
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    return list;
  }

  function renderLibrary() {
    const hasDocs = state.docs.length > 0;
    $('lib-empty-state').classList.toggle('hidden', hasDocs);
    $('docs-container').classList.toggle('hidden', !hasDocs);

    const visibleDocs = getFilteredSortedDocs();
    const q = (state.libSearchQuery || '').trim().toLowerCase();
    $('docs-count-label').textContent = q
      ? `${visibleDocs.length} of ${state.docs.length} Documents`
      : `${state.docs.length} ${state.docs.length === 1 ? 'Document' : 'Documents'}`;
    $('lib-no-results').classList.toggle('hidden', !hasDocs || visibleDocs.length > 0);

    const list = $('docs-list');
    list.innerHTML = '';

    visibleDocs.forEach((doc) => {
      const card = document.createElement('div');
      card.className = 'doc-card';
      card.onclick = () => openDocument(doc.id);

      const stack = document.createElement('div');
      stack.className = doc.pageCount > 1 ? 'doc-stack multi' : 'doc-stack';

      const cover = document.createElement('div');
      cover.className = 'doc-cover';
      if (doc.thumbDataUrl) {
        const img = document.createElement('img');
        img.src = doc.thumbDataUrl;
        img.alt = doc.name;
        cover.appendChild(img);
      } else {
        cover.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
      }
      const badge = document.createElement('span');
      badge.className = 'doc-pdf-badge';
      badge.textContent = 'PDF';
      stack.appendChild(cover);
      stack.appendChild(badge);

      const info = document.createElement('div');
      info.className = 'doc-info';
      const nameEl = document.createElement('div');
      nameEl.className = 'doc-name';
      nameEl.textContent = doc.name;

      const metaLine = document.createElement('div');
      metaLine.className = 'doc-meta-line';
      const pill = document.createElement('span');
      pill.className = 'doc-page-pill';
      pill.textContent = `${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}`;
      const time = document.createElement('span');
      time.textContent = formatRelativeTime(doc.updatedAt);
      metaLine.appendChild(pill);
      metaLine.appendChild(time);

      if (q && !(doc.name || '').toLowerCase().includes(q) && (doc.ocrText || '').toLowerCase().includes(q)) {
        const matchTag = document.createElement('span');
        matchTag.className = 'doc-page-pill';
        matchTag.textContent = 'Text match';
        metaLine.appendChild(matchTag);
      }

      info.appendChild(nameEl);
      info.appendChild(metaLine);

      const actions = document.createElement('div');
      actions.className = 'doc-card-actions';

      const btnShare = document.createElement('button');
      btnShare.className = 'card-mini-btn save-img';
      btnShare.title = 'Export or share PDF';
      btnShare.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
      btnShare.onclick = (e) => { e.stopPropagation(); quickExportFromLibrary(doc.id); };

      const btnRename = document.createElement('button');
      btnRename.className = 'card-mini-btn';
      btnRename.title = 'Rename PDF';
      btnRename.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
      btnRename.onclick = (e) => { e.stopPropagation(); renameDocument(doc.id); };

      const btnDel = document.createElement('button');
      btnDel.className = 'card-mini-btn danger';
      btnDel.title = 'Delete PDF';
      btnDel.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
      btnDel.onclick = (e) => { e.stopPropagation(); removeDocument(doc.id); };

      actions.appendChild(btnShare);
      actions.appendChild(btnRename);
      actions.appendChild(btnDel);

      card.appendChild(stack);
      card.appendChild(info);
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  $('lib-search-input').addEventListener('input', (e) => {
    state.libSearchQuery = e.target.value || '';
    $('btn-lib-search-clear').classList.toggle('hidden', !state.libSearchQuery);
    renderLibrary();
  });

  $('btn-lib-search-clear').addEventListener('click', () => {
    state.libSearchQuery = '';
    $('lib-search-input').value = '';
    $('btn-lib-search-clear').classList.add('hidden');
    renderLibrary();
  });

  $('lib-sort-select').addEventListener('change', (e) => {
    state.libSortBy = e.target.value || 'newest';
    renderLibrary();
  });

  $('btn-back-to-lib').addEventListener('click', () => {
    flushPendingUndoDelete();
    state.activeDocId = null;
    state.pages = [];
    renderLibrary();
    showView('library');
  });

  $('btn-rename-doc').addEventListener('click', () => {
    if (state.activeDocId) renameDocument(state.activeDocId);
  });

  $('btn-lib-new-doc').addEventListener('click', async () => {
    const suggested = makeDefaultDocName();
    const name = await showInputSheet({
      title: 'New PDF Document',
      label: 'Document Name',
      value: suggested,
      okText: 'Create'
    });
    if (name === null) return;
    createDocRecord(name.trim() || suggested);
    renderLibrary();
    renderWorkspace();
    showView('workspace');
  });

  $('btn-lib-gallery').addEventListener('click', () => {
    state.activeDocId = null;
    state.pages = [];
    $('input-gallery').click();
  });

  $('btn-lib-camera').addEventListener('click', () => {
    state.activeDocId = null;
    state.pages = [];
    openCamera();
  });

  // ==================== WORKSPACE RENDER ====================
  function renderWorkspace() {
    const doc = getActiveDoc();
    const hasPages = state.pages.length > 0;
    const countLabel = `${state.pages.length} ${state.pages.length === 1 ? 'page' : 'pages'}`;

    $('active-doc-title').textContent = doc ? doc.name : 'Untitled Scan';
    $('active-doc-sub').textContent = `${countLabel} • 1 PDF`;
    $('empty-state').classList.toggle('hidden', hasPages);
    $('pages-container').classList.toggle('hidden', !hasPages);
    $('btn-open-export').disabled = !hasPages;
    $('page-count-label').textContent = `${state.pages.length} ${state.pages.length === 1 ? 'Page' : 'Pages'}`;

    const grid = $('pages-grid');
    grid.innerHTML = '';

    state.pages.forEach((page, idx) => {
      const card = document.createElement('div');
      card.className = 'page-card';

      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'page-thumb-wrap';
      thumbWrap.onclick = () => editExistingPage(idx, 'filter');

      const img = document.createElement('img');
      img.src = page.thumbDataUrl || '';
      img.alt = `Page ${idx + 1}`;

      const badge = document.createElement('span');
      badge.className = 'page-number-badge';
      badge.textContent = idx + 1;

      const fTag = document.createElement('span');
      fTag.className = 'page-filter-tag';
      fTag.textContent = FILTER_LABELS[page.filter] || 'Magic';

      thumbWrap.appendChild(img);
      thumbWrap.appendChild(badge);
      thumbWrap.appendChild(fTag);

      const actions = document.createElement('div');
      actions.className = 'page-card-actions';

      const btnRetake = document.createElement('button');
      btnRetake.className = 'card-mini-btn';
      btnRetake.title = 'Retake page';
      btnRetake.setAttribute('aria-label', `Retake page ${idx + 1}`);
      btnRetake.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="3.5"/></svg>';
      btnRetake.onclick = () => retakePageInPlace(idx);

      const btnCrop = document.createElement('button');
      btnCrop.className = 'card-mini-btn';
      btnCrop.title = 'Crop corners';
      btnCrop.setAttribute('aria-label', `Crop page ${idx + 1}`);
      btnCrop.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6.13 1L6 16a2 2 0 0 0 2 2h15"/><path d="M1 6.13L16 6a2 2 0 0 1 2 2v15"/></svg>';
      btnCrop.onclick = () => editExistingPage(idx, 'crop');

      const btnRotate = document.createElement('button');
      btnRotate.className = 'card-mini-btn';
      btnRotate.title = 'Rotate 90°';
      btnRotate.setAttribute('aria-label', `Rotate page ${idx + 1}`);
      btnRotate.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';
      btnRotate.onclick = () => quickRotatePage(idx);

      const btnFilter = document.createElement('button');
      btnFilter.className = 'card-mini-btn save-img';
      btnFilter.title = 'Filter & enhance';
      btnFilter.setAttribute('aria-label', `Filter page ${idx + 1}`);
      btnFilter.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
      btnFilter.onclick = () => editExistingPage(idx, 'filter');

      const btnDel = document.createElement('button');
      btnDel.className = 'card-mini-btn danger';
      btnDel.title = 'Delete page';
      btnDel.setAttribute('aria-label', `Delete page ${idx + 1}`);
      btnDel.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
      btnDel.onclick = () => deletePage(idx);

      actions.appendChild(btnRetake);
      actions.appendChild(btnCrop);
      actions.appendChild(btnRotate);
      actions.appendChild(btnFilter);
      actions.appendChild(btnDel);

      card.appendChild(thumbWrap);
      card.appendChild(actions);
      grid.appendChild(card);
    });
  }

  function retakePageInPlace(idx) {
    state.retakeIndex = idx;
    openCamera(false);
  }

  async function quickRotatePage(idx) {
    const page = state.pages[idx];
    if (!page) return;
    showProgress('Rotating…');
    let baseRaw = null, rawC = null, finalC = null;
    try {
      const blobs = await getPageBlobs(page);
      if (!blobs.rawBlob) { showToast('Original photo unavailable'); return; }
      const nextRot = ((page.rotation || 0) + 90) % 360;
      const nextCorners = rotateCornersCW(page.corners);
      const decoded = await blobToCanvasWithMeta(blobs.rawBlob, MAX_RAW_SIDE);
      baseRaw = decoded.canvas;
      rawC = nextRot ? CVEngine.rotateCanvas(baseRaw, nextRot) : baseRaw;
      finalC = await warpAndFilterInWorker(
        rawC,
        nextCorners,
        MAX_WARP_SIDE,
        page.flattenFolds === true,
        page.filter || 'magic',
        page.brightness || 0,
        page.contrast || 0
      );
      const [finalBlob, thumbBlob] = await Promise.all([
        canvasToJpgBlob(finalC, 0.92),
        canvasToJpgBlob(finalC, 0.76, 360)
      ]);
      page.rotation = nextRot;
      page.corners = nextCorners;
      page.thumbDataUrl = makeThumbDataUrl(finalC, 360, 0.74);
      if (!window.ClearScanStore) page._fallbackFinalBlob = finalBlob;
      if (window.ClearScanStore && state.activeDocId) {
        await ClearScanStore.savePage(state.activeDocId, { ...page, rawBlob: blobs.rawBlob, finalBlob, thumbBlob }, idx);
      }
      await syncActiveDocMeta(idx === 0 ? (thumbBlob || finalBlob) : null);
      renderWorkspace();
    } catch (_) {
      showToast('Rotate failed');
    } finally {
      releaseCanvas(finalC);
      if (rawC && rawC !== baseRaw) releaseCanvas(rawC);
      releaseCanvas(baseRaw);
      hideProgress();
    }
  }

  function flushPendingUndoDelete() {
    const pending = state.pendingUndoDelete;
    if (!pending) return;
    state.pendingUndoDelete = null;
    if (window.ClearScanStore && pending.page) {
      ClearScanStore.deletePage(pending.page.id).then(() => {
        if (pending.docId && state.activeDocId === pending.docId) {
          ClearScanStore.syncPageOrder(pending.docId, state.pages);
        }
      });
    }
  }

  function movePage(idx, delta) {
    const target = idx + delta;
    if (target < 0 || target >= state.pages.length) return;
    [state.pages[idx], state.pages[target]] = [state.pages[target], state.pages[idx]];
    renderWorkspace();
    if (window.ClearScanStore && state.activeDocId) {
      ClearScanStore.syncPageOrder(state.activeDocId, state.pages);
    }
    syncActiveDocMeta();
  }

  function deletePage(idx) {
    flushPendingUndoDelete();
    const [removed] = state.pages.splice(idx, 1);
    if (!removed) return;
    const docId = state.activeDocId;
    state.pendingUndoDelete = { page: removed, idx, docId };
    renderWorkspace();
    syncActiveDocMeta();

    showToast(`Page ${idx + 1} removed`, {
      duration: 5000,
      undoFn: () => {
        const p = state.pendingUndoDelete;
        if (!p || p.docId !== state.activeDocId) return;
        state.pendingUndoDelete = null;
        const restoreIdx = Math.min(p.idx, state.pages.length);
        state.pages.splice(restoreIdx, 0, p.page);
        renderWorkspace();
        if (window.ClearScanStore && state.activeDocId) {
          ClearScanStore.syncPageOrder(state.activeDocId, state.pages);
        }
        syncActiveDocMeta();
        showToast('Page restored');
      },
      onExpire: () => {
        flushPendingUndoDelete();
      }
    });
  }

  $('btn-clear-all').addEventListener('click', () => {
    if (state.activeDocId) removeDocument(state.activeDocId);
  });

  // ==================== CAPTURE QUALITY WARNING (BLUR / DARKNESS) ====================
  let qualityWarnResolver = null;

  function promptQualityWarning(canvas, quality) {
    return new Promise((resolve) => {
      qualityWarnResolver = resolve;
      $('quality-warn-thumb').src = makeThumbDataUrl(canvas, 220, 0.72);

      let title = 'Check photo quality';
      let detail = 'You can retake for sharper text or continue anyway.';
      if (quality.isBlurry && quality.isDark) {
        title = 'Photo looks blurry & dark';
        detail = 'Move to brighter light and hold steady before tapping capture.';
      } else if (quality.isBlurry) {
        title = 'Photo looks blurry';
        detail = 'Hold steady and let the camera focus so small text stays crisp.';
      } else if (quality.isDark) {
        title = 'Photo looks too dark';
        detail = 'Add light or turn on the torch for cleaner shadows and white paper.';
      }

      $('quality-warn-title').textContent = title;
      $('quality-warn-detail').textContent = detail;
      $('modal-quality-warn').classList.remove('hidden');
    });
  }

  function resolveQualityWarning(useAnyway) {
    $('modal-quality-warn').classList.add('hidden');
    $('quality-warn-thumb').removeAttribute('src');
    const cb = qualityWarnResolver;
    qualityWarnResolver = null;
    if (cb) cb(useAnyway);
  }

  $('btn-quality-retake').addEventListener('click', () => resolveQualityWarning(false));
  $('btn-quality-use').addEventListener('click', () => resolveQualityWarning(true));

  // ==================== GALLERY & NATIVE CAMERA INPUT ====================
  $('btn-import-gallery').addEventListener('click', () => $('input-gallery').click());
  $('btn-cam-gallery').addEventListener('click', () => {
    stopCamera();
    $('input-gallery').click();
  });

  $('input-gallery').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;

    showToast(`Loading ${files.length} image${files.length > 1 ? 's' : ''}…`);
    for (const f of files) {
      try {
        const canvas = await fileToCanvas(f, MAX_RAW_SIDE);
        const rawBlob = await canvasToJpgBlob(canvas, RAW_JPEG_QUALITY, MAX_RAW_SIDE);
        releaseCanvas(canvas);
        if (rawBlob) state.pendingQueue.push({ rawBlob });
      } catch (_) {}
    }
    await processNextInQueue();
  });

  $('input-native-camera').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let canvas = null;
    try {
      canvas = await fileToCanvas(file, MAX_RAW_SIDE);
      const q = CVEngine.analyzeCaptureQuality(canvas);
      if (q.isBlurry || q.isDark) {
        const keep = await promptQualityWarning(canvas, q);
        if (!keep) {
          releaseCanvas(canvas);
          $('input-native-camera').click();
          return;
        }
      }
      const rawBlob = await canvasToJpgBlob(canvas, RAW_JPEG_QUALITY, MAX_RAW_SIDE);
      releaseCanvas(canvas);
      canvas = null;
      if (rawBlob) {
        state.pendingQueue.push({ rawBlob });
        await processNextInQueue();
      }
    } catch (_) {
      releaseCanvas(canvas);
      showToast('Could not read photo');
    }
  });

  // ==================== LIVE EDGE DETECTION (WORKER + OVERLAY + AUTO-CAPTURE) ====================
  const AUTO_CAPTURE_KEY = 'clearscan_auto_capture';
  const liveDetect = {
    worker: null,
    timerId: null,
    rafId: null,
    inFlight: false,
    seq: 0,
    probeCanvas: null,
    probeCtx: null,
    smoothedCorners: null,
    lastStableCorners: null,
    stableSince: 0,
    lastDetectedAt: 0,
    confidence: 0,
    detected: false,
    holdProgress: 0,
    waitForPageChange: false,
    lastCaptureSignature: null,
    lastCaptureCorners: null,
    lostFramesAfterCapture: 0,
    capturedBannerUntil: 0
  };

  try {
    const savedAuto = localStorage.getItem(AUTO_CAPTURE_KEY);
    if (savedAuto === '0') state.autoCapture = false;
  } catch (_) {}

  function syncAutoCaptureBtn() {
    const btn = $('btn-camera-auto');
    if (!btn) return;
    btn.textContent = state.autoCapture ? 'Auto' : 'Manual';
    btn.classList.toggle('active', state.autoCapture);
  }
  syncAutoCaptureBtn();

  $('btn-camera-auto').addEventListener('click', () => {
    state.autoCapture = !state.autoCapture;
    try { localStorage.setItem(AUTO_CAPTURE_KEY, state.autoCapture ? '1' : '0'); } catch (_) {}
    syncAutoCaptureBtn();
    liveDetect.stableSince = 0;
    liveDetect.holdProgress = 0;
    liveDetect.waitForPageChange = false;
    setCamStatus(state.autoCapture ? 'Searching' : 'Manual mode', '');
  });

  function setCamStatus(text, tone = '') {
    const pill = $('cam-status-pill');
    if (!pill) return;
    pill.textContent = text;
    pill.classList.remove('state-hold', 'state-captured', 'state-warn');
    if (tone) pill.classList.add(tone);
  }

  function quadAreaNorm(pts) {
    if (!pts || pts.length !== 4) return 0;
    return Math.abs(
      (pts[0].x * pts[1].y - pts[1].x * pts[0].y) +
      (pts[1].x * pts[2].y - pts[2].x * pts[1].y) +
      (pts[2].x * pts[3].y - pts[3].x * pts[2].y) +
      (pts[3].x * pts[0].y - pts[0].x * pts[3].y)
    ) * 0.5;
  }

  function maxCornerDelta(a, b) {
    if (!a || !b) return 1;
    let m = 0;
    for (let i = 0; i < 4; i++) {
      const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
      if (d > m) m = d;
    }
    return m;
  }

  function signatureDiff(sigA, sigB) {
    if (!sigA || !sigB || sigA.length !== sigB.length) return 999;
    let sum = 0;
    for (let i = 0; i < sigA.length; i++) sum += Math.abs(sigA[i] - sigB[i]);
    return sum / sigA.length;
  }

  function mapVideoNormToOverlay(normPt, vw, vh, cw, ch) {
    // Exact object-fit: cover coordinate mapping
    const scale = Math.max(cw / Math.max(1, vw), ch / Math.max(1, vh));
    const renderedW = vw * scale;
    const renderedH = vh * scale;
    const offsetX = (cw - renderedW) * 0.5;
    const offsetY = (ch - renderedH) * 0.5;
    return {
      x: offsetX + normPt.x * renderedW,
      y: offsetY + normPt.y * renderedH
    };
  }

  function drawCameraOverlay() {
    liveDetect.rafId = null;
    const overlay = $('camera-overlay');
    const video = $('camera-video');
    const stage = $('camera-stage');
    if (!overlay || !video || !stage) return;

    const cw = stage.clientWidth;
    const ch = stage.clientHeight;
    if (cw < 20 || ch < 20) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.round(cw * dpr);
    const targetH = Math.round(ch * dpr);
    if (overlay.width !== targetW || overlay.height !== targetH) {
      overlay.width = targetW;
      overlay.height = targetH;
    }
    const ctx = overlay.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);

    const now = performance.now();
    const hasFreshQuad = liveDetect.smoothedCorners && (now - liveDetect.lastDetectedAt < 450);
    const guide = $('camera-guide-frame');
    if (guide) guide.classList.toggle('hidden', Boolean(hasFreshQuad));

    if (!hasFreshQuad || !video.videoWidth || !video.videoHeight) return;

    const pts = liveDetect.smoothedCorners.map((p) =>
      mapVideoNormToOverlay(p, video.videoWidth, video.videoHeight, cw, ch)
    );

    const holding = liveDetect.holdProgress > 0.05;
    const strokeColor = liveDetect.waitForPageChange
      ? '#6ee7b7'
      : (holding ? '#2dd4bf' : 'rgba(45, 212, 191, 0.85)');
    const fillColor = liveDetect.waitForPageChange
      ? 'rgba(16, 185, 129, 0.14)'
      : (holding ? 'rgba(20, 184, 166, 0.22)' : 'rgba(20, 184, 166, 0.10)');

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
    ctx.lineWidth = holding ? 3.2 : 2.4;
    ctx.strokeStyle = strokeColor;
    ctx.lineJoin = 'round';
    ctx.stroke();

    // Corner accent dots
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, holding ? 6 : 5, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = strokeColor;
      ctx.stroke();
    }

    // Center hold-still circular progress ring during auto-capture lock
    if (state.autoCapture && holding && !liveDetect.waitForPageChange) {
      const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
      const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
      ctx.beginPath();
      ctx.arc(cx, cy, 24, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.lineWidth = 4;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy, 24, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, liveDetect.holdProgress));
      ctx.strokeStyle = '#2dd4bf';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.stroke();
    }
    ctx.restore();
  }

  function scheduleOverlayDraw() {
    if (!liveDetect.rafId) liveDetect.rafId = requestAnimationFrame(drawCameraOverlay);
  }

  function handleLiveDetectResult(res) {
    liveDetect.inFlight = false;
    if (!state.cameraStream || state.activeView !== 'camera') return;

    const now = performance.now();
    const { detected, confidence, corners, quality, signature } = res;
    liveDetect.detected = Boolean(detected);
    liveDetect.confidence = confidence || 0;

    // Anti-duplicate guard: wait until user moves or swaps the page after auto-capture
    if (liveDetect.waitForPageChange) {
      if (!detected || confidence < 0.30) {
        liveDetect.lostFramesAfterCapture++;
      } else {
        liveDetect.lostFramesAfterCapture = 0;
      }
      const movedCorners = detected && liveDetect.lastCaptureCorners && maxCornerDelta(corners, liveDetect.lastCaptureCorners) > 0.095;
      const changedContent = signature && liveDetect.lastCaptureSignature && signatureDiff(signature, liveDetect.lastCaptureSignature) > 14;
      if (liveDetect.lostFramesAfterCapture >= 3 || movedCorners || changedContent) {
        liveDetect.waitForPageChange = false;
        liveDetect.lastCaptureSignature = null;
        liveDetect.lastCaptureCorners = null;
        liveDetect.stableSince = 0;
        liveDetect.holdProgress = 0;
      }
    }

    if (detected && confidence >= 0.32 && corners) {
      liveDetect.lastDetectedAt = now;
      if (!liveDetect.smoothedCorners || maxCornerDelta(liveDetect.smoothedCorners, corners) > 0.14) {
        liveDetect.smoothedCorners = corners.map((p) => ({ x: p.x, y: p.y }));
      } else {
        // Exponential moving average smoothing for rock-steady quad overlay
        const alpha = 0.38;
        liveDetect.smoothedCorners = liveDetect.smoothedCorners.map((p, i) => ({
          x: p.x + (corners[i].x - p.x) * alpha,
          y: p.y + (corners[i].y - p.y) * alpha
        }));
      }
    } else if (now - liveDetect.lastDetectedAt > 450) {
      liveDetect.smoothedCorners = null;
      liveDetect.stableSince = 0;
      liveDetect.holdProgress = 0;
    }

    // Status pill & Auto-capture state machine
    if (now < liveDetect.capturedBannerUntil) {
      setCamStatus('Captured', 'state-captured');
    } else if (liveDetect.waitForPageChange) {
      setCamStatus('Next page ready', '');
    } else if (!detected || confidence < 0.36) {
      liveDetect.stableSince = 0;
      liveDetect.holdProgress = 0;
      setCamStatus(state.autoCapture ? 'Searching' : 'Manual mode', '');
    } else {
      const area = quadAreaNorm(liveDetect.smoothedCorners);
      if (area < 0.14) {
        liveDetect.stableSince = 0;
        liveDetect.holdProgress = 0;
        setCamStatus('Move closer', 'state-warn');
      } else if (!state.autoCapture) {
        liveDetect.stableSince = 0;
        liveDetect.holdProgress = 0;
        setCamStatus('Document found — tap shutter', 'state-hold');
      } else if (confidence < 0.44 || (quality && (quality.isBlurry || quality.isDark))) {
        liveDetect.stableSince = 0;
        liveDetect.holdProgress = 0;
        setCamStatus(quality && quality.isDark ? 'Need more light' : 'Hold steady to focus', 'state-warn');
      } else {
        // Check corner stability across frames (~1s lock)
        if (!liveDetect.lastStableCorners || maxCornerDelta(liveDetect.smoothedCorners, liveDetect.lastStableCorners) > 0.024) {
          liveDetect.lastStableCorners = liveDetect.smoothedCorners.map((p) => ({ x: p.x, y: p.y }));
          liveDetect.stableSince = now;
        }
        const elapsed = now - liveDetect.stableSince;
        liveDetect.holdProgress = Math.min(1, elapsed / 950);
        setCamStatus('Hold still', 'state-hold');

        if (elapsed >= 950 && !state.isCapturing) {
          liveDetect.waitForPageChange = true;
          liveDetect.lastCaptureSignature = signature;
          liveDetect.lastCaptureCorners = liveDetect.smoothedCorners.map((p) => ({ x: p.x, y: p.y }));
          liveDetect.lostFramesAfterCapture = 0;
          liveDetect.stableSince = 0;
          liveDetect.holdProgress = 0;
          liveDetect.capturedBannerUntil = performance.now() + 950;
          setCamStatus('Captured', 'state-captured');
          captureLiveFrame({ isAuto: true, hintCorners: liveDetect.lastCaptureCorners, hintConfidence: confidence });
        }
      }
    }

    scheduleOverlayDraw();
  }

  function tickLiveDetect() {
    if (!state.cameraStream || state.activeView !== 'camera') return;
    if (liveDetect.inFlight || state.isCapturing) return;
    const video = $('camera-video');
    if (!video || !video.videoWidth || !video.videoHeight || video.readyState < 2) return;

    const maxDim = 320;
    const scale = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
    const pw = Math.max(64, Math.round(video.videoWidth * scale));
    const ph = Math.max(64, Math.round(video.videoHeight * scale));

    if (!liveDetect.probeCanvas) {
      liveDetect.probeCanvas = document.createElement('canvas');
      liveDetect.probeCtx = liveDetect.probeCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (liveDetect.probeCanvas.width !== pw || liveDetect.probeCanvas.height !== ph) {
      liveDetect.probeCanvas.width = pw;
      liveDetect.probeCanvas.height = ph;
    }

    liveDetect.probeCtx.drawImage(video, 0, 0, pw, ph);
    const imgData = liveDetect.probeCtx.getImageData(0, 0, pw, ph);
    liveDetect.inFlight = true;
    const seq = ++liveDetect.seq;

    if (liveDetect.worker) {
      const buf = imgData.data.buffer;
      liveDetect.worker.postMessage({ type: 'detect', seq, width: pw, height: ph, buffer: buf }, [buf]);
    } else {
      // Fallback if Worker is unavailable
      const det = CVEngine.detectCornersFromRGBA(imgData.data, pw, ph);
      const quality = CVEngine.analyzeCaptureQualityRGBA(imgData.data, pw, ph);
      handleLiveDetectResult({ seq, ...det, quality, signature: null });
    }
  }

  function startLiveDetectLoop() {
    stopLiveDetectLoop();
    if (typeof Worker !== 'undefined') {
      try {
        liveDetect.worker = new Worker('./js/detect-worker.js');
        liveDetect.worker.onmessage = (e) => {
          if (e.data && e.data.type === 'result') handleLiveDetectResult(e.data);
          else liveDetect.inFlight = false;
        };
        liveDetect.worker.onerror = () => {
          liveDetect.inFlight = false;
          if (liveDetect.worker) { liveDetect.worker.terminate(); liveDetect.worker = null; }
        };
      } catch (_) {
        liveDetect.worker = null;
      }
    }
    liveDetect.smoothedCorners = null;
    liveDetect.lastStableCorners = null;
    liveDetect.stableSince = 0;
    liveDetect.holdProgress = 0;
    liveDetect.waitForPageChange = false;
    liveDetect.capturedBannerUntil = 0;
    setCamStatus(state.autoCapture ? 'Searching' : 'Manual mode', '');
    // ~9 fps (110ms) with strict 1-frame-in-flight guard
    liveDetect.timerId = setInterval(tickLiveDetect, 110);
  }

  function stopLiveDetectLoop() {
    if (liveDetect.timerId) {
      clearInterval(liveDetect.timerId);
      liveDetect.timerId = null;
    }
    if (liveDetect.rafId) {
      cancelAnimationFrame(liveDetect.rafId);
      liveDetect.rafId = null;
    }
    if (liveDetect.worker) {
      liveDetect.worker.terminate();
      liveDetect.worker = null;
    }
    releaseCanvas(liveDetect.probeCanvas);
    liveDetect.probeCanvas = null;
    liveDetect.probeCtx = null;
    liveDetect.inFlight = false;
    liveDetect.smoothedCorners = null;
    liveDetect.holdProgress = 0;
    const overlay = $('camera-overlay');
    if (overlay) releaseCanvas(overlay);
    const guide = $('camera-guide-frame');
    if (guide) guide.classList.remove('hidden');
  }

  // ==================== LIVE CAMERA (4K IDEAL + IMAGECAPTURE + TORCH + FOCUS) ====================
  function grabVideoFrameCanvas(video, maxSide = MAX_RAW_SIDE) {
    let w = video.videoWidth;
    let h = video.videoHeight;
    if (maxSide > 0 && Math.max(w, h) > maxSide) {
      const s = maxSide / Math.max(w, h);
      w = Math.round(w * s);
      h = Math.round(h * s);
    }
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(video, 0, 0, w, h);
    return c;
  }

  function showHdOfferBanner(w, h) {
    $('cam-hd-banner-text').textContent = `Camera frame is ${w}×${h}. Switch to Native HD Mode for sharper text?`;
    $('cam-hd-banner').classList.remove('hidden');
  }

  async function openCamera(forceLive = false) {
    state.camCapturedCount = 0;
    state.isCapturing = false;
    updateCamBadge();

    // Respect remembered HD Mode preference unless explicitly forcing live view
    if (!forceLive && getHdModePref() === '1') {
      $('input-native-camera').click();
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('input-native-camera').click();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 3840 },
          height: { ideal: 2160 }
        },
        audio: false
      });
      state.cameraStream = stream;
      const track = stream.getVideoTracks()[0] || null;
      state.cameraTrack = track;
      state.torchOn = false;

      // Feature-detect continuous focus and torch via track.getCapabilities()
      let supportsTorch = false;
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities() || {};
          if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous') && typeof track.applyConstraints === 'function') {
            track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
          }
          supportsTorch = Boolean(caps.torch);
        } catch (_) {}
      }

      const torchBtn = $('btn-camera-torch');
      torchBtn.classList.toggle('hidden', !supportsTorch);
      torchBtn.classList.remove('torch-on');
      $('cam-hd-banner').classList.add('hidden');

      const video = $('camera-video');
      video.srcObject = stream;
      await video.play();
      showView('camera');
      startLiveDetectLoop();
    } catch (_) {
      showToast('Opening native camera…');
      $('input-native-camera').click();
    }
  }

  function stopCamera() {
    stopLiveDetectLoop();
    if (state.torchOn && state.cameraTrack && typeof state.cameraTrack.applyConstraints === 'function') {
      state.cameraTrack.applyConstraints({ advanced: [{ torch: false }] }).catch(() => {});
    }
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    state.cameraTrack = null;
    state.torchOn = false;
    state.isCapturing = false;
    $('btn-camera-torch').classList.add('hidden');
    $('btn-camera-torch').classList.remove('torch-on');
    $('cam-hd-banner').classList.add('hidden');
    $('camera-video').srcObject = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.cameraStream) {
      stopCamera();
      if (state.activeView === 'camera') {
        if (state.pendingQueue.length > 0) processNextInQueue();
        else if (state.activeDocId) { renderWorkspace(); showView('workspace'); }
        else { renderLibrary(); showView('library'); }
      }
    }
  });

  function updateCamBadge(lastThumbUrl = null) {
    const has = state.camCapturedCount > 0;
    $('btn-cam-done').classList.toggle('hidden', !has);
    $('cam-spacer').classList.toggle('hidden', has);
    $('cam-captured-count').textContent = state.camCapturedCount;
    if (lastThumbUrl) {
      $('cam-last-thumb').src = lastThumbUrl;
    } else if (!has) {
      $('cam-last-thumb').removeAttribute('src');
    }
  }

  $('btn-open-camera').addEventListener('click', () => openCamera(false));
  $('btn-camera-close').addEventListener('click', () => {
    stopCamera();
    if (state.pendingQueue.length > 0) processNextInQueue();
    else if (state.activeDocId) { renderWorkspace(); showView('workspace'); }
    else { renderLibrary(); showView('library'); }
  });

  $('btn-camera-torch').addEventListener('click', async () => {
    const track = state.cameraTrack;
    if (!track || typeof track.applyConstraints !== 'function') return;
    const next = !state.torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] });
      state.torchOn = next;
      $('btn-camera-torch').classList.toggle('torch-on', next);
    } catch (_) {
      showToast('Torch unavailable on this camera');
    }
  });

  $('btn-camera-native').addEventListener('click', () => {
    setHdModePref('1');
    stopCamera();
    if (state.activeDocId) showView('workspace');
    else showView('library');
    $('input-native-camera').click();
  });

  $('btn-hd-banner-use').addEventListener('click', () => {
    setHdModePref('1');
    stopCamera();
    if (state.activeDocId) showView('workspace');
    else showView('library');
    showToast('HD Mode saved — tap HD Cam anytime to switch back');
    $('input-native-camera').click();
  });

  $('btn-hd-banner-keep').addEventListener('click', () => {
    setHdModePref('0');
    state.hdBannerDismissed = true;
    $('cam-hd-banner').classList.add('hidden');
    showToast('Keeping Live Camera');
  });

  async function captureLiveFrame(opts = {}) {
    const video = $('camera-video');
    if (state.isCapturing || !video.videoWidth) return;
    state.isCapturing = true;

    // Tactile camera shutter flash
    const flash = $('camera-flash');
    flash.classList.add('flash');
    requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove('flash')));

    let rawCanvas = null;
    try {
      let origW = 0;
      let origH = 0;

      // Prefer ImageCapture.takePhoto() for full-sensor resolution when supported
      if (state.cameraTrack && typeof window.ImageCapture === 'function') {
        try {
          const ic = new window.ImageCapture(state.cameraTrack);
          if (typeof ic.takePhoto === 'function') {
            const photoBlob = await ic.takePhoto();
            const decoded = await blobToCanvasWithMeta(photoBlob, MAX_RAW_SIDE);
            rawCanvas = decoded.canvas;
            origW = decoded.origW;
            origH = decoded.origH;
          }
        } catch (_) {
          // Graceful fallback to live video frame
        }
      }

      if (!rawCanvas) {
        origW = video.videoWidth;
        origH = video.videoHeight;
        rawCanvas = grabVideoFrameCanvas(video, MAX_RAW_SIDE);
      }

      // Offer Native HD Mode if frame long side is under 2500px and user hasn't decided yet
      if (Math.max(origW, origH) < 2500 && getHdModePref() === null && !state.hdBannerDismissed) {
        showHdOfferBanner(origW, origH);
      }

      // Blur (Laplacian variance) & darkness quality check
      const quality = CVEngine.analyzeCaptureQuality(rawCanvas);
      if (quality.isBlurry || quality.isDark) {
        const keep = await promptQualityWarning(rawCanvas, quality);
        if (!keep) {
          releaseCanvas(rawCanvas);
          rawCanvas = null;
          liveDetect.waitForPageChange = false;
          state.isCapturing = false;
          return;
        }
      }

      // Store immutable raw JPEG 0.95 (max 3500px) once and release canvas immediately
      const camThumb = makeThumbDataUrl(rawCanvas, 120, 0.70);
      const rawBlob = await canvasToJpgBlob(rawCanvas, RAW_JPEG_QUALITY, MAX_RAW_SIDE);
      releaseCanvas(rawCanvas);
      rawCanvas = null;

      if (rawBlob) {
        state.pendingQueue.push({
          rawBlob,
          hintCorners: opts.hintCorners || null,
          hintConfidence: opts.hintConfidence || 0
        });
        state.camCapturedCount++;
        updateCamBadge(camThumb);

        // In Retake mode, replace that page immediately after 1 capture
        if (state.retakeIndex >= 0) {
          stopCamera();
          await processNextInQueue();
          return;
        }
        showToast(opts.isAuto ? `Auto-captured page ${state.camCapturedCount}` : `Captured page ${state.camCapturedCount}`);
      }
    } catch (_) {
      releaseCanvas(rawCanvas);
      showToast('Capture failed — try again');
    } finally {
      state.isCapturing = false;
    }
  }

  $('btn-shutter').addEventListener('click', () => captureLiveFrame({ isAuto: false }));

  $('btn-cam-done').addEventListener('click', () => {
    stopCamera();
    processNextInQueue();
  });

  // ==================== FULL-RES PROCESSING WORKER (OFF-MAIN-THREAD WARP & FILTER) ====================
  const procWorkerPool = {
    worker: null,
    nextId: 1,
    pending: new Map()
  };

  function getProcessWorker() {
    if (procWorkerPool.worker) return procWorkerPool.worker;
    if (typeof Worker === 'undefined') return null;
    try {
      const w = new Worker('./js/process-worker.js');
      w.onmessage = (e) => {
        const msg = e.data;
        if (!msg || !msg.id) return;
        const entry = procWorkerPool.pending.get(msg.id);
        if (!entry) return;
        procWorkerPool.pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || 'Worker error'));
      };
      w.onerror = () => {
        procWorkerPool.pending.forEach((entry) => entry.reject(new Error('Worker crashed')));
        procWorkerPool.pending.clear();
        w.terminate();
        procWorkerPool.worker = null;
      };
      procWorkerPool.worker = w;
      return w;
    } catch (_) {
      return null;
    }
  }

  function rgbaBufferToCanvas(buffer, width, height) {
    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);
    return out;
  }

  async function warpInWorker(sourceCanvas, corners, maxOut = MAX_WARP_SIDE, flattenFolds = false) {
    const worker = getProcessWorker();
    if (!worker) {
      return CVEngine.warpPerspective(sourceCanvas, corners, maxOut, { flattenFolds });
    }
    try {
      const sw = sourceCanvas.width;
      const sh = sourceCanvas.height;
      const imgData = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
      const buf = imgData.data.buffer;
      const id = procWorkerPool.nextId++;
      const res = await new Promise((resolve, reject) => {
        procWorkerPool.pending.set(id, { resolve, reject });
        worker.postMessage(
          { type: 'warp', id, width: sw, height: sh, corners, maxOut, flattenFolds, buffer: buf },
          [buf]
        );
      });
      return rgbaBufferToCanvas(res.buffer, res.width, res.height);
    } catch (_) {
      return CVEngine.warpPerspective(sourceCanvas, corners, maxOut, { flattenFolds });
    }
  }

  async function filterInWorker(sourceCanvas, filter, brightness = 0, contrast = 0) {
    const worker = getProcessWorker();
    if (!worker) {
      return CVEngine.applyFilter(sourceCanvas, filter, brightness, contrast);
    }
    try {
      const w = sourceCanvas.width;
      const h = sourceCanvas.height;
      const imgData = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
      const buf = imgData.data.buffer;
      const id = procWorkerPool.nextId++;
      const res = await new Promise((resolve, reject) => {
        procWorkerPool.pending.set(id, { resolve, reject });
        worker.postMessage(
          { type: 'filter', id, width: w, height: h, filter, brightness, contrast, buffer: buf },
          [buf]
        );
      });
      return rgbaBufferToCanvas(res.buffer, res.width, res.height);
    } catch (_) {
      return CVEngine.applyFilter(sourceCanvas, filter, brightness, contrast);
    }
  }

  async function warpAndFilterInWorker(sourceCanvas, corners, maxOut, flattenFolds, filter, brightness = 0, contrast = 0) {
    const worker = getProcessWorker();
    if (!worker) {
      const warped = CVEngine.warpPerspective(sourceCanvas, corners, maxOut, { flattenFolds });
      const finalC = CVEngine.applyFilter(warped, filter, brightness, contrast);
      releaseCanvas(warped);
      return finalC;
    }
    try {
      const sw = sourceCanvas.width;
      const sh = sourceCanvas.height;
      const imgData = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
      const buf = imgData.data.buffer;
      const id = procWorkerPool.nextId++;
      const res = await new Promise((resolve, reject) => {
        procWorkerPool.pending.set(id, { resolve, reject });
        worker.postMessage(
          { type: 'warpAndFilter', id, width: sw, height: sh, corners, maxOut, flattenFolds, filter, brightness, contrast, buffer: buf },
          [buf]
        );
      });
      return rgbaBufferToCanvas(res.buffer, res.width, res.height);
    } catch (_) {
      const warped = CVEngine.warpPerspective(sourceCanvas, corners, maxOut, { flattenFolds });
      const finalC = CVEngine.applyFilter(warped, filter, brightness, contrast);
      releaseCanvas(warped);
      return finalC;
    }
  }

  // ==================== QUEUE & EDIT FLOW (SCAN -> AUTO-CROP -> AUTO-MAGIC -> TRAY) ====================
  async function processNextInQueue() {
    releaseEditorCanvases(true);

    if (state.pendingQueue.length === 0) {
      hideProgress();
      state.retakeIndex = -1;
      state.insertAtIndex = -1;
      if (state.activeDocId) {
        renderWorkspace();
        showView('workspace');
      } else {
        renderLibrary();
        showView('library');
      }
      return;
    }

    const doc = ensureActiveDoc();
    const isRetake = state.retakeIndex >= 0 && state.retakeIndex < state.pages.length;
    const isInsert = !isRetake && state.insertAtIndex >= 0 && state.insertAtIndex <= state.pages.length;

    const nextItem = state.pendingQueue.shift();
    const rawBlob = nextItem.rawBlob;
    state.currentRawBlob = rawBlob;
    state.currentRotation = 0;

    try {
      showProgress(state.pendingQueue.length > 0
        ? `Auto-enhancing (${state.pendingQueue.length + 1} left)…`
        : 'Auto-cropping & enhancing…');

      const decoded = await blobToCanvasWithMeta(rawBlob, MAX_RAW_SIDE);
      state.currentBaseRawCanvas = decoded.canvas;
      state.currentRawCanvas = state.currentBaseRawCanvas;

      const res = CVEngine.detectDocumentCorners(state.currentRawCanvas);
      const corners = res.corners;
      const confidence = Math.max(res.confidence || 0, nextItem.hintConfidence || 0);
      const confident = res.detected && confidence >= 0.48;

      // Streamlined UX: auto-crop + auto-Magic straight into Page Tray when confidence is good!
      // Only interrupt with manual Crop screen when detection confidence is low.
      if (confident && !nextItem.forceManualCrop) {
        const finalC = await warpAndFilterInWorker(
          state.currentRawCanvas,
          corners,
          MAX_WARP_SIDE,
          false,
          'magic',
          0,
          0
        );
        const [finalBlob, thumbBlob] = await Promise.all([
          canvasToJpgBlob(finalC, 0.92),
          canvasToJpgBlob(finalC, 0.76, 360)
        ]);
        const thumbDataUrl = makeThumbDataUrl(finalC, 360, 0.74);
        releaseCanvas(finalC);

        const existingId = isRetake ? state.pages[state.retakeIndex].id : null;
        const pageObj = {
          id: existingId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          docId: doc.id,
          thumbDataUrl,
          corners: corners.map((p) => ({ ...p })),
          rotation: 0,
          filter: 'magic',
          brightness: 0,
          contrast: 0,
          flattenFolds: false
        };
        if (!window.ClearScanStore) {
          pageObj._fallbackRawBlob = rawBlob;
          pageObj._fallbackFinalBlob = finalBlob;
        }

        let saveOrder;
        if (isRetake) {
          saveOrder = state.retakeIndex;
          state.pages[saveOrder] = pageObj;
          state.retakeIndex = -1;
          showToast(`Page ${saveOrder + 1} retaken`);
        } else if (isInsert) {
          saveOrder = state.insertAtIndex;
          state.pages.splice(saveOrder, 0, pageObj);
          state.insertAtIndex = saveOrder + 1;
        } else {
          saveOrder = state.pages.length;
          state.pages.push(pageObj);
        }

        if (window.ClearScanStore) {
          await ClearScanStore.savePage(doc.id, { ...pageObj, rawBlob, finalBlob, thumbBlob }, saveOrder);
          if (isInsert) await ClearScanStore.syncPageOrder(doc.id, state.pages);
        }
        await syncActiveDocMeta(saveOrder === 0 ? (thumbBlob || finalBlob) : null);

        await processNextInQueue();
        return;
      }

      // Low confidence -> open 4-corner Cropper so user can verify/adjust corners
      hideProgress();
      state.editingIndex = isRetake ? state.retakeIndex : -1;
      state.retakeIndex = -1;
      state.currentCorners = corners;
      state.currentDetected = res.detected;
      state.currentFilter = 'magic';
      state.currentBrightness = 0;
      state.currentContrast = 0;
      state.currentFlattenFolds = false;
      openCropView();
    } catch (_) {
      hideProgress();
      showToast('Could not open photo');
      await processNextInQueue();
    }
  }

  async function editExistingPage(idx, targetView = 'filter') {
    const page = state.pages[idx];
    if (!page) return;
    releaseEditorCanvases(true);

    const blobs = await getPageBlobs(page);
    if (!blobs.rawBlob) {
      showToast('Original photo unavailable');
      return;
    }

    try {
      showProgress('Loading page…');
      state.editingIndex = idx;
      state.currentRawBlob = blobs.rawBlob;
      state.currentRotation = ((page.rotation || 0) % 360 + 360) % 360;
      const decoded = await blobToCanvasWithMeta(blobs.rawBlob, MAX_RAW_SIDE);
      state.currentBaseRawCanvas = decoded.canvas;
      rebuildRotatedRawCanvas();
      state.currentCorners = page.corners.map((p) => ({ ...p }));
      state.currentDetected = true;
      state.currentFilter = page.filter === 'soft' ? 'lighten' : page.filter;
      state.currentBrightness = page.brightness;
      state.currentContrast = page.contrast;
      state.currentFlattenFolds = page.flattenFolds === true;

      if (targetView === 'crop') {
        hideProgress();
        openCropView();
      } else {
        await warpCurrentForFilter();
        hideProgress();
        openFilterView();
      }
    } catch (_) {
      hideProgress();
      releaseEditorCanvases(true);
      showToast('Could not load page');
    }
  }

  // ==================== 60FPS 4-CORNER + EDGE-MIDPOINT CROPPER ====================
  const cropCanvas = $('crop-canvas');
  const cropCtx = cropCanvas.getContext('2d');
  const loupeCanvas = $('loupe-canvas');
  const loupeCtx = loupeCanvas.getContext('2d');
  let dragMode = null; // { type: 'corner' | 'edge', index: 0..3, startPos, startCorners }
  let cropDisplayRect = { w: 1, h: 1 };
  let cropRafId = null;

  function updateDetectBadge(isAuto) {
    const badge = $('crop-detect-badge');
    if (isAuto) {
      badge.textContent = 'Auto-detected';
      badge.classList.remove('manual');
    } else {
      badge.textContent = 'Manual adjust';
      badge.classList.add('manual');
    }
  }

  function openCropView() {
    showView('crop');
    const remaining = state.pendingQueue.length;
    $('crop-title').textContent = remaining > 0 ? `Adjust Corners (+${remaining} more)` : 'Adjust Corners';
    $('btn-crop-batch-auto').classList.toggle('hidden', remaining === 0);
    $('btn-crop-reset').classList.toggle('hidden', remaining > 0);
    updateDetectBadge(state.currentDetected);

    requestAnimationFrame(() => {
      sizeCropCanvas();
      drawCropOverlay();
    });
  }

  function sizeCropCanvas() {
    const stage = $('crop-stage');
    const raw = state.currentRawCanvas;
    if (!raw) return;
    const maxW = Math.max(120, stage.clientWidth - 32);
    const maxH = Math.max(120, stage.clientHeight - 32);
    const scale = Math.min(maxW / raw.width, maxH / raw.height);
    const dw = Math.max(100, Math.round(raw.width * scale));
    const dh = Math.max(100, Math.round(raw.height * scale));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cropCanvas.style.width = `${dw}px`;
    cropCanvas.style.height = `${dh}px`;
    cropCanvas.width = Math.round(dw * dpr);
    cropCanvas.height = Math.round(dh * dpr);
    cropCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cropDisplayRect = { w: dw, h: dh };
  }

  function drawCropOverlay() {
    cropRafId = null;
    const { w, h } = cropDisplayRect;
    const pts = state.currentCorners.map((p) => ({ x: p.x * w, y: p.y * h }));

    cropCtx.clearRect(0, 0, w, h);
    cropCtx.drawImage(state.currentRawCanvas, 0, 0, w, h);

    // Dim outside quad
    cropCtx.save();
    cropCtx.fillStyle = 'rgba(6, 10, 20, 0.52)';
    cropCtx.beginPath();
    cropCtx.rect(0, 0, w, h);
    cropCtx.moveTo(pts[0].x, pts[0].y);
    cropCtx.lineTo(pts[3].x, pts[3].y);
    cropCtx.lineTo(pts[2].x, pts[2].y);
    cropCtx.lineTo(pts[1].x, pts[1].y);
    cropCtx.closePath();
    cropCtx.fill('evenodd');
    cropCtx.restore();

    // Subtle 3x3 alignment grid inside document
    cropCtx.save();
    cropCtx.strokeStyle = 'rgba(45, 212, 191, 0.25)';
    cropCtx.lineWidth = 1;
    for (const t of [1 / 3, 2 / 3]) {
      const topX = pts[0].x + (pts[1].x - pts[0].x) * t;
      const topY = pts[0].y + (pts[1].y - pts[0].y) * t;
      const botX = pts[3].x + (pts[2].x - pts[3].x) * t;
      const botY = pts[3].y + (pts[2].y - pts[3].y) * t;
      cropCtx.beginPath(); cropCtx.moveTo(topX, topY); cropCtx.lineTo(botX, botY); cropCtx.stroke();

      const lX = pts[0].x + (pts[3].x - pts[0].x) * t;
      const lY = pts[0].y + (pts[3].y - pts[0].y) * t;
      const rX = pts[1].x + (pts[2].x - pts[1].x) * t;
      const rY = pts[1].y + (pts[2].y - pts[1].y) * t;
      cropCtx.beginPath(); cropCtx.moveTo(lX, lY); cropCtx.lineTo(rX, rY); cropCtx.stroke();
    }
    cropCtx.restore();

    // Crisp quad border
    cropCtx.strokeStyle = '#2dd4bf';
    cropCtx.lineWidth = 2.5;
    cropCtx.beginPath();
    cropCtx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < 4; i++) cropCtx.lineTo(pts[i].x, pts[i].y);
    cropCtx.closePath();
    cropCtx.stroke();

    // Edge midpoint handles (CamScanner-style edge bars)
    for (let i = 0; i < 4; i++) {
      const a = pts[i], b = pts[(i + 1) % 4];
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      const active = dragMode && dragMode.type === 'edge' && dragMode.index === i;
      cropCtx.beginPath();
      cropCtx.arc(mx, my, active ? 9 : 6.5, 0, Math.PI * 2);
      cropCtx.fillStyle = active ? '#2dd4bf' : '#ffffff';
      cropCtx.fill();
      cropCtx.lineWidth = 2;
      cropCtx.strokeStyle = '#0d9488';
      cropCtx.stroke();
    }

    // 4 Corner handles
    pts.forEach((p, idx) => {
      const active = dragMode && dragMode.type === 'corner' && dragMode.index === idx;
      cropCtx.beginPath();
      cropCtx.arc(p.x, p.y, active ? 15 : 11.5, 0, Math.PI * 2);
      cropCtx.fillStyle = active ? 'rgba(45, 212, 191, 0.95)' : 'rgba(13, 148, 136, 0.9)';
      cropCtx.fill();
      cropCtx.lineWidth = 3;
      cropCtx.strokeStyle = '#ffffff';
      cropCtx.stroke();
    });
  }

  function scheduleCropDraw() {
    if (!cropRafId) cropRafId = requestAnimationFrame(drawCropOverlay);
  }

  function drawLoupe(normPt) {
    const raw = state.currentRawCanvas;
    const lw = loupeCanvas.width;
    const lh = loupeCanvas.height;

    // Auto-flip loupe to opposite side so user's finger NEVER blocks it!
    loupeCanvas.classList.toggle('right-side', normPt.x < 0.48 && normPt.y < 0.52);

    const srcSize = Math.min(raw.width, raw.height) * 0.16;
    const sx = normPt.x * raw.width - srcSize * 0.5;
    const sy = normPt.y * raw.height - srcSize * 0.5;

    loupeCtx.clearRect(0, 0, lw, lh);
    loupeCtx.fillStyle = '#000';
    loupeCtx.fillRect(0, 0, lw, lh);
    loupeCtx.drawImage(raw, sx, sy, srcSize, srcSize, 0, 0, lw, lh);

    // Crosshair + center dot
    loupeCtx.strokeStyle = '#2dd4bf';
    loupeCtx.lineWidth = 1.6;
    loupeCtx.beginPath();
    loupeCtx.moveTo(lw / 2 - 18, lh / 2);
    loupeCtx.lineTo(lw / 2 + 18, lh / 2);
    loupeCtx.moveTo(lw / 2, lh / 2 - 18);
    loupeCtx.lineTo(lw / 2, lh / 2 + 18);
    loupeCtx.stroke();

    loupeCtx.beginPath();
    loupeCtx.arc(lw / 2, lh / 2, 3, 0, Math.PI * 2);
    loupeCtx.fillStyle = '#ffffff';
    loupeCtx.fill();
  }

  function getPointerPos(e) {
    const rect = cropCanvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
    };
  }

  function onCropPointerDown(e) {
    const pos = getPointerPos(e);
    // 1. Check 4 corners first (generous hit radius)
    let bestCorner = -1, bestDist = 0.11;
    state.currentCorners.forEach((c, idx) => {
      const d = Math.hypot(c.x - pos.x, c.y - pos.y);
      if (d < bestDist) { bestDist = d; bestCorner = idx; }
    });

    if (bestCorner !== -1) {
      dragMode = { type: 'corner', index: bestCorner };
      loupeCanvas.classList.remove('hidden');
      drawLoupe(state.currentCorners[bestCorner]);
      updateDetectBadge(false);
      scheduleCropDraw();
      return;
    }

    // 2. Check 4 edge midpoints
    let bestEdge = -1, bestEdgeDist = 0.09;
    for (let i = 0; i < 4; i++) {
      const a = state.currentCorners[i];
      const b = state.currentCorners[(i + 1) % 4];
      const d = Math.hypot((a.x + b.x) * 0.5 - pos.x, (a.y + b.y) * 0.5 - pos.y);
      if (d < bestEdgeDist) { bestEdgeDist = d; bestEdge = i; }
    }

    if (bestEdge !== -1) {
      dragMode = {
        type: 'edge',
        index: bestEdge,
        startPos: pos,
        startCorners: state.currentCorners.map((p) => ({ ...p }))
      };
      updateDetectBadge(false);
      scheduleCropDraw();
    }
  }

  function onCropPointerMove(e) {
    if (!dragMode) return;
    e.preventDefault();
    const pos = getPointerPos(e);

    if (dragMode.type === 'corner') {
      state.currentCorners[dragMode.index] = pos;
      drawLoupe(pos);
    } else if (dragMode.type === 'edge') {
      const dx = pos.x - dragMode.startPos.x;
      const dy = pos.y - dragMode.startPos.y;
      const i1 = dragMode.index;
      const i2 = (dragMode.index + 1) % 4;
      state.currentCorners[i1] = {
        x: Math.max(0, Math.min(1, dragMode.startCorners[i1].x + dx)),
        y: Math.max(0, Math.min(1, dragMode.startCorners[i1].y + dy))
      };
      state.currentCorners[i2] = {
        x: Math.max(0, Math.min(1, dragMode.startCorners[i2].x + dx)),
        y: Math.max(0, Math.min(1, dragMode.startCorners[i2].y + dy))
      };
    }
    scheduleCropDraw();
  }

  function onCropPointerUp() {
    if (dragMode) {
      dragMode = null;
      loupeCanvas.classList.add('hidden');
      scheduleCropDraw();
    }
  }

  cropCanvas.addEventListener('mousedown', onCropPointerDown);
  window.addEventListener('mousemove', onCropPointerMove);
  window.addEventListener('mouseup', onCropPointerUp);
  cropCanvas.addEventListener('touchstart', onCropPointerDown, { passive: true });
  window.addEventListener('touchmove', onCropPointerMove, { passive: false });
  window.addEventListener('touchend', onCropPointerUp);
  window.addEventListener('resize', () => {
    if (state.activeView === 'crop') {
      sizeCropCanvas();
      drawCropOverlay();
    }
  });

  $('btn-crop-cancel').addEventListener('click', () => {
    state.pendingQueue = [];
    releaseEditorCanvases(true);
    if (state.activeDocId && state.pages.length > 0) {
      renderWorkspace();
      showView('workspace');
    } else if (state.activeDocId && state.pages.length === 0) {
      // Drop unused empty auto-created doc if user cancelled before saving any page
      const emptyId = state.activeDocId;
      state.docs = state.docs.filter((d) => d.id !== emptyId);
      state.activeDocId = null;
      if (window.ClearScanStore) ClearScanStore.deleteDoc(emptyId);
      renderLibrary();
      showView('library');
    } else {
      renderLibrary();
      showView('library');
    }
  });

  $('btn-crop-reset').addEventListener('click', () => {
    const res = CVEngine.detectDocumentCorners(state.currentRawCanvas);
    state.currentCorners = res.corners;
    state.currentDetected = res.detected;
    updateDetectBadge(res.detected);
    drawCropOverlay();
    showToast(res.detected ? 'Corners auto-detected' : 'Could not lock border — adjust manually');
  });

  // Batch Auto-Scan All queued pages sequentially (1 canvas alive at a time for iOS RAM safety!)
  $('btn-crop-batch-auto').addEventListener('click', async () => {
    const items = [{
      rawBlob: state.currentRawBlob,
      rotation: state.currentRotation,
      corners: state.currentCorners.map((p) => ({ ...p }))
    }];
    while (state.pendingQueue.length > 0) {
      const qItem = state.pendingQueue.shift();
      items.push({ rawBlob: qItem.rawBlob, rotation: 0, corners: null });
    }
    releaseEditorCanvases(true);

    showToast(`Auto-scanning ${items.length} pages into 1 PDF…`);
    await new Promise((r) => setTimeout(r, 20));

    const doc = ensureActiveDoc();
    let firstCoverBlob = null;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let baseRaw = null, rawC = null, finalC = null;
      try {
        const decoded = await blobToCanvasWithMeta(item.rawBlob, MAX_RAW_SIDE);
        baseRaw = decoded.canvas;
        rawC = item.rotation ? CVEngine.rotateCanvas(baseRaw, item.rotation) : baseRaw;
        const corners = item.corners || CVEngine.detectDocumentCorners(rawC).corners;
        finalC = await warpAndFilterInWorker(rawC, corners, MAX_WARP_SIDE, false, 'magic', 0, 0);

        const [finalBlob, thumbBlob] = await Promise.all([
          canvasToJpgBlob(finalC, 0.92),
          canvasToJpgBlob(finalC, 0.76, 360)
        ]);
        const thumbDataUrl = makeThumbDataUrl(finalC, 360, 0.74);

        const pageObj = {
          id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
          docId: doc.id,
          thumbDataUrl,
          corners: corners.map((p) => ({ ...p })),
          rotation: item.rotation || 0,
          filter: 'magic',
          brightness: 0,
          contrast: 0,
          flattenFolds: false
        };
        if (!window.ClearScanStore) {
          pageObj._fallbackRawBlob = item.rawBlob;
          pageObj._fallbackFinalBlob = finalBlob;
        }
        const order = state.pages.length;
        state.pages.push(pageObj);
        if (order === 0) firstCoverBlob = thumbBlob || finalBlob;

        if (window.ClearScanStore) {
          await ClearScanStore.savePage(doc.id, { ...pageObj, rawBlob: item.rawBlob, finalBlob, thumbBlob }, order);
        }
      } catch (_) {
        // Skip broken item gracefully
      } finally {
        releaseCanvas(finalC);
        if (rawC && rawC !== baseRaw) releaseCanvas(rawC);
        releaseCanvas(baseRaw);
      }
    }

    await syncActiveDocMeta(firstCoverBlob);
    showView('workspace');
    renderWorkspace();
    showToast(`${items.length} pages combined into 1 PDF!`);
  });

  $('btn-crop-full').addEventListener('click', () => {
    state.currentCorners = [
      { x: 0.005, y: 0.005 },
      { x: 0.995, y: 0.005 },
      { x: 0.995, y: 0.995 },
      { x: 0.005, y: 0.995 }
    ];
    updateDetectBadge(false);
    drawCropOverlay();
  });

  $('btn-crop-rotate').addEventListener('click', () => {
    state.currentRotation = (state.currentRotation + 90) % 360;
    rebuildRotatedRawCanvas();
    state.currentCorners = rotateCornersCW(state.currentCorners);
    sizeCropCanvas();
    drawCropOverlay();
  });

  async function warpCurrentForFilter() {
    if (state.currentPreviewCanvas && state.currentPreviewCanvas !== state.currentWarpedCanvas) {
      releaseCanvas(state.currentPreviewCanvas);
    }
    releaseCanvas(state.currentWarpedCanvas);
    state.currentWarpedCanvas = await warpInWorker(
      state.currentRawCanvas,
      state.currentCorners,
      MAX_WARP_SIDE,
      state.currentFlattenFolds
    );
    state.currentPreviewCanvas = makeDownscaledCopy(state.currentWarpedCanvas, 780);
  }

  $('btn-crop-apply').addEventListener('click', async () => {
    showToast('Processing scan…');
    await warpCurrentForFilter();
    openFilterView();
  });

  // ==================== STUDIO FILTER VIEW (LIVE THUMBNAILS + WORKER FULL-RES) ====================
  const filterCanvas = $('filter-canvas');
  let filterRaf = null;

  function renderFilterThumbnails() {
    const tiny = makeDownscaledCopy(state.currentPreviewCanvas, 110);
    ['magic', 'lighten', 'gray', 'bw', 'original'].forEach((type) => {
      const thumbEl = document.querySelector(`canvas.filter-thumb[data-thumb="${type}"]`);
      if (!thumbEl) return;
      const rendered = CVEngine.applyFilter(tiny, type, 0, 0);
      const tCtx = thumbEl.getContext('2d');
      tCtx.clearRect(0, 0, thumbEl.width, thumbEl.height);
      tCtx.drawImage(rendered, 0, 0, thumbEl.width, thumbEl.height);
      releaseCanvas(rendered);
    });
    if (tiny !== state.currentPreviewCanvas) releaseCanvas(tiny);
  }

  function openFilterView() {
    state.isComparing = false;
    $('filter-compare-pill').classList.add('hidden');
    $('btn-filter-flatten').classList.toggle('active', state.currentFlattenFolds);
    $('slider-brightness').value = state.currentBrightness;
    $('slider-contrast').value = state.currentContrast;
    $('val-brightness').textContent = state.currentBrightness;
    $('val-contrast').textContent = state.currentContrast;
    $('filter-save-label').textContent = state.pendingQueue.length > 0
      ? `Save & Next (${state.pendingQueue.length} left)`
      : (state.editingIndex >= 0 ? 'Update Page' : 'Save Page');

    // Show "Apply All" when document already has other pages
    const otherPagesCount = state.editingIndex >= 0 ? state.pages.length - 1 : state.pages.length;
    $('btn-filter-apply-all').classList.toggle('hidden', otherPagesCount <= 0);

    document.querySelectorAll('#filter-presets .filter-card').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === state.currentFilter);
    });

    showView('filter');
    requestAnimationFrame(() => {
      renderFilterThumbnails();
      runFilterPreview();
    });
  }

  function runFilterPreview() {
    if (filterRaf) cancelAnimationFrame(filterRaf);
    $('filter-processing').classList.remove('hidden');
    filterRaf = requestAnimationFrame(() => {
      const src = state.currentPreviewCanvas;
      const shown = state.isComparing
        ? src
        : CVEngine.applyFilter(src, state.currentFilter, state.currentBrightness, state.currentContrast);
      filterCanvas.width = shown.width;
      filterCanvas.height = shown.height;
      filterCanvas.getContext('2d').drawImage(shown, 0, 0);
      if (shown !== src) releaseCanvas(shown);
      $('filter-processing').classList.add('hidden');
    });
  }

  document.querySelectorAll('#filter-presets .filter-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.currentFilter = btn.dataset.filter;
      state.isComparing = false;
      $('filter-compare-pill').classList.add('hidden');
      document.querySelectorAll('#filter-presets .filter-card').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
      runFilterPreview();
    });
  });

  $('slider-brightness').addEventListener('input', (e) => {
    state.currentBrightness = Number(e.target.value);
    $('val-brightness').textContent = state.currentBrightness;
    runFilterPreview();
  });

  $('slider-contrast').addEventListener('input', (e) => {
    state.currentContrast = Number(e.target.value);
    $('val-contrast').textContent = state.currentContrast;
    runFilterPreview();
  });

  $('btn-filter-flatten').addEventListener('click', async () => {
    state.currentFlattenFolds = !state.currentFlattenFolds;
    $('btn-filter-flatten').classList.toggle('active', state.currentFlattenFolds);
    $('filter-processing').classList.remove('hidden');
    await warpCurrentForFilter();
    renderFilterThumbnails();
    runFilterPreview();
    showToast(state.currentFlattenFolds ? 'Fold flattening ON' : 'Fold flattening OFF');
  });

  $('btn-filter-compare').addEventListener('click', () => {
    state.isComparing = !state.isComparing;
    $('filter-compare-pill').classList.toggle('hidden', !state.isComparing);
    runFilterPreview();
  });

  $('btn-filter-rotate').addEventListener('click', async () => {
    // Rotate non-destructively from raw (update rotation + corners, re-warp directly from raw)
    $('filter-processing').classList.remove('hidden');
    state.currentRotation = (state.currentRotation + 90) % 360;
    state.currentCorners = rotateCornersCW(state.currentCorners);
    rebuildRotatedRawCanvas();
    await warpCurrentForFilter();
    renderFilterThumbnails();
    runFilterPreview();
  });

  $('btn-filter-back').addEventListener('click', () => openCropView());

  async function saveCurrentFilterPage() {
    $('filter-processing').textContent = 'Enhancing…';
    $('filter-processing').classList.remove('hidden');

    // Render crisp full-resolution output off-main-thread from raw-derived warped canvas
    const finalHighRes = await filterInWorker(
      state.currentWarpedCanvas,
      state.currentFilter,
      state.currentBrightness,
      state.currentContrast
    );

    const [finalBlob, thumbBlob] = await Promise.all([
      canvasToJpgBlob(finalHighRes, 0.92),
      canvasToJpgBlob(finalHighRes, 0.76, 360)
    ]);
    const thumbDataUrl = makeThumbDataUrl(finalHighRes, 360, 0.74);
    releaseCanvas(finalHighRes);

    const doc = ensureActiveDoc();
    const existingId = state.editingIndex >= 0 ? state.pages[state.editingIndex].id : null;
    const rawBlob = state.currentRawBlob;
    const pageObj = {
      id: existingId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      docId: doc.id,
      thumbDataUrl,
      corners: state.currentCorners.map((p) => ({ ...p })),
      rotation: state.currentRotation,
      filter: state.currentFilter,
      brightness: state.currentBrightness,
      contrast: state.currentContrast,
      flattenFolds: state.currentFlattenFolds
    };
    if (!window.ClearScanStore) {
      pageObj._fallbackRawBlob = rawBlob;
      pageObj._fallbackFinalBlob = finalBlob;
    }

    let saveOrder;
    if (state.editingIndex >= 0) {
      saveOrder = state.editingIndex;
      state.pages[state.editingIndex] = pageObj;
    } else {
      saveOrder = state.pages.length;
      state.pages.push(pageObj);
    }

    if (window.ClearScanStore) {
      await ClearScanStore.savePage(doc.id, { ...pageObj, rawBlob, finalBlob, thumbBlob }, saveOrder);
    }
    await syncActiveDocMeta(saveOrder === 0 ? (thumbBlob || finalBlob) : null);
    return { doc, savedIndex: saveOrder };
  }

  $('btn-filter-save').addEventListener('click', async () => {
    const wasEdit = state.editingIndex >= 0;
    await saveCurrentFilterPage();
    showToast(wasEdit ? 'Page updated & saved' : `Page ${state.pages.length} added to PDF`);
    $('filter-processing').classList.add('hidden');
    await processNextInQueue();
  });

  $('btn-filter-apply-all').addEventListener('click', async () => {
    const targetFilter = state.currentFilter;
    const targetBrightness = state.currentBrightness;
    const targetContrast = state.currentContrast;
    const targetFlatten = state.currentFlattenFolds;

    const { doc, savedIndex } = await saveCurrentFilterPage();
    releaseEditorCanvases(false);

    const total = state.pages.length;
    let firstCoverBlob = null;
    for (let i = 0; i < total; i++) {
      if (i === savedIndex) continue;
      const p = state.pages[i];
      $('filter-processing').textContent = `Applying to page ${i + 1}/${total}…`;
      $('filter-processing').classList.remove('hidden');

      let baseRaw = null, rawC = null, finalC = null;
      try {
        const blobs = await getPageBlobs(p);
        if (!blobs.rawBlob) continue;
        const decoded = await blobToCanvasWithMeta(blobs.rawBlob, MAX_RAW_SIDE);
        baseRaw = decoded.canvas;
        rawC = p.rotation ? CVEngine.rotateCanvas(baseRaw, p.rotation) : baseRaw;
        finalC = await warpAndFilterInWorker(
          rawC,
          p.corners,
          MAX_WARP_SIDE,
          targetFlatten,
          targetFilter,
          targetBrightness,
          targetContrast
        );
        const [finalBlob, thumbBlob] = await Promise.all([
          canvasToJpgBlob(finalC, 0.92),
          canvasToJpgBlob(finalC, 0.76, 360)
        ]);
        p.thumbDataUrl = makeThumbDataUrl(finalC, 360, 0.74);
        p.filter = targetFilter;
        p.brightness = targetBrightness;
        p.contrast = targetContrast;
        p.flattenFolds = targetFlatten;
        if (!window.ClearScanStore) p._fallbackFinalBlob = finalBlob;
        if (i === 0) firstCoverBlob = thumbBlob || finalBlob;
        if (window.ClearScanStore) {
          await ClearScanStore.savePage(doc.id, { ...p, rawBlob: blobs.rawBlob, finalBlob, thumbBlob }, i);
        }
      } catch (_) {
        // Keep page untouched on error
      } finally {
        releaseCanvas(finalC);
        if (rawC && rawC !== baseRaw) releaseCanvas(rawC);
        releaseCanvas(baseRaw);
      }
    }

    await syncActiveDocMeta(firstCoverBlob);
    $('filter-processing').textContent = 'Enhancing…';
    $('filter-processing').classList.add('hidden');
    showToast(`Applied ${FILTER_LABELS[targetFilter] || targetFilter} to all ${total} pages`);
    await processNextInQueue();
  });

  // ==================== SMART PDF & JPG EXPORT (iOS PWA + ANDROID APK + DESKTOP) ====================
  const JPG_QUALITY_MAP = { small: 0.78, balanced: 0.89, hd: 0.96 };

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  function syncExportModalUI() {
    const isPdf = state.exportFormat === 'pdf';
    const count = state.pages.length;
    $('pdf-pagesize-group').classList.toggle('hidden', !isPdf);
    $('export-ext').textContent = isPdf ? '.pdf' : (count > 1 ? '_p1.jpg' : '.jpg');
    $('export-summary').textContent = isPdf
      ? `${count} ${count === 1 ? 'page' : 'pages'} • Zero watermark • Offline PDF`
      : `${count} crisp ${count === 1 ? 'JPG image' : 'JPG images'} • Zero watermark`;

    if (isIOS) {
      $('export-ios-hint').classList.remove('hidden');
      $('btn-download-label').textContent = isPdf
        ? 'Save PDF'
        : (count > 1 ? `Save ${count} Images` : 'Save Image');
      $('btn-ios-preview-pdf').classList.toggle('hidden', !isPdf);
    } else {
      $('export-ios-hint').classList.add('hidden');
      $('btn-ios-preview-pdf').classList.add('hidden');
      $('btn-download-label').textContent = isPdf
        ? 'Download PDF'
        : (count > 1 ? `Download ${count} JPGs` : 'Download JPG');
    }
  }

  function openExportModal() {
    if (!state.pages.length) return;
    const doc = getActiveDoc();
    $('pdf-filename').value = doc ? doc.name : makeDefaultDocName();
    syncExportModalUI();
    $('modal-export').classList.remove('hidden');
  }

  $('btn-open-export').addEventListener('click', openExportModal);
  $('btn-export-close').addEventListener('click', () => $('modal-export').classList.add('hidden'));
  $('modal-export').addEventListener('click', (e) => {
    if (e.target === $('modal-export')) $('modal-export').classList.add('hidden');
  });

  document.querySelectorAll('#export-format .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportFormat = btn.dataset.value;
      document.querySelectorAll('#export-format .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      syncExportModalUI();
    });
  });

  document.querySelectorAll('#pdf-pagesize .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportPageSize = btn.dataset.value;
      document.querySelectorAll('#pdf-pagesize .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('#pdf-quality .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportQuality = btn.dataset.value;
      document.querySelectorAll('#pdf-quality .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  function getSafeBaseName() {
    return ($('pdf-filename').value || 'ClearScan_Document')
      .trim()
      .replace(/\.(pdf|jpe?g|png)$/i, '')
      .replace(/[\\/:*?"<>|]/g, '_') || 'ClearScan_Document';
  }

  async function buildCurrentPDF() {
    const filename = `${getSafeBaseName()}.pdf`;
    const sources = state.pages.map((p) => async () => {
      const blobs = await getPageBlobs(p);
      return blobs.finalBlob;
    });
    const blob = await PDFEngine.generatePDFAsync(sources, {
      pageSize: state.exportPageSize,
      quality: state.exportQuality
    });
    return { blob, filename, mime: 'application/pdf' };
  }

  async function buildCurrentJPGs() {
    const base = getSafeBaseName();
    const q = JPG_QUALITY_MAP[state.exportQuality] || 0.89;
    const items = [];
    for (let i = 0; i < state.pages.length; i++) {
      const blobs = await getPageBlobs(state.pages[i]);
      if (!blobs.finalBlob) continue;
      let blob = blobs.finalBlob;
      if (state.exportQuality !== 'balanced') {
        const decoded = await blobToCanvasWithMeta(blobs.finalBlob, MAX_WARP_SIDE);
        blob = await canvasToJpgBlob(decoded.canvas, q);
        releaseCanvas(decoded.canvas);
      }
      const filename = state.pages.length === 1 ? `${base}.jpg` : `${base}_p${i + 1}.jpg`;
      items.push({ blob, filename, mime: 'image/jpeg' });
    }
    return items;
  }

  async function downloadSingleBlob(blob, filename, mime) {
    // 1. Android APK WebView native MediaStore save (PDF -> Downloads, JPG -> Pictures/ClearScan)
    if (typeof window.AndroidBridge !== 'undefined') {
      const dataUrl = await blobToDataUrl(blob);
      if (window.AndroidBridge.saveFileBase64) {
        window.AndroidBridge.saveFileBase64(dataUrl, filename, mime);
        return true;
      }
      if (mime === 'application/pdf' && window.AndroidBridge.savePdfBase64) {
        window.AndroidBridge.savePdfBase64(dataUrl, filename);
        return true;
      }
    }

    // 2. Desktop / Android Chrome standard browser download
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return true;
  }

  async function shareOrSaveFiles(items, preferShare = false) {
    const files = items.map((it) => new File([it.blob], it.filename, { type: it.mime }));

    // Android APK WebView native Share intent (single file)
    if (preferShare && typeof window.AndroidBridge !== 'undefined' && window.AndroidBridge.shareFileBase64 && items.length === 1) {
      const dataUrl = await blobToDataUrl(items[0].blob);
      window.AndroidBridge.shareFileBase64(dataUrl, items[0].filename, items[0].mime);
      return 'shared';
    }

    // On iOS (especially standalone PWA!), <a download> silently does nothing for blobs!
    // Native iOS Share Sheet provides 1-tap "Save to Files" (PDF) & "Save Image" (Apple Photos)!
    if ((preferShare || isIOS) && navigator.canShare && navigator.canShare({ files })) {
      try {
        await navigator.share({
          files,
          title: items.length === 1 ? items[0].filename : `${items.length} Scanned Pages`
        });
        return 'shared';
      } catch (err) {
        if (err && err.name === 'AbortError') return 'cancelled';
        // Fall through to open/download fallback if share failed unexpectedly
      }
    }

    // iOS fallback if Web Share files isn't supported (e.g. older iOS): open blob in viewer tab
    if (isIOS && items.length === 1) {
      const url = URL.createObjectURL(items[0].blob);
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      return 'opened';
    }

    // Desktop & Android Chrome direct download (staggered slightly for multiple JPGs)
    for (let i = 0; i < items.length; i++) {
      await downloadSingleBlob(items[i].blob, items[i].filename, items[i].mime);
      if (items.length > 1 && i < items.length - 1) {
        await new Promise((r) => setTimeout(r, 260));
      }
    }
    return 'downloaded';
  }

  async function exportSinglePageJpg(idx) {
    const page = state.pages[idx];
    if (!page) return;
    const blobs = await getPageBlobs(page);
    if (!blobs.finalBlob) { showToast('Page image unavailable'); return; }
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const filename = `ClearScan_${stamp}_p${idx + 1}.jpg`;
    const res = await shareOrSaveFiles([{ blob: blobs.finalBlob, filename, mime: 'image/jpeg' }], isIOS);
    if (res === 'downloaded') showToast(`Saved ${filename}`);
    else if (res === 'shared') showToast(isIOS ? 'Done!' : `Shared ${filename}`);
    else if (res === 'opened') showToast('Opened image — long press to save');
  }

  $('btn-pdf-download').addEventListener('click', async () => {
    showToast('Preparing export…');
    const items = state.exportFormat === 'pdf'
      ? [await buildCurrentPDF()]
      : await buildCurrentJPGs();
    const res = await shareOrSaveFiles(items, false);
    if (res === 'cancelled') return;
    $('modal-export').classList.add('hidden');
    if (res === 'downloaded') {
      showToast(items.length === 1 ? `Downloaded ${items[0].filename}` : `Downloaded ${items.length} JPG images`);
    } else if (res === 'shared') {
      showToast('Saved / Shared!');
    } else if (res === 'opened') {
      showToast('Opened preview — use Share to Save to Files');
    }
  });

  $('btn-pdf-share').addEventListener('click', async () => {
    showToast('Preparing share…');
    const items = state.exportFormat === 'pdf'
      ? [await buildCurrentPDF()]
      : await buildCurrentJPGs();
    const res = await shareOrSaveFiles(items, true);
    if (res === 'cancelled') return;
    $('modal-export').classList.add('hidden');
    if (res === 'downloaded') {
      showToast(items.length === 1 ? `Downloaded ${items[0].filename}` : `Downloaded ${items.length} JPG images`);
    } else if (res === 'shared') {
      showToast('Shared cleanly!');
    }
  });

  $('btn-ios-preview-pdf').addEventListener('click', async () => {
    const { blob } = await buildCurrentPDF();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    $('modal-export').classList.add('hidden');
  });

  // Expose minimal test hook for automated verification
  window.__ClearScanTest = {
    async loadCanvasForTest(canvas) {
      const rawBlob = await canvasToJpgBlob(canvas, RAW_JPEG_QUALITY, MAX_RAW_SIDE);
      state.pendingQueue.push({ rawBlob });
      await processNextInQueue();
    },
    getState() {
      return {
        activeView: state.activeView,
        docCount: state.docs.length,
        activeDocId: state.activeDocId,
        pageCount: state.pages.length,
        detected: state.currentDetected,
        corners: state.currentCorners,
        rotation: state.currentRotation,
        filter: state.currentFilter,
        flattenFolds: state.currentFlattenFolds,
        exportFormat: state.exportFormat
      };
    }
  };

  // Restore multi-document PDF library from IndexedDB on startup!
  renderLibrary();
  if (window.ClearScanStore) {
    ClearScanStore.requestPersistence();
    ClearScanStore.loadDocs().then((docs) => {
      state.docs = docs;
      renderLibrary();
      if (docs.length > 0) {
        showToast(`${docs.length} saved ${docs.length === 1 ? 'document' : 'documents'} ready`);
      }
    }).catch(() => {});
  }
})();
