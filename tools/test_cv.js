/**
 * Automated Node.js test suite for ClearScan Pro CV Engine
 * Verifies 4-corner detection accuracy (IoU & corner error) and Magic Color balance (zero over-whitening).
 */
const CV = require('../js/cv-engine.js');

function pointInQuad(px, py, quad) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    const cross = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
    if (cross === 0) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return true;
}

function makeScene(w, h, quadNorm, opts = {}) {
  const quad = quadNorm.map(p => ({ x: p.x * (w - 1), y: p.y * (h - 1) }));
  const data = new Uint8ClampedArray(w * h * 4);
  const bgType = opts.bgType || 'wood';
  const shadow = opts.shadow || false;
  const finger = opts.finger || false;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inside = pointInQuad(x, y, quad);
      let r, g, b;

      if (inside) {
        // Paper base (slightly warm/dim like indoor lighting)
        r = 220; g = 216; b = 205;
        // Shadow gradient across page
        if (shadow) {
          const factor = 0.62 + 0.38 * (x / w);
          r *= factor; g *= factor; b *= factor;
        }
        // Dense printed text lines inside paper (with margins)
        const nx = x / w, ny = y / h;
        if (nx > 0.25 && nx < 0.75 && ny > 0.22 && ny < 0.78) {
          if (y % 12 < 3 && ((x * 7 + y * 13) % 19 > 4)) {
            r *= 0.22; g *= 0.22; b *= 0.25;
          }
        }
      } else {
        if (bgType === 'wood') {
          const grain = Math.sin(y * 0.25 + Math.sin(x * 0.05) * 2) * 14;
          r = 105 + grain; g = 74 + grain * 0.8; b = 52 + grain * 0.6;
        } else if (bgType === 'cluttered') {
          // High-contrast desk clutter: stripes, keyboard keys, bright objects near corners
          const checker = (((x >> 4) + (y >> 4)) & 1) ? 45 : 135;
          r = checker; g = checker * 0.85; b = checker * 0.7;
          if (x < 40 && y < 40) { r = 210; g = 180; b = 60; } // bright sticky note clutter in corner!
          if (x > w - 45 && y > h - 45) { r = 190; g = 60; b = 60; } // red pen on desk!
        } else if (bgType === 'light_desk') {
          // Tricky: light beige desk close to paper brightness
          r = 168; g = 154; b = 136;
        } else if (bgType === 'cool_gray') {
          // Cool slate/blue desk mat nearly isoluminant with warm/cream paper
          r = 148; g = 162; b = 186;
        } else if (bgType === 'dark_cloth') {
          r = 42; g = 46; b = 52;
        }
      }

      if (inside && opts.paperTint === 'cream') {
        r = Math.min(255, r * 1.02); g = g * 0.94; b = b * 0.78;
      } else if (inside && opts.paperTint === 'yellow_note') {
        r = Math.min(255, r * 1.05); g = g * 0.96; b = b * 0.58;
      } else if (inside && opts.paperTint === 'warm_dim') {
        r = r * 0.85; g = g * 0.76; b = b * 0.62;
      }

      // Simulate finger holding middle of right edge
      if (finger && Math.hypot(x - quad[1].x, y - (quad[1].y + quad[2].y) * 0.5) < 16) {
        r = 175; g = 128; b = 102;
      }

      data[idx] = Math.max(0, Math.min(255, Math.round(r)));
      data[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      data[idx + 3] = 255;
    }
  }
  return data;
}

function maxCornerError(detected, truth) {
  let maxErr = 0;
  for (let i = 0; i < 4; i++) {
    const err = Math.hypot(detected[i].x - truth[i].x, detected[i].y - truth[i].y);
    if (err > maxErr) maxErr = err;
  }
  return maxErr;
}

let allPassed = true;

