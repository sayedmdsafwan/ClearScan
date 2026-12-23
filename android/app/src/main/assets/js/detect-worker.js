/**
 * ClearScan Live Document Detection Worker v1.2
 * Runs off-main-thread 4-corner detection + capture quality + lightweight 4x4 frame signature
 * on ~320px RGBA frames (~8-10 fps, strictly 1 frame in flight via transferable ArrayBuffers).
 */
/* global importScripts, CVEngine */
'use strict';

importScripts('./cv-engine.js');

function computeFrameSignature(rgba, w, h) {
  // 4x4 grid average luminance (16 values) to detect page swap even in identical desk position
  const sig = new Float32Array(16);
  const cellW = Math.max(1, Math.floor(w / 4));
  const cellH = Math.max(1, Math.floor(h / 4));
  for (let gy = 0; gy < 4; gy++) {
    const y0 = gy * cellH;
    const y1 = Math.min(h, y0 + cellH);
    for (let gx = 0; gx < 4; gx++) {
      const x0 = gx * cellW;
      const x1 = Math.min(w, x0 + cellW);
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y += 2) {
        let idx = (y * w + x0) * 4;
        for (let x = x0; x < x1; x += 2, idx += 8) {
          sum += 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
          cnt++;
        }
      }
      sig[gy * 4 + gx] = cnt > 0 ? sum / cnt : 0;
    }
  }
  return Array.from(sig);
}

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || msg.type !== 'detect') return;
  try {
    const rgba = new Uint8ClampedArray(msg.buffer);
    const { width, height, seq } = msg;
    const det = CVEngine.detectCornersFromRGBA(rgba, width, height);
    const quality = CVEngine.analyzeCaptureQualityRGBA(rgba, width, height);
    const signature = computeFrameSignature(rgba, width, height);
    self.postMessage({
      type: 'result',
      seq,
      corners: det.corners,
      confidence: det.confidence,
      detected: det.detected,
      quality,
      signature
    });
  } catch (err) {
    self.postMessage({
      type: 'error',
      seq: msg.seq,
      message: err ? String(err.message || err) : 'Worker error'
    });
  }
};
