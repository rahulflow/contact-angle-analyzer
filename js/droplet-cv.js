/**
 * Real OpenCV.js Computer Vision Engine for Sessile Water Droplet Analysis.
 *
 * Pipeline:
 * 1. Grayscale conversion & bilateral/Gaussian noise reduction.
 * 2. Multi-cue baseline detection (Hough horizontal line clustering + substrate boundary fitting).
 * 3. Multi-strategy droplet segmentation (Otsu dark-drop, Otsu bright-drop, Canny closed edge mask),
 *    both full-frame and isolated above the detected baseline.
 * 4. Cyclic contour traversal from apex down left/right flanks to baseline contact points.
 * 5. Normalized weighted polynomial tangent fitting u(h) = c0 + c1*h + c2*h^2 at each TPCP
 *    (single-valued for all angles 1°–179°, including overhanging hydrophobic droplets).
 * 6. Quantitative confidence scoring & actionable diagnostic warnings.
 */

import { buildPhysicalMetrics, clampAngle } from './angle-math.js';

/**
 * Solve 3x3 linear system A * x = b via Gaussian elimination with partial pivoting.
 * @param {number[][]} A
 * @param {number[]} b
 * @returns {number[]|null}
 */
function solve3x3(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  const n = 3;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    }
    if (Math.abs(M[pivot][col]) < 1e-10) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    const div = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= div;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

/**
 * Solve 2x2 linear system for linear fallback.
 */
function solve2x2(A, b) {
  const det = A[0][0] * A[1][1] - A[0][1] * A[1][0];
  if (Math.abs(det) < 1e-10) return null;
  return [
    (b[0] * A[1][1] - b[1] * A[0][1]) / det,
    (A[0][0] * b[1] - A[1][0] * b[0]) / det,
  ];
}

/**
 * Robust median of numeric array.
 */
function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Compute distance of point (x, y) to line through (x0, y0) with unit upward normal (nx, ny)
 * and unit along-baseline vector (bx, by).
 */
function toBaselineFrame(pt, origin, bx, by, nx, ny) {
  const dx = pt.x - origin.x;
  const dy = pt.y - origin.y;
  return {
    u: dx * bx + dy * by,
    h: dx * nx + dy * ny,
  };
}

/**
 * Convert local baseline frame (u, h) back to image (x, y).
 */
function fromBaselineFrame(u, h, origin, bx, by, nx, ny) {
  return {
    x: origin.x + u * bx + h * nx,
    y: origin.y + u * by + h * ny,
  };
}

/**
 * Detect candidate horizontal/slightly-tilted baselines from HoughLinesP and substrate edge transitions.
 * Returns ranked list of baseline models: { slope, yMid, angleDeg, score, source }.
 */
