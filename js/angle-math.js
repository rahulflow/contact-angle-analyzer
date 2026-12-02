/**
 * Pure scientific geometry, contact angle calculation, surface classification,
 * calibration math, and statistical helpers.
 */

export const CLASSIFICATION = {
  HYDROPHILIC: 'hydrophilic',
  NEUTRAL: 'neutral',
  HYDROPHOBIC: 'hydrophobic',
};

/**
 * Classify surface wettability according to average contact angle (degrees).
 * - Below 90°: Hydrophilic surface
 * - Equal to 90° (within ±0.5° measurement tolerance): Approximately neutral wetting
 * - Above 90°: Hydrophobic surface
 * @param {number} avgAngleDeg
 */
export function classifySurface(avgAngleDeg) {
  if (!Number.isFinite(avgAngleDeg)) {
    return {
      key: 'unknown',
      label: 'Undetermined',
      shortLabel: 'Undetermined',
      subLabel: 'Insufficient image data',
      badgeClass: 'badge-neutral',
      description: 'Capture or adjust the droplet image to calculate surface wettability.',
    };
  }

  const rounded = Math.round(avgAngleDeg * 10) / 10;

  if (Math.abs(rounded - 90) <= 0.5) {
    return {
      key: CLASSIFICATION.NEUTRAL,
      label: 'Approximately Neutral Wetting',
      shortLabel: 'Neutral (~90°)',
      subLabel: 'Borderline wetting threshold (θ ≈ 90°)',
      badgeClass: 'badge-amber',
      description: 'The surface sits right at the 90° hydrophilic/hydrophobic boundary, showing balanced cohesive and adhesive forces.',
    };
  }

  if (rounded < 90) {
    let subLabel = 'Moderate wetting (10° ≤ θ < 90°)';
    if (rounded < 10) {
      subLabel = 'Superhydrophilic regime (θ < 10°)';
    } else if (rounded < 45) {
      subLabel = 'Strongly hydrophilic wetting (θ < 45°)';
    }
    return {
      key: CLASSIFICATION.HYDROPHILIC,
      label: 'Hydrophilic Surface',
      shortLabel: 'Hydrophilic (<90°)',
      subLabel,
      badgeClass: 'badge-blue',
      description: 'Water spreads favorably across the solid surface because liquid–solid adhesion exceeds liquid cohesion.',
    };
  }

  let subLabel = 'Water-repellent surface (90° < θ ≤ 150°)';
  if (rounded > 150) {
    subLabel = 'Superhydrophobic regime (θ > 150°)';
  } else if (rounded >= 120) {
    subLabel = 'Strongly hydrophobic wetting (θ ≥ 120°)';
  }
  return {
    key: CLASSIFICATION.HYDROPHOBIC,
    label: 'Hydrophobic Surface',
    shortLabel: 'Hydrophobic (>90°)',
    subLabel,
    badgeClass: 'badge-teal',
    description: 'Water beads up on the surface because liquid cohesive forces dominate over liquid–solid adhesion.',
  };
}

/**
 * Compute contact angle (0–180°) from a baseline line and a tangent point inside/along the droplet meniscus.
 *
 * Baseline runs from leftContact -> rightContact.
 * "Upward" normal points into the upper half-plane (negative image-Y relative to baseline).
 * For Left Contact Point: inward baseline unit vector points toward rightContact.
 * For Right Contact Point: inward baseline unit vector points toward leftContact.
 *
 * @param {{x: number, y: number}} contactPt
 * @param {{x: number, y: number}} otherContactPt
 * @param {{x: number, y: number}} tangentPt
 * @returns {number} angle in degrees [0, 180]
 */
export function computeContactAngleFromPoints(contactPt, otherContactPt, tangentPt) {
  const bx = otherContactPt.x - contactPt.x;
  const by = otherContactPt.y - contactPt.y;
  const bLen = Math.hypot(bx, by);
  if (bLen < 1e-6) return 90;

  // Inward tangent along baseline (toward droplet interior)
  const ux = bx / bLen;
  const uy = by / bLen;

  // Upward normal in image coordinates (screen Y grows downward, so upward normal has ny < 0)
  // Perpendicular candidates: (-uy, ux) and (uy, -ux). Pick the one with negative Y component.
  let nx = -uy;
  let ny = ux;
  if (ny > 0) {
    nx = uy;
    ny = -ux;
  }

  // Vector from contact point to tangent handle
  const tx = tangentPt.x - contactPt.x;
  const ty = tangentPt.y - contactPt.y;
  const tLen = Math.hypot(tx, ty);
  if (tLen < 1e-6) return 90;

  const projInward = (tx * ux + ty * uy) / tLen;
  const projUpward = (tx * nx + ty * ny) / tLen;

  // Clamp upward projection to avoid upside-down inversion below baseline
  const clampedUp = Math.max(0.001, projUpward);
  const rad = Math.atan2(clampedUp, projInward);
  return clampAngle((rad * 180) / Math.PI);
}

