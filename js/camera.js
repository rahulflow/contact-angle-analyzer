/**
 * Camera & Video Frame Capture Controller (Android mobile + Desktop webcam).
 */

export class CameraController {
  /**
   * @param {HTMLVideoElement} videoEl
   */
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.facingMode = 'environment';
    this.devices = [];
    this.selectedDeviceId = null;
    this.isFrozen = false;
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.isRecording = false;
  }

  static isSupported() {
    return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  async refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    this.devices = all.filter((d) => d.kind === 'videoinput');
    return this.devices;
  }

  /**
   * Start live camera feed. Prefers rear camera on Android phones.
   * @param {string|null} [deviceId]
   */
  async start(deviceId = null) {
    if (!CameraController.isSupported()) {
      throw new Error(
        'Live camera access requires a secure context (HTTPS or localhost) and WebRTC camera support.'
      );
    }

    this.stop();

    const videoConstraints = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : {
          facingMode: { ideal: this.facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });
    } catch (err) {
      // Fallback to basic constraint if ideal resolution or exact device fails
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.facingMode },
        audio: false,
      });
    }

    this.videoEl.playsInline = true;
    this.videoEl.setAttribute('playsinline', 'true');
    this.videoEl.setAttribute('webkit-playsinline', 'true');
    this.videoEl.muted = true;
    this.videoEl.srcObject = this.stream;

    try {
      await this.videoEl.play();
    } catch {
      // Some mobile browsers defer play until metadata arrives
    }

    // Wait briefly until video dimensions and at least one decoded frame are ready
    if (this.videoEl.readyState < 2 || !this.videoEl.videoWidth) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timeout);
          this.videoEl.removeEventListener('loadeddata', onReady);
          this.videoEl.removeEventListener('loadedmetadata', onReady);
          this.videoEl.removeEventListener('playing', onReady);
          resolve();
        };
        const timeout = setTimeout(finish, 2500);
        const onReady = () => {
          if (this.videoEl.videoWidth > 0 && this.videoEl.readyState >= 2) {
            finish();
          }
        };
        this.videoEl.addEventListener('loadeddata', onReady);
        this.videoEl.addEventListener('loadedmetadata', onReady);
        this.videoEl.addEventListener('playing', onReady);
        if (this.videoEl.paused) {
          this.videoEl.play().catch(() => {});
        }
      });
    }

    this.isFrozen = false;

    const track = this.stream.getVideoTracks()[0];
    const settings = track?.getSettings?.() || {};
    const caps = track?.getCapabilities?.() || {};
    this.selectedDeviceId = settings.deviceId || null;
    await this.refreshDevices();

    const zoomCaps = caps.zoom && Number.isFinite(caps.zoom.min) && Number.isFinite(caps.zoom.max)
      ? { min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1, current: settings.zoom || caps.zoom.min }
      : null;

    return {
      width: this.videoEl.videoWidth,
      height: this.videoEl.videoHeight,
      label: track?.label || 'Camera',
      hasMultipleCameras: this.devices.length > 1,
      zoomCaps,
    };
  }

  /**
   * Apply hardware optical/sensor zoom if supported by the active video track.
   * @param {number} zoomVal
   */
  async setHardwareZoom(zoomVal) {
    const track = this.stream?.getVideoTracks()?.[0];
    if (!track || !track.applyConstraints) return false;
    try {
      await track.applyConstraints({ advanced: [{ zoom: zoomVal }] });
      return true;
    } catch {
      return false;
    }
  }

  async switchCamera() {
    await this.refreshDevices();
    if (this.devices.length > 1 && this.selectedDeviceId) {
      const idx = this.devices.findIndex((d) => d.deviceId === this.selectedDeviceId);
      const next = this.devices[(idx + 1) % this.devices.length];
      return this.start(next.deviceId);
    }
    this.facingMode = this.facingMode === 'environment' ? 'user' : 'environment';
    return this.start();
  }

  toggleFreeze() {
    if (!this.stream) return false;
    if (this.isFrozen) {
      this.videoEl.play();
      this.isFrozen = false;
    } else {
      this.videoEl.pause();
      this.isFrozen = true;
    }
    return this.isFrozen;
  }

  /**
   * Capture current frame from live video into a crisp offscreen canvas.
   * @returns {HTMLCanvasElement}
   */
  captureFrameCanvas() {
    const w = this.videoEl.videoWidth;
    const h = this.videoEl.videoHeight;
    if (!w || !h) {
      throw new Error('Camera video stream is not ready yet.');
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.videoEl, 0, 0, w, h);
    return canvas;
  }

  /**
   * Start short video recording of droplet deposition.
   */
  startRecording(onStopCallback) {
    if (!this.stream || typeof MediaRecorder === 'undefined') {
      throw new Error('Video recording is not supported in this browser.');
    }
    this.recordedChunks = [];
    const mimeCandidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
      'video/mp4',
    ];
    const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
    this.mediaRecorder = mimeType
      ? new MediaRecorder(this.stream, { mimeType })
      : new MediaRecorder(this.stream);

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.recordedChunks.push(e.data);
    };

    this.mediaRecorder.onstop = () => {
      this.isRecording = false;
      const blob = new Blob(this.recordedChunks, {
        type: this.mediaRecorder.mimeType || 'video/webm',
      });
      if (onStopCallback) onStopCallback(blob);
    };

    this.mediaRecorder.start(200);
    this.isRecording = true;
  }

  stopRecording() {
    if (this.mediaRecorder && this.isRecording) {
      this.mediaRecorder.stop();
    }
  }

  stop() {
    if (this.isRecording) {
      try {
        this.mediaRecorder.stop();
      } catch {
        // ignore
      }
      this.isRecording = false;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
    try {
      this.videoEl.pause();
    } catch {
      // ignore
    }
    this.videoEl.srcObject = null;
    this.videoEl.removeAttribute('src');
    // Force Safari/iOS WebKit to release the camera indicator immediately
    try {
      this.videoEl.load();
    } catch {
      // ignore
    }
    this.isFrozen = false;
  }
}
