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

  function releaseCanvas(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch (_) {}
  }

  function canvasToBlob(canvas, quality = 0.92, maxSide = 0) {
    return new Promise((resolve) => {
      if (!canvas) { resolve(null); return; }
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
      const finish = (blob) => {
        if (createdTemp) releaseCanvas(target);
        resolve(blob);
      };
      if (target.toBlob) {
        target.toBlob(finish, 'image/jpeg', quality);
      } else {
        const dataUrl = target.toDataURL('image/jpeg', quality);
        const bin = atob(dataUrl.split(',')[1]);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        finish(new Blob([arr], { type: 'image/jpeg' }));
      }
    });
  }

  function blobToCanvas(blob, maxSide = 0) {
    return new Promise((resolve, reject) => {
      if (!blob) { reject(new Error('Empty blob')); return; }
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        if (maxSide > 0 && Math.max(w, h) > maxSide) {
          const s = maxSide / Math.max(w, h);
          w = Math.max(32, Math.round(w * s));
          h = Math.max(32, Math.round(h * s));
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

  async function blobToThumbDataUrl(blob, maxSide = 360, quality = 0.74) {
    if (!blob) return '';
    try {
      const c = await blobToCanvas(blob, maxSide);
      const url = c.toDataURL('image/jpeg', quality);
      releaseCanvas(c);
      return url;
    } catch (_) {
      return blobToDataUrl(blob);
    }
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

  async function saveDocMeta(doc, firstPageSource = null) {
    try {
      const db = await openDB();
      const existing = await new Promise((resolve) => {
        const tx = db.transaction(DOCS_STORE, 'readonly');
        const req = tx.objectStore(DOCS_STORE).get(String(doc.id));
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });

      let thumbBlob = existing ? existing.thumbBlob : null;
      if (firstPageSource instanceof Blob) {
        const c = await blobToCanvas(firstPageSource, 360);
        thumbBlob = await canvasToBlob(c, 0.78);
        releaseCanvas(c);
      } else if (firstPageSource) {
        thumbBlob = await canvasToBlob(firstPageSource, 0.78, 360);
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

      if (firstPageSource && thumbBlob) {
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
      const db = await openDB();
      const pageId = String(page.id);

      // Preserve existing rawBlob if already stored once — NEVER re-encode raw JPEG!
      let rawBlob = page.rawBlob instanceof Blob ? page.rawBlob : null;
      if (!rawBlob) {
        const existing = await new Promise((resolve) => {
          const tx = db.transaction(PAGES_STORE, 'readonly');
          const req = tx.objectStore(PAGES_STORE).get(pageId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => resolve(null);
        });
        if (existing && existing.rawBlob) {
          rawBlob = existing.rawBlob;
        } else if (page.rawCanvas) {
          rawBlob = await canvasToBlob(page.rawCanvas, 0.95, 3500);
        }
      }

      const finalBlob = page.finalBlob instanceof Blob
        ? page.finalBlob
        : await canvasToBlob(page.finalCanvas, 0.92);

      let thumbBlob = page.thumbBlob instanceof Blob ? page.thumbBlob : null;
      if (!thumbBlob) {
        if (page.finalCanvas) {
          thumbBlob = await canvasToBlob(page.finalCanvas, 0.76, 360);
        } else if (finalBlob) {
          const tc = await blobToCanvas(finalBlob, 360);
          thumbBlob = await canvasToBlob(tc, 0.76);
          releaseCanvas(tc);
        }
      }

      const record = {
        id: pageId,
        docId: String(docId),
        order: order,
        corners: page.corners.map((p) => ({ x: p.x, y: p.y })),
        rotation: ((page.rotation || 0) % 360 + 360) % 360,
        filter: page.filter === 'soft' ? 'lighten' : page.filter,
        brightness: page.brightness,
        contrast: page.contrast,
        flattenFolds: page.flattenFolds === true,
        rawBlob,
        finalBlob,
        thumbBlob,
        updatedAt: Date.now()
      };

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

      // Keep pages lightweight (thumbnails + metadata only) so 10-30+ pages never crash iOS Safari canvas RAM!
      const hydrated = [];
      for (const rec of records) {
        try {
          const thumbDataUrl = rec.thumbBlob
            ? await blobToDataUrl(rec.thumbBlob)
            : await blobToThumbDataUrl(rec.finalBlob || rec.warpedBlob || rec.rawBlob, 360);
          hydrated.push({
            id: String(rec.id),
            docId: String(rec.docId),
            thumbDataUrl,
            corners: rec.corners,
            rotation: ((rec.rotation || 0) % 360 + 360) % 360,
            filter: rec.filter === 'soft' ? 'lighten' : (rec.filter || 'magic'),
            brightness: rec.brightness || 0,
            contrast: rec.contrast || 0,
            flattenFolds: rec.flattenFolds === true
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

  async function loadPageBlobs(pageId) {
    try {
      const db = await openDB();
      const rec = await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const req = tx.objectStore(PAGES_STORE).get(String(pageId));
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (!rec) return null;
      return {
        rawBlob: rec.rawBlob || null,
        finalBlob: rec.finalBlob || rec.warpedBlob || null,
        thumbBlob: rec.thumbBlob || null
      };
    } catch (_) {
      return null;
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
    releaseCanvas,
    canvasToBlob,
    blobToCanvas,
    blobToThumbDataUrl,
    loadDocs,
    saveDocMeta,
    loadDocPages,
    loadPageBlobs,
    savePage,
    syncPageOrder,
    deletePage,
    deleteDoc,
    clearAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
