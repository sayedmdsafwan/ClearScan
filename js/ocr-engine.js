/**
 * ClearScan Offline OCR Engine v1.2
 * Lazy-loads self-hosted Tesseract.js v5 (Apache-2.0) + eng & ben tessdata_fast.
 * Zero external CDN calls; works 100% offline in airplane mode after first load (and offline out-of-the-box in APK).
 */
(function (root) {
  'use strict';

  let scriptLoadPromise = null;
  let activeWorker = null;
  let activeLang = null;

  function loadTesseractScript() {
    if (typeof root.Tesseract !== 'undefined') return Promise.resolve(root.Tesseract);
    if (scriptLoadPromise) return scriptLoadPromise;
    scriptLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = './vendor/ocr/tesseract.min.js';
      s.async = true;
      s.onload = () => {
        if (root.Tesseract) resolve(root.Tesseract);
        else reject(new Error('Tesseract failed to initialize'));
      };
      s.onerror = () => {
        scriptLoadPromise = null;
        reject(new Error('Could not load offline OCR engine'));
      };
      document.head.appendChild(s);
    });
    return scriptLoadPromise;
  }

  function absUrl(relPath) {
    try {
      return new URL(relPath, root.location.href).href;
    } catch (_) {
      return relPath;
    }
  }

  async function ensureWorker(lang = 'eng+ben', onProgress = null) {
    const Tesseract = await loadTesseractScript();
    if (activeWorker && activeLang === lang) return activeWorker;
    if (activeWorker) {
      try { await activeWorker.terminate(); } catch (_) {}
      activeWorker = null;
      activeLang = null;
    }

    const worker = await Tesseract.createWorker(lang, 1, {
      workerPath: absUrl('./vendor/ocr/worker.min.js'),
      corePath: absUrl('./vendor/ocr/tesseract-core-lstm.wasm.js'),
      langPath: absUrl('./vendor/ocr/tessdata'),
      gzip: true,
      cacheMethod: 'none',
      workerBlobURL: false,
      logger: (m) => {
        if (onProgress && m && typeof m.progress === 'number') {
          onProgress(m.status || 'Recognizing…', Math.round(m.progress * 100));
        }
      }
    });
    activeWorker = worker;
    activeLang = lang;
    return worker;
  }

  async function recognize(imageSource, lang = 'eng+ben', onProgress = null) {
    if (onProgress) onProgress('Loading offline OCR engine…', 5);
    const worker = await ensureWorker(lang, onProgress);
    if (onProgress) onProgress('Reading text…', 35);
    const { data } = await worker.recognize(imageSource);
    const text = (data && data.text ? data.text : '').trim();
    if (onProgress) onProgress('Done', 100);
    return text;
  }

  async function terminate() {
    if (activeWorker) {
      try { await activeWorker.terminate(); } catch (_) {}
      activeWorker = null;
      activeLang = null;
    }
  }

  root.OCREngine = {
    recognize,
    terminate
  };
})(typeof window !== 'undefined' ? window : globalThis);
