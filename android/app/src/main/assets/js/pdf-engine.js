/**
 * ClearScan Pure JS PDF 1.4 Engine — Zero Dependencies, Zero Watermarks
 * Directly embeds JPEG image streams (/DCTDecode) into a valid multi-page PDF Blob.
 */
window.PDFEngine = (() => {
  'use strict';

  const QUALITY_MAP = {
    small:    { jpeg: 0.58, maxPx: 1200 },
    balanced: { jpeg: 0.80, maxPx: 1650 },
    hd:       { jpeg: 0.93, maxPx: 2200 }
  };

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
    const offsets = [0]; // object 0 is free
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

    // Header
    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n');

    // Object numbering:
    // 1 = Catalog
    // 2 = Pages
    // For each page i (0..N-1):
    //   imgObj  = 3 + i * 3
    //   contObj = 4 + i * 3
    //   pageObj = 5 + i * 3
    const pageObjIds = [];
    for (let i = 0; i < canvases.length; i++) {
      pageObjIds.push(5 + i * 3);
    }

    // Obj 1: Catalog
    offsets.push(byteLength);
    pushStr('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

    // Obj 2: Pages
    offsets.push(byteLength);
    const kidsStr = pageObjIds.map((id) => `${id} 0 R`).join(' ');
    pushStr(`2 0 obj\n<< /Type /Pages /Kids [ ${kidsStr} ] /Count ${canvases.length} >>\nendobj\n`);

    // Each Page
    for (let i = 0; i < canvases.length; i++) {
      const resized = resizeCanvasIfNeeded(canvases[i], q.maxPx);
      const iw = resized.width;
      const ih = resized.height;
      const jpegDataUrl = resized.toDataURL('image/jpeg', q.jpeg);
      const jpegBytes = dataUrlToUint8Array(jpegDataUrl);

      const imgObjId = 3 + i * 3;
      const contObjId = 4 + i * 3;
      const pageObjId = 5 + i * 3;

      // Determine PDF page dimensions in points (72 pt = 1 inch)
      let pw, ph, drawX, drawY, drawW, drawH;
      if (pageSize === 'a4') {
        const isLandscape = iw > ih;
        pw = isLandscape ? 841.89 : 595.28;
        ph = isLandscape ? 595.28 : 841.89;
        const margin = 16;
        const availW = pw - margin * 2;
        const availH = ph - margin * 2;
        const ratio = Math.min(availW / iw, availH / ih);
        drawW = iw * ratio;
        drawH = ih * ratio;
        drawX = (pw - drawW) / 2;
        drawY = (ph - drawH) / 2;
      } else {
        // Fit to Image (scaled to ~A4 width if huge)
        const scalePt = 595.28 / Math.max(iw, 1);
        pw = iw * scalePt;
        ph = ih * scalePt;
        drawX = 0;
        drawY = 0;
        drawW = pw;
        drawH = ph;
      }

      // Image XObject
      offsets.push(byteLength);
      pushStr(
        `${imgObjId} 0 obj\n` +
        `<< /Type /XObject /Subtype /Image /Width ${iw} /Height ${ih} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\n` +
        `stream\n`
      );
      pushBytes(jpegBytes);
      pushStr('\nendstream\nendobj\n');

      // Content Stream
      const contentStr = `q\n${drawW.toFixed(2)} 0 0 ${drawH.toFixed(2)} ${drawX.toFixed(2)} ${drawY.toFixed(2)} cm\n/Im0 Do\nQ\n`;
      offsets.push(byteLength);
      pushStr(
        `${contObjId} 0 obj\n<< /Length ${contentStr.length} >>\nstream\n${contentStr}endstream\nendobj\n`
      );

      // Page Object
      offsets.push(byteLength);
      pushStr(
        `${pageObjId} 0 obj\n` +
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] ` +
        `/Resources << /XObject << /Im0 ${imgObjId} 0 R >> >> /Contents ${contObjId} 0 R >>\n` +
        `endobj\n`
      );
    }

    // XRef Table
    const xrefStart = byteLength;
    pushStr(`xref\n0 ${offsets.length}\n`);
    pushStr('0000000000 65535 f \n');
    for (let i = 1; i < offsets.length; i++) {
      pushStr(String(offsets[i]).padStart(10, '0') + ' 00000 n \n');
    }

    // Trailer
    pushStr(
      `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\n` +
      `startxref\n${xrefStart}\n%%EOF`
    );

    return new Blob(parts, { type: 'application/pdf' });
  }

  return { generatePDF };
})();