function detectBaselineCandidates(cv, gray, edges, W, H) {
  const candidates = [];

  // 1. HoughLinesP on Canny edges
  const lines = new cv.Mat();
  try {
    const minLen = Math.max(24, Math.round(W * 0.1));
    const maxGap = Math.max(12, Math.round(W * 0.06));
    const thresh = Math.max(20, Math.round(W * 0.06));
    cv.HoughLinesP(edges, lines, 1, Math.PI / 180, thresh, minLen, maxGap);

    const rawSegments = [];
    for (let i = 0; i < lines.rows; i++) {
      const x1 = lines.data32S[i * 4];
      const y1 = lines.data32S[i * 4 + 1];
      const x2 = lines.data32S[i * 4 + 2];
      const y2 = lines.data32S[i * 4 + 3];
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy);
      if (len < minLen || Math.abs(dx) < 10) continue;

      const slope = dy / dx;
      const angleDeg = (Math.atan(slope) * 180) / Math.PI;
      if (Math.abs(angleDeg) > 12) continue;

      const yMid = y1 + slope * (W * 0.5 - x1);
      if (yMid < H * 0.22 || yMid > H * 0.97) continue;

      rawSegments.push({ x1, y1, x2, y2, len, slope, yMid });
    }

    // Cluster collinear segments by yMid and slope
    const clusters = [];
    for (const seg of rawSegments) {
      let placed = false;
      for (const cl of clusters) {
        if (Math.abs(cl.yMid - seg.yMid) < 6 && Math.abs(cl.slope - seg.slope) < 0.05) {
          cl.segs.push(seg);
          const totalLen = cl.segs.reduce((s, a) => s + a.len, 0);
          cl.yMid = cl.segs.reduce((s, a) => s + a.yMid * a.len, 0) / totalLen;
          cl.slope = cl.segs.reduce((s, a) => s + a.slope * a.len, 0) / totalLen;
          cl.totalLen = totalLen;
          placed = true;
          break;
        }
      }
      if (!placed) {
        clusters.push({ segs: [seg], yMid: seg.yMid, slope: seg.slope, totalLen: seg.len });
      }
    }

    for (const cl of clusters) {
      // Check how much support exists in left & right outer margins (outside central droplet)
      let outerSupport = 0;
      for (const s of cl.segs) {
        const minX = Math.min(s.x1, s.x2);
        const maxX = Math.max(s.x1, s.x2);
        if (minX < W * 0.32 || maxX > W * 0.68) {
          outerSupport += s.len;
        }
      }
      const coverage = Math.min(1, (cl.totalLen + outerSupport * 0.5) / W);
      candidates.push({
        slope: cl.slope,
        yMid: cl.yMid,
        angleDeg: (Math.atan(cl.slope) * 180) / Math.PI,
        score: coverage * 100,
        source: 'hough',
      });
    }
  } finally {
    lines.delete();
  }

  // 2. Substrate horizon detection via Otsu dark-floor boundary in outer left/right columns
  const otsu = new cv.Mat();
  try {
    cv.threshold(gray, otsu, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
    const data = otsu.data;
    const marginCols = [];
    const leftEnd = Math.floor(W * 0.18);
    const rightStart = Math.floor(W * 0.82);

    const sampleCols = [];
    for (let x = 2; x < leftEnd; x += 2) sampleCols.push(x);
    for (let x = rightStart; x < W - 2; x += 2) sampleCols.push(x);

    for (const x of sampleCols) {
      // Find lowest contiguous dark slab starting near bottom or strong transition
      let bottomDarkCount = 0;
      for (let y = H - 1; y >= Math.floor(H * 0.25); y--) {
        if (data[y * W + x] > 128) bottomDarkCount++;
        else break;
      }
      if (bottomDarkCount >= 6) {
        const yTop = H - bottomDarkCount;
        if (yTop > H * 0.22 && yTop < H * 0.97) {
          marginCols.push({ x, y: yTop });
        }
      }
    }

    if (marginCols.length >= 10) {
      // Robust Theil-Sen / median slope fit across left and right margins
      const leftPts = marginCols.filter((p) => p.x < W * 0.5);
      const rightPts = marginCols.filter((p) => p.x >= W * 0.5);
      if (leftPts.length >= 4 && rightPts.length >= 4) {
        const xL = median(leftPts.map((p) => p.x));
        const yL = median(leftPts.map((p) => p.y));
        const xR = median(rightPts.map((p) => p.x));
        const yR = median(rightPts.map((p) => p.y));
        const slope = (yR - yL) / Math.max(1, xR - xL);
        if (Math.abs((Math.atan(slope) * 180) / Math.PI) <= 12) {
          const yMid = yL + slope * (W * 0.5 - xL);
          candidates.push({
            slope,
            yMid,
            angleDeg: (Math.atan(slope) * 180) / Math.PI,
            score: 88,
            source: 'substrate-horizon',
          });
        }
      }
    }
  } finally {
    otsu.delete();
  }

  // 2b. Margin vertical-gradient horizon detection (finds bright white tables below dark rooms AND dark tables below bright walls)
  const gData = gray.data;
  const posPeaks = []; // bright below dark (dy > 0)
  const negPeaks = []; // dark below bright (dy < 0)
  const leftEndG = Math.floor(W * 0.16);
  const rightStartG = Math.floor(W * 0.84);
  const scanCols = [];
  for (let x = 2; x < leftEndG; x += 2) scanCols.push(x);
  for (let x = rightStartG; x < W - 2; x += 2) scanCols.push(x);

  for (const x of scanCols) {
    let maxPos = 0, yPos = -1;
    let maxNeg = 0, yNeg = -1;
    for (let y = Math.max(4, Math.floor(H * 0.18)); y < Math.min(H - 4, Math.floor(H * 0.90)); y++) {
      const dy = (gData[(y + 3) * W + x] + gData[(y + 2) * W + x]) - (gData[(y - 2) * W + x] + gData[(y - 3) * W + x]);
      if (dy > maxPos) {
        maxPos = dy;
        yPos = y;
      }
      if (-dy > maxNeg) {
        maxNeg = -dy;
        yNeg = y;
      }
    }
    if (maxPos >= 40 && yPos > 0) posPeaks.push({ x, y: yPos, strength: maxPos });
    if (maxNeg >= 40 && yNeg > 0) negPeaks.push({ x, y: yNeg, strength: maxNeg });
  }

  for (const peaks of [posPeaks, negPeaks]) {
    const leftPts = peaks.filter((p) => p.x < W * 0.5);
    const rightPts = peaks.filter((p) => p.x >= W * 0.5);
    if (leftPts.length >= 4 && rightPts.length >= 4) {
      const xL = median(leftPts.map((p) => p.x));
      const yL = median(leftPts.map((p) => p.y));
      const xR = median(rightPts.map((p) => p.x));
      const yR = median(rightPts.map((p) => p.y));
      const slope = (yR - yL) / Math.max(1, xR - xL);
      if (Math.abs((Math.atan(slope) * 180) / Math.PI) <= 12) {
        const yMid = yL + slope * (W * 0.5 - xL);
        candidates.push({
          slope,
          yMid,
          angleDeg: (Math.atan(slope) * 180) / Math.PI,
          score: 86,
          source: 'margin-horizon',
        });
      }
    }
  }

  // 3. Merge nearby candidates & sort by score
  candidates.sort((a, b) => b.score - a.score);
  const deduped = [];
  for (const c of candidates) {
    const existing = deduped.find(
      (d) => Math.abs(d.yMid - c.yMid) < 7 && Math.abs(d.slope - c.slope) < 0.05
    );
    if (existing) {
      existing.score = Math.min(120, existing.score + c.score * 0.35);
    } else {
      deduped.push({ ...c });
    }
  }
  deduped.sort((a, b) => b.score - a.score);
  return deduped;
}

/**
 * Extract dense points array from an OpenCV contour Mat.
 */
function contourToPoints(cnt) {
  const pts = [];
  const data = cnt.data32S;
  for (let i = 0; i < cnt.rows; i++) {
    pts.push({ x: data[i * 2], y: data[i * 2 + 1] });
  }
  return pts;
}

/**
 * Compute mean Sobel edge gradient magnitude along contour perimeter points.
 */
function computeRimGradient(pts, gradData, W, H) {
  if (!gradData || !pts.length) return 0;
  const step = Math.max(1, Math.floor(pts.length / 60));
  let sum = 0;
  let count = 0;
  for (let i = 0; i < pts.length; i += step) {
    const x = Math.max(0, Math.min(W - 1, pts[i].x));
    const y = Math.max(0, Math.min(H - 1, pts[i].y));
    sum += gradData[y * W + x];
    count++;
  }
  return count ? sum / count : 0;
}

