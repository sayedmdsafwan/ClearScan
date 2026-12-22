/**
 * ClearScan Studio Controller v1.0.2
 * - Multi-Document PDF Library (keep multiple grouped PDFs saved on-device via IndexedDB)
 * - Auto-updating PWA Service Worker (zero reinstall on iPhone)
 * - 60fps Corner + Edge-Midpoint Cropper with Smart Auto-Flipping Magnifier Loupe
 * - Live Filter Thumbnail Strip + Fold Dewarp + Fast Preview + Before/After Compare
 * - Batch "Auto All" Fast-Scan + Single-PDF Grouping + PDF & JPG Export
 */
(() => {
  'use strict';

  const FILTER_LABELS = {
    magic: 'Magic',
    soft: 'Soft',
    bw: 'Clear B&W',
    gray: 'Gray',
    original: 'Original'
  };

  // ==================== STATE ====================
  const state = {
    docs: [], // [{ id, name, pageCount, thumbDataUrl, createdAt, updatedAt }]
    activeDocId: null,
    pages: [], // pages belonging to activeDocId
    editingIndex: -1,
    pendingQueue: [],
    currentRawCanvas: null,
    currentCorners: null,
    currentDetected: false,
    currentWarpedCanvas: null,
    currentPreviewCanvas: null, // fast <=780px preview canvas for snappy slider response
    currentFilter: 'magic',
    currentBrightness: 0,
    currentContrast: 0,
    currentFlattenFolds: true,
    isComparing: false,
    cameraStream: null,
    camCapturedCount: 0,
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
  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  // ==================== IMAGE LOADING ====================
  function fileToCanvas(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxSide = 2200;
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        if (Math.max(w, h) > maxSide) {
          const s = maxSide / Math.max(w, h);
          w = Math.round(w * s);
          h = Math.round(h * s);
        }
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(c);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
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

  async function syncActiveDocMeta() {
    const doc = getActiveDoc();
    if (!doc) return;
    doc.pageCount = state.pages.length;
    doc.updatedAt = Date.now();
    const firstCanvas = state.pages.length > 0 ? state.pages[0].finalCanvas : null;
    if (firstCanvas) {
      try {
        doc.thumbDataUrl = makeDownscaledCopy(firstCanvas, 320).toDataURL('image/jpeg', 0.72);
      } catch (_) {}
    } else {
      doc.thumbDataUrl = '';
    }
    // Keep most-recently updated document at the top
    state.docs.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (window.ClearScanStore) {
      await ClearScanStore.saveDocMeta(doc, firstCanvas);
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
        ClearScanStore.saveDocMeta(doc, state.pages[0] ? state.pages[0].finalCanvas : null);
      }
    }
    renderWorkspace();
    showView('workspace');
  }

  function renameDocument(docId) {
    const doc = state.docs.find((d) => d.id === docId);
    if (!doc) return;
    const next = prompt('Rename PDF document:', doc.name);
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
    if (!confirm(`Delete "${doc.name}" (${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'})?`)) return;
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

  function renderLibrary() {
    const hasDocs = state.docs.length > 0;
    $('lib-empty-state').classList.toggle('hidden', hasDocs);
    $('docs-container').classList.toggle('hidden', !hasDocs);
    $('docs-count-label').textContent = `${state.docs.length} ${state.docs.length === 1 ? 'Document' : 'Documents'}`;

    const list = $('docs-list');
    list.innerHTML = '';

    state.docs.forEach((doc) => {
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

  $('btn-back-to-lib').addEventListener('click', () => {
    state.activeDocId = null;
    state.pages = [];
    renderLibrary();
    showView('library');
  });

  $('btn-rename-doc').addEventListener('click', () => {
    if (state.activeDocId) renameDocument(state.activeDocId);
  });

  $('btn-lib-new-doc').addEventListener('click', () => {
    const suggested = makeDefaultDocName();
    const name = prompt('Name for new PDF document:', suggested);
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
      thumbWrap.onclick = () => editExistingPage(idx);

      const img = document.createElement('img');
      img.src = page.finalCanvas.toDataURL('image/jpeg', 0.72);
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

      const btnLeft = document.createElement('button');
      btnLeft.className = 'card-mini-btn';
      btnLeft.title = 'Move left';
      btnLeft.disabled = idx === 0;
      btnLeft.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg>';
      btnLeft.onclick = () => movePage(idx, -1);

      const btnRight = document.createElement('button');
      btnRight.className = 'card-mini-btn';
      btnRight.title = 'Move right';
      btnRight.disabled = idx === state.pages.length - 1;
      btnRight.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg>';
      btnRight.onclick = () => movePage(idx, 1);

      const btnImg = document.createElement('button');
      btnImg.className = 'card-mini-btn save-img';
      btnImg.title = 'Save page as JPG image';
      btnImg.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>';
      btnImg.onclick = () => exportSinglePageJpg(idx);

      const btnDel = document.createElement('button');
      btnDel.className = 'card-mini-btn danger';
      btnDel.title = 'Delete page';
      btnDel.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>';
      btnDel.onclick = () => deletePage(idx);

      actions.appendChild(btnLeft);
      actions.appendChild(btnRight);
      actions.appendChild(btnImg);
      actions.appendChild(btnDel);

      card.appendChild(thumbWrap);
      card.appendChild(actions);
      grid.appendChild(card);
    });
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
    const [removed] = state.pages.splice(idx, 1);
    renderWorkspace();
    if (window.ClearScanStore && removed) {
      ClearScanStore.deletePage(removed.id).then(() => {
        if (state.activeDocId) ClearScanStore.syncPageOrder(state.activeDocId, state.pages);
      });
    }
    syncActiveDocMeta();
    showToast('Page removed');
  }

  $('btn-clear-all').addEventListener('click', () => {
    if (state.activeDocId) removeDocument(state.activeDocId);
  });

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
        const canvas = await fileToCanvas(f);
        state.pendingQueue.push(canvas);
      } catch (_) {}
    }
    processNextInQueue();
  });

  $('input-native-camera').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const canvas = await fileToCanvas(file);
      state.pendingQueue.push(canvas);
      processNextInQueue();
    } catch (_) {
      showToast('Could not read photo');
    }
  });

  // ==================== LIVE CAMERA ====================
  async function openCamera() {
    state.camCapturedCount = 0;
    updateCamBadge();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('input-native-camera').click();
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        },
        audio: false
      });
      state.cameraStream = stream;
      const video = $('camera-video');
      video.srcObject = stream;
      await video.play();
      showView('camera');
    } catch (_) {
      showToast('Opening native camera…');
      $('input-native-camera').click();
    }
  }

  function stopCamera() {
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    $('camera-video').srcObject = null;
  }

  function updateCamBadge() {
    const has = state.camCapturedCount > 0;
    $('btn-cam-done').classList.toggle('hidden', !has);
    $('cam-spacer').classList.toggle('hidden', has);
    $('cam-captured-count').textContent = state.camCapturedCount;
  }

  $('btn-open-camera').addEventListener('click', openCamera);
  $('btn-camera-close').addEventListener('click', () => {
    stopCamera();
    if (state.pendingQueue.length > 0) processNextInQueue();
    else if (state.activeDocId) { renderWorkspace(); showView('workspace'); }
    else { renderLibrary(); showView('library'); }
  });

  $('btn-camera-native').addEventListener('click', () => {
    stopCamera();
    if (state.activeDocId) showView('workspace');
    else showView('library');
    $('input-native-camera').click();
  });

  $('btn-shutter').addEventListener('click', () => {
    const video = $('camera-video');
    if (!video.videoWidth) return;

    // Tactile camera shutter flash
    const flash = $('camera-flash');
    flash.classList.add('flash');
    requestAnimationFrame(() => requestAnimationFrame(() => flash.classList.remove('flash')));

    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    state.pendingQueue.push(c);
    state.camCapturedCount++;
    updateCamBadge();
    showToast(`Captured page ${state.camCapturedCount}`);
  });

  $('btn-cam-done').addEventListener('click', () => {
    stopCamera();
    processNextInQueue();
  });

  // ==================== QUEUE & EDIT FLOW ====================
  function processNextInQueue() {
    if (state.pendingQueue.length === 0) {
      if (state.activeDocId) {
        renderWorkspace();
        showView('workspace');
      } else {
        renderLibrary();
        showView('library');
      }
      return;
    }
    ensureActiveDoc();
    state.editingIndex = -1;
    state.currentRawCanvas = state.pendingQueue.shift();
    const res = CVEngine.detectDocumentCorners(state.currentRawCanvas);
    state.currentCorners = res.corners;
    state.currentDetected = res.detected;
    state.currentFilter = 'magic';
    state.currentBrightness = 0;
    state.currentContrast = 0;
    state.currentFlattenFolds = true;
    openCropView();
  }

  function editExistingPage(idx) {
    const page = state.pages[idx];
    state.editingIndex = idx;
    state.currentRawCanvas = page.rawCanvas;
    state.currentCorners = page.corners.map((p) => ({ ...p }));
    state.currentDetected = true;
    state.currentFilter = page.filter;
    state.currentBrightness = page.brightness;
    state.currentContrast = page.contrast;
    state.currentFlattenFolds = page.flattenFolds !== false;
    openCropView();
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

  // Batch Auto-Scan All queued pages with Auto-Crop + Balanced Magic Color!
  $('btn-crop-batch-auto').addEventListener('click', () => {
    const batch = [{ raw: state.currentRawCanvas, corners: state.currentCorners }];
    while (state.pendingQueue.length > 0) {
      const raw = state.pendingQueue.shift();
      const det = CVEngine.detectDocumentCorners(raw);
      batch.push({ raw, corners: det.corners });
    }
    showToast(`Auto-scanning ${batch.length} pages into 1 PDF…`);
    setTimeout(() => {
      const doc = ensureActiveDoc();
      for (const item of batch) {
        const warped = CVEngine.warpPerspective(item.raw, item.corners, 1800, { flattenFolds: true });
        const finalC = CVEngine.applyFilter(warped, 'magic', 0, 0);
        const pageObj = {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          docId: doc.id,
          rawCanvas: item.raw,
          corners: item.corners.map((p) => ({ ...p })),
          warpedCanvas: warped,
          finalCanvas: finalC,
          filter: 'magic',
          brightness: 0,
          contrast: 0,
          flattenFolds: true
        };
        const order = state.pages.length;
        state.pages.push(pageObj);
        if (window.ClearScanStore) ClearScanStore.savePage(doc.id, pageObj, order);
      }
      syncActiveDocMeta();
      showView('workspace');
      renderWorkspace();
      showToast(`${batch.length} pages combined into 1 PDF!`);
    }, 30);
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
    state.currentRawCanvas = CVEngine.rotateCanvas90(state.currentRawCanvas);
    const res = CVEngine.detectDocumentCorners(state.currentRawCanvas);
    state.currentCorners = res.corners;
    state.currentDetected = res.detected;
    updateDetectBadge(res.detected);
    sizeCropCanvas();
    drawCropOverlay();
  });

  function warpCurrentForFilter() {
    state.currentWarpedCanvas = CVEngine.warpPerspective(
      state.currentRawCanvas,
      state.currentCorners,
      1800,
      { flattenFolds: state.currentFlattenFolds }
    );
    state.currentPreviewCanvas = makeDownscaledCopy(state.currentWarpedCanvas, 780);
  }

  $('btn-crop-apply').addEventListener('click', () => {
    showToast('Flattening & enhancing…');
    setTimeout(() => {
      warpCurrentForFilter();
      openFilterView();
    }, 16);
  });

  // ==================== STUDIO FILTER VIEW (LIVE THUMBNAILS + 60FPS PREVIEW) ====================
  const filterCanvas = $('filter-canvas');
  let filterRaf = null;

  function renderFilterThumbnails() {
    const tiny = makeDownscaledCopy(state.currentPreviewCanvas, 110);
    ['magic', 'soft', 'bw', 'gray', 'original'].forEach((type) => {
      const thumbEl = document.querySelector(`canvas.filter-thumb[data-thumb="${type}"]`);
      if (!thumbEl) return;
      const rendered = CVEngine.applyFilter(tiny, type, 0, 0);
      const tCtx = thumbEl.getContext('2d');
      tCtx.clearRect(0, 0, thumbEl.width, thumbEl.height);
      tCtx.drawImage(rendered, 0, 0, thumbEl.width, thumbEl.height);
    });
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

  $('btn-filter-flatten').addEventListener('click', () => {
    state.currentFlattenFolds = !state.currentFlattenFolds;
    $('btn-filter-flatten').classList.toggle('active', state.currentFlattenFolds);
    $('filter-processing').classList.remove('hidden');
    setTimeout(() => {
      warpCurrentForFilter();
      renderFilterThumbnails();
      runFilterPreview();
      showToast(state.currentFlattenFolds ? 'Fold flattening ON' : 'Fold flattening OFF');
    }, 16);
  });

  $('btn-filter-compare').addEventListener('click', () => {
    state.isComparing = !state.isComparing;
    $('filter-compare-pill').classList.toggle('hidden', !state.isComparing);
    runFilterPreview();
  });

  $('btn-filter-rotate').addEventListener('click', () => {
    state.currentWarpedCanvas = CVEngine.rotateCanvas90(state.currentWarpedCanvas);
    state.currentPreviewCanvas = makeDownscaledCopy(state.currentWarpedCanvas, 780);
    renderFilterThumbnails();
    runFilterPreview();
  });

  $('btn-filter-back').addEventListener('click', () => openCropView());

  $('btn-filter-save').addEventListener('click', () => {
    // Render crisp full-resolution output on Save
    const finalHighRes = CVEngine.applyFilter(
      state.currentWarpedCanvas,
      state.currentFilter,
      state.currentBrightness,
      state.currentContrast
    );

    const doc = ensureActiveDoc();
    const existingId = state.editingIndex >= 0 ? state.pages[state.editingIndex].id : null;
    const pageObj = {
      id: existingId || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      docId: doc.id,
      rawCanvas: state.currentRawCanvas,
      corners: state.currentCorners.map((p) => ({ ...p })),
      warpedCanvas: state.currentWarpedCanvas,
      finalCanvas: finalHighRes,
      filter: state.currentFilter,
      brightness: state.currentBrightness,
      contrast: state.currentContrast,
      flattenFolds: state.currentFlattenFolds
    };

    let saveOrder;
    if (state.editingIndex >= 0) {
      saveOrder = state.editingIndex;
      state.pages[state.editingIndex] = pageObj;
      showToast('Page updated & saved');
    } else {
      saveOrder = state.pages.length;
      state.pages.push(pageObj);
      showToast(`Page ${state.pages.length} added to PDF`);
    }

    if (window.ClearScanStore) {
      ClearScanStore.savePage(doc.id, pageObj, saveOrder);
    }
    syncActiveDocMeta();

    processNextInQueue();
  });

  // ==================== SMART PDF & JPG EXPORT (iOS PWA + ANDROID APK + DESKTOP) ====================
  const JPG_QUALITY_MAP = { small: 0.78, balanced: 0.89, hd: 0.96 };

  function canvasToJpgBlob(canvas, quality = 0.89) {
    return new Promise((resolve) => {
      if (canvas.toBlob) {
        canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
      } else {
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const bin = atob(dataUrl.split(',')[1]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        resolve(new Blob([bytes], { type: 'image/jpeg' }));
      }
    });
  }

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

  function buildCurrentPDF() {
    const filename = `${getSafeBaseName()}.pdf`;
    const canvases = state.pages.map((p) => p.finalCanvas);
    const blob = PDFEngine.generatePDF(canvases, {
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
      const blob = await canvasToJpgBlob(state.pages[i].finalCanvas, q);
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
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const filename = `ClearScan_${stamp}_p${idx + 1}.jpg`;
    const blob = await canvasToJpgBlob(page.finalCanvas, 0.92);
    const res = await shareOrSaveFiles([{ blob, filename, mime: 'image/jpeg' }], isIOS);
    if (res === 'downloaded') showToast(`Saved ${filename}`);
    else if (res === 'shared') showToast(isIOS ? 'Done!' : `Shared ${filename}`);
    else if (res === 'opened') showToast('Opened image — long press to save');
  }

  $('btn-pdf-download').addEventListener('click', async () => {
    const items = state.exportFormat === 'pdf'
      ? [buildCurrentPDF()]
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
    const items = state.exportFormat === 'pdf'
      ? [buildCurrentPDF()]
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

  $('btn-ios-preview-pdf').addEventListener('click', () => {
    const { blob } = buildCurrentPDF();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    $('modal-export').classList.add('hidden');
  });

  // Expose minimal test hook for automated verification
  window.__ClearScanTest = {
    loadCanvasForTest(canvas) {
      state.pendingQueue.push(canvas);
      processNextInQueue();
    },
    getState() {
      return {
        activeView: state.activeView,
        docCount: state.docs.length,
        activeDocId: state.activeDocId,
        pageCount: state.pages.length,
        detected: state.currentDetected,
        corners: state.currentCorners,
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