/**
 * Calculate manual measurement metrics from 4 control handles:
 * leftContact, rightContact, leftTangent, rightTangent.
 *
 * @param {{
 *   leftContact: {x:number,y:number},
 *   rightContact: {x:number,y:number},
 *   leftTangent: {x:number,y:number},
 *   rightTangent: {x:number,y:number},
 *   apex?: {x:number,y:number}|null
 * }} handles
 * @param {number|null} pxPerMm
 */
export function computeManualMetrics(handles, pxPerMm = null) {
  const { leftContact, rightContact, leftTangent, rightTangent, apex } = handles;
  const leftAngle = computeContactAngleFromPoints(leftContact, rightContact, leftTangent);
  const rightAngle = computeContactAngleFromPoints(rightContact, leftContact, rightTangent);
  const avgAngle = (leftAngle + rightAngle) / 2;

  const baseWidthPx = Math.hypot(
    rightContact.x - leftContact.x,
    rightContact.y - leftContact.y
  );

  // Estimate height if apex is provided, otherwise infer from spherical cap geometry
  let heightPx = null;
  if (apex) {
    const bx = rightContact.x - leftContact.x;
    const by = rightContact.y - leftContact.y;
    const bLen = Math.hypot(bx, by) || 1;
    // Perpendicular distance from apex to baseline
    heightPx = Math.abs((apex.x - leftContact.x) * (-by / bLen) + (apex.y - leftContact.y) * (bx / bLen));
  } else if (avgAngle > 2 && avgAngle < 178) {
    const thetaRad = (avgAngle * Math.PI) / 180;
    const halfBase = baseWidthPx / 2;
    // Spherical cap relation: h = r_base * tan(theta / 2)
    heightPx = halfBase * Math.tan(thetaRad / 2);
  }

  return buildPhysicalMetrics({
    leftAngle,
    rightAngle,
    avgAngle,
    baseWidthPx,
    heightPx,
    pxPerMm,
  });
}

/**
 * Build physical dimension & spherical-cap volume estimates when px/mm calibration is available.
 */
export function buildPhysicalMetrics({
  leftAngle,
  rightAngle,
  avgAngle,
  baseWidthPx,
  heightPx,
  pxPerMm,
}) {
  const baseWidthMm = pxPerMm && baseWidthPx ? baseWidthPx / pxPerMm : null;
  const heightMm = pxPerMm && heightPx ? heightPx / pxPerMm : null;

  let volumeUl = null;
  if (baseWidthMm && heightMm && heightMm > 0) {
    // Spherical cap volume V = (pi * h / 6) * (3 * a^2 + h^2), in mm^3 == µL
    const a = baseWidthMm / 2;
    volumeUl = (Math.PI * heightMm / 6) * (3 * a * a + heightMm * heightMm);
  }

  return {
    leftAngle,
    rightAngle,
    avgAngle,
    baseWidthPx,
    heightPx,
    baseWidthMm,
    heightMm,
    volumeUl,
    classification: classifySurface(avgAngle),
  };
}

/**
 * Clamp angle into physically valid sessile range (1° – 179°).
 */
export function clampAngle(deg) {
  if (!Number.isFinite(deg)) return 90;
  return Math.max(1, Math.min(179, deg));
}

/**
 * Compute summary statistics for an array of numeric values.
 * @param {number[]} values
 */
export function computeStats(values) {
  const valid = values.filter((v) => Number.isFinite(v));
  if (!valid.length) return { count: 0, mean: null, std: null, min: null, max: null };
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const variance = valid.reduce((acc, v) => acc + (v - mean) ** 2, 0) / valid.length;
  return {
    count: valid.length,
    mean,
    std: Math.sqrt(variance),
    min: Math.min(...valid),
    max: Math.max(...valid),
  };
}