/**
 * Given a binary mask, find candidate droplet contours and score them.
 */
function extractContourCandidates(cv, mask, W, H, baselineHint, methodLabel, gradData, targetPoint, inRoi) {
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();
  const hull = new cv.Mat();
  const results = [];

  try {
    cv.findContours(mask, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE);
    const imgArea = W * H;

    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      try {
        const area = cv.contourArea(cnt);
        if (area < Math.max(90, imgArea * 0.0007) || area > imgArea * 0.78) continue;

        const rect = cv.boundingRect(cnt);
        // Reject full-width horizontal slabs unless we clipped above baseline
        if (rect.width > W * 0.88 && rect.height < H * 0.25) continue;
        if (rect.width < 16 || rect.height < 7) continue;

        const aspect = rect.width / rect.height;
        if (aspect < 0.3 || aspect > 16.0) continue;

        // Convex hull solidity check rejects ragged background shapes & table-edge stripes
        cv.convexHull(cnt, hull, false, true);
        const hullArea = cv.contourArea(hull);
        const solidity = hullArea > 0 ? area / hullArea : 0;
        if (solidity < 0.72) continue;

        const pts = contourToPoints(cnt);
        if (pts.length < 24) continue;

        // Check border clipping
        const touchesLeft = rect.x <= 1;
        const touchesRight = rect.x + rect.width >= W - 2;
        const touchesTop = rect.y <= 1;
        if (touchesLeft && touchesRight) continue; // merged wall-to-wall slab

        const rimGrad = computeRimGradient(pts, gradData, W, H);
        if (rimGrad < 6) continue; // ignore ultra-flat noise while keeping faint clear-water menisci

        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;

        // Reject small top-edge background objects (syringe handles, wall clutter, ceiling) in uncropped auto mode
        if (!targetPoint && !inRoi && cy < H * 0.18 && rect.height < H * 0.30) {
          continue;
        }
        // Reject vertical objects touching the top edge (e.g. syringe needle)
        if (!targetPoint && touchesTop && aspect < 0.85) {
          continue;
        }

        // When user explicitly tapped a droplet, never jump to distant objects across the image
        const dxBox = targetPoint
          ? Math.max(0, rect.x - targetPoint.x, targetPoint.x - (rect.x + rect.width))
          : 0;
        const dyBox = targetPoint
          ? Math.max(0, rect.y - targetPoint.y, targetPoint.y - (rect.y + rect.height))
          : 0;
        const boxDist = Math.hypot(dxBox, dyBox);
        if (targetPoint && boxDist > Math.max(65, Math.min(W, H) * 0.22)) {
          continue;
        }

        let score = 45;
        // Prefer crisp meniscus edges & high-solidity dome shapes
        score += Math.min(24, rimGrad * 0.32);
        score += (solidity - 0.72) * 55;

        // Droplets typically occupy 0.5%–25% of frame; taper off for huge background slabs
        const areaFrac = area / imgArea;
        if (areaFrac <= 0.25) {
          score += Math.min(22, areaFrac * 220);
        } else {
          score += Math.max(0, 22 - (areaFrac - 0.25) * 60);
        }

        if (aspect >= 0.75 && aspect <= 10.0) score += 14;
        else if (aspect < 0.55) score -= 24; // e.g. vertical syringe needle

        if (touchesLeft || touchesRight || touchesTop) {
          score -= inRoi ? 65 : 60;
        }

        if (targetPoint) {
          const centerDistPx = Math.hypot(cx - targetPoint.x, cy - targetPoint.y);

          // Reward centroid proximity strongly, while preferring the full droplet over tiny internal reflection specks
          score += 75 * Math.exp(-centerDistPx / 55);
          if (boxDist === 0 && rect.width < W * 0.78 && rect.height < H * 0.78) {
            score += 55;
            if (rect.width >= 36 && rect.height >= 16) score += 22;
            else if (rect.width < 28 && rect.height < 20) score -= 24; // internal specular dot
          } else if (boxDist === 0) {
            score -= 35; // giant enclosing background region
          } else if (boxDist > 25) {
            score -= Math.min(90, boxDist * 0.9);
          }
        } else {
          // Prefer droplets near horizontal center & middle/lower surface over far corners/top needle background
          const centerDist = Math.hypot((cx - W * 0.5) / W, (cy - H * 0.56) / H);
          score -= centerDist * 48;
          if (cx < W * 0.15 || cx > W * 0.85) score -= 48;
          if (cy < H * 0.22) score -= 60;
        }

        results.push({
          pts,
          rect,
          area,
          solidity,
          rimGrad,
          score,
          baselineHint,
          methodLabel,
          clippedBorder: touchesLeft || touchesRight || touchesTop,
        });
      } finally {
        cnt.delete();
      }
    }
  } finally {
    hull.delete();
    contours.delete();
    hierarchy.delete();
  }

  return results;
}

/**
 * Determine effective baseline for a contour candidate.
 * Handles:
 *  - Known substrate horizon baselineHint
 *  - Reflection waist (when contour spans below baselineHint or narrows sharply)
 *  - Flat-bottom isolated droplet (baseline lies across bottom-most perimeter)
 */
