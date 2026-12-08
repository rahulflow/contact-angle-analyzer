/**
 * Reusable Zoom & Pan Controller for <video> viewports (Live Camera & Uploaded/Recorded Video).
 * Supports slider/button zoom, mouse wheel zoom, drag-to-pan, two-finger pinch zoom,
 * and pixel-accurate extraction of the zoomed/panned frame into an HTMLCanvasElement.
 */

export class VideoZoomController {
  /**
   * @param {HTMLElement} viewportEl - Container with overflow: hidden
   * @param {HTMLVideoElement} videoEl - Target video element
   * @param {{
   *   minZoom?: number,
   *   maxZoom?: number,
   *   onZoomChange?: (zoom: number, panX: number, panY: number) => void
   * }} [options]
   */
  constructor(viewportEl, videoEl, options = {}) {
    this.viewportEl = viewportEl;
    this.videoEl = videoEl;
    this.minZoom = options.minZoom ?? 1;
    this.maxZoom = options.maxZoom ?? 5;
    this.onZoomChange = options.onZoomChange || null;

    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;

    this.activePointers = new Map();
    this.dragStart = null;
    this.pinchStartDist = null;
    this.pinchStartZoom = 1;

    this._bindEvents();
    this._applyTransform();
  }

  setZoom(nextZoom) {
    const clamped = Math.max(this.minZoom, Math.min(this.maxZoom, nextZoom));
    this.zoom = Math.round(clamped * 100) / 100;
    this._clampPan();
    this._applyTransform();
    if (this.onZoomChange) this.onZoomChange(this.zoom, this.panX, this.panY);
  }

  reset() {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this._applyTransform();
    if (this.onZoomChange) this.onZoomChange(this.zoom, this.panX, this.panY);
  }

  _getVideoLayout() {
    const rect = this.viewportEl.getBoundingClientRect();
    const wc = rect.width || 1;
    const hc = rect.height || 1;
    const vw = this.videoEl.videoWidth || wc;
    const vh = this.videoEl.videoHeight || hc;
    const fitScale = Math.min(wc / vw, hc / vh);
    const drawW = vw * fitScale;
    const drawH = vh * fitScale;
    const padX = (wc - drawW) / 2;
    const padY = (hc - drawH) / 2;
    return { wc, hc, vw, vh, fitScale, drawW, drawH, padX, padY };
  }

  _clampPan() {
    if (this.zoom <= 1.001) {
      this.panX = 0;
      this.panY = 0;
      return;
    }
    const { wc, hc, drawW, drawH } = this._getVideoLayout();
    const maxPanX = Math.max(0, (drawW * this.zoom - Math.min(wc, drawW)) / 2 + 24);
    const maxPanY = Math.max(0, (drawH * this.zoom - Math.min(hc, drawH)) / 2 + 24);
    this.panX = Math.max(-maxPanX, Math.min(maxPanX, this.panX));
    this.panY = Math.max(-maxPanY, Math.min(maxPanY, this.panY));
  }

  _applyTransform() {
    this.videoEl.style.transformOrigin = 'center center';
    this.videoEl.style.transform = `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})`;
    this.viewportEl.classList.toggle('is-zoomed', this.zoom > 1.01);
  }

  /**
   * Extract the currently visible (zoomed/panned) video region as a crisp HTMLCanvasElement.
   * When zoom === 1 and pan === 0, captures the full video resolution frame.
   * @returns {HTMLCanvasElement}
   */
  captureVisibleFrameCanvas() {
    const vw = this.videoEl.videoWidth;
    const vh = this.videoEl.videoHeight;
    if (!vw || !vh || this.videoEl.readyState < 2) {
      throw new Error('Video frame is not ready yet. Wait a moment for the camera preview to appear.');
    }

    if (this.zoom <= 1.01 && Math.abs(this.panX) < 1 && Math.abs(this.panY) < 1) {
      const full = document.createElement('canvas');
      full.width = vw;
      full.height = vh;
      full.getContext('2d').drawImage(this.videoEl, 0, 0, vw, vh);
      return full;
    }

    const { wc, hc, fitScale, padX, padY } = this._getVideoLayout();
    const cx = wc / 2;
    const cy = hc / 2;

    const screenToVideoX = (sx) => {
      const ux = cx + (sx - cx - this.panX) / this.zoom;
      return (ux - padX) / fitScale;
    };
    const screenToVideoY = (sy) => {
      const uy = cy + (sy - cy - this.panY) / this.zoom;
      return (uy - padY) / fitScale;
    };

    const vx0 = Math.max(0, Math.min(vw - 2, screenToVideoX(0)));
    const vy0 = Math.max(0, Math.min(vh - 2, screenToVideoY(0)));
    const vx1 = Math.max(vx0 + 2, Math.min(vw, screenToVideoX(wc)));
    const vy1 = Math.max(vy0 + 2, Math.min(vh, screenToVideoY(hc)));

    const sw = Math.max(2, Math.round(vx1 - vx0));
    const sh = Math.max(2, Math.round(vy1 - vy0));

    // Preserve sharp resolution (scale small crops up cleanly to at least 720px on long side)
    const minOut = 720;
    const outScale = Math.max(1, Math.min(3, minOut / Math.max(sw, sh)));
    const outW = Math.round(sw * outScale);
    const outH = Math.round(sh * outScale);

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.videoEl, vx0, vy0, sw, sh, 0, 0, outW, outH);
    return canvas;
  }

  _bindEvents() {
    this.viewportEl.addEventListener(
      'wheel',
      (e) => {
        if (!this.videoEl.videoWidth) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.15 : 0.87;
        this.setZoom(this.zoom * factor);
      },
      { passive: false }
    );

    this.viewportEl.addEventListener('pointerdown', (e) => {
      if (!this.videoEl.videoWidth) return;
      this.viewportEl.setPointerCapture(e.pointerId);
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size === 2) {
        const pts = [...this.activePointers.values()];
        this.pinchStartDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.pinchStartZoom = this.zoom;
        this.dragStart = null;
        return;
      }

      if (this.zoom > 1.01) {
        this.dragStart = {
          x: e.clientX,
          y: e.clientY,
          origPanX: this.panX,
          origPanY: this.panY,
        };
      }
    });

    this.viewportEl.addEventListener('pointermove', (e) => {
      if (!this.activePointers.has(e.pointerId)) return;
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this.activePointers.size === 2 && this.pinchStartDist) {
        const pts = [...this.activePointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.setZoom(this.pinchStartZoom * (dist / this.pinchStartDist));
        return;
      }

      if (this.dragStart && this.zoom > 1.01) {
        this.panX = this.dragStart.origPanX + (e.clientX - this.dragStart.x);
        this.panY = this.dragStart.origPanY + (e.clientY - this.dragStart.y);
        this._clampPan();
        this._applyTransform();
      }
    });

    const onUp = (e) => {
      this.activePointers.delete(e.pointerId);
      if (this.activePointers.size < 2) this.pinchStartDist = null;
      this.dragStart = null;
    };

    this.viewportEl.addEventListener('pointerup', onUp);
    this.viewportEl.addEventListener('pointercancel', onUp);
  }
}
