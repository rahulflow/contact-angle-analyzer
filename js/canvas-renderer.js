/**
 * Interactive Scientific Canvas Renderer & Annotation Engine.
 * Supports:
 * - Image display with Brightness & Contrast adjustment
 * - Zoom & Pan (pinch/drag/wheel/buttons)
 * - Crop box editing
 * - Two-point px-to-mm Calibration Ruler
 * - Auto CV overlay (droplet profile, baseline, tangent lines, angle arcs & labels)
 * - Manual Measurement handles with 3x Touch Magnifier Loupe
 */

import { computeContactAngleFromPoints } from './angle-math.js';

export class DropletCanvasController {
  /**
   * @param {HTMLCanvasElement} displayCanvas
   * @param {{
   *   onManualChange?: (handles: any) => void,
   *   onCalibrationLineChange?: (p1: {x:number,y:number}, p2: {x:number,y:number}, pxDist: number) => void,
   *   onCropChange?: (rect: {x:number,y:number,w:number,h:number}) => void,
   *   onZoomChange?: (zoom: number) => void
   * }} callbacks
   */
  constructor(displayCanvas, callbacks = {}) {
    this.canvas = displayCanvas;
    this.ctx = displayCanvas.getContext('2d');
    this.callbacks = callbacks;

    // Source image canvases
    this.originalCanvas = null; // full uncropped image (scaled to max ~1280px)
    this.workingCanvas = null;  // active cropped image (used for CV & measurement)
    this.adjustedCanvas = null; // workingCanvas with brightness/contrast applied

    // Adjustments
    this.brightness = 0; // -100 to +100
    this.contrast = 0;   // -100 to +100

    // Viewport transform
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;

    // Interaction modes: 'view' | 'manual' | 'crop' | 'calibrate'
    this.toolMode = 'view';

    // Layer toggles
    this.layers = {
      outline: true,
      baseline: true,
      tangents: true,
      labels: true,
      originalOnly: false,
    };

    // Data overlays in workingCanvas pixel coordinates
    this.autoResult = null;
    this.manualHandles = null; // { leftContact, rightContact, leftTangent, rightTangent, apex }
    this.cropRect = null;      // { x, y, w, h } in workingCanvas coords
    this.calibLine = null;     // { p1: {x,y}, p2: {x,y} }
    this.targetPoint = null;   // { x, y } optional tap-to-focus droplet coordinate

    // Pointer interaction state
    this.activeDrag = null;
    this.lastPointerImg = null;
    this.lastPointerScreen = null;
    this.pinchStartDist = null;
    this.pinchStartZoom = 1;
    this.activePointers = new Map();

    this._bindEvents();
  }