function resolveBaselineForContour(pts, baselineCandidates, W, H, forcedHint) {
  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const p of pts) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
  }
  const dropH = maxY - minY;

  if (forcedHint) {
    return forcedHint;
  }

  // Check if any strong baseline candidate passes near the bottom or reflection waist of this contour
  for (const cand of baselineCandidates) {
    const yAtCenter = cand.yMid + cand.slope * ((minX + maxX) * 0.5 - W * 0.5);
    const relPos = (yAtCenter - minY) / Math.max(1, dropH);
    // Either right at the bottom of the droplet (0.78..1.05) OR at a reflection waist (0.42..0.78)
    if (relPos >= 0.42 && relPos <= 1.06 && cand.score >= 30) {
      // Check if it's a reflection waist: significant contour area exists both above and below
      if (relPos < 0.84) {
        const above = pts.filter((p) => p.y < cand.yMid + cand.slope * (p.x - W * 0.5) - 2).length;
        const below = pts.filter((p) => p.y > cand.yMid + cand.slope * (p.x - W * 0.5) + 2).length;
        if (above > 15 && below > 15) {
          return { ...cand, hasReflection: true };
        }
      } else {
        return { ...cand, hasReflection: false };
      }
    }
  }

  // Fallback: fit line through bottom-most points of the contour
  const bottomBand = pts.filter((p) => p.y >= maxY - Math.max(2, dropH * 0.04));
  if (bottomBand.length >= 2) {
    const bMinX = Math.min(...bottomBand.map((p) => p.x));
    const bMaxX = Math.max(...bottomBand.map((p) => p.x));
    const leftBottom = bottomBand.filter((p) => p.x <= bMinX + (bMaxX - bMinX) * 0.35);
    const rightBottom = bottomBand.filter((p) => p.x >= bMaxX - (bMaxX - bMinX) * 0.35);
    let slope = 0;
    let yMid = maxY;
    if (leftBottom.length && rightBottom.length && bMaxX - bMinX > 15) {
      const lx = median(leftBottom.map((p) => p.x));
      const ly = median(leftBottom.map((p) => p.y));
      const rx = median(rightBottom.map((p) => p.x));
      const ry = median(rightBottom.map((p) => p.y));
      const rawSlope = (ry - ly) / Math.max(1, rx - lx);
      if (Math.abs((Math.atan(rawSlope) * 180) / Math.PI) <= 8) {
        slope = rawSlope;
        yMid = ly + slope * (W * 0.5 - lx);
      }
    }
    return {
      slope,
      yMid,
      angleDeg: (Math.atan(slope) * 180) / Math.PI,
      score: 45,
      source: 'contour-bottom',
      hasReflection: false,
    };
  }

  return {
    slope: 0,
    yMid: maxY,
    angleDeg: 0,
    score: 25,
    source: 'fallback-maxy',
    hasReflection: false,
  };
}

/**
 * Walk the cyclic contour outward in both directions from the apex to extract
 * the Left flank and Right flank strictly above the baseline.
 */
function extractDropletFlanks(pts, baseline, W) {
  const bLen = Math.hypot(1, baseline.slope);
  // Unit vector along baseline left-to-right
  const bx = 1 / bLen;
  const by = baseline.slope / bLen;
  // Unit upward normal (pointing up in image coordinates: ny < 0)
  let nx = -by;
  let ny = bx;
  if (ny > 0) {
    nx = by;
    ny = -bx;
  }

  const origin = { x: W * 0.5, y: baseline.yMid };

  const framed = pts.map((p, idx) => {
    const f = toBaselineFrame(p, origin, bx, by, nx, ny);
    return { ...p, u: f.u, h: f.h, idx };
  });

  // Find apex (maximum height h above baseline) and minimum h near bottom
  let apexIdx = 0;
  let maxH = -Infinity;
  let minH = Infinity;
  for (let i = 0; i < framed.length; i++) {
    if (framed[i].h > maxH) {
      maxH = framed[i].h;
      apexIdx = i;
    }
    if (framed[i].h < minH) {
      minH = framed[i].h;
    }
  }

  if (maxH < 7) return null;

  // If the contour has a reflection below baseline, minH is deeply negative and flanks cross h = 0.
  // If the contour rests on or was sliced at the baseline, its bottom row sits at minH >= -1.
  const hasLowerBody = minH < -Math.max(4, maxH * 0.12);
  const stopH = hasLowerBody ? 0.4 : Math.max(0.8, minH + 1.1);

  const n = framed.length;
  const walkDirection = (step) => {
    const flank = [];
    // Walk around cyclic contour from apex downward until reaching the baseline contact zone
    for (let k = 0; k < n; k++) {
      const idx = (apexIdx + step * k + n) % n;
      const pt = framed[idx];
      if (pt.h >= -0.8) {
        flank.push(pt);
      }
      if (k > 5 && pt.h <= stopH) {
        break;
      }
    }
    return flank;
  };

  const walkA = walkDirection(1);
  const walkB = walkDirection(-1);

  if (walkA.length < 6 || walkB.length < 6) return null;

  // Determine which walk is Left vs Right by comparing endpoints / mean u
  const endAU = walkA[walkA.length - 1].u;
  const endBU = walkB[walkB.length - 1].u;

  const leftFromApex = endAU < endBU ? walkA : walkB;
  const rightFromApex = endAU < endBU ? walkB : walkA;

  // Order each flank from bottom (near contact point) upward to apex
  const leftFlank = [...leftFromApex].reverse();
  const rightFlank = [...rightFromApex].reverse();

  // Check monotonic dome rise from contact point up to apex (rejects jagged background artifacts)
  const checkFlankSmoothness = (flank) => {
    if (flank.length < 4) return 0;
    let peakH = -Infinity;
    let reversals = 0;
    for (const p of flank) {
      if (p.h < peakH - 2.2) reversals++;
      if (p.h > peakH) peakH = p.h;
    }
    return Math.max(0, 1 - reversals / Math.max(4, flank.length * 0.25));
  };

  const domeSmoothness = (checkFlankSmoothness(leftFlank) + checkFlankSmoothness(rightFlank)) / 2;

  // Build continuous upper outline from left contact -> apex -> right contact
  const outlinePoints = [...leftFlank, ...rightFromApex.slice(1)];

  return {
    origin,
    bx,
    by,
    nx,
    ny,
    maxH,
    apex: framed[apexIdx],
    leftFlank,
    rightFlank,
    outlinePoints,
    domeSmoothness,
  };
}

