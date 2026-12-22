/**
 * ClearScan Pro CV Engine v1.0 — 100% Pure JS, Zero Dependencies, Offline
 *
 * 1. Dual-Cue Document 4-Corner Detector:
 *    - Morphological Close (erases interior text, preserves paper boundary)
 *    - Otsu Paper-Whiteness Segmentation + Canny Edge Detection
 *    - Connected Component Boundary -> Convex Hull -> 4-Vertex Quad Fitting
 *    - Multi-Cue Quad Scoring (edge normal gradient + inside/outside contrast + geometry)
 *    - Trimmed Perpendicular Line-Snapping for razor-sharp corner intersections
 *
 * 2. Exact 3x3 Homography Perspective Warp (bilinear interpolation)
 *
 * 3. Studio-Grade Filters (Zero Over-Whitening):
 *    - 'magic' : Morphological Max-Filter illumination normalization + percentile S-curve + selective saturation + unsharp mask
 *    - 'soft'  : Gentle shadow lift & photo-safe natural document tone
 *    - 'bw'    : Anti-aliased adaptive text enhancement (no harsh 1-bit jagged noise)
 *    - 'gray'  : Shadow-corrected clean monochrome
 *    - 'original' : Pure perspective-corrected original
 */
(function (root) {
  'use strict';

  function clamp(v, min = 0, max = 255) {
    return v < min ? min : v > max ? max : v;
  }

  function orderCorners(pts) {
    // Centroid-angle + sum/diff ordering for guaranteed [TL, TR, BR, BL]
    const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
    const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
    const sorted = [...pts].sort(
      (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx)
    );
    // Rotate array so TL (minimum x+y) is index 0
    let tlIdx = 0;
    let minSum = Infinity;
    for (let i = 0; i < 4; i++) {
      const s = sorted[i].x + sorted[i].y;
      if (s < minSum) {
        minSum = s;
        tlIdx = i;
      }
    }
    return [
      sorted[tlIdx],
      sorted[(tlIdx + 1) % 4],
      sorted[(tlIdx + 2) % 4],
      sorted[(tlIdx + 3) % 4]
    ];
  }

  function quadArea(pts) {
    return Math.abs(
      (pts[0].x * pts[1].y - pts[1].x * pts[0].y) +
      (pts[1].x * pts[2].y - pts[2].x * pts[1].y) +
      (pts[2].x * pts[3].y - pts[3].x * pts[2].y) +
      (pts[3].x * pts[0].y - pts[0].x * pts[3].y)
    ) * 0.5;
  }

  function isConvexAndValidQuad(pts, w, h) {
    if (pts.length !== 4) return false;
    let sign = 0;
    const sides = [];
    for (let i = 0; i < 4; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % 4];
      const p2 = pts[(i + 2) % 4];
      const dx1 = p1.x - p0.x, dy1 = p1.y - p0.y;
      const dx2 = p2.x - p1.x, dy2 = p2.y - p1.y;
      const len1 = Math.hypot(dx1, dy1);
      const len2 = Math.hypot(dx2, dy2);
      if (len1 < Math.min(w, h) * 0.12 || len2 < Math.min(w, h) * 0.12) return false;
      sides.push(len1);

      const cross = dx1 * dy2 - dy1 * dx2;
      if (Math.abs(cross) < 1e-3) return false;
      const s = cross > 0 ? 1 : -1;
      if (sign === 0) sign = s;
      else if (sign !== s) return false;

      // Interior angle check (42 deg .. 138 deg)
      const dot = (-dx1 * dx2 + -dy1 * dy2) / (len1 * len2);
      const angleDeg = Math.acos(clamp(dot, -1, 1)) * (180 / Math.PI);
      if (angleDeg < 42 || angleDeg > 138) return false;
    }

    // Opposite side sanity
    const topBotRatio = Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2]);
    const leftRightRatio = Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]);
    if (topBotRatio < 0.35 || leftRightRatio < 0.35) return false;

    const areaFrac = quadArea(pts) / (w * h);
    if (areaFrac < 0.09 || areaFrac > 0.97) return false;
    return true;
  }

  // ==================== FAST SEPARABLE MORPHOLOGICAL & BLUR OPS ====================

  /**
   * 1D Sliding-Window Max or Min (O(N) monotonic deque)
   */
  function slidingExtrema1D(src, dst, len, stride, offset, radius, isMax) {
    const dqIdx = new Int32Array(len);
    const dqVal = new Float32Array(len);
    let head = 0, tail = 0;

    // Seed first radius elements
    const initEnd = Math.min(len - 1, radius);
    for (let i = 0; i <= initEnd; i++) {
      const v = src[offset + i * stride];
      while (tail > head && (isMax ? dqVal[tail - 1] <= v : dqVal[tail - 1] >= v)) tail--;
      dqIdx[tail] = i;
      dqVal[tail] = v;
      tail++;
    }

    for (let i = 0; i < len; i++) {
      const addIdx = i + radius;
      if (i > 0 && addIdx < len) {
        const v = src[offset + addIdx * stride];
        while (tail > head && (isMax ? dqVal[tail - 1] <= v : dqVal[tail - 1] >= v)) tail--;
        dqIdx[tail] = addIdx;
        dqVal[tail] = v;
        tail++;
      }
      const minIdx = i - radius;
      while (head < tail && dqIdx[head] < minIdx) head++;
      dst[offset + i * stride] = dqVal[head];
    }
  }

  function morphFilter2D(src, w, h, radius, isMax) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      slidingExtrema1D(src, tmp, w, 1, y * w, radius, isMax);
    }
    for (let x = 0; x < w; x++) {
      slidingExtrema1D(tmp, out, h, w, x, radius, isMax);
    }
    return out;
  }

  function boxBlur2D(src, w, h, radius) {
    const tmp = new Float32Array(w * h);
    const out = new Float32Array(w * h);
    const r = Math.max(1, radius);

    // Horizontal
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = 0;
      let count = 0;
      for (let x = 0; x <= Math.min(w - 1, r); x++) { sum += src[row + x]; count++; }
      for (let x = 0; x < w; x++) {
        if (x > 0) {
          if (x + r < w) { sum += src[row + x + r]; count++; }
          if (x - r - 1 >= 0) { sum -= src[row + x - r - 1]; count--; }
        }
        tmp[row + x] = sum / count;
      }
    }
    // Vertical
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let count = 0;
      for (let y = 0; y <= Math.min(h - 1, r); y++) { sum += tmp[y * w + x]; count++; }
      for (let y = 0; y < h; y++) {
        if (y > 0) {
          if (y + r < h) { sum += tmp[(y + r) * w + x]; count++; }
          if (y - r - 1 >= 0) { sum -= tmp[(y - r - 1) * w + x]; count--; }
        }
        out[y * w + x] = sum / count;
      }
    }
    return out;
  }

  function otsuThreshold(values) {
    const hist = new Uint32Array(256);
    const n = values.length;
    for (let i = 0; i < n; i++) hist[clamp(Math.round(values[i]))]++;
    let totalSum = 0;
    for (let i = 0; i < 256; i++) totalSum += i * hist[i];
    let sumB = 0, wB = 0, maxVar = -1, bestT = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = n - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (totalSum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) {
        maxVar = between;
        bestT = t;
      }
    }
    return bestT;
  }

  // ==================== GEOMETRY: CONVEX HULL & QUAD FITTING ====================

  function cross2(o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  function convexHull(points) {
    if (points.length <= 3) return points;
    const pts = [...points].sort((a, b) => a.x === b.x ? a.y - b.y : a.x - b.x);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
        lower.pop();
      }
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
        upper.pop();
      }
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function pointLineDist(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
    return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
  }

  function douglasPeuckerClosed(ring, epsilon) {
    if (ring.length <= 4) return ring;
    // Split closed ring at farthest pair
    let fIdx = 0, maxD = -1;
    const p0 = ring[0];
    for (let i = 1; i < ring.length; i++) {
      const d = (ring[i].x - p0.x) ** 2 + (ring[i].y - p0.y) ** 2;
      if (d > maxD) { maxD = d; fIdx = i; }
    }
    function dp(arr, eps) {
      if (arr.length <= 2) return arr;
      let idx = 0, md = -1;
      const a = arr[0], b = arr[arr.length - 1];
      for (let i = 1; i < arr.length - 1; i++) {
        const d = pointLineDist(arr[i], a, b);
        if (d > md) { md = d; idx = i; }
      }
      if (md > eps) {
        const l = dp(arr.slice(0, idx + 1), eps);
        const r = dp(arr.slice(idx), eps);
        return l.slice(0, -1).concat(r);
      }
      return [a, b];
    }
    const part1 = dp(ring.slice(0, fIdx + 1), epsilon);
    const part2 = dp(ring.slice(fIdx).concat([ring[0]]), epsilon);
    return part1.slice(0, -1).concat(part2.slice(0, -1));
  }

  /**
   * Fit the best 4-vertex quadrilateral from a convex hull
   */
  function fitQuadFromHull(hull, w, h) {
    if (hull.length < 4) return null;
    if (hull.length === 4) {
      const q = orderCorners(hull);
      return isConvexAndValidQuad(q, w, h) ? q : null;
    }

    // Perimeter
    let perim = 0;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i], b = hull[(i + 1) % hull.length];
      perim += Math.hypot(b.x - a.x, b.y - a.y);
    }

    // 1. Try Douglas-Peucker epsilon sweep
    let simplified = hull;
    for (let f = 0.01; f <= 0.14; f += 0.008) {
      const cand = douglasPeuckerClosed(hull, perim * f);
      if (cand.length === 4) {
        const q = orderCorners(cand);
        if (isConvexAndValidQuad(q, w, h)) return q;
      }
      if (cand.length <= 16 && cand.length >= 4) simplified = cand;
    }

    // 2. Max-area inscribed quadrilateral search on reduced hull (<=18 pts)
    let pts = simplified;
    if (pts.length > 18) {
      const step = pts.length / 18;
      pts = [];
      for (let i = 0; i < 18; i++) pts.push(simplified[Math.floor(i * step)]);
    }

    const n = pts.length;
    let bestQuad = null;
    let bestArea = -1;
    for (let a = 0; a < n - 3; a++) {
      for (let b = a + 1; b < n - 2; b++) {
        for (let c = b + 1; c < n - 1; c++) {
          for (let d = c + 1; d < n; d++) {
            const q = [pts[a], pts[b], pts[c], pts[d]];
            const area = quadArea(q);
            if (area > bestArea) {
              const ord = orderCorners(q);
              if (isConvexAndValidQuad(ord, w, h)) {
                bestArea = area;
                bestQuad = ord;
              }
            }
          }
        }
      }
    }
    return bestQuad;
  }

  /**
   * Extract boundary points of significant connected components from a binary mask
   */
  function extractComponentQuads(mask, w, h, candidates) {
    const visited = new Uint8Array(w * h);
    const minPixels = Math.floor(w * h * 0.07);
    const maxPixels = Math.floor(w * h * 0.96);
    const stack = new Int32Array(w * h);

    for (let y = 1; y < h - 1; y += 2) {
      for (let x = 1; x < w - 1; x += 2) {
        const start = y * w + x;
        if (!mask[start] || visited[start]) continue;

        let sp = 0;
        stack[sp++] = start;
        visited[start] = 1;
        let count = 0;
        const boundary = [];

        while (sp > 0) {
          const idx = stack[--sp];
          count++;
          const py = (idx / w) | 0;
          const px = idx - py * w;

          let isBoundary = false;
          // 4-neighbors
          if (px > 0) {
            const n = idx - 1;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) { visited[n] = 1; stack[sp++] = n; }
          } else isBoundary = true;

          if (px < w - 1) {
            const n = idx + 1;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) { visited[n] = 1; stack[sp++] = n; }
          } else isBoundary = true;

          if (py > 0) {
            const n = idx - w;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) { visited[n] = 1; stack[sp++] = n; }
          } else isBoundary = true;

          if (py < h - 1) {
            const n = idx + w;
            if (!mask[n]) isBoundary = true;
            else if (!visited[n]) { visited[n] = 1; stack[sp++] = n; }
          } else isBoundary = true;

          if (isBoundary) boundary.push({ x: px, y: py });
        }

        if (count >= minPixels && count <= maxPixels && boundary.length >= 24) {
          const hull = convexHull(boundary);
          const q = fitQuadFromHull(hull, w, h);
          if (q) candidates.push(q);
        }
      }
    }
  }

  /**
   * Score a candidate quadrilateral using directional gradient support,
   * inside-vs-outside region contrast, and geometric priors.
   */
  function scoreQuad(quad, gx, gy, gray, w, h) {
    let edgeSupportSum = 0;
    let edgeHitFraction = 0;
    let contrastSum = 0;
    const samplesPerSide = 22;

    // Centroid for inward normal orientation
    const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
    const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;

    for (let s = 0; s < 4; s++) {
      const a = quad[s];
      const b = quad[(s + 1) % 4];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 10) return -1;

      // Unit normal pointing INWARD toward centroid
      let nx = -dy / len;
      let ny = dx / len;
      const mx = (a.x + b.x) * 0.5;
      const my = (a.y + b.y) * 0.5;
      if ((cx - mx) * nx + (cy - my) * ny < 0) {
        nx = -nx;
        ny = -ny;
      }

      let sideHits = 0;
      let sideGrad = 0;
      let sideContrast = 0;

      for (let k = 1; k <= samplesPerSide; k++) {
        const t = k / (samplesPerSide + 1);
        const px = a.x + dx * t;
        const py = a.y + dy * t;

        // Search +/- 2px perpendicular for strongest normal-aligned gradient
        let bestG = 0;
        for (let off = -2; off <= 2; off++) {
          const sx = Math.round(px + nx * off);
          const sy = Math.round(py + ny * off);
          if (sx < 1 || sy < 1 || sx >= w - 1 || sy >= h - 1) continue;
          const idx = sy * w + sx;
          // Projection of gradient onto edge normal
          const proj = Math.abs(gx[idx] * nx + gy[idx] * ny);
          if (proj > bestG) bestG = proj;
        }
        sideGrad += Math.min(bestG, 140) / 140;
        if (bestG > 22) sideHits++;

        // Inside vs Outside brightness contrast (4px inside vs 5px outside)
        const ix = clamp(Math.round(px + nx * 5), 0, w - 1);
        const iy = clamp(Math.round(py + ny * 5), 0, h - 1);
        const ox = clamp(Math.round(px - nx * 6), 0, w - 1);
        const oy = clamp(Math.round(py - ny * 6), 0, h - 1);
        const diff = gray[iy * w + ix] - gray[oy * w + ox];
        // Favor inside brighter than outside (or strong contrast either way)
        const cScore = diff > 0 ? Math.min(diff / 55, 1.2) : Math.min(Math.abs(diff) / 90, 0.55);
        sideContrast += cScore;
      }

      edgeSupportSum += sideGrad / samplesPerSide;
      edgeHitFraction += sideHits / samplesPerSide;
      contrastSum += sideContrast / samplesPerSide;
    }

    const avgEdge = edgeSupportSum / 4;
    const avgHits = edgeHitFraction / 4;
    const avgContrast = contrastSum / 4;

    // Area prior: sweet spot 0.16..0.88
    const areaFrac = quadArea(quad) / (w * h);
    let areaScore = 1.0;
    if (areaFrac < 0.16) areaScore = areaFrac / 0.16;
    else if (areaFrac > 0.90) areaScore = Math.max(0.2, 1 - (areaFrac - 0.90) * 6);

    // Penalty if corners sit right on the frame border (often accidental full-frame pick)
    let borderCorners = 0;
    for (const p of quad) {
      if (p.x <= 2 || p.x >= w - 3 || p.y <= 2 || p.y >= h - 3) borderCorners++;
    }
    const borderPenalty = borderCorners >= 3 ? 0.65 : 1.0;

    return (avgEdge * 0.42 + avgHits * 0.25 + avgContrast * 0.33) * (0.65 + 0.35 * areaScore) * borderPenalty;
  }

  /**
   * Refine each of the 4 quad edges by snapping sampled points to local
   * perpendicular gradient peaks and fitting clean trimmed lines.
   */
  function refineQuadCorners(quad, gx, gy, w, h) {
    const cx = (quad[0].x + quad[1].x + quad[2].x + quad[3].x) * 0.25;
    const cy = (quad[0].y + quad[1].y + quad[2].y + quad[3].y) * 0.25;
    const lines = [];

    for (let s = 0; s < 4; s++) {
      const a = quad[s];
      const b = quad[(s + 1) % 4];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      let nx = -dy / len;
      let ny = dx / len;
      if ((cx - (a.x + b.x) * 0.5) * nx + (cy - (a.y + b.y) * 0.5) * ny < 0) {
        nx = -nx; ny = -ny;
      }

      const snapped = [];
      const searchR = 4;
      for (let k = 2; k <= 20; k++) {
        const t = k / 22;
        const px = a.x + dx * t;
        const py = a.y + dy * t;
        let bestG = 18;
        let bestOff = null;
        for (let off = -searchR; off <= searchR; off++) {
          const sx = Math.round(px + nx * off);
          const sy = Math.round(py + ny * off);
          if (sx < 1 || sy < 1 || sx >= w - 1 || sy >= h - 1) continue;
          const idx = sy * w + sx;
          const proj = Math.abs(gx[idx] * nx + gy[idx] * ny);
          if (proj > bestG) {
            bestG = proj;
            bestOff = off;
          }
        }
        if (bestOff !== null) {
          snapped.push({ x: px + nx * bestOff, y: py + ny * bestOff, off: bestOff });
        }
      }

      if (snapped.length < 8) {
        // Keep original edge line
        lines.push({ a: dy, b: -dx, c: dx * a.y - dy * a.x });
        continue;
      }

      // Trim outliers (e.g. finger on edge) by keeping points within +/-2px of median offset
      const offs = snapped.map((p) => p.off).sort((u, v) => u - v);
      const medOff = offs[Math.floor(offs.length / 2)];
      const inliers = snapped.filter((p) => Math.abs(p.off - medOff) <= 2);
      if (inliers.length < 6) {
        lines.push({ a: dy, b: -dx, c: dx * a.y - dy * a.x });
        continue;
      }

      // Total least squares line fit (2x2 covariance eigenvector)
      let mx = 0, my = 0;
      for (const p of inliers) { mx += p.x; my += p.y; }
      mx /= inliers.length; my /= inliers.length;
      let sxx = 0, syy = 0, sxy = 0;
      for (const p of inliers) {
        const ux = p.x - mx, uy = p.y - my;
        sxx += ux * ux; syy += uy * uy; sxy += ux * uy;
      }
      const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      const dirX = Math.cos(theta), dirY = Math.sin(theta);
      // Normal: (-dirY, dirX)
      const la = -dirY, lb = dirX, lc = -(la * mx + lb * my);
      lines.push({ a: la, b: lb, c: lc });
    }

    // Intersect adjacent lines
    const refined = [];
    for (let i = 0; i < 4; i++) {
      const l1 = lines[(i + 3) % 4];
      const l2 = lines[i];
      const det = l1.a * l2.b - l2.a * l1.b;
      if (Math.abs(det) < 1e-6) return quad;
      const x = (l1.b * l2.c - l2.b * l1.c) / det;
      const y = (l2.a * l1.c - l1.a * l2.c) / det;
      if (x < -w * 0.05 || x > w * 1.05 || y < -h * 0.05 || y > h * 1.05) return quad;
      refined.push({ x: clamp(x, 0, w - 1), y: clamp(y, 0, h - 1) });
    }

    const ordered = orderCorners(refined);
    return isConvexAndValidQuad(ordered, w, h) ? ordered : quad;
  }

  /**
   * Core Document Corner Detection on raw RGBA ImageData (testable in Node & Browser!)
   * Returns { corners: [{x,y} x 4] (normalized 0..1), confidence: 0..1, detected: boolean }
   */
  function detectCornersFromRGBA(data, w, h) {
    const n = w * h;
    const gray = new Float32Array(n);
    const paperScore = new Float32Array(n);

    for (let i = 0, p = 0; p < n; i += 4, p++) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;
      gray[p] = lum;
      // Paper whiteness cue: bright & low saturation
      paperScore[p] = clamp(lum - 0.45 * sat, 0, 255);
    }

    // Morphological Close on gray & paperScore to erase text lines inside the document
    const closeR = Math.max(3, Math.round(Math.min(w, h) * 0.018));
    const grayClosed = morphFilter2D(morphFilter2D(gray, w, h, closeR, true), w, h, closeR, false);
    const graySmooth = boxBlur2D(grayClosed, w, h, 2);

    const paperClosed = morphFilter2D(morphFilter2D(paperScore, w, h, closeR, true), w, h, closeR, false);
    const paperSmooth = boxBlur2D(paperClosed, w, h, 2);

    // Sobel gradients on smoothed closed grayscale
    const gx = new Float32Array(n);
    const gy = new Float32Array(n);
    const mag = new Float32Array(n);
    let magSum = 0;

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        const sx =
          -graySmooth[idx - w - 1] + graySmooth[idx - w + 1] +
          -2 * graySmooth[idx - 1] + 2 * graySmooth[idx + 1] +
          -graySmooth[idx + w - 1] + graySmooth[idx + w + 1];
        const sy =
          -graySmooth[idx - w - 1] - 2 * graySmooth[idx - w] - graySmooth[idx - w + 1] +
           graySmooth[idx + w - 1] + 2 * graySmooth[idx + w] + graySmooth[idx + w + 1];
        gx[idx] = sx * 0.25;
        gy[idx] = sy * 0.25;
        const m = Math.hypot(gx[idx], gy[idx]);
        mag[idx] = m;
        magSum += m;
      }
    }

    const candidates = [];

    // ---- Cue 1: Paper-whiteness Otsu, Multi-threshold & Adaptive Local-Contrast Segmentation ----
    const otsuPaper = otsuThreshold(paperSmooth);
    const otsuGray = otsuThreshold(graySmooth);
    const thresholds = [
      { map: paperSmooth, t: otsuPaper },
      { map: paperSmooth, t: clamp(otsuPaper - 22, 20, 235) },
      { map: paperSmooth, t: clamp(otsuPaper + 16, 20, 235) },
      { map: graySmooth,  t: otsuGray }
    ];

    for (const { map, t } of thresholds) {
      const mask = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (map[i] >= t) mask[i] = 1;
      }
      extractComponentQuads(mask, w, h, candidates);
    }

    // Adaptive local-contrast cue (immune to heavy shadows across one side of the page!)
    const localBg = boxBlur2D(paperSmooth, w, h, Math.max(24, Math.round(Math.min(w, h) * 0.16)));
    for (const offset of [4, 12]) {
      const adaptMask = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (paperSmooth[i] >= localBg[i] + offset) adaptMask[i] = 1;
      }
      extractComponentQuads(adaptMask, w, h, candidates);
    }

    // ---- Cue 2: Gradient-enclosed Region (works even when paper is darker or same tone as desk) ----
    const meanMag = magSum / n;
    const edgeThresh = Math.max(10, meanMag * 1.9);
    const edgeMask = new Uint8Array(n);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (mag[idx] >= edgeThresh) {
          // Slight 3x3 dilation so edge boundary is closed
          edgeMask[idx] = edgeMask[idx - 1] = edgeMask[idx + 1] = 1;
          edgeMask[idx - w] = edgeMask[idx + w] = 1;
        }
      }
    }
    // Flood-fill outside background from image borders on inverted edgeMask -> interior is document!
    const bgVisited = new Uint8Array(n);
    const qBuf = new Int32Array(n);
    let qH = 0, qT = 0;
    for (let x = 0; x < w; x++) {
      if (!edgeMask[x]) { bgVisited[x] = 1; qBuf[qT++] = x; }
      const bIdx = (h - 1) * w + x;
      if (!edgeMask[bIdx]) { bgVisited[bIdx] = 1; qBuf[qT++] = bIdx; }
    }
    for (let y = 1; y < h - 1; y++) {
      const lIdx = y * w;
      if (!edgeMask[lIdx]) { bgVisited[lIdx] = 1; qBuf[qT++] = lIdx; }
      const rIdx = y * w + (w - 1);
      if (!edgeMask[rIdx]) { bgVisited[rIdx] = 1; qBuf[qT++] = rIdx; }
    }
    while (qH < qT) {
      const idx = qBuf[qH++];
      const py = (idx / w) | 0;
      const px = idx - py * w;
      if (px > 0 && !edgeMask[idx - 1] && !bgVisited[idx - 1]) { bgVisited[idx - 1] = 1; qBuf[qT++] = idx - 1; }
      if (px < w - 1 && !edgeMask[idx + 1] && !bgVisited[idx + 1]) { bgVisited[idx + 1] = 1; qBuf[qT++] = idx + 1; }
      if (py > 0 && !edgeMask[idx - w] && !bgVisited[idx - w]) { bgVisited[idx - w] = 1; qBuf[qT++] = idx - w; }
      if (py < h - 1 && !edgeMask[idx + w] && !bgVisited[idx + w]) { bgVisited[idx + w] = 1; qBuf[qT++] = idx + w; }
    }
    const enclosedMask = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!bgVisited[i]) enclosedMask[i] = 1;
    }
    extractComponentQuads(enclosedMask, w, h, candidates);

    // ---- Evaluate & Pick Best Candidate ----
    let bestQuad = null;
    let bestScore = -1;

    for (const cand of candidates) {
      const s = scoreQuad(cand, gx, gy, graySmooth, w, h);
      if (s > bestScore) {
        bestScore = s;
        bestQuad = cand;
      }
    }

    const fallback = [
      { x: 0.06, y: 0.06 },
      { x: 0.94, y: 0.06 },
      { x: 0.94, y: 0.94 },
      { x: 0.06, y: 0.94 }
    ];

    if (!bestQuad || bestScore < 0.20) {
      return { corners: fallback, confidence: 0, detected: false };
    }

    // Sub-pixel edge snapping refinement
    const refined = refineQuadCorners(bestQuad, gx, gy, w, h);
    const finalScore = scoreQuad(refined, gx, gy, graySmooth, w, h);
    const chosen = finalScore >= bestScore * 0.92 ? refined : bestQuad;

    return {
      corners: chosen.map((p) => ({
        x: clamp(p.x / (w - 1), 0, 1),
        y: clamp(p.y / (h - 1), 0, 1)
      })),
      confidence: clamp(finalScore, 0, 1),
      detected: true
    };
  }

  /**
   * Browser wrapper: Auto-detect 4 corners on an HTMLCanvasElement.
   */
  function detectDocumentCorners(sourceCanvas) {
    const maxDim = 320;
    const scale = Math.min(1, maxDim / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(48, Math.round(sourceCanvas.width * scale));
    const h = Math.max(48, Math.round(sourceCanvas.height * scale));

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);

    return detectCornersFromRGBA(data, w, h);
  }

  // ==================== HOMOGRAPHY PERSPECTIVE WARP ====================

  function solveLinear8(A, b) {
    const n = 8;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
      let maxRow = col;
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(M[r][col]) > Math.abs(M[maxRow][col])) maxRow = r;
      }
      [M[col], M[maxRow]] = [M[maxRow], M[col]];
      const pivot = M[col][col];
      if (Math.abs(pivot) < 1e-12) continue;
      for (let j = col; j <= n; j++) M[col][j] /= pivot;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
      }
    }
    return M.map((row) => row[n]);
  }

  function computeHomography(dstPts, srcPts) {
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const u = dstPts[i].x, v = dstPts[i].y;
      const x = srcPts[i].x, y = srcPts[i].y;
      A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
      b.push(y);
    }
    const h = solveLinear8(A, b);
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function warpPerspective(sourceCanvas, normCorners, maxOut = 1800) {
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const ordered = orderCorners(normCorners);
    const srcPts = ordered.map((p) => ({ x: p.x * (sw - 1), y: p.y * (sh - 1) }));

    const topW = Math.hypot(srcPts[1].x - srcPts[0].x, srcPts[1].y - srcPts[0].y);
    const botW = Math.hypot(srcPts[2].x - srcPts[3].x, srcPts[2].y - srcPts[3].y);
    const leftH = Math.hypot(srcPts[3].x - srcPts[0].x, srcPts[3].y - srcPts[0].y);
    const rightH = Math.hypot(srcPts[2].x - srcPts[1].x, srcPts[2].y - srcPts[1].y);

    let outW = Math.max(120, Math.round(Math.max(topW, botW)));
    let outH = Math.max(120, Math.round(Math.max(leftH, rightH)));

    if (Math.max(outW, outH) > maxOut) {
      const s = maxOut / Math.max(outW, outH);
      outW = Math.round(outW * s);
      outH = Math.round(outH * s);
    }

    const dstPts = [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 }
    ];

    const H = computeHomography(dstPts, srcPts);

    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d');
    const outImg = outCtx.createImageData(outW, outH);
    const dst = outImg.data;

    const h0 = H[0], h1 = H[1], h2 = H[2];
    const h3 = H[3], h4 = H[4], h5 = H[5];
    const h6 = H[6], h7 = H[7], h8 = H[8];

    for (let v = 0; v < outH; v++) {
      let idx = v * outW * 4;
      const baseX = h1 * v + h2;
      const baseY = h4 * v + h5;
      const baseW = h7 * v + h8;

      for (let u = 0; u < outW; u++, idx += 4) {
        const wDen = h6 * u + baseW;
        const sx = (h0 * u + baseX) / wDen;
        const sy = (h3 * u + baseY) / wDen;

        const x0 = sx | 0;
        const y0 = sy | 0;
        if (x0 < 0 || y0 < 0 || x0 >= sw - 1 || y0 >= sh - 1) {
          dst[idx] = dst[idx + 1] = dst[idx + 2] = 255;
          dst[idx + 3] = 255;
          continue;
        }

        const fx = sx - x0;
        const fy = sy - y0;
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const p00 = (y0 * sw + x0) * 4;
        const p10 = p00 + 4;
        const p01 = p00 + sw * 4;
        const p11 = p01 + 4;

        dst[idx]     = srcData[p00] * w00 + srcData[p10] * w10 + srcData[p01] * w01 + srcData[p11] * w11;
        dst[idx + 1] = srcData[p00 + 1] * w00 + srcData[p10 + 1] * w10 + srcData[p01 + 1] * w01 + srcData[p11 + 1] * w11;
        dst[idx + 2] = srcData[p00 + 2] * w00 + srcData[p10 + 2] * w10 + srcData[p01 + 2] * w01 + srcData[p11 + 2] * w11;
        dst[idx + 3] = 255;
      }
    }

    outCtx.putImageData(outImg, 0, 0);
    return outCanvas;
  }

  // ==================== STUDIO-GRADE FILTER ENGINE (ZERO BLOWOUT) ====================

  /**
   * Estimate smooth local paper illumination map using morphological dilation (Max-Filter)
   * on a downscaled copy so ink/text NEVER drags the background darker!
   */
  function estimatePaperBackgroundRGBA(srcData, w, h) {
    const maxBgDim = 180;
    const scale = Math.min(1, maxBgDim / Math.max(w, h));
    const bw = Math.max(16, Math.round(w * scale));
    const bh = Math.max(16, Math.round(h * scale));

    const rSmall = new Float32Array(bw * bh);
    const gSmall = new Float32Array(bw * bh);
    const bSmall = new Float32Array(bw * bh);

    // Nearest-area downsample
    const sxStep = w / bw;
    const syStep = h / bh;
    for (let y = 0; y < bh; y++) {
      const sy = Math.min(h - 1, Math.floor((y + 0.5) * syStep));
      for (let x = 0; x < bw; x++) {
        const sx = Math.min(w - 1, Math.floor((x + 0.5) * sxStep));
        const si = (sy * w + sx) * 4;
        const di = y * bw + x;
        rSmall[di] = srcData[si];
        gSmall[di] = srcData[si + 1];
        bSmall[di] = srcData[si + 2];
      }
    }

    // Morphological Max-Filter on luminance (erases dark ink & bridges across photos/stamps cleanly)
    const lumSmall = new Float32Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      lumSmall[i] = 0.299 * rSmall[i] + 0.587 * gSmall[i] + 0.114 * bSmall[i];
    }

    const dilateR = Math.max(6, Math.round(Math.min(bw, bh) * 0.085));
    const blurR = Math.max(4, Math.round(dilateR * 0.85));
    const bgLum = boxBlur2D(morphFilter2D(lumSmall, bw, bh, dilateR, true), bw, bh, blurR);

    // Global paper white-balance estimated from top-20% brightest low-saturation pixels
    let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
    const sortedLum = Float32Array.from(lumSmall).sort();
    const brightCut = sortedLum[Math.floor(sortedLum.length * 0.78)] || 180;
    for (let i = 0; i < bw * bh; i++) {
      if (lumSmall[i] >= brightCut) {
        const sat = Math.max(rSmall[i], gSmall[i], bSmall[i]) - Math.min(rSmall[i], gSmall[i], bSmall[i]);
        if (sat < 48) {
          sumR += rSmall[i]; sumG += gSmall[i]; sumB += bSmall[i]; cnt++;
        }
      }
    }
    let wbR = 1, wbG = 1, wbB = 1;
    if (cnt >= 12) {
      const avgR = sumR / cnt, avgG = sumG / cnt, avgB = sumB / cnt;
      const avgL = 0.299 * avgR + 0.587 * avgG + 0.114 * avgB;
      wbR = clamp(avgL / Math.max(40, avgR), 0.82, 1.25);
      wbG = clamp(avgL / Math.max(40, avgG), 0.82, 1.25);
      wbB = clamp(avgL / Math.max(40, avgB), 0.82, 1.25);
    }

    return { bgLum, wbR, wbG, wbB, bw, bh };
  }

  /**
   * Bilinear lookup into downscaled background map
   */
  function sampleBilinear(plane, bw, bh, fx, fy) {
    const x0 = Math.min(bw - 1, Math.max(0, fx | 0));
    const y0 = Math.min(bh - 1, Math.max(0, fy | 0));
    const x1 = Math.min(bw - 1, x0 + 1);
    const y1 = Math.min(bh - 1, y0 + 1);
    const dx = fx - x0;
    const dy = fy - y0;
    const i00 = y0 * bw + x0;
    const i10 = y0 * bw + x1;
    const i01 = y1 * bw + x0;
    const i11 = y1 * bw + x1;
    return (
      plane[i00] * (1 - dx) * (1 - dy) +
      plane[i10] * dx * (1 - dy) +
      plane[i01] * (1 - dx) * dy +
      plane[i11] * dx * dy
    );
  }

  /**
   * Core RGBA filter processor (testable in Node & Browser!)
   * filterType: 'magic' | 'soft' | 'bw' | 'gray' | 'original'
   */
  function applyFilterToRGBA(srcData, w, h, filterType = 'magic', brightness = 0, contrast = 0) {
    const out = new Uint8ClampedArray(srcData);
    const n = w * h;

    if (filterType === 'magic' || filterType === 'soft') {
      const { bgLum, wbR, wbG, wbB, bw, bh } = estimatePaperBackgroundRGBA(srcData, w, h);
      const isMagic = filterType === 'magic';

      // Target paper white & max shadow gain (strictly capped so nothing blows out!)
      const targetPaper = isMagic ? 244 : 240;
      const maxGain = isMagic ? 1.95 : 1.55;
      const wbStrength = isMagic ? 0.85 : 0.50;
      const effWbR = 1 + (wbR - 1) * wbStrength;
      const effWbG = 1 + (wbG - 1) * wbStrength;
      const effWbB = 1 + (wbB - 1) * wbStrength;

      const normR = new Float32Array(n);
      const normG = new Float32Array(n);
      const normB = new Float32Array(n);
      const lumHist = new Uint32Array(256);

      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);

      for (let y = 0; y < h; y++) {
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;
          const fx = x * scaleX;

          const bLum = Math.max(55, sampleBilinear(bgLum, bw, bh, fx, fy));
          const gLum = Math.min(maxGain, Math.max(0.92, targetPaper / bLum));

          // Pure luminance shadow removal + global neutral paper white-balance (ZERO color halos!)
          const r = clamp(srcData[i] * gLum * effWbR, 0, 255);
          const g = clamp(srcData[i + 1] * gLum * effWbG, 0, 255);
          const b = clamp(srcData[i + 2] * gLum * effWbB, 0, 255);

          normR[p] = r;
          normG[p] = g;
          normB[p] = b;
          const l = clamp(Math.round(0.299 * r + 0.587 * g + 0.114 * b));
          lumHist[l]++;
        }
      }

      // Percentile-anchored smooth LUT (prevents washing out pencil/midtones!)
      let acc = 0, pLow = 10, pHigh = 246;
      const lowTarget = n * 0.015;
      const highTarget = n * 0.92;
      for (let v = 0; v < 256; v++) {
        acc += lumHist[v];
        if (acc >= lowTarget && pLow === 10) pLow = v;
        if (acc >= highTarget) { pHigh = v; break; }
      }
      // Keep safe anchor bounds so low-contrast/dark photos don't clip!
      const blackAnchor = isMagic ? Math.min(pLow * 0.55, 42) : Math.min(pLow * 0.35, 25);
      const whiteAnchor = isMagic ? Math.max(222, Math.min(248, pHigh)) : Math.max(232, Math.min(252, pHigh));
      const span = Math.max(60, whiteAnchor - blackAnchor);

      const lut = new Float32Array(256);
      const gamma = isMagic ? 1.12 : 1.04; // >1 gently deepens ink/pencil without crushing midtones
      for (let v = 0; v < 256; v++) {
        let t = (v - blackAnchor) / span;
        if (t <= 0) {
          lut[v] = 0;
        } else if (t >= 1) {
          // Soft shoulder roll-off into pure paper white (252..255)
          lut[v] = Math.min(255, 250 + (v - whiteAnchor) * 0.35);
        } else {
          // Gentle ink-deepening gamma + subtle S-curve
          let mapped = Math.pow(t, gamma);
          if (isMagic && mapped > 0.86) {
            // Smooth paper clean-up ONLY in top 14% near-white zone
            const u = (mapped - 0.86) / 0.14;
            mapped = 0.86 + 0.14 * (1 - (1 - u) * (1 - u));
          }
          lut[v] = clamp(mapped * 252, 0, 255);
        }
      }

      const satBoost = isMagic ? 1.14 : 1.06;
      for (let p = 0; p < n; p++) {
        const i = p * 4;
        let r = lut[Math.round(normR[p])];
        let g = lut[Math.round(normG[p])];
        let b = lut[Math.round(normB[p])];

        // Selective saturation boost (only on colored ink/stamps, keeps white paper pure neutral)
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const chroma = maxC - minC;
        if (chroma > 12) {
          const avg = (r + g + b) / 3;
          const weight = Math.min(1, (chroma - 12) / 28);
          const s = 1 + (satBoost - 1) * weight;
          r = clamp(avg + (r - avg) * s);
          g = clamp(avg + (g - avg) * s);
          b = clamp(avg + (b - avg) * s);
        }

        out[i] = r;
        out[i + 1] = g;
        out[i + 2] = b;
      }

      // Subtle Unsharp Mask for razor-crisp text on Magic Color
      if (isMagic && w >= 120 && h >= 120) {
        const copy = new Uint8ClampedArray(out);
        const amt = 0.28;
        for (let y = 1; y < h - 1; y++) {
          for (let x = 1; x < w - 1; x++) {
            const idx = (y * w + x) * 4;
            for (let c = 0; c < 3; c++) {
              const center = copy[idx + c];
              const blur = (
                copy[idx - 4 + c] + copy[idx + 4 + c] +
                copy[idx - w * 4 + c] + copy[idx + w * 4 + c]
              ) * 0.25;
              const diff = center - blur;
              // Thresholded sharpen (avoids amplifying flat paper grain)
              if (Math.abs(diff) > 6) {
                out[idx + c] = clamp(center + diff * amt);
              }
            }
          }
        }
      }
    } else if (filterType === 'bw') {
      // Smooth Anti-Aliased Adaptive Document B&W (using integral image)
      const gray = new Float32Array(n);
      const integral = new Float64Array((w + 1) * (h + 1));

      for (let y = 0; y < h; y++) {
        let rowSum = 0;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;
          const lum = 0.299 * srcData[i] + 0.587 * srcData[i + 1] + 0.114 * srcData[i + 2];
          gray[p] = lum;
          rowSum += lum;
          integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
        }
      }

      const radius = Math.max(10, Math.round(Math.min(w, h) * 0.028));
      for (let y = 0; y < h; y++) {
        const y1 = Math.max(0, y - radius);
        const y2 = Math.min(h - 1, y + radius);
        for (let x = 0; x < w; x++) {
          const x1 = Math.max(0, x - radius);
          const x2 = Math.min(w - 1, x + radius);
          const count = (x2 - x1 + 1) * (y2 - y1 + 1);
          const localMean = (
            integral[(y2 + 1) * (w + 1) + (x2 + 1)] -
            integral[y1 * (w + 1) + (x2 + 1)] -
            integral[(y2 + 1) * (w + 1) + x1] +
            integral[y1 * (w + 1) + x1]
          ) / count;

          // Smooth anti-aliased ramp instead of jagged 0/255 step!
          const ratio = gray[y * w + x] / Math.max(30, localMean);
          // ratio < 0.76 -> crisp dark ink (16); ratio > 0.93 -> pure white (255); smooth ramp between!
          let val;
          if (ratio <= 0.75) val = 16;
          else if (ratio >= 0.93) val = 255;
          else {
            const t = (ratio - 0.75) / 0.18;
            // Smoothstep for clean anti-aliased character edges
            val = Math.round(16 + (255 - 16) * (t * t * (3 - 2 * t)));
          }
          const idx = (y * w + x) * 4;
          out[idx] = out[idx + 1] = out[idx + 2] = val;
        }
      }
    } else if (filterType === 'gray') {
      // Shadow-corrected Studio Grayscale
      const { bgLum, bw, bh } = estimatePaperBackgroundRGBA(srcData, w, h);
      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);
      for (let y = 0; y < h; y++) {
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          const fx = x * scaleX;
          const bLum = Math.max(55, sampleBilinear(bgLum, bw, bh, fx, fy));
          const lum = 0.299 * srcData[idx] + 0.587 * srcData[idx + 1] + 0.114 * srcData[idx + 2];
          const gain = Math.min(1.8, Math.max(0.95, 242 / bLum));
          let v = clamp(lum * gain, 0, 255);
          // Gentle contrast
          v = clamp((v - 128) * 1.12 + 128, 0, 255);
          out[idx] = out[idx + 1] = out[idx + 2] = v;
        }
      }
    }

    // Apply user Brightness & Contrast fine-tuning sliders
    if (brightness !== 0 || contrast !== 0) {
      const cVal = contrast * 2.1;
      const cFactor = (259 * (cVal + 255)) / (255 * (259 - cVal));
      const bOffset = brightness * 1.7;
      for (let i = 0; i < out.length; i += 4) {
        out[i]     = clamp(cFactor * (out[i] - 128) + 128 + bOffset);
        out[i + 1] = clamp(cFactor * (out[i + 1] - 128) + 128 + bOffset);
        out[i + 2] = clamp(cFactor * (out[i + 2] - 128) + 128 + bOffset);
      }
    }

    return out;
  }

  function applyFilter(sourceCanvas, filterType = 'magic', brightness = 0, contrast = 0) {
    const w = sourceCanvas.width;
    const h = sourceCanvas.height;
    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const srcImg = srcCtx.getImageData(0, 0, w, h);

    const filteredData = applyFilterToRGBA(srcImg.data, w, h, filterType, brightness, contrast);
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const outCtx = out.getContext('2d');
    outCtx.putImageData(new ImageData(filteredData, w, h), 0, 0);
    return out;
  }

  function rotateCanvas90(sourceCanvas) {
    const out = document.createElement('canvas');
    out.width = sourceCanvas.height;
    out.height = sourceCanvas.width;
    const ctx = out.getContext('2d');
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2);
    return out;
  }

  const api = {
    detectDocumentCorners,
    detectCornersFromRGBA,
    warpPerspective,
    applyFilter,
    applyFilterToRGBA,
    rotateCanvas90,
    orderCorners
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.CVEngine = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
