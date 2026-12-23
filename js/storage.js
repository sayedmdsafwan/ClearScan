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
  const DB_VERSION = 3;
  const DOCS_STORE = 'docs';
  const PAGES_STORE = 'pages';
  const SIGS_STORE = 'signatures';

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
        if (!db.objectStoreNames.contains(SIGS_STORE)) {
          db.createObjectStore(SIGS_STORE, { keyPath: 'id' });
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
          ocrText: d.ocrText || '',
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
        ocrText: typeof doc.ocrText === 'string' ? doc.ocrText : (existing ? (existing.ocrText || '') : ''),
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
        overlays: Array.isArray(page.overlays) ? page.overlays.map((o) => ({ ...o })) : [],
        ocrText: typeof page.ocrText === 'string' ? page.ocrText : '',
        finalSize: finalBlob ? finalBlob.size : 0,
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
            flattenFolds: rec.flattenFolds === true,
            overlays: Array.isArray(rec.overlays) ? rec.overlays : [],
            ocrText: rec.ocrText || '',
            finalSize: rec.finalSize || (rec.finalBlob ? rec.finalBlob.size : 0)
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

  // ==================== SIGNATURES & STAMPS STORE ====================
  async function loadSignatures() {
    try {
      const db = await openDB();
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction(SIGS_STORE, 'readonly');
        const req = tx.objectStore(SIGS_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return rows;
    } catch (_) {
      return [];
    }
  }

  async function saveSignature(sig) {
    try {
      const db = await openDB();
      const record = {
        id: String(sig.id || `sig_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        name: sig.name || 'Signature',
        dataUrl: sig.dataUrl,
        aspect: sig.aspect || 2.5,
        createdAt: sig.createdAt || Date.now()
      };
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SIGS_STORE, 'readwrite');
        tx.objectStore(SIGS_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return record;
    } catch (_) {
      return null;
    }
  }

  async function deleteSignature(id) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SIGS_STORE, 'readwrite');
        tx.objectStore(SIGS_STORE).delete(String(id));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  // ==================== OCR TEXT SYNC & MERGE DOCUMENTS ====================
  async function savePageOcrText(docId, pageId, text) {
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PAGES_STORE, 'readwrite');
        const store = tx.objectStore(PAGES_STORE);
        const req = store.get(String(pageId));
        req.onsuccess = () => {
          if (req.result) {
            req.result.ocrText = String(text || '');
            store.put(req.result);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });

      // Aggregate OCR text onto parent document for instant Library search
      const docPages = await new Promise((resolve) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const req = tx.objectStore(PAGES_STORE).index('docId').getAll(String(docId));
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
      const combined = docPages.map((p) => p.ocrText || '').filter(Boolean).join('\n');
      await new Promise((resolve) => {
        const tx = db.transaction(DOCS_STORE, 'readwrite');
        const store = tx.objectStore(DOCS_STORE);
        const req = store.get(String(docId));
        req.onsuccess = () => {
          if (req.result) {
            req.result.ocrText = combined;
            store.put(req.result);
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      return combined;
    } catch (_) {
      return '';
    }
  }

  async function mergeDocuments(sourceDocIds, targetName) {
    const db = await openDB();
    const now = Date.now();
    const newDocId = `doc_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const clonedPages = [];
    let firstThumbBlob = null;
    const ocrParts = [];

    for (const srcId of sourceDocIds) {
      const recs = await new Promise((resolve) => {
        const tx = db.transaction(PAGES_STORE, 'readonly');
        const req = tx.objectStore(PAGES_STORE).index('docId').getAll(String(srcId));
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
      recs.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.updatedAt ?? 0) - (b.updatedAt ?? 0));
      for (const r of recs) {
        const idx = clonedPages.length;
        if (!firstThumbBlob) firstThumbBlob = r.thumbBlob || r.finalBlob || null;
        if (r.ocrText) ocrParts.push(r.ocrText);
        clonedPages.push({
          ...r,
          id: `${now}_m${idx}_${Math.random().toString(36).slice(2, 6)}`,
          docId: newDocId,
          order: idx,
          updatedAt: now
        });
      }
    }

    const docRecord = {
      id: newDocId,
      name: (targetName || '').trim() || `Merged_${now}`,
      pageCount: clonedPages.length,
      ocrText: ocrParts.join('\n'),
      thumbBlob: firstThumbBlob,
      createdAt: now,
      updatedAt: now
    };

    await new Promise((resolve, reject) => {
      const tx = db.transaction([DOCS_STORE, PAGES_STORE], 'readwrite');
      tx.objectStore(DOCS_STORE).put(docRecord);
      const pStore = tx.objectStore(PAGES_STORE);
      clonedPages.forEach((p) => pStore.put(p));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    const thumbDataUrl = firstThumbBlob ? await blobToThumbDataUrl(firstThumbBlob, 360) : '';
    return {
      id: newDocId,
      name: docRecord.name,
      pageCount: docRecord.pageCount,
      ocrText: docRecord.ocrText,
      thumbDataUrl,
      createdAt: now,
      updatedAt: now
    };
  }

  // ==================== SINGLE-FILE BINARY BACKUP & RESTORE (.clearscan) ====================
  // Format: [4B magic "CSBK"][4B u32 version=1][4B u32 manifestLen][manifest UTF-8 JSON][raw binary blobs...]
  async function exportFullBackup() {
    const db = await openDB();
    const [docs, pages, signatures] = await Promise.all([
      new Promise((res, rej) => { const r = db.transaction(DOCS_STORE, 'readonly').objectStore(DOCS_STORE).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); }),
      new Promise((res, rej) => { const r = db.transaction(PAGES_STORE, 'readonly').objectStore(PAGES_STORE).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); }),
      new Promise((res, rej) => { const r = db.transaction(SIGS_STORE, 'readonly').objectStore(SIGS_STORE).getAll(); r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error); })
    ]);

    const blobChunks = [];
    let offset = 0;
    function packBlob(blob) {
      if (!(blob instanceof Blob) || blob.size === 0) return null;
      const entry = { offset, length: blob.size, type: blob.type || 'image/jpeg' };
      blobChunks.push(blob);
      offset += blob.size;
      return entry;
    }

    const manifest = {
      app: 'ClearScan',
      schema: 1,
      exportedAt: Date.now(),
      docs: docs.map((d) => ({
        id: String(d.id),
        name: d.name || 'Untitled Scan',
        pageCount: d.pageCount || 0,
        ocrText: d.ocrText || '',
        createdAt: d.createdAt || Date.now(),
        updatedAt: d.updatedAt || Date.now(),
        thumb: packBlob(d.thumbBlob)
      })),
      pages: pages.map((p) => ({
        id: String(p.id),
        docId: String(p.docId),
        order: p.order ?? 0,
        corners: p.corners || [],
        rotation: p.rotation || 0,
        filter: p.filter || 'magic',
        brightness: p.brightness || 0,
        contrast: p.contrast || 0,
        flattenFolds: p.flattenFolds === true,
        overlays: Array.isArray(p.overlays) ? p.overlays : [],
        ocrText: p.ocrText || '',
        finalSize: p.finalSize || (p.finalBlob ? p.finalBlob.size : 0),
        updatedAt: p.updatedAt || Date.now(),
        raw: packBlob(p.rawBlob),
        final: packBlob(p.finalBlob || p.warpedBlob),
        thumb: packBlob(p.thumbBlob)
      })),
      signatures: signatures.map((s) => ({
        id: String(s.id),
        name: s.name || 'Signature',
        dataUrl: s.dataUrl || '',
        aspect: s.aspect || 2.5,
        createdAt: s.createdAt || Date.now()
      }))
    };

    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const header = new Uint8Array(12);
    header[0] = 0x43; header[1] = 0x53; header[2] = 0x42; header[3] = 0x4B; // "CSBK"
    const view = new DataView(header.buffer);
    view.setUint32(4, 1, false); // version 1
    view.setUint32(8, manifestBytes.length, false);

    return new Blob([header, manifestBytes, ...blobChunks], { type: 'application/octet-stream' });
  }

  async function importFullBackup(fileBlob) {
    if (!(fileBlob instanceof Blob) || fileBlob.size < 16) {
      throw new Error('Invalid backup file');
    }
    const headerBuf = await fileBlob.slice(0, 12).arrayBuffer();
    const hBytes = new Uint8Array(headerBuf);
    if (hBytes[0] !== 0x43 || hBytes[1] !== 0x53 || hBytes[2] !== 0x42 || hBytes[3] !== 0x4B) {
      throw new Error('Not a valid ClearScan backup file (.clearscan)');
    }
    const view = new DataView(headerBuf);
    const version = view.getUint32(4, false);
    const manifestLen = view.getUint32(8, false);
    if (version !== 1 || manifestLen < 2 || 12 + manifestLen > fileBlob.size) {
      throw new Error('Unsupported or corrupted backup file');
    }

    const manifestBuf = await fileBlob.slice(12, 12 + manifestLen).arrayBuffer();
    const manifest = JSON.parse(new TextDecoder().decode(manifestBuf));
    if (!manifest || manifest.app !== 'ClearScan' || !Array.isArray(manifest.docs) || !Array.isArray(manifest.pages)) {
      throw new Error('Backup manifest validation failed');
    }

    const payloadStart = 12 + manifestLen;
    function unpackBlob(ref) {
      if (!ref || typeof ref.offset !== 'number' || typeof ref.length !== 'number' || ref.length <= 0) return null;
      const start = payloadStart + ref.offset;
      const end = start + ref.length;
      if (start < payloadStart || end > fileBlob.size) return null;
      return fileBlob.slice(start, end, ref.type || 'image/jpeg');
    }

    const db = await openDB();
    let docsAdded = 0, pagesAdded = 0, sigsAdded = 0;

    await new Promise((resolve, reject) => {
      const tx = db.transaction([DOCS_STORE, PAGES_STORE, SIGS_STORE], 'readwrite');
      const dStore = tx.objectStore(DOCS_STORE);
      const pStore = tx.objectStore(PAGES_STORE);
      const sStore = tx.objectStore(SIGS_STORE);

      for (const d of manifest.docs) {
        dStore.put({
          id: String(d.id),
          name: String(d.name || 'Restored Scan').slice(0, 120),
          pageCount: Number(d.pageCount) || 0,
          ocrText: String(d.ocrText || ''),
          thumbBlob: unpackBlob(d.thumb),
          createdAt: Number(d.createdAt) || Date.now(),
          updatedAt: Number(d.updatedAt) || Date.now()
        });
        docsAdded++;
      }

      for (const p of manifest.pages) {
        const finalBlob = unpackBlob(p.final);
        const rawBlob = unpackBlob(p.raw) || finalBlob;
        if (!rawBlob && !finalBlob) continue;
        pStore.put({
          id: String(p.id),
          docId: String(p.docId),
          order: Number(p.order) || 0,
          corners: Array.isArray(p.corners) && p.corners.length === 4 ? p.corners : [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
          rotation: ((Number(p.rotation) || 0) % 360 + 360) % 360,
          filter: String(p.filter || 'magic'),
          brightness: Number(p.brightness) || 0,
          contrast: Number(p.contrast) || 0,
          flattenFolds: p.flattenFolds === true,
          overlays: Array.isArray(p.overlays) ? p.overlays : [],
          ocrText: String(p.ocrText || ''),
          finalSize: finalBlob ? finalBlob.size : 0,
          rawBlob,
          finalBlob: finalBlob || rawBlob,
          thumbBlob: unpackBlob(p.thumb),
          updatedAt: Number(p.updatedAt) || Date.now()
        });
        pagesAdded++;
      }

      if (Array.isArray(manifest.signatures)) {
        for (const s of manifest.signatures) {
          if (!s || !s.dataUrl) continue;
          sStore.put({
            id: String(s.id),
            name: String(s.name || 'Signature').slice(0, 80),
            dataUrl: String(s.dataUrl),
            aspect: Number(s.aspect) || 2.5,
            createdAt: Number(s.createdAt) || Date.now()
          });
          sigsAdded++;
        }
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return { docsAdded, pagesAdded, sigsAdded };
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
    clearAll,
    loadSignatures,
    saveSignature,
    deleteSignature,
    savePageOcrText,
    mergeDocuments,
    exportFullBackup,
    importFullBackup
  };
})(typeof window !== 'undefined' ? window : globalThis);