/**
 * Fit local tangent polynomial u_in(h) = c0 + c1*h + c2*h^2 near the three-phase contact point.
 * Here u_in points inward toward droplet interior (so angle = atan2(1, c1)).
 *
 * @param {Array<{x:number,y:number,u:number,h:number}>} flankBottomToTop
 * @param {boolean} isLeftSide
 * @param {number} maxH
 */
function fitContactTangent(flankBottomToTop, isLeftSide, maxH, origin, bx, by, nx, ny) {
  // Convert u into inward coordinate:
  // For left side, inward is +u. For right side, inward is -u.
  const sign = isLeftSide ? 1 : -1;

  // Filter strictly rising meniscus points above baseline blur band
  // using a balanced local neighborhood near the contact point.
  const minFitH = Math.min(1.8, maxH * 0.08);
  const maxFitH = maxH < 20
    ? Math.max(6, maxH * 0.72)
    : Math.max(22, Math.min(maxH * 0.32, 48));

  let fitPts = flankBottomToTop.filter((p) => p.h >= minFitH && p.h <= maxFitH);
  if (fitPts.length < 7) {
    fitPts = flankBottomToTop.filter((p) => p.h >= 0.8 && p.h <= Math.max(14, maxH * 0.65));
  }
  if (fitPts.length < 5) {
    fitPts = flankBottomToTop.filter((p) => p.h >= 0.4);
  }
  if (fitPts.length < 3) return null;

  // Deduplicate/sort by ascending h and trim any trailing horizontal floor points
  fitPts = [...fitPts].sort((a, b) => a.h - b.h);

  const scaleH = Math.max(1, fitPts[fitPts.length - 1].h);

  // Weighted least squares in normalized height t = h / scaleH
  // u_in(t) = a0 + a1 * t + a2 * t^2
  // Then at h = 0: u_in(0) = a0, and du_in/dh(0) = a1 / scaleH
  let S00 = 0, S01 = 0, S02 = 0, S11 = 0, S12 = 0, S22 = 0;
  let B0 = 0, B1 = 0, B2 = 0;

  for (const p of fitPts) {
    const t = p.h / scaleH;
    const uIn = sign * p.u;
    // Slight weighting toward lower points closer to the TPCP
    const w = 1 / (0.35 + t);
    const t2 = t * t;
    S00 += w;
    S01 += w * t;
    S02 += w * t2;
    S11 += w * t2;
    S12 += w * t * t2;
    S22 += w * t2 * t2;
    B0 += w * uIn;
    B1 += w * uIn * t;
    B2 += w * uIn * t2;
  }

  // Tiny ridge on quadratic term to prevent curvature blow-up on short noisy arcs
  const ridge = 1e-3 * S00;
  let coeffs = fitPts.length >= 8
    ? solve3x3(
        [
          [S00, S01, S02],
          [S01, S11, S12],
          [S02, S12, S22 + ridge],
        ],
        [B0, B1, B2]
      )
    : null;

  let a0, a1, a2;
  if (coeffs) {
    [a0, a1, a2] = coeffs;
  } else {
    const lin = solve2x2(
      [
        [S00, S01],
        [S01, S11 + 1e-6],
      ],
      [B0, B1]
    );
    if (!lin) return null;
    [a0, a1] = lin;
    a2 = 0;
  }

  // Compute fit RMSE in pixels
  let sqErr = 0;
  for (const p of fitPts) {
    const t = p.h / scaleH;
    const pred = a0 + a1 * t + a2 * t * t;
    const err = sign * p.u - pred;
    sqErr += err * err;
  }
  const rmsePx = Math.sqrt(sqErr / fitPts.length);

  // Slope du_in/dh at h = 0
  const duDh = a1 / scaleH;
  const angleDeg = clampAngle((Math.atan2(1, duDh) * 180) / Math.PI);

  // Contact point on baseline (h = 0, u = sign * a0)
  const contactU = sign * a0;
  const contactPt = fromBaselineFrame(contactU, 0, origin, bx, by, nx, ny);

  // Tangent ray endpoint at length ~ max(55, maxH * 0.75) along fitted tangent vector
  const rayLen = Math.max(55, Math.min(140, maxH * 0.85));
  const dirNorm = Math.hypot(duDh, 1);
  const dirUIn = duDh / dirNorm;
  const dirH = 1 / dirNorm;
  const tangentEnd = fromBaselineFrame(
    contactU + sign * dirUIn * rayLen,
    dirH * rayLen,
    origin,
    bx,
    by,
    nx,
    ny
  );

  return {
    angleDeg,
    contactPt,
    tangentEnd,
    rmsePx,
    fitPoints: fitPts.map((p) => ({ x: p.x, y: p.y })),
    contactU,
  };
}

/**
 * Shift all coordinates in an analysis result by (dx, dy) when running inside a local ROI.
 */