  /**
   * Load a new HTMLCanvasElement or HTMLImageElement as the source image.
   */
  setSourceImage(source) {
    const srcW = source.videoWidth || source.naturalWidth || source.width;
    const srcH = source.videoHeight || source.naturalHeight || source.height;
    const maxDim = 1100;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));

    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    off.getContext('2d').drawImage(source, 0, 0, w, h);

    this.originalCanvas = off;
    this.workingCanvas = this._cloneCanvas(off);
    this.brightness = 0;
    this.contrast = 0;
    this.autoResult = null;
    this.manualHandles = null;
    this.calibLine = null;
    this.cropRect = null;
    this.targetPoint = null;
    this.resetView();
    this._rebuildAdjustedCanvas();
    this.render();
  }

  _cloneCanvas(src) {
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    return c;
  }

  hasImage() {
    return Boolean(this.workingCanvas);
  }

  setAdjustments(brightness, contrast) {
    this.brightness = brightness;
    this.contrast = contrast;
    this._rebuildAdjustedCanvas();
    this.render();
  }

  _rebuildAdjustedCanvas() {
    if (!this.workingCanvas) return;
    const w = this.workingCanvas.width;
    const h = this.workingCanvas.height;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(this.workingCanvas, 0, 0);

    if (this.brightness !== 0 || this.contrast !== 0) {
      const imgData = ctx.getImageData(0, 0, w, h);
      const d = imgData.data;
      const bOffset = (this.brightness / 100) * 90;
      const cFactor = Math.pow((this.contrast + 100) / 100, 2);

      for (let i = 0; i < d.length; i += 4) {
        d[i] = Math.max(0, Math.min(255, (d[i] - 128) * cFactor + 128 + bOffset));
        d[i + 1] = Math.max(0, Math.min(255, (d[i + 1] - 128) * cFactor + 128 + bOffset));
        d[i + 2] = Math.max(0, Math.min(255, (d[i + 2] - 128) * cFactor + 128 + bOffset));
      }
      ctx.putImageData(imgData, 0, 0);
    }
    this.adjustedCanvas = c;
  }

  getProcessedCanvas() {
    return this.adjustedCanvas || this.workingCanvas;
  }

  setToolMode(mode) {
    this.toolMode = mode;
    if (mode === 'crop' && this.workingCanvas && !this.cropRect) {
      const w = this.workingCanvas.width;
      const h = this.workingCanvas.height;
      this.cropRect = {
        x: Math.round(w * 0.12),
        y: Math.round(h * 0.12),
        w: Math.round(w * 0.76),
        h: Math.round(h * 0.76),
      };
    }
    if (mode === 'calibrate' && this.workingCanvas && !this.calibLine) {
      const w = this.workingCanvas.width;
      const h = this.workingCanvas.height;
      this.calibLine = {
        p1: { x: Math.round(w * 0.3), y: Math.round(h * 0.2) },
        p2: { x: Math.round(w * 0.7), y: Math.round(h * 0.2) },
      };
      this._notifyCalib();
    }
    if (mode === 'manual' && this.workingCanvas && !this.manualHandles) {
      this.initManualHandlesFromAutoOrDefault();
    }
    this.render();
  }

  initManualHandlesFromAutoOrDefault() {
    if (!this.workingCanvas) return;
    const w = this.workingCanvas.width;
    const h = this.workingCanvas.height;
    if (this.autoResult && this.autoResult.success) {
      this.manualHandles = {
        leftContact: { ...this.autoResult.leftContact },
        rightContact: { ...this.autoResult.rightContact },
        leftTangent: { ...this.autoResult.leftTangentEnd },
        rightTangent: { ...this.autoResult.rightTangentEnd },
        apex: { ...this.autoResult.apex },
      };
    } else {
      const baseY = h * 0.68;
      this.manualHandles = {
        leftContact: { x: w * 0.32, y: baseY },
        rightContact: { x: w * 0.68, y: baseY },
        leftTangent: { x: w * 0.36, y: baseY - h * 0.18 },
        rightTangent: { x: w * 0.64, y: baseY - h * 0.18 },
        apex: { x: w * 0.5, y: baseY - h * 0.22 },
      };
    }
    if (this.callbacks.onManualChange) {
      this.callbacks.onManualChange(this.manualHandles);
    }
  }

  setAutoResult(res) {
    this.autoResult = res;
    if (res && res.success) {
      this.manualHandles = {
        leftContact: { ...res.leftContact },
        rightContact: { ...res.rightContact },
        leftTangent: { ...res.leftTangentEnd },
        rightTangent: { ...res.rightTangentEnd },
        apex: { ...res.apex },
      };
    }
    this.render();
  }

  applyCrop() {
    if (!this.workingCanvas || !this.cropRect) return false;
    const { x, y, w, h } = this.cropRect;
    const rx = Math.max(0, Math.round(x));
    const ry = Math.max(0, Math.round(y));
    const rw = Math.max(40, Math.min(this.workingCanvas.width - rx, Math.round(w)));
    const rh = Math.max(40, Math.min(this.workingCanvas.height - ry, Math.round(h)));

    const cropped = document.createElement('canvas');
    cropped.width = rw;
    cropped.height = rh;
    cropped.getContext('2d').drawImage(this.workingCanvas, rx, ry, rw, rh, 0, 0, rw, rh);

    this.workingCanvas = cropped;
    this.cropRect = null;
    this.autoResult = null;
    this.manualHandles = null;
    this.calibLine = null;
    this.targetPoint = null;
    this.toolMode = 'view';
    this.resetView();
    this._rebuildAdjustedCanvas();
    this.render();
    return true;
  }

  resetCropToOriginal() {
    if (!this.originalCanvas) return;
    this.workingCanvas = this._cloneCanvas(this.originalCanvas);
    this.cropRect = null;
    this.autoResult = null;
    this.manualHandles = null;
    this.calibLine = null;
    this.targetPoint = null;
    this.resetView();
    this._rebuildAdjustedCanvas();
    this.render();
  }

  setZoom(zoom) {
    this.zoom = Math.max(0.5, Math.min(6, zoom));
    if (this.callbacks.onZoomChange) this.callbacks.onZoomChange(this.zoom);
    this.render();
  }

  resetView() {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    if (this.callbacks.onZoomChange) this.callbacks.onZoomChange(this.zoom);
    this.render();
  }

  setLayers(partial) {
    Object.assign(this.layers, partial);
    this.render();
  }

  /**
   * Compute display transform mapping image coords -> canvas CSS/backing coords.
   */
  _getTransform() {
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const iw = this.workingCanvas.width;
    const ih = this.workingCanvas.height;
    const baseScale = Math.min(cw / iw, ch / ih);
    const scale = baseScale * this.zoom;
    const drawW = iw * scale;
    const drawH = ih * scale;
    const offsetX = (cw - drawW) / 2 + this.panX;
    const offsetY = (ch - drawH) / 2 + this.panY;
    return { scale, offsetX, offsetY, iw, ih, cw, ch };
  }

  _screenToImage(sx, sy) {
    const rect = this.canvas.getBoundingClientRect();
    const dprX = this.canvas.width / Math.max(1, rect.width);
    const dprY = this.canvas.height / Math.max(1, rect.height);
    const cx = (sx - rect.left) * dprX;
    const cy = (sy - rect.top) * dprY;
    const t = this._getTransform();
    return {
      x: (cx - t.offsetX) / t.scale,
      y: (cy - t.offsetY) / t.scale,
      canvasX: cx,
      canvasY: cy,
    };
  }

  _imageToCanvas(pt, t) {
    return {
      x: t.offsetX + pt.x * t.scale,
      y: t.offsetY + pt.y * t.scale,
    };
  }

  resizeToContainer() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.max(300, Math.round(rect.width * dpr));
    const targetH = Math.max(240, Math.round(rect.height * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.render();
  }

  render() {
    const ctx = this.ctx;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    ctx.clearRect(0, 0, cw, ch);

    if (!this.workingCanvas) {
      return;
    }

    const imgCanvas = this.getProcessedCanvas();
    const t = this._getTransform();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(imgCanvas, t.offsetX, t.offsetY, t.iw * t.scale, t.ih * t.scale);

    if (!this.layers.originalOnly) {
      if (this.toolMode === 'manual' && this.manualHandles) {
        this._drawManualOverlay(ctx, t, dpr);
      } else if (this.autoResult && this.autoResult.success) {
        this._drawAutoOverlay(ctx, t, dpr);
      }
    }

    if (this.toolMode === 'crop' && this.cropRect) {
      this._drawCropOverlay(ctx, t, dpr);
    }

    if (this.toolMode === 'calibrate' && this.calibLine) {
      this._drawCalibrationOverlay(ctx, t, dpr);
    }

    if (this.toolMode === 'view' && this.targetPoint && !this.layers.originalOnly) {
      const tp = this._imageToCanvas(this.targetPoint, t);
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.8 * dpr;
      ctx.beginPath();
      ctx.arc(tp.x, tp.y, 12 * dpr, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(tp.x - 16 * dpr, tp.y);
      ctx.lineTo(tp.x + 16 * dpr, tp.y);
      ctx.moveTo(tp.x, tp.y - 16 * dpr);
      ctx.lineTo(tp.x, tp.y + 16 * dpr);
      ctx.stroke();
      ctx.restore();
    }

    // Touch / drag precision 3x magnifier loupe
    if (
      this.activeDrag &&
      this.activeDrag.type !== 'pan' &&
      this.lastPointerImg
    ) {
      this._drawMagnifierLoupe(ctx, imgCanvas, t, dpr);
    }

    ctx.restore();
  }

  _drawAutoOverlay(ctx, t, dpr) {
    const r = this.autoResult;

    // 1. Detected droplet outline
    if (this.layers.outline && r.outlinePoints && r.outlinePoints.length > 2) {
      ctx.save();
      ctx.beginPath();
      r.outlinePoints.forEach((p, idx) => {
        const c = this._imageToCanvas(p, t);
        if (idx === 0) ctx.moveTo(c.x, c.y);
        else ctx.lineTo(c.x, c.y);
      });
      ctx.strokeStyle = '#06b6d4';
      ctx.lineWidth = 2.6 * dpr;
      ctx.lineJoin = 'round';
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 4 * dpr;
      ctx.stroke();
      ctx.restore();
    }

    // 2. Baseline
    if (this.layers.baseline && r.baseline) {
      const p1 = this._imageToCanvas(r.baseline.p1, t);
      const p2 = this._imageToCanvas(r.baseline.p2, t);
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 2.6 * dpr;
      ctx.setLineDash([8 * dpr, 5 * dpr]);
      ctx.stroke();
      ctx.restore();
    }

    // 3. Tangent lines & angle arcs
    if (this.layers.tangents) {
      this._drawTangentAndArc(
        ctx,
        t,
        dpr,
        r.leftContact,
        r.rightContact,
        r.leftTangentEnd,
        r.leftAngle,
        '#f97316',
        'L'
      );
      this._drawTangentAndArc(
        ctx,
        t,
        dpr,
        r.rightContact,
        r.leftContact,
        r.rightTangentEnd,
        r.rightAngle,
        '#10b981',
        'R'
      );
    }

    // 4. Apex dot
    if (this.layers.outline && r.apex) {
      const a = this._imageToCanvas(r.apex, t);
      ctx.save();
      ctx.beginPath();
      ctx.arc(a.x, a.y, 4 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#06b6d4';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5 * dpr;
      ctx.stroke();
      ctx.restore();
    }
  }

  _drawManualOverlay(ctx, t, dpr) {
    const m = this.manualHandles;
    const leftAngle = computeContactAngleFromPoints(m.leftContact, m.rightContact, m.leftTangent);
    const rightAngle = computeContactAngleFromPoints(m.rightContact, m.leftContact, m.rightTangent);

    // Extended baseline through L and R contacts
    const dx = m.rightContact.x - m.leftContact.x;
    const dy = m.rightContact.y - m.leftContact.y;
    const len = Math.hypot(dx, dy) || 1;
    const pad = Math.max(40, len * 0.25);
    const bp1 = this._imageToCanvas(
      { x: m.leftContact.x - (dx / len) * pad, y: m.leftContact.y - (dy / len) * pad },
      t
    );
    const bp2 = this._imageToCanvas(
      { x: m.rightContact.x + (dx / len) * pad, y: m.rightContact.y + (dy / len) * pad },
      t
    );

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(bp1.x, bp1.y);
    ctx.lineTo(bp2.x, bp2.y);
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.6 * dpr;
    ctx.setLineDash([8 * dpr, 5 * dpr]);
    ctx.stroke();
    ctx.restore();

    this._drawTangentAndArc(
      ctx,
      t,
      dpr,
      m.leftContact,
      m.rightContact,
      m.leftTangent,
      leftAngle,
      '#f97316',
      'L'
    );
    this._drawTangentAndArc(
      ctx,
      t,
      dpr,
      m.rightContact,
      m.leftContact,
      m.rightTangent,
      rightAngle,
      '#10b981',
      'R'
    );

    // Draw interactive draggable handles
    const handles = [
      { pt: m.leftContact, color: '#2563eb', label: 'L' },
      { pt: m.rightContact, color: '#2563eb', label: 'R' },
      { pt: m.leftTangent, color: '#f97316', label: 'TL' },
      { pt: m.rightTangent, color: '#10b981', label: 'TR' },
      { pt: m.apex, color: '#06b6d4', label: 'A' },
    ];

    for (const h of handles) {
      if (!h.pt) continue;
      const c = this._imageToCanvas(h.pt, t);
      ctx.save();
      ctx.beginPath();
      ctx.arc(c.x, c.y, 9 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = h.color;
      ctx.fill();
      ctx.lineWidth = 2.5 * dpr;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${9 * dpr}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(h.label, c.x, c.y + 0.5 * dpr);
      ctx.restore();
    }
  }

  _drawTangentAndArc(ctx, t, dpr, contact, otherContact, tangentEnd, angleDeg, color, sideLabel) {
    const c = this._imageToCanvas(contact, t);
    const o = this._imageToCanvas(otherContact, t);
    const e = this._imageToCanvas(tangentEnd, t);

    // Tangent ray
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.lineTo(e.x, e.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.8 * dpr;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 3 * dpr;
    ctx.stroke();

    // Contact point marker
    ctx.beginPath();
    ctx.arc(c.x, c.y, 4.5 * dpr, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.6 * dpr;
    ctx.stroke();

    // Angle arc between inward baseline vector and tangent vector
    const baseAngle = Math.atan2(o.y - c.y, o.x - c.x);
    const tangAngle = Math.atan2(e.y - c.y, e.x - c.x);
    const radius = Math.max(22 * dpr, Math.min(44 * dpr, Math.hypot(e.x - c.x, e.y - c.y) * 0.45));

    // Determine shortest/correct sweep direction going upward through the droplet interior
    let diff = tangAngle - baseAngle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const anticlockwise = diff < 0;

    ctx.beginPath();
    ctx.arc(c.x, c.y, radius, baseAngle, tangAngle, anticlockwise);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2 * dpr;
    ctx.stroke();

    // Degree label pill
    if (this.layers.labels) {
      const text = `${sideLabel}: ${angleDeg.toFixed(1)}°`;
      ctx.font = `700 ${12 * dpr}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const metrics = ctx.measureText(text);
      const padX = 7 * dpr;
      const boxW = metrics.width + padX * 2;
      const boxH = 20 * dpr;

      const offsetX = sideLabel === 'L' ? -boxW - 10 * dpr : 10 * dpr;
      const lx = Math.max(6 * dpr, Math.min(this.canvas.width - boxW - 6 * dpr, c.x + offsetX));
      const ly = Math.max(6 * dpr, c.y - 34 * dpr);

      ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
      this._roundRect(ctx, lx, ly, boxW, boxH, 5 * dpr);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5 * dpr;
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, lx + padX, ly + boxH / 2);
    }
    ctx.restore();
  }

  _drawCropOverlay(ctx, t, dpr) {
    const r = this.cropRect;
    const tl = this._imageToCanvas({ x: r.x, y: r.y }, t);
    const br = this._imageToCanvas({ x: r.x + r.w, y: r.y + r.h }, t);
    const rw = br.x - tl.x;
    const rh = br.y - tl.y;

    ctx.save();
    // Dim outside crop
    ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
    ctx.beginPath();
    ctx.rect(0, 0, this.canvas.width, this.canvas.height);
    ctx.rect(tl.x, tl.y, rw, rh);
    ctx.fill('evenodd');

    // Border & rule-of-thirds grid
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2 * dpr;
    ctx.strokeRect(tl.x, tl.y, rw, rh);

    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1 * dpr;
    for (let i = 1; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo(tl.x + (rw * i) / 3, tl.y);
      ctx.lineTo(tl.x + (rw * i) / 3, br.y);
      ctx.moveTo(tl.x, tl.y + (rh * i) / 3);
      ctx.lineTo(br.x, tl.y + (rh * i) / 3);
      ctx.stroke();
    }

    const corners = [
      { x: tl.x, y: tl.y },
      { x: br.x, y: tl.y },
      { x: tl.x, y: br.y },
      { x: br.x, y: br.y },
    ];
    for (const c of corners) {
      ctx.beginPath();
      ctx.arc(c.x, c.y, 8 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#0284c7';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2 * dpr;
      ctx.stroke();
    }
    ctx.restore();
  }

  _drawCalibrationOverlay(ctx, t, dpr) {
    const p1 = this._imageToCanvas(this.calibLine.p1, t);
    const p2 = this._imageToCanvas(this.calibLine.p2, t);
    const pxDist = Math.hypot(
      this.calibLine.p2.x - this.calibLine.p1.x,
      this.calibLine.p2.y - this.calibLine.p1.y
    );

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.strokeStyle = '#eab308';
    ctx.lineWidth = 3 * dpr;
    ctx.stroke();

    for (const p of [p1, p2]) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 8 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = '#eab308';
      ctx.fill();
      ctx.strokeStyle = '#1e293b';
      ctx.lineWidth = 2 * dpr;
      ctx.stroke();
    }

    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2 - 18 * dpr;
    const label = `${pxDist.toFixed(1)} px`;
    ctx.font = `700 ${12 * dpr}px ui-monospace, monospace`;
    const w = ctx.measureText(label).width + 14 * dpr;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    this._roundRect(ctx, midX - w / 2, midY - 10 * dpr, w, 20 * dpr, 4 * dpr);
    ctx.fill();
    ctx.fillStyle = '#fde047';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, midX, midY);
    ctx.restore();
  }

  _drawMagnifierLoupe(ctx, imgCanvas, t, dpr) {
    const pt = this.lastPointerImg;
    const size = 96 * dpr;
    const margin = 14 * dpr;
    const cx = margin + size / 2;
    const cy = margin + size / 2;
    const zoomFactor = 3;

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(margin, margin, size, size);

    const srcSpan = (size / (t.scale * zoomFactor));
    ctx.drawImage(
      imgCanvas,
      pt.x - srcSpan / 2,
      pt.y - srcSpan / 2,
      srcSpan,
      srcSpan,
      margin,
      margin,
      size,
      size
    );

    // Crosshair
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath();
    ctx.moveTo(cx - 14 * dpr, cy);
    ctx.lineTo(cx + 14 * dpr, cy);
    ctx.moveTo(cx, cy - 14 * dpr);
    ctx.lineTo(cx, cy + 14 * dpr);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3 * dpr;
    ctx.stroke();
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * Export current annotated view (image + overlays) as an image dataURL.
   */
  exportAnnotatedDataURL(maxWidth = 800, mimeType = 'image/png', quality = 0.92) {
    if (!this.workingCanvas) return null;
    const out = document.createElement('canvas');
    const scale = Math.min(1, maxWidth / this.workingCanvas.width);
    out.width = Math.round(this.workingCanvas.width * scale);
    out.height = Math.round(this.workingCanvas.height * scale);
    const octx = out.getContext('2d');

    // Temporarily render cleanly at full-fit inside offscreen canvas
    const prevZoom = this.zoom;
    const prevPanX = this.panX;
    const prevPanY = this.panY;
    const prevW = this.canvas.width;
    const prevH = this.canvas.height;

    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this.canvas.width = out.width;
    this.canvas.height = out.height;
    this.render();
    octx.drawImage(this.canvas, 0, 0);

    // Restore viewport
    this.canvas.width = prevW;
    this.canvas.height = prevH;
    this.zoom = prevZoom;
    this.panX = prevPanX;
    this.panY = prevPanY;
    this.render();

    return out.toDataURL(mimeType, quality);
  }

  _notifyCalib() {
    if (!this.calibLine || !this.callbacks.onCalibrationLineChange) return;
    const dist = Math.hypot(
      this.calibLine.p2.x - this.calibLine.p1.x,
      this.calibLine.p2.y - this.calibLine.p1.y
    );
    this.callbacks.onCalibrationLineChange(this.calibLine.p1, this.calibLine.p2, dist);
  }

  _bindEvents() {
    this.canvas.addEventListener('wheel', (e) => {
      if (!this.workingCanvas) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 1.12 : 0.89;
      this.setZoom(this.zoom * delta);
    }, { passive: false });

    this.canvas.addEventListener('pointerdown', (e) => {
      if (!this.workingCanvas) return;
      this.canvas.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size === 2) {
        const pts = [...this.activePointers.values()];
        this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.pinchStartZoom = this.zoom;
        this.activeDrag = null;
        return;
      }

      const pos = this._screenToImage(e.clientX, e.clientY);
      const t = this._getTransform();
      const hitRadiusImg = 24 / Math.max(0.2, t.scale);

      this.lastPointerImg = pos;
      this.lastPointerScreen = { x: e.clientX, y: e.clientY };

      if (this.toolMode === 'manual' && this.manualHandles) {
        const keys = ['leftContact', 'rightContact', 'leftTangent', 'rightTangent', 'apex'];
        let closest = null;
        let minD = hitRadiusImg;
        for (const k of keys) {
          const p = this.manualHandles[k];
          if (!p) continue;
          const d = Math.hypot(p.x - pos.x, p.y - pos.y);
          if (d < minD) {
            minD = d;
            closest = k;
          }
        }
        if (closest) {
          this.activeDrag = { type: 'manual', key: closest };
          this.render();
          return;
        }
      }

      if (this.toolMode === 'calibrate' && this.calibLine) {
        const d1 = Math.hypot(this.calibLine.p1.x - pos.x, this.calibLine.p1.y - pos.y);
        const d2 = Math.hypot(this.calibLine.p2.x - pos.x, this.calibLine.p2.y - pos.y);
        if (d1 < hitRadiusImg || d2 < hitRadiusImg) {
          this.activeDrag = { type: 'calib', key: d1 <= d2 ? 'p1' : 'p2' };
          this.render();
          return;
        }
      }

      if (this.toolMode === 'crop' && this.cropRect) {
        const r = this.cropRect;
        const corners = [
          { key: 'tl', x: r.x, y: r.y },
          { key: 'tr', x: r.x + r.w, y: r.y },
          { key: 'bl', x: r.x, y: r.y + r.h },
          { key: 'br', x: r.x + r.w, y: r.y + r.h },
        ];
        for (const c of corners) {
          if (Math.hypot(c.x - pos.x, c.y - pos.y) < hitRadiusImg) {
            this.activeDrag = { type: 'crop-corner', key: c.key };
            this.render();
            return;
          }
        }
        if (pos.x >= r.x && pos.x <= r.x + r.w && pos.y >= r.y && pos.y <= r.y + r.h) {
          this.activeDrag = {
            type: 'crop-move',
            offsetX: pos.x - r.x,
            offsetY: pos.y - r.y,
          };
          this.render();
          return;
        }
      }

      // Default: pan viewport
      this.activeDrag = {
        type: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        origPanX: this.panX,
        origPanY: this.panY,
      };
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.workingCanvas) return;
      if (this.activePointers.has(e.pointerId)) {
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }

      if (this.activePointers.size === 2 && this.pinchStartDist) {
        const pts = [...this.activePointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.setZoom(this.pinchStartZoom * (dist / this.pinchStartDist));
        return;
      }

      if (!this.activeDrag) return;
      const pos = this._screenToImage(e.clientX, e.clientY);
      const iw = this.workingCanvas.width;
      const ih = this.workingCanvas.height;
      const clampedX = Math.max(0, Math.min(iw, pos.x));
      const clampedY = Math.max(0, Math.min(ih, pos.y));
      this.lastPointerImg = { x: clampedX, y: clampedY };

      if (this.activeDrag.type === 'manual') {
        this.manualHandles[this.activeDrag.key] = { x: clampedX, y: clampedY };
        if (this.callbacks.onManualChange) {
          this.callbacks.onManualChange(this.manualHandles);
        }
        this.render();
      } else if (this.activeDrag.type === 'calib') {
        this.calibLine[this.activeDrag.key] = { x: clampedX, y: clampedY };
        this._notifyCalib();
        this.render();
      } else if (this.activeDrag.type === 'crop-corner') {
        const r = this.cropRect;
        const minSize = 48;
        if (this.activeDrag.key === 'tl') {
          const nx = Math.min(r.x + r.w - minSize, clampedX);
          const ny = Math.min(r.y + r.h - minSize, clampedY);
          r.w += r.x - nx;
          r.h += r.y - ny;
          r.x = nx;
          r.y = ny;
        } else if (this.activeDrag.key === 'tr') {
          const ny = Math.min(r.y + r.h - minSize, clampedY);
          r.w = Math.max(minSize, clampedX - r.x);
          r.h += r.y - ny;
          r.y = ny;
        } else if (this.activeDrag.key === 'bl') {
          const nx = Math.min(r.x + r.w - minSize, clampedX);
          r.w += r.x - nx;
          r.x = nx;
          r.h = Math.max(minSize, clampedY - r.y);
        } else if (this.activeDrag.key === 'br') {
          r.w = Math.max(minSize, clampedX - r.x);
          r.h = Math.max(minSize, clampedY - r.y);
        }
        this.render();
      } else if (this.activeDrag.type === 'crop-move') {
        const r = this.cropRect;
        r.x = Math.max(0, Math.min(iw - r.w, pos.x - this.activeDrag.offsetX));
        r.y = Math.max(0, Math.min(ih - r.h, pos.y - this.activeDrag.offsetY));
        this.render();
      } else if (this.activeDrag.type === 'pan') {
        const rect = this.canvas.getBoundingClientRect();
        const dprX = this.canvas.width / Math.max(1, rect.width);
        const dprY = this.canvas.height / Math.max(1, rect.height);
        this.panX = this.activeDrag.origPanX + (e.clientX - this.activeDrag.startX) * dprX;
        this.panY = this.activeDrag.origPanY + (e.clientY - this.activeDrag.startY) * dprY;
        this.render();
      }
    });

    const endPointer = (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size < 2) this.pinchStartDist = null;
      if (this.activeDrag) {
        if (
          this.activeDrag.type === 'pan' &&
          this.toolMode === 'view' &&
          this.workingCanvas &&
          Math.hypot(e.clientX - this.activeDrag.startX, e.clientY - this.activeDrag.startY) < 6
        ) {
          const pos = this._screenToImage(e.clientX, e.clientY);
          const iw = this.workingCanvas.width;
          const ih = this.workingCanvas.height;
          if (pos.x >= 0 && pos.x <= iw && pos.y >= 0 && pos.y <= ih) {
            this.targetPoint = { x: pos.x, y: pos.y };
            if (this.callbacks.onTargetTap) this.callbacks.onTargetTap(this.targetPoint);
          }
        }
        this.activeDrag = null;
        this.render();
      }
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', endPointer);
  }
}
