/**
 * Generates realistic laboratory sessile water droplet raster photographs on an offscreen canvas.
 * Note: No contact angle values are passed to the detector — the OpenCV.js CV engine analyzes
 * the raw pixels strictly from scratch to compute all angles.
 */

export const SAMPLE_DROPS = [
  {
    id: 'hydrophilic-glass',
    label: 'Hydrophilic (Clean Glass)',
    material: 'Borosilicate Glass',
    trueGeometricDeg: 45,
    substrateColor: '#1e293b',
  },
  {
    id: 'neutral-pmma',
    label: 'Neutral Wetting (PMMA)',
    material: 'PMMA Acrylic',
    trueGeometricDeg: 90,
    substrateColor: '#334155',
  },
  {
    id: 'hydrophobic-ptfe',
    label: 'Hydrophobic (PTFE)',
    material: 'PTFE / Teflon',
    trueGeometricDeg: 126,
    substrateColor: '#1f2937',
  },
];

/**
 * Render a physically accurate spherical-cap droplet image at given geometry onto a canvas.
 * @param {{ trueGeometricDeg: number, substrateColor: string }} spec
 * @returns {HTMLCanvasElement}
 */
export function renderLabSampleCanvas(spec) {
  const W = 720;
  const H = 480;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  const baseY = 335;

  // Backlit laboratory diffuser gradient
  const bg = ctx.createLinearGradient(0, 0, 0, baseY);
  bg.addColorStop(0, '#e2e8f0');
  bg.addColorStop(0.7, '#f8fafc');
  bg.addColorStop(1, '#ffffff');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, baseY);

  // Flat solid substrate block
  const subGrad = ctx.createLinearGradient(0, baseY, 0, H);
  subGrad.addColorStop(0, spec.substrateColor);
  subGrad.addColorStop(1, '#0f172a');
  ctx.fillStyle = subGrad;
  ctx.fillRect(0, baseY, W, H - baseY);

  // Subtle horizon highlight line on substrate surface
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(0, baseY);
  ctx.lineTo(W, baseY);
  ctx.stroke();

  // Compute exact spherical cap circle geometry for contact angle theta
  const theta = (spec.trueGeometricDeg * Math.PI) / 180;
  const cx = W * 0.5;
  // Base half-width or radius scaled so drop looks natural in frame
  const R = spec.trueGeometricDeg > 100 ? 118 : spec.trueGeometricDeg < 60 ? 175 : 135;
  // Circle center relative to baseline: yc = baseY + R * cos(theta)
  const cy = baseY + R * Math.cos(theta);

  // Angle span of arc above baseY:
  // A point on circle (cx + R*cos(phi), cy + R*sin(phi)) has y = baseY when sin(phi) = -cos(theta)
  // On left contact: phiL = -pi + (pi/2 - theta) = -pi/2 - theta? Let's verify:
  // At phi = -pi/2 (top apex), y = cy - R.
  // We want sin(phi) = -cos(theta) = sin(theta - pi/2).
  // Right side (cos(phi) > 0): phiR = theta - pi/2.
  // Wait: check cos(phiR) = cos(theta - pi/2) = sin(theta) > 0, sin(phiR) = -cos(theta) -> y = baseY!
  // Left side (cos(phi) < 0): phiL = -pi - (theta - pi/2) = -pi/2 - theta.
  // Check cos(phiL) = -sin(theta) < 0, sin(phiL) = -cos(theta) -> y = baseY!
  // Moving clockwise in canvas coords (increasing phi from phiL to phiR passes through -pi/2 = apex!):
  const phiL = -Math.PI / 2 - theta;
  const phiR = theta - Math.PI / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R, phiL, phiR, false);
  ctx.closePath();

  // Realistic backlit water drop shading (dark rim + refracted bright core)
  const dropGrad = ctx.createRadialGradient(cx, cy - R * 0.15, R * 0.08, cx, cy - R * 0.1, R * 1.02);
  dropGrad.addColorStop(0, '#94a3b8');
  dropGrad.addColorStop(0.55, '#334155');
  dropGrad.addColorStop(0.92, '#0f172a');
  dropGrad.addColorStop(1, '#020617');
  ctx.fillStyle = dropGrad;
  ctx.fill();

  // Subtle internal refraction caustic
  ctx.clip();
  ctx.beginPath();
  ctx.ellipse(cx - R * 0.06, baseY - R * (1 - Math.cos(theta)) * 0.42, R * 0.28, R * 0.16, -0.2, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(241, 245, 249, 0.38)';
  ctx.fill();
  ctx.restore();

  return canvas;
}