function offsetAnalysisResult(res, dx, dy) {
  if (!res || !res.success || (dx === 0 && dy === 0)) return res;
  const shiftPt = (p) => (p ? { x: p.x + dx, y: p.y + dy } : p);
  return {
    ...res,
    baseline: res.baseline
      ? { ...res.baseline, p1: shiftPt(res.baseline.p1), p2: shiftPt(res.baseline.p2) }
      : res.baseline,
    leftContact: shiftPt(res.leftContact),
    rightContact: shiftPt(res.rightContact),
    leftTangentEnd: shiftPt(res.leftTangentEnd),
    rightTangentEnd: shiftPt(res.rightTangentEnd),
    apex: shiftPt(res.apex),
    outlinePoints: res.outlinePoints?.map(shiftPt),
    leftFitPoints: res.leftFitPoints?.map(shiftPt),
    rightFitPoints: res.rightFitPoints?.map(shiftPt),
  };
}

/**
 * Run automatic OpenCV.js sessile droplet detection on an HTMLCanvasElement.
 *
 * @param {any} cv - Initialized OpenCV.js module
 * @param {HTMLCanvasElement} canvas - Preprocessed (cropped/adjusted) image canvas
 * @param {{
 *   polarity?: 'auto'|'dark'|'bright',
 *   pxPerMm?: number|null,
 *   targetPoint?: {x: number, y: number}|null
 * }} [options]
 */
