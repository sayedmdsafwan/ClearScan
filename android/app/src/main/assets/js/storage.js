/**
 * ClearScan IndexedDB Session Store v1.0.1
 * Persists scanned pages (raw, warped, final blobs + crop corners + filter settings)
 * locally on-device so pages NEVER disappear when switching apps, using iOS Share Sheet,
 * or reloading the PWA — until the user explicitly clears the session.
 */
(function (root) {
  'use strict';

  const DB_NAME = 'ClearScanSessionDB';
  const DB_VERSION = 1;
  const STORE_NAME = 'pages';

  let dbPromise = null;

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
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  function canvasToBlob(canvas, quality = 0.92) {
    return new Promise((resolve) => {
      if (!canvas) { resolve(null); return; }
      if (canvas.toBlob) {
        canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
      } else {
        // Fallback for very old engines
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const parts = dataUrl.split(',');
        const bin = atob(parts[1]);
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

  async function savePage(page, order) {
    try {
      const [rawBlob, warpedBlob, finalBlob] = await Promise.all([
        canvasToBlob(page.rawCanvas, 0.90),
        canvasToBlob(page.warpedCanvas, 0.93),
        canvasToBlob(page.finalCanvas, 0.93)
      ]);

      const record = {
        id: String(page.id),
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
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function syncOrder(pages) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        pages.forEach((p, idx) => {
          const id = String(p.id);
          const getReq = store.get(id);
          getReq.onsuccess = () => {
            if (getReq.result) {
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

  async function deletePage(id) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(String(id));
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
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function loadAllPages() {
    try {
      const db = await openDB();
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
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
            id: rec.id,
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

  root.ClearScanStore = {
    savePage,
    syncOrder,
    deletePage,
    clearAll,
    loadAllPages
  };
})(typeof window !== 'undefined' ? window : globalThis);
