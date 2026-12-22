/**
 * ClearScan IndexedDB Multi-Document Store v1.0.2
 *
 * Keeps multiple grouped PDF documents (3-5+ or more) safely on-device in IndexedDB:
 *   - `docs`  store: lightweight document metadata + cover thumbnail blob (instant Library load!)
 *   - `pages` store: full-res raw, warped & final JPEG blobs + crop/filter settings per page
 *
 * Automatically migrates legacy v1.0.1 loose pages into a "Previous Scans" document.
 * Survives Share Sheet switches, backgrounding, and reloads until deleted or PWA is removed.
 */
(function (root) {
  'use strict';

  const DB_NAME = 'ClearScanSessionDB';
  const DB_VERSION = 2;
  const DOCS_STORE = 'docs';
  const PAGES_STORE = 'pages';

  let dbPromise = null;

  function requestPersistence() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        navigator.storage.persist().catch(() => {});
      }
    } catch (_) {}
  }

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DOCS_STORE)) {
          db.createObjectStore(DOCS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(PAGES_STORE)) {
          const pStore = db.createObjectStore(PAGES_STORE, { keyPath: 'id' });
          pStore.createIndex('docId', 'docId', { unique: false });
        } else {
          const tx = req.transaction;
          const pStore = tx.objectStore(PAGES_STORE);
          if (!pStore.indexNames.contains('docId')) {
            pStore.createIndex('docId', 'docId', { unique: false });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  function canvasToBlob(canvas, quality = 0.92, maxSide = 0) {
    return new Promise((resolve) => {
      if (!canvas) { resolve(null); return; }
      let target = canvas;
      if (maxSide > 0 && Math.max(canvas.width, canvas.height) > maxSide) {
        const s = maxSide / Math.max(canvas.width, canvas.height);
        target = document.createElement('canvas');
        target.width = Math.max(32, Math.round(canvas.width * s));
        target.height = Math.max(32, Math.round(canvas.height * s));
        target.getContext('2d').drawImage(canvas, 0, 0, target.width, target.height);
      }
      if (target.toBlob) {
        target.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
      } else {
        const dataUrl = target.toDataURL('image/jpeg', quality);
        const bin = atob(dataUrl.split(',')[1]);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        resolve(new Blob([arr], { type: 'image/jpeg' }));
      }
    });
  }

  function blobToCanvas(blob) {
    return new Promise((resolve, reject) => {
      if (!blob) { reject(new Error('Empty blob')); return; }
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        resolve(c);
      };
      img.onerror = (err) => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      if (!blob) { resolve(''); return; }
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result || '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(blob);
    });
  }

  async function migrateLegacyPagesIfNeeded(db) {
    try {
      const allPages = await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const req = tx.objectStore(PAGES_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });

      const orphans = allPages.filter((p) => !p.docId);
      if (orphans.length === 0) return;

      orphans.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
      const now = Date.now();
      const docId = `doc_migrated_${now}`;
      const docRec = {
        id: docId,
        name: 'Previous Scans',
        pageCount: orphans.length,
        thumbBlob: orphans[0].finalBlob || orphans[0].warpedBlob || null,
        createdAt: now,
        updatedAt: now
      };

      await new Promise((resolve, reject) => {
        const tx = db.transaction([DOCS_STORE, PAGES_STORE], 'readwrite');
        tx.objectStore(DOCS_STORE).put(docRec);
        const pStore = tx.objectStore(PAGES_STORE);
        orphans.forEach((p, idx) => {
          p.docId = docId;
          p.order = idx;
          pStore.put(p);
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {}
  }

  async function loadDocs() {
    try {
      const db = await openDB();
      await migrateLegacyPagesIfNeeded(db);

      const docs = await new Promise((resolve, reject) => {
        const tx = db.transaction(DOCS_STORE, 'readonly');
        const req = tx.objectStore(DOCS_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });

      docs.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

      const hydrated = [];
      for (const d of docs) {
        const thumbDataUrl = d.thumbBlob ? await blobToDataUrl(d.thumbBlob) : '';
        hydrated.push({
          id: String(d.id),
          name: d.name || 'Untitled Scan',
          pageCount: d.pageCount || 0,
          thumbDataUrl,
          createdAt: d.createdAt || Date.now(),
          updatedAt: d.updatedAt || Date.now()
        });
      }
      return hydrated;
    } catch (_) {
      return [];
    }
  }

  async function saveDocMeta(doc, firstPageCanvas = null) {
    try {
      const db = await openDB();
      const existing = await new Promise((resolve) => {
        const tx = db.transaction(DOCS_STORE, 'readonly');
        const req = tx.objectStore(DOCS_STORE).get(String(doc.id));
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });

      let thumbBlob = existing ? existing.thumbBlob : null;
      if (firstPageCanvas) {
        thumbBlob = await canvasToBlob(firstPageCanvas, 0.78, 360);
      } else if ((doc.pageCount || 0) === 0) {
        thumbBlob = null;
      }

      const record = {
        id: String(doc.id),
        name: doc.name || 'Untitled Scan',
        pageCount: doc.pageCount || 0,
        thumbBlob,
        createdAt: doc.createdAt || (existing ? existing.createdAt : Date.now()),
        updatedAt: Date.now()
      };

      await new Promise((resolve, reject) => {
        const tx = db.transaction(DOCS_STORE, 'readwrite');
        tx.objectStore(DOCS_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      if (firstPageCanvas && thumbBlob) {
        doc.thumbDataUrl = await blobToDataUrl(thumbBlob);
      } else if ((doc.pageCount || 0) === 0) {
        doc.thumbDataUrl = '';
      }
      doc.updatedAt = record.updatedAt;
      return true;
    } catch (_) {
      return false;
    }
  }

  async function savePage(docId, page, order) {
    try {
      const [rawBlob, warpedBlob, finalBlob] = await Promise.all([
        canvasToBlob(page.rawCanvas, 0.90),
        canvasToBlob(page.warpedCanvas, 0.92),
        canvasToBlob(page.finalCanvas, 0.92)
      ]);

      const record = {
        id: String(page.id),
        docId: String(docId),
        order: order,
        corners: page.corners.map((p) => ({ x: p.x, y: p.y })),
        filter: page.filter,
        brightness: page.brightness,
        contrast: page.contrast,
        flattenFolds: page.flattenFolds !== false,
        rawBlob,
        warpedBlob,
        finalBlob,
        updatedAt: Date.now()
      };

      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readwrite');
        tx.objectStore(PAGES_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function syncPageOrder(docId, pages) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readwrite');
        const store = tx.objectStore(PAGES_STORE);
        pages.forEach((p, idx) => {
          const id = String(p.id);
          const getReq = store.get(id);
          getReq.onsuccess = () => {
            if (getReq.result) {
              getReq.result.docId = String(docId);
              getReq.result.order = idx;
              store.put(getReq.result);
            }
          };
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function loadDocPages(docId) {
    try {
      const db = await openDB();
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const idx = tx.objectStore(PAGES_STORE).index('docId');
        const req = idx.getAll(String(docId));
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });

      records.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0));

      const hydrated = [];
      for (const rec of records) {
        try {
          const [rawCanvas, warpedCanvas, finalCanvas] = await Promise.all([
            blobToCanvas(rec.rawBlob),
            blobToCanvas(rec.warpedBlob),
            blobToCanvas(rec.finalBlob)
          ]);
          hydrated.push({
            id: String(rec.id),
            docId: String(rec.docId),
            rawCanvas,
            warpedCanvas,
            finalCanvas,
            corners: rec.corners,
            filter: rec.filter || 'magic',
            brightness: rec.brightness || 0,
            contrast: rec.contrast || 0,
            flattenFolds: rec.flattenFolds !== false
          });
        } catch (_) {
          // Skip corrupted record gracefully
        }
      }
      return hydrated;
    } catch (_) {
      return [];
    }
  }

  async function deletePage(id) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readwrite');
        tx.objectStore(PAGES_STORE).delete(String(id));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function deleteDoc(docId) {
    try {
      const db = await openDB();
      const key = String(docId);
      const pageKeys = await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const idx = tx.objectStore(PAGES_STORE).index('docId');
        const req = idx.getAllKeys(key);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });

      await new Promise((resolve, reject) => {
        const tx = db.transaction([DOCS_STORE, PAGES_STORE], 'readwrite');
        tx.objectStore(DOCS_STORE).delete(key);
        const pStore = tx.objectStore(PAGES_STORE);
        pageKeys.forEach((pk) => pStore.delete(pk));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function clearAll() {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([DOCS_STORE, PAGES_STORE], 'readwrite');
        tx.objectStore(DOCS_STORE).clear();
        tx.objectStore(PAGES_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  root.ClearScanStore = {
    requestPersistence,
    loadDocs,
    saveDocMeta,
    loadDocPages,
    savePage,
    syncPageOrder,
    deletePage,
    deleteDoc,
    clearAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