export function analyzeDropletWithOpenCV(cv, canvas, options = {}) {
  const polarity = options.polarity || 'auto';
  const pxPerMm = options.pxPerMm || null;
  const targetPoint = options.targetPoint || null;

  // If user tapped/clicked on a specific droplet in a large frame, analyze a generous local ROI first (avoids clipping large drops)
  if (targetPoint && !options._inRoi) {
    const W0 = canvas.width;
    const H0 = canvas.height;
    const roiW = Math.min(W0, Math.max(280, Math.round(W0 * 0.56)));
    const roiH = Math.min(H0, Math.max(220, Math.round(H0 * 0.56)));
    if (roiW < W0 * 0.9 || roiH < H0 * 0.9) {
      const rx = Math.max(0, Math.min(W0 - roiW, Math.round(targetPoint.x - roiW / 2)));
      const ry = Math.max(0, Math.min(H0 - roiH, Math.round(targetPoint.y - roiH / 2)));
      const roiCanvas = document.createElement('canvas');
      roiCanvas.width = roiW;
      roiCanvas.height = roiH;
      roiCanvas.getContext('2d').drawImage(canvas, rx, ry, roiW, roiH, 0, 0, roiW, roiH);
      const roiRes = analyzeDropletWithOpenCV(cv, roiCanvas, {
        ...options,
        targetPoint: { x: targetPoint.x - rx, y: targetPoint.y - ry },
        _inRoi: true,
      });
      if (roiRes && roiRes.success && !roiRes.diagnostics?.clippedBorder) {
        return offsetAnalysisResult(roiRes, rx, ry);
      }
    }
  }

  const src = cv.imread(canvas);
  const gray = new cv.Mat();
  const smooth = new cv.Mat();
  const edges = new cv.Mat();
  const gx = new cv.Mat();
  const gy = new cv.Mat();
  const agx = new cv.Mat();
  const agy = new cv.Mat();
  const gradMag = new cv.Mat();

  const matsToClean = [src, gray, smooth, edges, gx, gy, agx, agy, gradMag];

  try {
    const W = src.cols;
    const H = src.rows;

    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, smooth, new cv.Size(3, 3), 0.8);

    // Compute gradient magnitude for rim contrast validation
    cv.Sobel(smooth, gx, cv.CV_16S, 1, 0, 3);
    cv.Sobel(smooth, gy, cv.CV_16S, 0, 1, 3);
    cv.convertScaleAbs(gx, agx);
    cv.convertScaleAbs(gy, agy);
    cv.addWeighted(agx, 0.5, agy, 0.5, 0, gradMag);
    const gradData = gradMag.data;

    // Adaptive Canny thresholds
    cv.Canny(smooth, edges, 35, 110);

    const baselineCandidates = detectBaselineCandidates(cv, smooth, edges, W, H);

    // Build segmentation masks to test
    const allContourCandidates = [];
    const kClose = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(3, 3));
    matsToClean.push(kClose);

    const addMaskCandidates = (mask, hint, label) => {
      const closed = new cv.Mat();
      try {
        cv.morphologyEx(mask, closed, cv.MORPH_CLOSE, kClose);
        const cands = extractContourCandidates(cv, closed, W, H, hint, label, gradData, targetPoint, Boolean(options._inRoi));
        // Keep top 5 per mask so noisy masks cannot crowd out cleaner segmentations
        cands.sort((a, b) => b.score - a.score);
        allContourCandidates.push(...cands.slice(0, 5));
      } finally {
        closed.delete();
      }
    };

    // Determine border brightness to guide auto polarity
    const borderSamples = [];
    const gData = smooth.data;
    for (let x = 0; x < W; x += 4) {
      borderSamples.push(gData[x]); // top row
      borderSamples.push(gData[Math.floor(H * 0.15) * W + x]);
    }
    const bgMedian = median(borderSamples);

    const tryDark = polarity === 'dark' || polarity === 'auto';
    const tryBright = polarity === 'bright' || (polarity === 'auto' && bgMedian < 155);

    // Helper to slice a binary mask strictly above a candidate baseline
    const sliceAboveBaseline = (mask, bCand, label) => {
      const sliced = mask.clone();
      try {
        const sData = sliced.data;
        for (let x = 0; x < W; x++) {
          const yCut = Math.ceil(bCand.yMid + bCand.slope * (x - W * 0.5));
          for (let y = Math.max(0, yCut); y < H; y++) {
            sData[y * W + x] = 0;
          }
        }
        addMaskCandidates(sliced, bCand, label);
      } finally {
        sliced.delete();
      }
    };

    // 1. Otsu dark droplet
    if (tryDark) {
      const maskDark = new cv.Mat();
      matsToClean.push(maskDark);
      cv.threshold(smooth, maskDark, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
      addMaskCandidates(maskDark, null, 'otsu-dark');
      for (const bCand of baselineCandidates.slice(0, 4)) {
        sliceAboveBaseline(maskDark, bCand, 'otsu-dark-above-baseline');
      }
    }

    // 2. Otsu bright droplet
    if (tryBright) {
      const maskBright = new cv.Mat();
      matsToClean.push(maskBright);
      cv.threshold(smooth, maskBright, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      addMaskCandidates(maskBright, null, 'otsu-bright');
      for (const bCand of baselineCandidates.slice(0, 4)) {
        sliceAboveBaseline(maskBright, bCand, 'otsu-bright-above-baseline');
      }
    }

    // 3. Local Adaptive Thresholding & Local Background Deviation (handles clear drops on matching light/wood surfaces)
    const blockSizeRaw = Math.max(31, Math.min(81, Math.round(Math.min(W, H) * 0.25)));
    const blockSize = blockSizeRaw % 2 === 0 ? blockSizeRaw + 1 : blockSizeRaw;

    const localBg = new cv.Mat();
    const localDiff = new cv.Mat();
    const localDevMask = new cv.Mat();
    const localDevSoft = new cv.Mat();
    const kRing = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5));
    matsToClean.push(localBg, localDiff, localDevMask, localDevSoft, kRing);
    cv.GaussianBlur(smooth, localBg, new cv.Size(blockSize, blockSize), 0);
    cv.absdiff(smooth, localBg, localDiff);
    cv.threshold(localDiff, localDevMask, 14, 255, cv.THRESH_BINARY);
    addMaskCandidates(localDevMask, null, 'local-deviation');

    // Soft local-deviation ring closure for very clear droplets on matching light surfaces
    const kRingBig = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(13, 13));
    matsToClean.push(kRingBig);
    cv.threshold(localDiff, localDevSoft, 7, 255, cv.THRESH_BINARY);
    cv.morphologyEx(localDevSoft, localDevSoft, cv.MORPH_CLOSE, kRing);
    addMaskCandidates(localDevSoft, null, 'local-deviation-soft');

    if (targetPoint) {
      const localRingFilled = new cv.Mat();
      matsToClean.push(localRingFilled);
      cv.morphologyEx(localDevSoft, localRingFilled, cv.MORPH_CLOSE, kRingBig);
      addMaskCandidates(localRingFilled, null, 'local-ring-closed');
    }

    if (tryDark) {
      const adapDark = new cv.Mat();
      matsToClean.push(adapDark);
      cv.adaptiveThreshold(smooth, adapDark, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY_INV, blockSize, 9);
      addMaskCandidates(adapDark, null, 'adaptive-dark');
    }
    if (tryBright) {
      const adapBright = new cv.Mat();
      matsToClean.push(adapBright);
      cv.adaptiveThreshold(smooth, adapBright, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, -9);
      addMaskCandidates(adapBright, null, 'adaptive-bright');
    }

    // 4. Canny edge-closed contour fallback (standard + soft thresholds for clear translucent drops)
    const edgeClosed = new cv.Mat();
    const softEdges = new cv.Mat();
    const softEdgeClosed = new cv.Mat();
    const kEdge = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(5, 5));
    matsToClean.push(edgeClosed, softEdges, softEdgeClosed, kEdge);
    cv.dilate(edges, edgeClosed, kEdge);
    cv.morphologyEx(edgeClosed, edgeClosed, cv.MORPH_CLOSE, kEdge);
    addMaskCandidates(edgeClosed, null, 'canny-closed');

    cv.Canny(smooth, softEdges, 16, 48);
    cv.dilate(softEdges, softEdgeClosed, kEdge);
    cv.morphologyEx(softEdgeClosed, softEdgeClosed, cv.MORPH_CLOSE, kEdge);
    addMaskCandidates(softEdgeClosed, null, 'canny-soft-closed');

    // Evaluate top candidates through flank extraction & tangent fitting
    let bestResult = null;
    let bestQuality = -Infinity;

    allContourCandidates.sort((a, b) => b.score - a.score);
    const topCandidates = allContourCandidates.slice(0, 32);

    for (const cand of topCandidates) {
      const baseline = resolveBaselineForContour(
        cand.pts,
        baselineCandidates,
        W,
        H,
        cand.baselineHint
      );

      const flanks = extractDropletFlanks(cand.pts, baseline, W);
      if (!flanks || flanks.domeSmoothness < 0.35) continue;

      const leftFit = fitContactTangent(
        flanks.leftFlank,
        true,
        flanks.maxH,
        flanks.origin,
        flanks.bx,
        flanks.by,
        flanks.nx,
        flanks.ny
      );
      const rightFit = fitContactTangent(
        flanks.rightFlank,
        false,
        flanks.maxH,
        flanks.origin,
        flanks.bx,
        flanks.by,
        flanks.nx,
        flanks.ny
      );

      if (!leftFit || !rightFit) continue;

      // Strict ordering & anti-extrapolation guards: left TPCP must lie strictly left of right TPCP
      if (leftFit.contactU >= rightFit.contactU - 8) continue;

      const baseWidthPx = Math.hypot(
        rightFit.contactPt.x - leftFit.contactPt.x,
        rightFit.contactPt.y - leftFit.contactPt.y
      );
      if (baseWidthPx < Math.min(20, W * 0.08)) continue;

      const maxExtrapolation = Math.max(20, baseWidthPx * 0.35);
      if (
        Math.abs(leftFit.contactU - flanks.leftFlank[0].u) > maxExtrapolation ||
        Math.abs(rightFit.contactU - flanks.rightFlank[0].u) > maxExtrapolation
      ) {
        continue;
      }

      // Compute quality score combining contour score, dome smoothness, baseline support, fit RMSE, and symmetry
      const meanRmse = (leftFit.rmsePx + rightFit.rmsePx) / 2;
      const angleDiff = Math.abs(leftFit.angleDeg - rightFit.angleDeg);

      let quality = cand.score;
      quality += flanks.domeSmoothness * 18;
      quality += Math.min(25, baseline.score * 0.25);
      quality -= meanRmse * 9;
      quality -= Math.min(20, angleDiff * 0.35);
      if (cand.methodLabel.includes('otsu') || cand.methodLabel.includes('adaptive')) quality += 8;

      if (quality > bestQuality) {
        bestQuality = quality;
        bestResult = {
          cand,
          baseline,
          flanks,
          leftFit,
          rightFit,
          baseWidthPx,
          meanRmse,
          angleDiff,
        };
      }
    }

    if (!bestResult) {
      return {
        success: false,
        confidence: 0,
        warnings: [
          'Could not automatically detect a clear droplet outline and baseline.',
          'Tap directly on your water droplet, crop tightly around it, or switch to Manual Mode.',
        ],
      };
    }

    const { cand, baseline, flanks, leftFit, rightFit, baseWidthPx, meanRmse, angleDiff } =
      bestResult;

    const leftAngle = leftFit.angleDeg;
    const rightAngle = rightFit.angleDeg;
    const avgAngle = (leftAngle + rightAngle) / 2;

    // Calculate confidence score (0 - 100%) from real geometric & residual metrics
    let confidence = 96;
    if (meanRmse > 1.2) confidence -= Math.min(35, (meanRmse - 1.2) * 14);
    if (cand.clippedBorder) confidence -= 24;
    if (baseline.source === 'fallback-maxy') confidence -= 18;
    else if (baseline.source === 'contour-bottom') confidence -= 8;
    if (Math.abs(baseline.angleDeg) > 6) confidence -= 10;
    if (angleDiff > 18) confidence -= Math.min(18, (angleDiff - 18) * 0.5);
    if (cand.methodLabel === 'canny-closed') confidence -= 10;
    if (flanks.maxH < 20 || baseWidthPx < 28) confidence -= 14;
    if (cand.rimGrad < 25) confidence -= 10;
    confidence = Math.max(5, Math.min(99, Math.round(confidence)));

    const warnings = [];
    const candCx = cand.rect.x + cand.rect.width / 2;
    if (!targetPoint && (baseWidthPx < W * 0.12 || candCx < W * 0.14 || candCx > W * 0.86)) {
      warnings.push(
        'Droplet appears small or off-center — tap directly on your droplet (or use Crop) to lock onto it cleanly.'
      );
    }
    if (cand.clippedBorder) {
      warnings.push('Droplet contour touches an image edge — crop or frame the full droplet for higher accuracy.');
    }
    if (meanRmse > 2.2) {
      warnings.push(`High boundary fit residual (${meanRmse.toFixed(1)} px RMSE) — image may be blurry or low-contrast.`);
    }
    if (baseline.source === 'fallback-maxy' || baseline.score < 35) {
      warnings.push('Solid surface baseline was weakly defined — verify baseline alignment or use Manual Mode.');
    }
    if (angleDiff > 20) {
      warnings.push(`Large left/right asymmetry (${angleDiff.toFixed(1)}° difference) — check camera tilt or surface unevenness.`);
    }
    if (Math.abs(baseline.angleDeg) > 5) {
      warnings.push(`Surface appears tilted by ${baseline.angleDeg.toFixed(1)}° — auto-compensated in baseline frame.`);
    }

    // Extend baseline endpoints slightly past left/right contact points for crisp visualization
    const pad = Math.max(30, baseWidthPx * 0.28);
    const leftBasePt = {
      x: leftFit.contactPt.x - flanks.bx * pad,
      y: leftFit.contactPt.y - flanks.by * pad,
    };
    const rightBasePt = {
      x: rightFit.contactPt.x + flanks.bx * pad,
      y: rightFit.contactPt.y + flanks.by * pad,
    };

    const physical = buildPhysicalMetrics({
      leftAngle,
      rightAngle,
      avgAngle,
      baseWidthPx,
      heightPx: flanks.maxH,
      pxPerMm,
    });

    return {
      success: true,
      mode: 'auto',
      confidence,
      warnings,
      ...physical,
      baseline: {
        p1: leftBasePt,
        p2: rightBasePt,
        slope: baseline.slope,
        angleDeg: baseline.angleDeg,
        source: baseline.source,
        hasReflection: Boolean(baseline.hasReflection),
      },
      leftContact: leftFit.contactPt,
      rightContact: rightFit.contactPt,
      leftTangentEnd: leftFit.tangentEnd,
      rightTangentEnd: rightFit.tangentEnd,
      apex: { x: flanks.apex.x, y: flanks.apex.y },
      outlinePoints: flanks.outlinePoints.map((p) => ({ x: p.x, y: p.y })),
      leftFitPoints: leftFit.fitPoints,
      rightFitPoints: rightFit.fitPoints,
      diagnostics: {
        method: cand.methodLabel,
        baselineSource: baseline.source,
        leftRmsePx: leftFit.rmsePx,
        rightRmsePx: rightFit.rmsePx,
        clippedBorder: cand.clippedBorder,
        imageSize: `${W}×${H}`,
      },
    };
  } finally {
    for (const m of matsToClean) {
      try {
        if (m && !m.isDeleted()) m.delete();
      } catch {
        // ignore double delete
      }
    }
  }
}
