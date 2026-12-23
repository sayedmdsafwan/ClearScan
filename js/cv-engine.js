/**
 * ClearScan Pro CV Engine v1.0.1 — 100% Pure JS, Zero Dependencies, Offline
 *
 * 1. Dual-Cue Document 4-Corner Detector:
 *    - Morphological Close (erases interior text, preserves paper boundary)
 *    - Otsu Paper-Whiteness + Adaptive Local-Contrast Segmentation + Edge Enclosure
 *    - Connected Component Boundary -> Convex Hull -> 4-Vertex Quad Fitting
 *    - Multi-Cue Quad Scoring + Trimmed Perpendicular Line-Snapping
 *
 * 2. Exact 3x3 Homography Perspective Warp + Smart Fold-Flattening Dewarp:
 *    - Curved-border background trim (eliminates dark wedges from bowed/folded paper)
 *    - 2-Pass Radon Horizontal-Text-Line Fold Straightener (irons wavy accordion folds flat)
 *
 * 3. CamScanner-Grade Studio Filters:
 *    - 'magic'    : Multi-scale fold-tracking illumination + local paper-relative ink enhancement
 *                   + crease-valley cleanup + silky paper denoise + vivid stamp color + ink sharpening
 *    - 'soft'     : Photo-safe gentle shadow lift & neutral white-balance (ideal for IDs & photos)
 *    - 'bw'       : Fold-corrected anti-aliased laser-crisp Black & White
 *    - 'gray'     : Multi-scale shadow-corrected crisp monochrome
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

    // 1. Reduce hull via Douglas-Peucker, then ALWAYS verify against max-area inscribed quad
    //    (prevents douglasPeuckerClosed's arbitrary ring[0] anchor from clipping a true corner)
    let simplified = hull;
    let dpQuad = null;
    for (let f = 0.01; f <= 0.14; f += 0.008) {
      const cand = douglasPeuckerClosed(hull, perim * f);
      if (cand.length === 4 && !dpQuad) {
        const q = orderCorners(cand);
        if (isConvexAndValidQuad(q, w, h)) dpQuad = q;
      }
      if (simplified === hull && cand.length <= 18 && cand.length >= 4) simplified = cand;
    }

    // 2. Max-area inscribed quadrilateral search on reduced hull (<=18 pts)
    let pts = simplified;
    if (pts.length > 18) {
      const step = pts.length / 18;
      pts = [];
      for (let i = 0; i < 18; i++) pts.push(simplified[Math.floor(i * step)]);
    }

    const n = pts.length;
    let bestQuad = dpQuad;
    let bestArea = dpQuad ? quadArea(dpQuad) : -1;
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
    const rCh = new Float32Array(n);
    const gCh = new Float32Array(n);
    const bCh = new Float32Array(n);

    for (let i = 0, p = 0; p < n; i += 4, p++) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      rCh[p] = r; gCh[p] = g; bCh[p] = b;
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

    // Border-sampled desk color model + color-distance map (catches isoluminant / cream / colored paper!)
    const borderR = [], borderG = [], borderB = [];
    const bwStrip = Math.max(2, Math.round(Math.min(w, h) * 0.035));
    for (let y = 0; y < h; y += 2) {
      for (let x = 0; x < w; x += 2) {
        if (x < bwStrip || x >= w - bwStrip || y < bwStrip || y >= h - bwStrip) {
          const p = y * w + x;
          borderR.push(rCh[p]); borderG.push(gCh[p]); borderB.push(bCh[p]);
        }
      }
    }
    borderR.sort((a, b) => a - b);
    borderG.sort((a, b) => a - b);
    borderB.sort((a, b) => a - b);
    const midB = borderR.length >> 1;
    const deskR = borderR[midB] || 128;
    const deskG = borderG[midB] || 128;
    const deskB = borderB[midB] || 128;

    // Erase dark interior text in R/G/B via O(N) morph close so chromatic distance is flat across paper
    const rSmooth = boxBlur2D(morphFilter2D(morphFilter2D(rCh, w, h, closeR, true), w, h, closeR, false), w, h, 2);
    const gSmooth = boxBlur2D(morphFilter2D(morphFilter2D(gCh, w, h, closeR, true), w, h, closeR, false), w, h, 2);
    const bSmooth = boxBlur2D(morphFilter2D(morphFilter2D(bCh, w, h, closeR, true), w, h, closeR, false), w, h, 2);

    const bgDistSmooth = new Float32Array(n);
    for (let p = 0; p < n; p++) {
      const dr = rSmooth[p] - deskR;
      const dg = gSmooth[p] - deskG;
      const db = bSmooth[p] - deskB;
      bgDistSmooth[p] = clamp(Math.sqrt(dr * dr + dg * dg + db * db) * 0.9, 0, 255);
    }

    // Multi-channel Sobel gradients (luminance + max chromatic gradient for isoluminant edges)
    const gx = new Float32Array(n);
    const gy = new Float32Array(n);
    const mag = new Float32Array(n);
    let magSum = 0;

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        const lgx = (
          -graySmooth[idx - w - 1] + graySmooth[idx - w + 1] +
          -2 * graySmooth[idx - 1] + 2 * graySmooth[idx + 1] +
          -graySmooth[idx + w - 1] + graySmooth[idx + w + 1]
        ) * 0.25;
        const lgy = (
          -graySmooth[idx - w - 1] - 2 * graySmooth[idx - w] - graySmooth[idx - w + 1] +
           graySmooth[idx + w - 1] + 2 * graySmooth[idx + w] + graySmooth[idx + w + 1]
        ) * 0.25;
        const dgx = (
          -bgDistSmooth[idx - w - 1] + bgDistSmooth[idx - w + 1] +
          -2 * bgDistSmooth[idx - 1] + 2 * bgDistSmooth[idx + 1] +
          -bgDistSmooth[idx + w - 1] + bgDistSmooth[idx + w + 1]
        ) * 0.25;
        const dgy = (
          -bgDistSmooth[idx - w - 1] - 2 * bgDistSmooth[idx - w] - bgDistSmooth[idx - w + 1] +
           bgDistSmooth[idx + w - 1] + 2 * bgDistSmooth[idx + w] + bgDistSmooth[idx + w + 1]
        ) * 0.25;

        const lm = Math.hypot(lgx, lgy);
        const dm = Math.hypot(dgx, dgy);
        if (dm > lm * 1.15) {
          gx[idx] = dgx;
          gy[idx] = dgy;
          mag[idx] = dm;
          magSum += dm;
        } else {
          gx[idx] = lgx;
          gy[idx] = lgy;
          mag[idx] = lm;
          magSum += lm;
        }
      }
    }

    const candidates = [];

    // ---- Cue 1: Paper-whiteness Otsu, Multi-threshold & Adaptive Local-Contrast Segmentation ----
    const otsuPaper = otsuThreshold(paperSmooth);
    const otsuGray = otsuThreshold(graySmooth);
    const otsuBgDist = otsuThreshold(bgDistSmooth);
    const thresholds = [
      { map: paperSmooth, t: otsuPaper },
      { map: paperSmooth, t: clamp(otsuPaper - 22, 20, 235) },
      { map: paperSmooth, t: clamp(otsuPaper + 16, 20, 235) },
      { map: graySmooth,  t: otsuGray },
      { map: bgDistSmooth, t: Math.max(22, otsuBgDist) },
      { map: bgDistSmooth, t: clamp(otsuBgDist - 14, 18, 200) }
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
      const s = Math.max(
        scoreQuad(cand, gx, gy, graySmooth, w, h),
        scoreQuad(cand, gx, gy, bgDistSmooth, w, h) * 0.96
      );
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
    const finalScore = Math.max(
      scoreQuad(refined, gx, gy, graySmooth, w, h),
      scoreQuad(refined, gx, gy, bgDistSmooth, w, h) * 0.96
    );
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
    tmp.width = 0;
    tmp.height = 0;

    return detectCornersFromRGBA(data, w, h);
  }

  /**
   * Capture quality check on downscaled RGBA data:
   * - Variance of 3x3 Laplacian for blur/defocus detection
   * - Mean & 85th-percentile luminance for darkness/underexposure detection
   */
  function analyzeCaptureQualityRGBA(data, w, h) {
    const n = w * h;
    if (w < 8 || h < 8) {
      return { blurScore: 999, meanLuma: 200, p85Luma: 200, isBlurry: false, isDark: false };
    }

    const gray = new Float32Array(n);
    const hist = new Uint32Array(256);
    let sumL = 0;

    for (let i = 0, p = 0; p < n; i += 4, p++) {
      const l = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      gray[p] = l;
      sumL += l;
      hist[clamp(Math.round(l))]++;
    }

    const meanLuma = sumL / n;
    let acc = 0, p85Luma = 0;
    const target85 = n * 0.85;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target85) { p85Luma = v; break; }
    }

    // 3x3 discrete Laplacian variance on interior pixels (skip 2px margin)
    let lapSum = 0;
    let lapSqSum = 0;
    let count = 0;
    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const p = row + x;
        const lap = 4 * gray[p] - gray[p - 1] - gray[p + 1] - gray[p - w] - gray[p + w];
        lapSum += lap;
        lapSqSum += lap * lap;
        count++;
      }
    }

    const meanLap = count > 0 ? lapSum / count : 0;
    const blurScore = count > 0 ? Math.max(0, (lapSqSum / count) - meanLap * meanLap) : 999;

    // Dark if overall scene is very dim OR even the brightest 15% (paper) is underexposed
    const isDark = meanLuma < 52 || p85Luma < 95;
    // Blurry if Laplacian variance on <=360px copy drops below threshold
    const isBlurry = blurScore < 45;

    return { blurScore, meanLuma, p85Luma, isBlurry, isDark };
  }

  function analyzeCaptureQuality(sourceCanvas) {
    const maxDim = 360;
    const scale = Math.min(1, maxDim / Math.max(sourceCanvas.width, sourceCanvas.height));
    const w = Math.max(32, Math.round(sourceCanvas.width * scale));
    const h = Math.max(32, Math.round(sourceCanvas.height * scale));

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    tmp.width = 0;
    tmp.height = 0;

    return analyzeCaptureQualityRGBA(data, w, h);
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

  function warpPerspectiveRGBA(srcData, sw, sh, normCorners, maxOut = 2500) {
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
    const dst = new Uint8ClampedArray(outW * outH * 4);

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

    return { data: dst, width: outW, height: outH };
  }

  /**
   * Smart Curved-Paper Edge Trim (Coons-style border cleanup):
   * Smoothly trims dark background slivers/triangles leaking along bowed folded paper edges (max 3.2%).
   */
  function straightenBowedBordersRGBA(rgba, w, h) {
    if (w < 160 || h < 160) return rgba;
    const maxTop = Math.round(h * 0.032);
    const maxBot = Math.round(h * 0.032);
    const maxSide = Math.round(w * 0.028);

    let paperSum = 0, paperCnt = 0;
    for (let y = Math.round(h * 0.15); y < Math.round(h * 0.85); y += 8) {
      for (let x = Math.round(w * 0.15); x < Math.round(w * 0.85); x += 8) {
        const i = (y * w + x) * 4;
        const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
        if (l > 120) { paperSum += l; paperCnt++; }
      }
    }
    if (paperCnt < 40) return rgba;
    const bgThresh = Math.min(95, (paperSum / paperCnt) * 0.52);

    function scanCurveH(isTop) {
      const curve = new Float32Array(w);
      const limit = isTop ? maxTop : maxBot;
      let foundAny = false;
      for (let x = 0; x < w; x++) {
        let depth = 0;
        for (let d = 0; d < limit; d++) {
          const y = isTop ? d : (h - 1 - d);
          const i = (y * w + x) * 4;
          const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          if (l < bgThresh) { depth = d + 2; foundAny = true; }
          else break;
        }
        curve[x] = Math.min(limit, depth);
      }
      if (!foundAny) return null;
      const sm = new Float32Array(w);
      const r = Math.max(20, Math.round(w * 0.04));
      for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r); k++) { s += curve[k]; c++; }
        sm[x] = Math.max(curve[x], s / c);
      }
      return sm;
    }

    function scanCurveV(isLeft) {
      const curve = new Float32Array(h);
      const limit = maxSide;
      let foundAny = false;
      for (let y = 0; y < h; y++) {
        let depth = 0;
        for (let d = 0; d < limit; d++) {
          const x = isLeft ? d : (w - 1 - d);
          const i = (y * w + x) * 4;
          const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
          if (l < bgThresh) { depth = d + 2; foundAny = true; }
          else break;
        }
        curve[y] = Math.min(limit, depth);
      }
      if (!foundAny) return null;
      const sm = new Float32Array(h);
      const r = Math.max(20, Math.round(h * 0.04));
      for (let y = 0; y < h; y++) {
        let s = 0, c = 0;
        for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r); k++) { s += curve[k]; c++; }
        sm[y] = Math.max(curve[y], s / c);
      }
      return sm;
    }

    const topC = scanCurveH(true);
    const botC = scanCurveH(false);
    const leftC = scanCurveV(true);
    const rightC = scanCurveV(false);
    if (!topC && !botC && !leftC && !rightC) return rgba;

    const out = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < h; y++) {
      const lx = leftC ? leftC[y] : 0;
      const rx = rightC ? rightC[y] : 0;
      const xSpan = Math.max(10, (w - 1) - lx - rx);
      for (let x = 0; x < w; x++) {
        const sx = lx + (x / (w - 1)) * xSpan;
        const sxIdx = clamp(Math.round(sx), 0, w - 1);
        const ty = topC ? topC[sxIdx] : 0;
        const by = botC ? botC[sxIdx] : 0;
        const ySpan = Math.max(10, (h - 1) - ty - by);
        const sy = ty + (y / (h - 1)) * ySpan;

        const x0 = Math.min(w - 2, Math.max(0, sx | 0));
        const y0 = Math.min(h - 2, Math.max(0, sy | 0));
        const fx = sx - x0, fy = sy - y0;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        const p00 = (y0 * w + x0) * 4, p10 = p00 + 4, p01 = p00 + w * 4, p11 = p01 + 4;
        const di = (y * w + x) * 4;
        out[di]     = rgba[p00] * w00 + rgba[p10] * w10 + rgba[p01] * w01 + rgba[p11] * w11;
        out[di + 1] = rgba[p00 + 1] * w00 + rgba[p10 + 1] * w10 + rgba[p01 + 1] * w01 + rgba[p11 + 1] * w11;
        out[di + 2] = rgba[p00 + 2] * w00 + rgba[p10 + 2] * w10 + rgba[p01 + 2] * w01 + rgba[p11 + 2] * w11;
        out[di + 3] = 255;
      }
    }
    return out;
  }

  /**
   * 2D Radon Horizontal-Text-Line Fold Straightener:
   * Estimates local text/rule slope across a coarse tile mesh and smoothly irons out wavy accordion folds.
   * Zero-op on already-flat documents or blank/photo pages!
   */
  function estimateRadonFoldField(rgba, w, h, cols, rows) {
    const scale = Math.min(1, 460 / Math.max(w, h));
    const dw = Math.round(w * scale);
    const dh = Math.round(h * scale);

    const lum = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      const sy = Math.min(h - 1, Math.floor((y + 0.5) * h / dh));
      for (let x = 0; x < dw; x++) {
        const sx = Math.min(w - 1, Math.floor((x + 0.5) * w / dw));
        const i = (sy * w + sx) * 4;
        lum[y * dw + x] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      }
    }

    const bgLocal = boxBlur2D(lum, dw, dh, 4);
    const ink = new Float32Array(dw * dh);
    for (let i = 0; i < dw * dh; i++) {
      const d = bgLocal[i] - lum[i];
      ink[i] = d > 12 ? Math.min(100, d - 12) : 0;
    }

    const tileW = dw / cols;
    const tileH = dh / rows;
    const slopeGrid = Array.from({ length: rows }, () => new Float32Array(cols));
    const confGrid = Array.from({ length: rows }, () => new Float32Array(cols));

    const slopes = [];
    for (let s = -0.22; s <= 0.221; s += 0.01) slopes.push(s);

    for (let r = 0; r < rows; r++) {
      const y0 = Math.max(8, Math.floor((r - 0.15) * tileH));
      const y1 = Math.min(dh - 8, Math.floor((r + 1.15) * tileH));
      for (let c = 0; c < cols; c++) {
        const x0 = Math.max(4, Math.floor((c - 0.28) * tileW));
        const x1 = Math.min(dw - 4, Math.floor((c + 1.28) * tileW));
        const cx = (x0 + x1) * 0.5;

        let inkSum = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) inkSum += ink[y * dw + x];
        }
        if (inkSum / Math.max(1, (x1 - x0) * (y1 - y0)) < 1.0) continue;

        const projLen = (y1 - y0) + 32;
        const proj = new Float32Array(projLen);
        let bestSlope = 0, bestVar = -1, worstVar = Infinity;

        for (let si = 0; si < slopes.length; si++) {
          const sl = slopes[si];
          proj.fill(0);
          for (let y = y0; y < y1; y++) {
            const rowOff = y * dw;
            const yBase = (y - y0) + 16;
            for (let x = x0; x < x1; x++) {
              const v = ink[rowOff + x];
              if (v <= 0) continue;
              const bin = Math.round(yBase - (x - cx) * sl);
              if (bin >= 0 && bin < projLen) proj[bin] += v;
            }
          }
          let sumSq = 0;
          for (let b = 0; b < projLen; b++) sumSq += proj[b] * proj[b];
          if (sumSq > bestVar) { bestVar = sumSq; bestSlope = sl; }
          if (sumSq < worstVar) worstVar = sumSq;
        }

        const peakRatio = bestVar / Math.max(1, worstVar);
        if (peakRatio > 1.32) {
          slopeGrid[r][c] = bestSlope;
          confGrid[r][c] = clamp((peakRatio - 1.32) / 1.4, 0.15, 1.0);
        }
      }
    }

    const smoothSlope = Array.from({ length: rows }, () => new Float32Array(cols));
    for (let c = 0; c < cols; c++) {
      let colW = 0, colV = 0;
      for (let r = 0; r < rows; r++) { colW += confGrid[r][c]; colV += slopeGrid[r][c] * confGrid[r][c]; }
      const colAvg = colW > 0.15 ? (colV / colW) : 0;

      for (let r = 0; r < rows; r++) {
        let wSum = 0, vSum = 0;
        if (colW > 0.15) { wSum += 0.35; vSum += colAvg * 0.35; }
        for (let dr = -1; dr <= 1; dr++) {
          const rr = r + dr;
          if (rr < 0 || rr >= rows) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const cc = c + dc;
            if (cc < 0 || cc >= cols) continue;
            const cf = confGrid[rr][cc];
            if (cf <= 0) continue;
            const wt = (dr === 0 && dc === 0 ? 1.8 : (dc === 0 ? 0.65 : 0.25)) * cf;
            vSum += slopeGrid[rr][cc] * wt;
            wSum += wt;
          }
        }
        smoothSlope[r][c] = wSum > 0.1 ? (vSum / wSum) : 0;
      }
    }

    const yField = new Float32Array(rows * cols);
    let maxDisp = 0;
    const maxPx = dh * 0.055;
    for (let r = 0; r < rows; r++) {
      const rowVals = new Float32Array(cols);
      let acc = 0;
      for (let c = 1; c < cols; c++) {
        acc += 0.5 * (smoothSlope[r][c - 1] + smoothSlope[r][c]) * tileW;
        rowVals[c] = acc;
      }
      let mean = 0;
      for (let c = 0; c < cols; c++) mean += rowVals[c];
      mean /= cols;
      for (let c = 0; c < cols; c++) {
        const val = clamp(rowVals[c] - mean, -maxPx, maxPx);
        yField[r * cols + c] = val / scale;
        if (Math.abs(val) > maxDisp) maxDisp = Math.abs(val);
      }
    }
    return { yField, maxDisp, cols, rows };
  }

  function applyVerticalFieldRGBA(rgba, w, h, fieldObj) {
    const { yField, cols, rows } = fieldObj;
    const out = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < h; y++) {
      const fy = clamp((y / h) * rows - 0.5, 0, rows - 1);
      for (let x = 0; x < w; x++) {
        const fx = clamp((x / w) * cols - 0.5, 0, cols - 1);
        const dispY = sampleBilinear(yField, cols, rows, fx, fy);
        const sy = clamp(y + dispY, 0, h - 1.001);
        const y0 = sy | 0;
        const dy = sy - y0;
        const p0 = (y0 * w + x) * 4;
        const p1 = p0 + w * 4;
        const di = (y * w + x) * 4;
        out[di]     = rgba[p0] * (1 - dy) + rgba[p1] * dy;
        out[di + 1] = rgba[p0 + 1] * (1 - dy) + rgba[p1 + 1] * dy;
        out[di + 2] = rgba[p0 + 2] * (1 - dy) + rgba[p1 + 2] * dy;
        out[di + 3] = 255;
      }
    }
    return out;
  }

  function flattenFoldsRGBA(rgba, w, h) {
    if (w < 240 || h < 240) return rgba;
    const f1 = estimateRadonFoldField(rgba, w, h, 10, 6);
    if (f1.maxDisp < 1.5) return rgba;
    const pass1 = applyVerticalFieldRGBA(rgba, w, h, f1);
    const f2 = estimateRadonFoldField(pass1, w, h, 12, 6);
    if (f2.maxDisp < 1.2) return pass1;
    // Compose pass1 + pass2 displacement so original pixels are resampled only ONCE for maximum sharpness!
    const out = new Uint8ClampedArray(rgba.length);
    for (let y = 0; y < h; y++) {
      const fy2 = clamp((y / h) * f2.rows - 0.5, 0, f2.rows - 1);
      for (let x = 0; x < w; x++) {
        const fx2 = clamp((x / w) * f2.cols - 0.5, 0, f2.cols - 1);
        const yMid = clamp(y + sampleBilinear(f2.yField, f2.cols, f2.rows, fx2, fy2), 0, h - 1.001);
        const fx1 = clamp((x / w) * f1.cols - 0.5, 0, f1.cols - 1);
        const fy1 = clamp((yMid / h) * f1.rows - 0.5, 0, f1.rows - 1);
        const sy = clamp(yMid + sampleBilinear(f1.yField, f1.cols, f1.rows, fx1, fy1), 0, h - 1.001);
        const y0 = sy | 0;
        const dy = sy - y0;
        const p0 = (y0 * w + x) * 4;
        const p1 = p0 + w * 4;
        const di = (y * w + x) * 4;
        out[di]     = rgba[p0] * (1 - dy) + rgba[p1] * dy;
        out[di + 1] = rgba[p0 + 1] * (1 - dy) + rgba[p1 + 1] * dy;
        out[di + 2] = rgba[p0 + 2] * (1 - dy) + rgba[p1 + 2] * dy;
        out[di + 3] = 255;
      }
    }
    return out;
  }

  function warpPerspective(sourceCanvas, normCorners, maxOut = 2500, options = {}) {
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const srcData = srcCtx.getImageData(0, 0, sw, sh).data;

    const warped = warpPerspectiveRGBA(srcData, sw, sh, normCorners, maxOut);
    let data = straightenBowedBordersRGBA(warped.data, warped.width, warped.height);
    if (options.flattenFolds !== false) {
      data = flattenFoldsRGBA(data, warped.width, warped.height);
    }

    const outCanvas = document.createElement('canvas');
    outCanvas.width = warped.width;
    outCanvas.height = warped.height;
    const outCtx = outCanvas.getContext('2d');
    outCtx.putImageData(new ImageData(data, warped.width, warped.height), 0, 0);
    return outCanvas;
  }

  // ==================== CAMSCANNER-GRADE STUDIO FILTER ENGINE ====================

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
   * Multi-scale Fold-Tracking Paper Illumination & Neutral White-Balance Estimator:
   * - Area-averaged downsample (no text aliasing)
   * - Tight crease-tracking Morphological Closing (hugs fold shadows closely)
   * - Wide Morphological Max illumination + smooth wide per-channel WB (kills cool-blue corner shadows, zero stamp halos)
   */
  function estimateStudioBackgroundRGBA(srcData, w, h, maxBgDim = 260) {
    const scale = Math.min(1, maxBgDim / Math.max(w, h));
    const bw = Math.max(24, Math.round(w * scale));
    const bh = Math.max(24, Math.round(h * scale));
    const bn = bw * bh;

    const rSmall = new Float32Array(bn);
    const gSmall = new Float32Array(bn);
    const bSmall = new Float32Array(bn);
    const lumSmall = new Float32Array(bn);

    const sxStep = w / bw;
    const syStep = h / bh;

    for (let y = 0; y < bh; y++) {
      const y0 = Math.floor(y * syStep);
      const y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * syStep)));
      for (let x = 0; x < bw; x++) {
        const x0 = Math.floor(x * sxStep);
        const x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * sxStep)));
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let yy = y0; yy < y1; yy++) {
          let idx = (yy * w + x0) * 4;
          for (let xx = x0; xx < x1; xx++, idx += 4) {
            sr += srcData[idx];
            sg += srcData[idx + 1];
            sb += srcData[idx + 2];
            cnt++;
          }
        }
        const di = y * bw + x;
        const r = sr / cnt, g = sg / cnt, b = sb / cnt;
        rSmall[di] = r; gSmall[di] = g; bSmall[di] = b;
        lumSmall[di] = 0.299 * r + 0.587 * g + 0.114 * b;
      }
    }

    const minBg = Math.min(bw, bh);
    const rCrease = Math.max(4, Math.round(minBg * 0.032));
    const rWide = Math.max(12, Math.round(minBg * 0.105));

    const creaseCloseL = morphFilter2D(morphFilter2D(lumSmall, bw, bh, rCrease, true), bw, bh, rCrease, false);
    const creaseBgL = boxBlur2D(
      boxBlur2D(creaseCloseL, bw, bh, Math.max(2, Math.round(rCrease * 0.65))),
      bw, bh, Math.max(2, Math.round(rCrease * 0.4))
    );
    const wideBgL = boxBlur2D(morphFilter2D(lumSmall, bw, bh, rWide, true), bw, bh, Math.max(6, Math.round(rWide * 0.75)));

    const wideBlurR = Math.max(6, Math.round(rWide * 0.8));
    const wideR = boxBlur2D(morphFilter2D(rSmall, bw, bh, rWide, true), bw, bh, wideBlurR);
    const wideG = boxBlur2D(morphFilter2D(gSmall, bw, bh, rWide, true), bw, bh, wideBlurR);
    const wideB = boxBlur2D(morphFilter2D(bSmall, bw, bh, rWide, true), bw, bh, wideBlurR);

    const bgR = new Float32Array(bn);
    const bgG = new Float32Array(bn);
    const bgB = new Float32Array(bn);
    const bgL = new Float32Array(bn);

    for (let i = 0; i < bn; i++) {
      // Protect solid dark logos, gray table headers & pencil shading while tightly hugging paper fold shadows
      const safeL = Math.max(creaseBgL[i], wideBgL[i] * 0.80);
      const targetL = safeL * 0.76 + wideBgL[i] * 0.24;
      bgL[i] = targetL;

      const wL = Math.max(30, 0.299 * wideR[i] + 0.587 * wideG[i] + 0.114 * wideB[i]);
      const ratioR = clamp(wideR[i] / wL, 0.86, 1.15);
      const ratioG = clamp(wideG[i] / wL, 0.86, 1.15);
      const ratioB = clamp(wideB[i] / wL, 0.86, 1.15);

      bgR[i] = targetL * ratioR;
      bgG[i] = targetL * ratioG;
      bgB[i] = targetL * ratioB;
    }

    return { bgR, bgG, bgB, bgL, bw, bh };
  }

  /**
   * Core RGBA filter processor (testable in Node & Browser!)
   * filterType: 'magic' | 'soft' | 'bw' | 'gray' | 'original'
   */
  function applyFilterToRGBA(srcData, w, h, filterType = 'magic', brightness = 0, contrast = 0) {
    const out = new Uint8ClampedArray(srcData);
    const n = w * h;

    if (filterType === 'magic') {
      // ==================== MAGIC PRO (CAMSCANNER-GRADE) ====================
      const { bgR, bgG, bgB, bw, bh } = estimateStudioBackgroundRGBA(srcData, w, h, 260);

      const normR = new Float32Array(n);
      const normG = new Float32Array(n);
      const normB = new Float32Array(n);
      const normL = new Float32Array(n);

      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);
      const maxGain = 2.30;

      for (let y = 0; y < h; y++) {
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;
          const fx = x * scaleX;

          const lr = Math.max(48, sampleBilinear(bgR, bw, bh, fx, fy));
          const lg = Math.max(48, sampleBilinear(bgG, bw, bh, fx, fy));
          const lb = Math.max(48, sampleBilinear(bgB, bw, bh, fx, fy));

          const r = clamp(srcData[i]     * Math.min(maxGain, 250 / lr), 0, 255);
          const g = clamp(srcData[i + 1] * Math.min(maxGain, 250 / lg), 0, 255);
          const b = clamp(srcData[i + 2] * Math.min(maxGain, 250 / lb), 0, 255);

          normR[p] = r; normG[p] = g; normB[p] = b;
          normL[p] = 0.299 * r + 0.587 * g + 0.114 * b;
        }
      }

      // Fast Half-Res Local Paper Reference (isolates text/glare/watermark ink vs broad fold creases)
      const hw = Math.max(24, (w + 1) >> 1);
      const hh = Math.max(24, (h + 1) >> 1);
      const halfL = new Float32Array(hw * hh);
      for (let y = 0; y < hh; y++) {
        const sy = Math.min(h - 1, y << 1);
        for (let x = 0; x < hw; x++) {
          const sx = Math.min(w - 1, x << 1);
          halfL[y * hw + x] = normL[sy * w + sx];
        }
      }
      const textR = Math.max(3, Math.round(Math.min(hw, hh) * 0.011));
      const halfClose = morphFilter2D(morphFilter2D(halfL, hw, hh, textR, true), hw, hh, textR, false);
      const halfPaper = boxBlur2D(halfClose, hw, hh, Math.max(2, Math.round(textR * 0.5)));

      const smoothL = boxBlur2D(normL, w, h, 2);

      // 1st-percentile ink black floor
      const hist = new Uint32Array(256);
      for (let p = 0; p < n; p++) hist[clamp(Math.round(normL[p]))]++;
      let acc = 0, p01 = 20;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= n * 0.01) { p01 = v; break; }
      }
      const blackFloor = clamp(p01 * 0.65, 16, 52);

      const hScaleX = (hw - 1) / Math.max(1, w - 1);
      const hScaleY = (hh - 1) / Math.max(1, h - 1);

      for (let y = 0; y < h; y++) {
        const fy = y * hScaleY;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;
          const r0 = normR[p], g0 = normG[p], b0 = normB[p];
          const l0 = normL[p];
          const sl = smoothL[p];
          const lp = Math.max(125, sampleBilinear(halfPaper, hw, hh, x * hScaleX, fy));

          const localRatio = clamp(l0 / lp, 0, 1.05);
          const globalRatio = clamp((l0 - blackFloor) / (248 - blackFloor), 0, 1);
          const strokeDip = Math.max(0, sl - l0);

          const maxC = Math.max(r0, g0, b0);
          const minC = Math.min(r0, g0, b0);
          const chroma = maxC - minC;
          const relSat = maxC > 15 ? chroma / maxC : 0;
          const isColoredInk = relSat > 0.16 && chroma > 20;

          let targetL;
          if (!isColoredInk && localRatio >= 0.895 && l0 >= 202 && strokeDip < 6) {
            // Silky-clean paper & shallow wrinkle suppression (never washes out gray headers or pencil patches!)
            const cleanBase = sl * 0.65 + l0 * 0.35;
            const paperWhite = 0.75 * 253 + 0.25 * Math.min(254, cleanBase * 1.04);
            const u = clamp((localRatio - 0.895) / 0.055, 0, 1) * clamp((l0 - 202) / 18, 0, 1);
            const smoothU = u * u * (3 - 2 * u);
            const edgeSide = Math.min(cleanBase, Math.pow(localRatio, 1.45) * 250);
            targetL = edgeSide * (1 - smoothU) + paperWhite * smoothU;
          } else if (!isColoredInk && localRatio >= 0.81 && localRatio < 0.895 && strokeDip < 5.5 && l0 > 188) {
            // Broad paper fold valley -> lift gently instead of darkening
            const lift = l0 + (247 - l0) * 0.56;
            const tStroke = clamp(strokeDip / 5.5, 0, 1);
            const textVal = Math.pow(clamp((localRatio - 0.10) / 0.84, 0, 1), 1.62) * 244;
            targetL = lift * (1 - tStroke) + textVal * tStroke;
          } else if (!isColoredInk && localRatio >= 0.895 && l0 < 202) {
            // Uniform medium-gray area (shaded table header, pencil drawing, or photo midtone) -> preserve tone cleanly!
            targetL = Math.pow(globalRatio, 1.15) * 246;
          } else {
            // Crisp printed text, faint glare text, watermarks, signatures & colored stamps
            const localEnhanced = Math.pow(clamp((localRatio - 0.10) / 0.84, 0, 1), 1.62) * 244;
            const globalEnhanced = Math.pow(globalRatio, 1.42) * 246;
            targetL = Math.min(localEnhanced, globalEnhanced * 1.04);
          }

          const lumScale = l0 > 4 ? (targetL / l0) : 0;
          let r = r0 * lumScale;
          let g = g0 * lumScale;
          let b = b0 * lumScale;

          if (isColoredInk) {
            const boostW = clamp((relSat - 0.16) / 0.22, 0, 1);
            const sat = 1 + 0.38 * boostW;
            const avg = (r + g + b) / 3;
            r = avg + (r - avg) * sat;
            g = avg + (g - avg) * sat;
            b = avg + (b - avg) * sat;
          } else if (targetL > 205 && relSat < 0.15) {
            const desatW = clamp((targetL - 205) / 38, 0, 1) * clamp((0.15 - relSat) / 0.10, 0, 1) * 0.84;
            r = r + (targetL - r) * desatW;
            g = g + (targetL - g) * desatW;
            b = b + (targetL - b) * desatW;
          }

          out[i] = clamp(r);
          out[i + 1] = clamp(g);
          out[i + 2] = clamp(b);
          out[i + 3] = 255;
        }
      }

      // Ink-Only Edge-Gated Luminance Unsharp Mask (laser-sharp letters, spotless silky white paper)
      if (w >= 120 && h >= 120) {
        const lumOut = new Float32Array(n);
        for (let p = 0; p < n; p++) {
          const i = p * 4;
          lumOut[p] = 0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2];
        }
        const blur1 = boxBlur2D(lumOut, w, h, 1);
        for (let p = 0; p < n; p++) {
          const l = lumOut[p];
          if (l >= 238) continue;
          const d1 = l - blur1[p];
          const thresh = l < 185 ? 5.0 : 8.5;
          if (Math.abs(d1) <= thresh) continue;
          const hiAtten = l > 200 ? clamp((238 - l) / 38, 0, 1) : 1;
          const shift = d1 * 0.92 * hiAtten;
          const i = p * 4;
          out[i]     = clamp(out[i] + shift);
          out[i + 1] = clamp(out[i + 1] + shift);
          out[i + 2] = clamp(out[i + 2] + shift);
        }
      }
    } else if (filterType === 'soft') {
      // ==================== SOFT / PHOTO-SAFE NATURAL DOCUMENT ====================
      const { bgR, bgG, bgB, bw, bh } = estimateStudioBackgroundRGBA(srcData, w, h, 200);
      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);
      const maxGain = 1.65;

      for (let y = 0; y < h; y++) {
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const fx = x * scaleX;
          const lr = Math.max(55, sampleBilinear(bgR, bw, bh, fx, fy));
          const lg = Math.max(55, sampleBilinear(bgG, bw, bh, fx, fy));
          const lb = Math.max(55, sampleBilinear(bgB, bw, bh, fx, fy));

          // Gentle 65% shadow lift so photos & skin tones stay 100% natural
          const gr = 1 + (Math.min(maxGain, 244 / lr) - 1) * 0.72;
          const gg = 1 + (Math.min(maxGain, 244 / lg) - 1) * 0.72;
          const gb = 1 + (Math.min(maxGain, 244 / lb) - 1) * 0.72;

          let r = clamp(srcData[i] * gr, 0, 255);
          let g = clamp(srcData[i + 1] * gg, 0, 255);
          let b = clamp(srcData[i + 2] * gb, 0, 255);

          // Gentle midtone crispness
          r = clamp(Math.pow(r / 255, 1.08) * 255);
          g = clamp(Math.pow(g / 255, 1.08) * 255);
          b = clamp(Math.pow(b / 255, 1.08) * 255);

          out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
        }
      }
    } else if (filterType === 'bw') {
      // ==================== FOLD-CORRECTED ANTI-ALIASED CLEAR B&W ====================
      const { bgL, bw, bh } = estimateStudioBackgroundRGBA(srcData, w, h, 240);
      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);

      const gray = new Float32Array(n);
      const integral = new Float64Array((w + 1) * (h + 1));

      for (let y = 0; y < h; y++) {
        let rowSum = 0;
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const i = p * 4;
          const rawLum = 0.299 * srcData[i] + 0.587 * srcData[i + 1] + 0.114 * srcData[i + 2];
          const bL = Math.max(48, sampleBilinear(bgL, bw, bh, x * scaleX, fy));
          const lum = clamp(rawLum * Math.min(2.3, 250 / bL), 0, 255);
          gray[p] = lum;
          rowSum += lum;
          integral[(y + 1) * (w + 1) + (x + 1)] = integral[y * (w + 1) + (x + 1)] + rowSum;
        }
      }

      const radius = Math.max(10, Math.round(Math.min(w, h) * 0.025));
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

          const ratio = gray[y * w + x] / Math.max(30, localMean);
          let val;
          if (ratio <= 0.72) val = 10;
          else if (ratio >= 0.91) val = 255;
          else {
            const t = (ratio - 0.72) / 0.19;
            val = Math.round(10 + 245 * (t * t * (3 - 2 * t)));
          }
          const idx = (y * w + x) * 4;
          out[idx] = out[idx + 1] = out[idx + 2] = val;
          out[idx + 3] = 255;
        }
      }
    } else if (filterType === 'gray') {
      // ==================== MULTI-SCALE SHADOW-CORRECTED STUDIO GRAY ====================
      const { bgL, bw, bh } = estimateStudioBackgroundRGBA(srcData, w, h, 240);
      const scaleX = (bw - 1) / Math.max(1, w - 1);
      const scaleY = (bh - 1) / Math.max(1, h - 1);
      const grayBuf = new Float32Array(n);

      for (let y = 0; y < h; y++) {
        const fy = y * scaleY;
        for (let x = 0; x < w; x++) {
          const p = y * w + x;
          const idx = p * 4;
          const bLum = Math.max(48, sampleBilinear(bgL, bw, bh, x * scaleX, fy));
          const lum = 0.299 * srcData[idx] + 0.587 * srcData[idx + 1] + 0.114 * srcData[idx + 2];
          let v = clamp(lum * Math.min(2.2, 248 / bLum), 0, 255);
          // Crisp monochrome S-curve
          v = clamp(Math.pow(clamp((v - 18) / 224, 0, 1), 1.32) * 255);
          grayBuf[p] = v;
          out[idx] = out[idx + 1] = out[idx + 2] = v;
          out[idx + 3] = 255;
        }
      }
      if (w >= 120 && h >= 120) {
        const blur1 = boxBlur2D(grayBuf, w, h, 1);
        for (let p = 0; p < n; p++) {
          const l = grayBuf[p];
          if (l >= 238) continue;
          const d1 = l - blur1[p];
          if (Math.abs(d1) <= 6) continue;
          const v = clamp(l + d1 * 0.72);
          const idx = p * 4;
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
    return rotateCanvas(sourceCanvas, 90);
  }

  function rotateCanvas(sourceCanvas, degrees) {
    const deg = ((degrees % 360) + 360) % 360;
    const out = document.createElement('canvas');
    const swap = deg === 90 || deg === 270;
    out.width = swap ? sourceCanvas.height : sourceCanvas.width;
    out.height = swap ? sourceCanvas.width : sourceCanvas.height;
    const ctx = out.getContext('2d');
    if (deg === 0) {
      ctx.drawImage(sourceCanvas, 0, 0);
      return out;
    }
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((deg * Math.PI) / 180);
    ctx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2);
    return out;
  }

  const api = {
    detectDocumentCorners,
    detectCornersFromRGBA,
    analyzeCaptureQuality,
    analyzeCaptureQualityRGBA,
    warpPerspective,
    warpPerspectiveRGBA,
    straightenBowedBordersRGBA,
    flattenFoldsRGBA,
    applyFilter,
    applyFilterToRGBA,
    rotateCanvas,
    rotateCanvas90,
    orderCorners
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.CVEngine = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