console.log('=== 1. 4-CORNER AUTO-DETECTION TESTS ===');
const cases = [
  {
    name: 'Skewed A4 on Wood Desk',
    truth: [{ x: 0.18, y: 0.14 }, { x: 0.84, y: 0.18 }, { x: 0.88, y: 0.86 }, { x: 0.12, y: 0.82 }],
    opts: { bgType: 'wood' }
  },
  {
    name: 'Cluttered Desk + Corner Sticky Note + Pen',
    truth: [{ x: 0.20, y: 0.15 }, { x: 0.82, y: 0.12 }, { x: 0.85, y: 0.85 }, { x: 0.15, y: 0.88 }],
    opts: { bgType: 'cluttered' }
  },
  {
    name: 'Heavy Shadow Gradient Across Page',
    truth: [{ x: 0.16, y: 0.12 }, { x: 0.80, y: 0.16 }, { x: 0.86, y: 0.88 }, { x: 0.14, y: 0.84 }],
    opts: { bgType: 'wood', shadow: true }
  },
  {
    name: 'Light Beige Desk (Low Contrast)',
    truth: [{ x: 0.18, y: 0.16 }, { x: 0.82, y: 0.16 }, { x: 0.84, y: 0.84 }, { x: 0.16, y: 0.84 }],
    opts: { bgType: 'light_desk' }
  },
  {
    name: 'Finger Holding Right Edge',
    truth: [{ x: 0.15, y: 0.15 }, { x: 0.82, y: 0.15 }, { x: 0.85, y: 0.85 }, { x: 0.15, y: 0.85 }],
    opts: { bgType: 'wood', finger: true }
  },
  {
    name: 'Cream Paper on Cool Slate Mat (Chromatic Cue)',
    truth: [{ x: 0.19, y: 0.14 }, { x: 0.81, y: 0.17 }, { x: 0.83, y: 0.86 }, { x: 0.16, y: 0.83 }],
    opts: { bgType: 'cool_gray', paperTint: 'cream' }
  },
  {
    name: 'Yellow Pad on Cool Gray Desk',
    truth: [{ x: 0.21, y: 0.18 }, { x: 0.79, y: 0.15 }, { x: 0.82, y: 0.84 }, { x: 0.18, y: 0.86 }],
    opts: { bgType: 'cool_gray', paperTint: 'yellow_note' }
  },
  {
    name: 'Warm Dim Indoor Light on Dark Cloth',
    truth: [{ x: 0.17, y: 0.13 }, { x: 0.84, y: 0.15 }, { x: 0.86, y: 0.87 }, { x: 0.14, y: 0.85 }],
    opts: { bgType: 'dark_cloth', paperTint: 'warm_dim', shadow: true }
  },
  {
    name: 'Rotated Narrow Receipt on Wood',
    truth: [{ x: 0.30, y: 0.14 }, { x: 0.72, y: 0.20 }, { x: 0.66, y: 0.86 }, { x: 0.24, y: 0.80 }],
    opts: { bgType: 'wood' }
  },
  {
    name: 'Smaller Distant Page (25% Frame Area)',
    truth: [{ x: 0.26, y: 0.24 }, { x: 0.74, y: 0.25 }, { x: 0.75, y: 0.76 }, { x: 0.25, y: 0.75 }],
    opts: { bgType: 'cluttered' }
  }
];

