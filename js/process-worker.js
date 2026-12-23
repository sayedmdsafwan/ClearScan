/**
 * ClearScan Full-Resolution Image Processing Worker v1.2
 * Executes perspective warp (up to 2500px), optional fold flattening, and studio filters
 * (Magic, Lighten, Gray, Sauvola B&W, Original) off the main thread using transferable ArrayBuffers.
 */
/* global importScripts, CVEngine */
'use strict';

importScripts('./cv-engine.js');

self.onmessage = (e) => {
  const msg = e.data;
  if (!msg || !msg.id) return;

  try {
    if (msg.type === 'warp') {
      const src = new Uint8ClampedArray(msg.buffer);
      const warped = CVEngine.warpPerspectiveRGBA(src, msg.width, msg.height, msg.corners, msg.maxOut || 2500);
      let data = CVEngine.straightenBowedBordersRGBA(warped.data, warped.width, warped.height);
      if (msg.flattenFolds === true) {
        data = CVEngine.flattenFoldsRGBA(data, warped.width, warped.height);
      }
      const outBuf = data.buffer;
      self.postMessage(
        { id: msg.id, ok: true, width: warped.width, height: warped.height, buffer: outBuf },
        [outBuf]
      );
    } else if (msg.type === 'filter') {
      const src = new Uint8ClampedArray(msg.buffer);
      const filtered = CVEngine.applyFilterToRGBA(
        src,
        msg.width,
        msg.height,
        msg.filter || 'magic',
        msg.brightness || 0,
        msg.contrast || 0
      );
      const outBuf = filtered.buffer;
      self.postMessage(
        { id: msg.id, ok: true, width: msg.width, height: msg.height, buffer: outBuf },
        [outBuf]
      );
    } else if (msg.type === 'warpAndFilter') {
      const src = new Uint8ClampedArray(msg.buffer);
      const warped = CVEngine.warpPerspectiveRGBA(src, msg.width, msg.height, msg.corners, msg.maxOut || 2500);
      let data = CVEngine.straightenBowedBordersRGBA(warped.data, warped.width, warped.height);
      if (msg.flattenFolds === true) {
        data = CVEngine.flattenFoldsRGBA(data, warped.width, warped.height);
      }
      const filtered = CVEngine.applyFilterToRGBA(
        data,
        warped.width,
        warped.height,
        msg.filter || 'magic',
        msg.brightness || 0,
        msg.contrast || 0
      );
      const outBuf = filtered.buffer;
      self.postMessage(
        { id: msg.id, ok: true, width: warped.width, height: warped.height, buffer: outBuf },
        [outBuf]
      );
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err ? String(err.message || err) : 'Processing worker failed'
    });
  }
};
