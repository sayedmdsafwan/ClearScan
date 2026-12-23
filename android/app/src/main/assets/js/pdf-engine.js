/**
 * ClearScan Pure JS PDF 1.4 Engine — Zero Dependencies, Zero Watermarks
 * Directly embeds JPEG image streams (/DCTDecode) into a valid multi-page PDF Blob.
 */
window.PDFEngine = (() => {
  'use strict';

  const QUALITY_MAP = {
    small:    { jpeg: 0.58, maxPx: 1200, bytesPerPageFactor: 0.32 },
    medium:   { jpeg: 0.80, maxPx: 1750, bytesPerPageFactor: 0.64 },
    balanced: { jpeg: 0.80, maxPx: 1750, bytesPerPageFactor: 0.64 },
    original: { jpeg: 0.94, maxPx: 2500, bytesPerPageFactor: 1.05 },
    hd:       { jpeg: 0.94, maxPx: 2500, bytesPerPageFactor: 1.05 }
  };

  function estimatePDFSizeBytes(pageBlobSizes, quality = 'medium') {
    const q = QUALITY_MAP[quality] || QUALITY_MAP.medium;
    let total = 1800; // PDF header + catalog + xref overhead
    for (const sz of pageBlobSizes) {
      const base = sz > 0 ? sz : 280000;
      total += Math.max(18000, Math.round(base * q.bytesPerPageFactor)) + 450;
    }
    return total;
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function dataUrlToUint8Array(dataUrl) {
    const base64 = dataUrl.split(',')[1];
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function resizeCanvasIfNeeded(canvas, maxPx) {
    const w = canvas.width;
    const h = canvas.height;
    if (Math.max(w, h) <= maxPx) return canvas;
    const scale = maxPx / Math.max(w, h);
    const tmp = document.createElement('canvas');
    tmp.width = Math.round(w * scale);
    tmp.height = Math.round(h * scale);
    const ctx = tmp.getContext('2d');
    ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
    return tmp;
  }

  function releaseCanvas(c) {
    if (!c) return;
    try { c.width = 0; c.height = 0; } catch (_) {}
  }

  function decodeBlobToCanvas(blob, maxPx) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        if (maxPx > 0 && Math.max(w, h) > maxPx) {
          const s = maxPx / Math.max(w, h);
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

  function appendPdfPage(i, iw, ih, jpegBytes, pageSize, offsets, getByteLength, pushStr, pushBytes) {
    const imgObjId = 3 + i * 3;
    const contObjId = 4 + i * 3;
    const pageObjId = 5 + i * 3;

    let pw, ph, drawX, drawY, drawW, drawH;
    if (pageSize === 'a4' || pageSize === 'letter') {
      const isLandscape = iw > ih;
      const baseW = pageSize === 'letter' ? 612 : 595.28;
      const baseH = pageSize === 'letter' ? 792 : 841.89;
      pw = isLandscape ? baseH : baseW;
      ph = isLandscape ? baseW : baseH;
      const margin = 16;
      const availW = pw - margin * 2;
      const availH = ph - margin * 2;
      const ratio = Math.min(availW / iw, availH / ih);
      drawW = iw * ratio;
      drawH = ih * ratio;
      drawX = (pw - drawW) / 2;
      drawY = (ph - drawH) / 2;
    } else {
      const scalePt = 595.28 / Math.max(iw, 1);
      pw = iw * scalePt;
      ph = ih * scalePt;
      drawX = 0;
      drawY = 0;
      drawW = pw;
      drawH = ph;
    }

    offsets.push(getByteLength());
    pushStr(
      `${imgObjId} 0 obj\n` +
      `<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} ` +
      `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\n` +
      `stream\n`
    );
    pushBytes(jpegBytes);
    pushStr('\nendstream\nendobj\n');

    const contentStr = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm\n/Im0 Do\nQ\n`;
    offsets.push(getByteLength());
    pushStr(
      `${contObjId} 0 obj\n<< /Length ${contentStr.length} >>\nstream\n${contentStr}endstream\nendobj\n`
    );

    offsets.push(getByteLength());
    pushStr(
      `${pageObjId} 0 obj\n` +
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] ` +
      `/Resources << /XObject << /Im0 ${imgObjId} 0 R >> >> /Contents ${contObjId} 0 R >>\n` +
      `endobj\n`
    );
  }

  /**
   * Generate a multi-page PDF Blob from an array of HTMLCanvasElements.
   * @param {HTMLCanvasElement[]} canvases
   * @param {{ pageSize: 'a4' | 'fit', quality: 'small' | 'balanced' | 'hd' }} opts
   * @returns {Blob}
   */
  function generatePDF(canvases, opts = {}) {
    const pageSize = opts.pageSize || 'a4';
    const q = QUALITY_MAP[opts.quality] || QUALITY_MAP.balanced;

    const encoder = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let byteLength = 0;

    function pushStr(str) {
      const bytes = encoder.encode(str);
      parts.push(bytes);
      byteLength += bytes.length;
    }

    function pushBytes(bytes) {
      parts.push(bytes);
      byteLength += bytes.length;
    }

    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

    const pageObjIds = [];
    for (let i = 0; i < canvases.length; i++) pageObjIds.push(5 + i * 3);

    offsets.push(byteLength);
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    offsets.push(byteLength);
    const kidsStr = pageObjIds.map((id) => `${id} 0 R`).join(' ');
    pushStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsStr} ] /Count ${canvases.length} >>\nendobj\n`);

    for (let i = 0; i < canvases.length; i++) {
      const resized = resizeCanvasIfNeeded(canvases[i], q.maxPx);
      const iw = resized.width;
      const ih = resized.height;
      const jpegDataUrl = resized.toDataURL('image/jpeg', q.jpeg);
      if (resized !== canvases[i]) releaseCanvas(resized);
      const jpegBytes = dataUrlToUint8Array(jpegDataUrl);
      appendPdfPage(i, iw, ih, jpegBytes, pageSize, offsets, () => byteLength, pushStr, pushBytes);
    }

    const xrefStart = byteLength;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i < offsets.length; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }

    pushStr(
      `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF`
    );

    return new Blob(parts, { type: 'application/pdf' });
  }

  /**
   * Memory-safe async multi-page PDF generator:
   * Processes one page source (Canvas, Blob, or async loader function) at a time and
   * immediately releases each decoded canvas so 10-30+ HD pages never crash iOS Safari RAM.
   */
  async function generatePDFAsync(sources, opts = {}) {
    const pageSize = opts.pageSize || 'a4';
    const q = QUALITY_MAP[opts.quality] || QUALITY_MAP.balanced;

    const encoder = new TextEncoder();
    const parts = [];
    const offsets = [0];
    let byteLength = 0;

    function pushStr(str) {
      const bytes = encoder.encode(str);
      parts.push(bytes);
      byteLength += bytes.length;
    }

    function pushBytes(bytes) {
      parts.push(bytes);
      byteLength += bytes.length;
    }

    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

    const pageObjIds = [];
    for (let i = 0; i < sources.length; i++) pageObjIds.push(5 + i * 3);

    offsets.push(byteLength);
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    offsets.push(byteLength);
    const kidsStr = pageObjIds.map((id) => `${id} 0 R`).join(' ');
    pushStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsStr} ] /Count ${sources.length} >>\nendobj\n`);

    for (let i = 0; i < sources.length; i++) {
      let item = typeof sources[i] === 'function' ? await sources[i]() : sources[i];
      let canvas;
      let ownsCanvas = false;
      if (item instanceof Blob) {
        canvas = await decodeBlobToCanvas(item, q.maxPx);
        ownsCanvas = true;
      } else {
        canvas = resizeCanvasIfNeeded(item, q.maxPx);
        ownsCanvas = canvas !== item;
      }
      const iw = canvas.width;
      const ih = canvas.height;
      const jpegDataUrl = canvas.toDataURL('image/jpeg', q.jpeg);
      if (ownsCanvas) releaseCanvas(canvas);
      const jpegBytes = dataUrlToUint8Array(jpegDataUrl);
      appendPdfPage(i, iw, ih, jpegBytes, pageSize, offsets, () => byteLength, pushStr, pushBytes);
    }

    const xrefStart = byteLength;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i < offsets.length; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }

    pushStr(
      `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF`
    );

    return new Blob(parts, { type: 'application/pdf' });
  }

  return { generatePDF, generatePDFAsync, estimatePDFSizeBytes, formatBytes };
})();