for (const tc of cases) {
  const t0 = Date.now();
  const rgba = makeScene(280, 360, tc.truth, tc.opts);
  const res = CV.detectCornersFromRGBA(rgba, 280, 360);
  const ms = Date.now() - t0;
  const err = maxCornerError(res.corners, tc.truth);
  const ok = res.detected && err < 0.055;
  if (!ok) allPassed = false;
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${tc.name}: detected=${res.detected}, conf=${res.confidence.toFixed(2)}, maxCornerErr=${(err * 100).toFixed(1)}% (${ms}ms)`);
  if (!ok) {
    console.log('   Truth   :', tc.truth.map(p => `(${p.x.toFixed(2)},${p.y.toFixed(2)})`).join(' '));
    console.log('   Detected:', res.corners.map(p => `(${p.x.toFixed(2)},${p.y.toFixed(2)})`).join(' '));
  }
}

console.log('\n=== 2. MAGIC COLOR ZERO-OVER-WHITENING TEST ===');
// Build a realistic shadowed document containing:
// - Shadowed warm paper (left dark 135, right bright 225)
// - Black ink text (35,35,40)
// - Light pencil notes (140,140,145 under bright paper; 95,95,100 under shadow)
// - Blue ballpoint pen (30, 80, 190)
// - Red stamp (195, 45, 45)
const fw = 240, fh = 300;
const doc = new Uint8ClampedArray(fw * fh * 4);
for (let y = 0; y < fh; y++) {
  for (let x = 0; x < fw; x++) {
    const idx = (y * fw + x) * 4;
    const shadowF = 0.65 + 0.35 * (x / fw);
    // Warm indoor paper
    let r = 225 * shadowF, g = 216 * shadowF, b = 198 * shadowF;

    if (y >= 40 && y < 65 && x >= 30 && x < 210) {
      // Black ink
      r = 35 * shadowF; g = 35 * shadowF; b = 40 * shadowF;
    } else if (y >= 90 && y < 115 && x >= 30 && x < 210) {
      // Light pencil (MUST NOT wash out to 255!)
      r = 148 * shadowF; g = 146 * shadowF; b = 144 * shadowF;
    } else if (y >= 140 && y < 165 && x >= 30 && x < 210) {
      // Blue pen
      r = 40 * shadowF; g = 90 * shadowF; b = 195 * shadowF;
    } else if (y >= 190 && y < 215 && x >= 30 && x < 210) {
      // Red stamp
      r = 200 * shadowF; g = 55 * shadowF; b = 55 * shadowF;
    }

    doc[idx] = Math.round(r);
    doc[idx + 1] = Math.round(g);
    doc[idx + 2] = Math.round(b);
    doc[idx + 3] = 255;
  }
}

function sampleRegion(buf, x1, y1, x2, y2) {
  let sr = 0, sg = 0, sb = 0, c = 0;
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * fw + x) * 4;
      sr += buf[i]; sg += buf[i + 1]; sb += buf[i + 2]; c++;
    }
  }
  return { r: Math.round(sr / c), g: Math.round(sg / c), b: Math.round(sb / c) };
}

const magic = CV.applyFilterToRGBA(doc, fw, fh, 'magic', 0, 0);
const leftPaper = sampleRegion(magic, 10, 10, 40, 30);
const rightPaper = sampleRegion(magic, 200, 10, 230, 30);
const blackInk = sampleRegion(magic, 50, 45, 190, 60);
const pencil = sampleRegion(magic, 50, 95, 190, 110);
const bluePen = sampleRegion(magic, 50, 145, 190, 160);
const redStamp = sampleRegion(magic, 50, 195, 190, 210);

console.log('Left shadowed paper  ->', leftPaper);
console.log('Right bright paper   ->', rightPaper);
console.log('Black ink            ->', blackInk);
console.log('Light pencil         ->', pencil);
console.log('Blue ballpoint pen   ->', bluePen);
console.log('Red stamp            ->', redStamp);

const paperClean = leftPaper.r >= 235 && rightPaper.r >= 240 && Math.abs(leftPaper.r - leftPaper.b) <= 10;
const inkCrisp = blackInk.r <= 45;
const pencilPreserved = pencil.r >= 90 && pencil.r <= 195; // MUST NOT over-whiten!
const blueVivid = bluePen.b - bluePen.r >= 90;
const redVivid = redStamp.r - redStamp.g >= 90;

console.log(`Paper clean & neutral : ${paperClean ? 'PASS' : 'FAIL'}`);
console.log(`Black ink crisp       : ${inkCrisp ? 'PASS' : 'FAIL'}`);
console.log(`Light pencil preserved: ${pencilPreserved ? 'PASS' : 'FAIL'}`);
console.log(`Blue pen vivid        : ${blueVivid ? 'PASS' : 'FAIL'}`);
console.log(`Red stamp vivid       : ${redVivid ? 'PASS' : 'FAIL'}`);

if (!(paperClean && inkCrisp && pencilPreserved && blueVivid && redVivid)) allPassed = false;

console.log('\n=== 2B. SAUVOLA B&W, LIGHTEN & GRAY FILTER TESTS ===');
const bw = CV.applyFilterToRGBA(doc, fw, fh, 'bw', 0, 0);
const bwPaper = sampleRegion(bw, 10, 10, 40, 30);
const bwInk = sampleRegion(bw, 50, 45, 190, 60);
const bwOk = bwPaper.r >= 250 && bwInk.r <= 25;
console.log(`Sauvola B&W -> paper=${bwPaper.r}, ink=${bwInk.r} : ${bwOk ? 'PASS' : 'FAIL'}`);

const lighten = CV.applyFilterToRGBA(doc, fw, fh, 'lighten', 0, 0);
const lightPaper = sampleRegion(lighten, 10, 10, 40, 30);
const lightOk = lightPaper.r >= 200;
console.log(`Lighten     -> shadowedPaper=${lightPaper.r} : ${lightOk ? 'PASS' : 'FAIL'}`);

const grayF = CV.applyFilterToRGBA(doc, fw, fh, 'gray', 0, 0);
const grayPaper = sampleRegion(grayF, 10, 10, 40, 30);
const grayInk = sampleRegion(grayF, 50, 45, 190, 60);
const grayOk = grayPaper.r >= 235 && grayInk.r <= 40 && grayPaper.r === grayPaper.b;
console.log(`Gray        -> paper=${grayPaper.r}, ink=${grayInk.r} : ${grayOk ? 'PASS' : 'FAIL'}`);

if (!(bwOk && lightOk && grayOk)) allPassed = false;

console.log('\n=== 3. CAPTURE QUALITY (BLUR & DARKNESS) TESTS ===');
// Sharp document scene
const sharpScene = makeScene(280, 360, cases[0].truth, { bgType: 'wood' });
const qSharp = CV.analyzeCaptureQualityRGBA(sharpScene, 280, 360);

// Heavily blurred version (repeated 3x3 box blur)
function blurRGBA(src, w, h, passes = 5) {
  let cur = new Uint8ClampedArray(src);
  let nxt = new Uint8ClampedArray(src.length);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              sum += cur[((y + dy) * w + (x + dx)) * 4 + c];
            }
          }
          nxt[(y * w + x) * 4 + c] = Math.round(sum / 9);
        }
        nxt[(y * w + x) * 4 + 3] = 255;
      }
    }
    const tmp = cur; cur = nxt; nxt = tmp;
  }
  return cur;
}
const blurryScene = blurRGBA(sharpScene, 280, 360, 8);
const qBlurry = CV.analyzeCaptureQualityRGBA(blurryScene, 280, 360);

// Very dark scene
const darkScene = new Uint8ClampedArray(sharpScene.length);
for (let i = 0; i < sharpScene.length; i += 4) {
  darkScene[i] = Math.round(sharpScene[i] * 0.22);
  darkScene[i + 1] = Math.round(sharpScene[i + 1] * 0.22);
  darkScene[i + 2] = Math.round(sharpScene[i + 2] * 0.22);
  darkScene[i + 3] = 255;
}
const qDark = CV.analyzeCaptureQualityRGBA(darkScene, 280, 360);

const sharpOk = !qSharp.isBlurry && !qSharp.isDark;
const blurOk = qBlurry.isBlurry;
const darkOk = qDark.isDark;
console.log(`Sharp scene  : blurScore=${qSharp.blurScore.toFixed(1)}, meanL=${qSharp.meanLuma.toFixed(1)}, p85=${qSharp.p85Luma} -> ${sharpOk ? 'PASS' : 'FAIL'}`);
console.log(`Blurry scene : blurScore=${qBlurry.blurScore.toFixed(1)}, isBlurry=${qBlurry.isBlurry} -> ${blurOk ? 'PASS' : 'FAIL'}`);
console.log(`Dark scene   : meanL=${qDark.meanLuma.toFixed(1)}, p85=${qDark.p85Luma}, isDark=${qDark.isDark} -> ${darkOk ? 'PASS' : 'FAIL'}`);

if (!(sharpOk && blurOk && darkOk)) allPassed = false;

console.log('\nOVERALL:', allPassed ? 'ALL TESTS PASSED' : 'SOME TESTS FAILED');
process.exit(allPassed ? 0 : 1);
