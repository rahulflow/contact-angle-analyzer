import { ensureOpenCV } from './opencv-loader.js?v=8';
import { analyzeDropletWithOpenCV } from './droplet-cv.js?v=8';
import { computeManualMetrics, computeStats } from './angle-math.js?v=8';
import { CameraController } from './camera.js?v=8';
import { DropletCanvasController } from './canvas-renderer.js?v=8';
import { VideoZoomController } from './video-zoom.js?v=8';
import { SAMPLE_DROPS, renderLabSampleCanvas } from './sample-images.js?v=8';
import {
  loadHistory,
  addExperimentRecord,
  deleteExperimentRecord,
  clearExperimentHistory,
  exportHistoryAsCSV,
  exportHistoryAsPDF,
} from './storage-export.js?v=8';

const $ = (id) => document.getElementById(id);

const state = {
  cv: null,
  mode: 'auto', // 'auto' | 'manual'
  pxPerMm: null,
  currentMeasurement: null,
  history: loadHistory(),
  selectedCompareIds: new Set(),
  videoObjectUrl: null,
  calibPxDist: 0,
  targetPoint: null,
};

let camera = null;
let canvasCtrl = null;
let liveVideoZoom = null;
let playbackVideoZoom = null;
let adjustDebounce = null;

function setCvStatus(status, text) {
  const dot = $('cvStatusDot');
  const label = $('cvStatusText');
  dot.className = `status-dot ${status}`;
  label.textContent = text;
}

function showAlertBanner(warnings) {
  const banner = $('warningBanner');
  const list = $('warningList');
  if (!warnings || !warnings.length) {
    banner.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  list.innerHTML = warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('');
  banner.classList.remove('hidden');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function enableImageControls(enabled) {
  [
    'btnReanalyze',
    'btnPickDroplet',
    'btnToggleCrop',
    'btnResetCrop',
    'btnToggleCalibrate',
    'btnZoomOut',
    'btnZoomIn',
    'btnResetView',
  ].forEach((id) => {
    $(id).disabled = !enabled;
  });
  $('canvasEmptyState').classList.toggle('hidden', enabled);
}

function updateDashboard(measurement) {
  state.currentMeasurement = measurement;

  const hasValid = Boolean(measurement && measurement.success !== false && Number.isFinite(measurement.avgAngle));
  $('btnDownloadPNG').disabled = !hasValid;
  $('btnSaveExperiment').disabled = !hasValid;

  if (!hasValid) {
    $('resAvgAngle').textContent = '—°';
    $('resLeftAngle').textContent = '—°';
    $('resRightAngle').textContent = '—°';
    $('modeBadge').textContent = measurement ? 'Detection Failed' : 'Ready';
    $('classBadge').className = 'class-badge badge-neutral';
    $('classBadge').textContent = 'Awaiting Measurement';
    $('classDesc').textContent =
      'Capture or upload a droplet image to evaluate hydrophilic (< 90°), neutral (= 90°), or hydrophobic (> 90°) wetting.';
    $('spectrumMarker').classList.add('hidden');
    $('confBarFill').style.width = '0%';
    $('resConfidence').textContent = '—';
    $('resBaseWidth').textContent = '—';
    $('resHeightVol').textContent = '—';
    showAlertBanner(measurement?.warnings || []);
    return;
  }

  $('resAvgAngle').textContent = `${measurement.avgAngle.toFixed(1)}°`;
  $('resLeftAngle').textContent = `${measurement.leftAngle.toFixed(1)}°`;
  $('resRightAngle').textContent = `${measurement.rightAngle.toFixed(1)}°`;

  const modeLabel = measurement.mode === 'manual' ? 'Manual Fit' : 'OpenCV Auto';
  $('modeBadge').textContent = modeLabel;

  const cls = measurement.classification;
  $('classBadge').className = `class-badge ${cls.badgeClass}`;
  $('classBadge').textContent = cls.label;
  $('classDesc').textContent = `${cls.subLabel}. ${cls.description}`;

  // Spectrum marker (0° to 180°)
  const pct = Math.max(0, Math.min(100, (measurement.avgAngle / 180) * 100));
  const marker = $('spectrumMarker');
  marker.style.left = `${pct}%`;
  marker.classList.remove('hidden');

  // Confidence indicator
  if (measurement.mode === 'manual') {
    $('confBarFill').style.width = '100%';
    $('confBarFill').style.background = '#2563eb';
    $('resConfidence').textContent = 'Manual';
  } else {
    const conf = measurement.confidence ?? 0;
    $('confBarFill').style.width = `${conf}%`;
    $('confBarFill').style.background = conf >= 75 ? '#16a34a' : conf >= 50 ? '#d97706' : '#dc2626';
    $('resConfidence').textContent = `${conf}%`;
  }

  // Calibration & physical dimensions
  $('resCalibration').textContent = state.pxPerMm
    ? `${state.pxPerMm.toFixed(1)} px/mm`
    : 'Not calibrated (px only)';

  if (measurement.baseWidthMm != null) {
    $('resBaseWidth').textContent = `${measurement.baseWidthMm.toFixed(2)} mm`;
  } else if (measurement.baseWidthPx != null) {
    $('resBaseWidth').textContent = `${Math.round(measurement.baseWidthPx)} px`;
  } else {
    $('resBaseWidth').textContent = '—';
  }

  if (measurement.heightMm != null && measurement.volumeUl != null) {
    $('resHeightVol').textContent = `${measurement.heightMm.toFixed(2)} mm / ${measurement.volumeUl.toFixed(2)} µL`;
  } else if (measurement.heightPx != null) {
    $('resHeightVol').textContent = `${Math.round(measurement.heightPx)} px`;
  } else {
    $('resHeightVol').textContent = '—';
  }

  showAlertBanner(measurement.warnings || []);
}

async function runAutoAnalysis() {
  if (!canvasCtrl.hasImage()) return;

  try {
    const cv = state.cv || (await ensureOpenCV((msg) => setCvStatus('loading', msg)));
    state.cv = cv;
    setCvStatus('ready', 'OpenCV.js Ready');

    const processed = canvasCtrl.getProcessedCanvas();
    const polarity = $('selPolarity').value;
    const res = analyzeDropletWithOpenCV(cv, processed, {
      polarity,
      pxPerMm: state.pxPerMm,
      targetPoint: state.targetPoint,
    });

    canvasCtrl.setAutoResult(res);
    if (state.mode === 'manual') {
      canvasCtrl.initManualHandlesFromAutoOrDefault();
      recalcManual();
    } else {
      updateDashboard(res);
    }
  } catch (err) {
    setCvStatus('error', 'OpenCV Error');
    updateDashboard({
      success: false,
      warnings: [`Computer vision error: ${err.message}`, 'You can still measure accurately using Manual Mode.'],
    });
  }
}

function recalcManual() {
  if (!canvasCtrl.manualHandles) return;
  const metrics = computeManualMetrics(canvasCtrl.manualHandles, state.pxPerMm);
  updateDashboard({
    success: true,
    mode: 'manual',
    confidence: 100,
    warnings: [],
    ...metrics,
  });
}

function setMeasurementMode(mode) {
  state.mode = mode;
  $('btnModeAuto').classList.toggle('active', mode === 'auto');
  $('btnModeManual').classList.toggle('active', mode === 'manual');
  $('manualHintBar').classList.toggle('hidden', mode !== 'manual');
  $('autoHintBar').classList.toggle('hidden', mode !== 'auto' || !canvasCtrl.hasImage());

  if (!canvasCtrl.hasImage()) return;

  // Exit crop or calibrate if switching mode
  exitSubToolModes();

  if (mode === 'manual') {
    canvasCtrl.setToolMode('manual');
    recalcManual();
  } else {
    canvasCtrl.setToolMode('view');
    runAutoAnalysis();
  }
}

function exitSubToolModes() {
  $('btnApplyCrop').classList.add('hidden');
  $('btnCancelCrop').classList.add('hidden');
  $('btnToggleCrop').classList.remove('hidden');
  $('calibrationBar').classList.add('hidden');
}

function loadCanvasIntoAnalyzer(sourceCanvas, suggestedSampleName = '', suggestedMaterial = '') {
  // Always start every newly loaded photo/frame in Auto Detect (OpenCV) mode
  state.mode = 'auto';
  $('btnModeAuto').classList.add('active');
  $('btnModeManual').classList.remove('active');
  $('manualHintBar').classList.add('hidden');
  $('autoHintBar').classList.remove('hidden');

  state.targetPoint = null;
  $('btnClearTarget').classList.add('hidden');
  enableImageControls(true);
  canvasCtrl.setSourceImage(sourceCanvas);
  canvasCtrl.resizeToContainer();

  // Reset adjustment UI
  $('rngBrightness').value = '0';
  $('rngContrast').value = '0';
  $('valBrightness').textContent = '0';
  $('valContrast').textContent = '0';

  if (suggestedSampleName) $('inpSampleName').value = suggestedSampleName;
  if (suggestedMaterial) $('inpMaterial').value = suggestedMaterial;

  canvasCtrl.setToolMode('view');
  runAutoAnalysis();
}

function formatVideoTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.0';
  const mins = Math.floor(sec / 60);
  const rem = (sec % 60).toFixed(1).padStart(4, '0');
  return `${String(mins).padStart(2, '0')}:${rem}`;
}

function bindVideoZoomControls(zoomCtrl, { outId, inId, rngId, resetId, readoutId }) {
  const rng = $(rngId);
  const readout = $(readoutId);

  const syncUi = (z) => {
    rng.value = String(z);
    readout.textContent = `${z.toFixed(1)}×`;
  };

  zoomCtrl.onZoomChange = syncUi;
  $(outId).addEventListener('click', () => zoomCtrl.setZoom(zoomCtrl.zoom - 0.25));
  $(inId).addEventListener('click', () => zoomCtrl.setZoom(zoomCtrl.zoom + 0.25));
  rng.addEventListener('input', () => zoomCtrl.setZoom(parseFloat(rng.value)));
  $(resetId).addEventListener('click', () => zoomCtrl.reset());
  syncUi(1);
}

function updateHardwareZoomUI(zoomCaps) {
  const group = $('hwZoomGroup');
  if (!zoomCaps) {
    group.classList.add('hidden');
    return;
  }
  const rng = $('rngHwZoom');
  rng.min = String(zoomCaps.min);
  rng.max = String(zoomCaps.max);
  rng.step = String(zoomCaps.step);
  rng.value = String(zoomCaps.current);
  $('hwZoomReadout').textContent = `${Number(zoomCaps.current).toFixed(1)}×`;
  group.classList.remove('hidden');
}

function openVideoInScrubber(blobOrFile) {
  if (state.videoObjectUrl) {
    URL.revokeObjectURL(state.videoObjectUrl);
  }
  state.videoObjectUrl = URL.createObjectURL(blobOrFile);
  const playback = $('playbackVideo');
  playback.src = state.videoObjectUrl;
  playback.currentTime = 0;
  playbackVideoZoom?.reset();
  $('btnVideoPlayPause').textContent = 'Play';
  $('rngVideoSeek').value = '0';
  $('videoTimeReadout').textContent = '00:00.0 / 00:00.0';
  $('videoScrubberPanel').classList.remove('hidden');
}

/* ==================== HISTORY & COMPARISON RENDERING ==================== */

function renderHistory() {
  const list = state.history;
  $('historyBadge').textContent = String(list.length);

  const tbody = $('historyTableBody');
  const emptyEl = $('historyEmpty');
  const wrap = $('historyTableWrap');

  if (!list.length) {
    emptyEl.classList.remove('hidden');
    wrap.classList.add('hidden');
    tbody.innerHTML = '';
    updateCompareButton();
    return;
  }

  emptyEl.classList.add('hidden');
  wrap.classList.remove('hidden');

  tbody.innerHTML = list
    .map((r) => {
      const checked = state.selectedCompareIds.has(r.id) ? 'checked' : '';
      const dims =
        r.baseWidthMm != null
          ? `${r.baseWidthMm.toFixed(2)} mm / ${r.volumeUl?.toFixed(2) ?? '—'} µL`
          : `${Math.round(r.baseWidthPx || 0)} px`;
      return `
        <tr>
          <td>
            <input type="checkbox" class="history-row-chk" data-id="${escapeHtml(r.id)}" ${checked} aria-label="Select ${escapeHtml(r.sampleName)}" />
          </td>
          <td>
            ${
              r.thumbnail
                ? `<img src="${r.thumbnail}" alt="Droplet thumbnail" class="thumb-img" />`
                : '<span class="muted-text">—</span>'
            }
          </td>
          <td>
            <strong>${escapeHtml(r.sampleName)}</strong><br />
            <span class="muted-text">${escapeHtml(r.material)}</span>
            ${r.notes ? `<div class="muted-text">${escapeHtml(r.notes)}</div>` : ''}
          </td>
          <td><span class="muted-text">${escapeHtml(r.dateFormatted)}</span></td>
          <td class="mono">${r.leftAngle.toFixed(1)}°</td>
          <td class="mono">${r.rightAngle.toFixed(1)}°</td>
          <td class="mono"><strong>${r.avgAngle.toFixed(1)}°</strong></td>
          <td><span class="class-badge ${escapeHtml(r.badgeClass || 'badge-neutral')}">${escapeHtml(r.classificationShort || r.classificationLabel)}</span></td>
          <td class="mono">${escapeHtml(dims)}</td>
          <td>
            <button type="button" class="btn btn-xs btn-ghost btn-del-record" data-id="${escapeHtml(r.id)}">Delete</button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.history-row-chk').forEach((chk) => {
    chk.addEventListener('change', (e) => {
      const id = e.target.dataset.id;
      if (e.target.checked) state.selectedCompareIds.add(id);
      else state.selectedCompareIds.delete(id);
      updateCompareButton();
    });
  });

  tbody.querySelectorAll('.btn-del-record').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const id = e.target.dataset.id;
      state.selectedCompareIds.delete(id);
      state.history = deleteExperimentRecord(id);
      renderHistory();
    });
  });

  updateCompareButton();
}

function updateCompareButton() {
  const count = state.selectedCompareIds.size;
  $('selectedCompareCount').textContent = String(count);
  $('btnCompareSelected').disabled = count < 2;
}

function renderComparison() {
  const selected = state.history.filter((r) => state.selectedCompareIds.has(r.id));
  if (selected.length < 2) return;

  const stats = computeStats(selected.map((r) => r.avgAngle));
  $('comparisonStats').innerHTML = `
    <div class="comp-stat"><span>Samples Compared</span><strong>${stats.count}</strong></div>
    <div class="comp-stat"><span>Mean Contact Angle</span><strong>${stats.mean.toFixed(1)}°</strong></div>
    <div class="comp-stat"><span>Std. Deviation</span><strong>±${stats.std.toFixed(2)}°</strong></div>
    <div class="comp-stat"><span>Min / Max</span><strong>${stats.min.toFixed(1)}° – ${stats.max.toFixed(1)}°</strong></div>
  `;

  $('comparisonChart').innerHTML = selected
    .map((r) => {
      const pct = Math.max(2, Math.min(100, (r.avgAngle / 180) * 100));
      const color =
        r.avgAngle < 89.5 ? '#2563eb' : r.avgAngle <= 90.5 ? '#d97706' : '#0d9488';
      return `
        <div class="comp-bar-row">
          <div title="${escapeHtml(r.sampleName)}">
            <strong>${escapeHtml(r.sampleName)}</strong>
            <div class="muted-text">${escapeHtml(r.material)}</div>
          </div>
          <div class="comp-bar-track">
            <div class="comp-bar-value" style="width:${pct}%; background:${color};"></div>
          </div>
          <div class="mono"><strong>${r.avgAngle.toFixed(1)}°</strong></div>
        </div>
      `;
    })
    .join('');

  $('comparisonPanel').classList.remove('hidden');
}

/* ==================== INITIALIZATION & EVENTS ==================== */

function init() {
  camera = new CameraController($('liveVideo'));
  liveVideoZoom = new VideoZoomController($('liveVideoViewport'), $('liveVideo'));
  playbackVideoZoom = new VideoZoomController($('playbackVideoViewport'), $('playbackVideo'));

  bindVideoZoomControls(liveVideoZoom, {
    outId: 'btnCamZoomOut',
    inId: 'btnCamZoomIn',
    rngId: 'rngCamZoom',
    resetId: 'btnCamZoomReset',
    readoutId: 'camZoomReadout',
  });

  bindVideoZoomControls(playbackVideoZoom, {
    outId: 'btnVidZoomOut',
    inId: 'btnVidZoomIn',
    rngId: 'rngVidZoom',
    resetId: 'btnVidZoomReset',
    readoutId: 'vidZoomReadout',
  });

  $('rngHwZoom').addEventListener('input', async (e) => {
    const val = parseFloat(e.target.value);
    $('hwZoomReadout').textContent = `${val.toFixed(1)}×`;
    await camera.setHardwareZoom(val);
  });

  canvasCtrl = new DropletCanvasController($('measurementCanvas'), {
    onManualChange: () => {
      if (state.mode === 'manual') recalcManual();
    },
    onCalibrationLineChange: (_p1, _p2, pxDist) => {
      state.calibPxDist = pxDist;
      $('calibPxSpan').textContent = `${pxDist.toFixed(1)} px`;
    },
    onZoomChange: (z) => {
      $('zoomReadout').textContent = `${Math.round(z * 100)}%`;
    },
    onTargetTap: (pt) => {
      state.targetPoint = pt;
      $('btnClearTarget').classList.remove('hidden');
      $('btnPickDroplet').classList.remove('active');
      $('measurementCanvas').style.cursor = '';
      if (state.mode === 'auto') runAutoAnalysis();
    },
  });

  $('btnClearTarget').addEventListener('click', () => {
    state.targetPoint = null;
    canvasCtrl.targetPoint = null;
    $('btnClearTarget').classList.add('hidden');
    if (state.mode === 'auto') runAutoAnalysis();
  });

  window.addEventListener('resize', () => canvasCtrl.resizeToContainer());
  canvasCtrl.resizeToContainer();

  // Eagerly start loading OpenCV.js in background
  ensureOpenCV((msg) => setCvStatus('loading', msg))
    .then((cv) => {
      state.cv = cv;
      setCvStatus('ready', 'OpenCV.js Ready');
    })
    .catch((err) => {
      setCvStatus('error', 'OpenCV Load Failed');
      console.error(err);
    });

  // Tab navigation
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      if (target !== 'analyzer') {
        closeCameraPanel();
      }
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));
      if (target === 'analyzer') {
        setTimeout(() => canvasCtrl.resizeToContainer(), 20);
      }
    });
  });

  // Mode toggle
  $('btnModeAuto').addEventListener('click', () => setMeasurementMode('auto'));
  $('btnModeManual').addEventListener('click', () => setMeasurementMode('manual'));
  $('btnSwitchManualFromWarn').addEventListener('click', () => setMeasurementMode('manual'));

  const setCameraActionButtons = (enabled) => {
    $('btnCapturePhoto').disabled = !enabled;
    $('btnFreezeCamera').disabled = !enabled;
    $('btnRecordVideo').disabled = !enabled;
  };

  function closeCameraPanel() {
    camera.stop();
    liveVideoZoom.reset();
    updateHardwareZoomUI(null);
    setCameraActionButtons(false);
    $('cameraPanel').classList.add('hidden');
    $('recordingIndicator').classList.add('hidden');
    $('btnRecordVideo').textContent = 'Record Video';
  }

  // Always release hardware camera if user leaves or backgrounds the page
  window.addEventListener('pagehide', closeCameraPanel);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && camera.stream) {
      closeCameraPanel();
    }
  });

  // Camera buttons
  $('btnLiveCamera').addEventListener('click', async () => {
    $('videoScrubberPanel').classList.add('hidden');
    $('cameraPanel').classList.remove('hidden');
    $('cameraMetaLabel').textContent = 'Requesting camera permission…';
    setCameraActionButtons(false);
    $('btnSwitchCamera').disabled = true;
    liveVideoZoom.reset();
    try {
      const info = await camera.start();
      $('cameraMetaLabel').textContent = info.width
        ? `${info.label} (${info.width}×${info.height})`
        : `${info.label} (Live)`;
      setCameraActionButtons(true);
      $('btnSwitchCamera').disabled = !info.hasMultipleCameras;
      $('btnFreezeCamera').textContent = 'Freeze';
      updateHardwareZoomUI(info.zoomCaps);
    } catch (err) {
      closeCameraPanel();
      alert(
        `Could not start live camera: ${err.message}\n\nNote: Mobile browsers require HTTPS (or localhost) for live WebRTC camera access. You can also use "Snap Photo" or "Upload Photo / Video" directly.`
      );
    }
  });

  $('btnCapturePhoto').addEventListener('click', async () => {
    try {
      let frame = null;
      const lv = $('liveVideo');
      if (lv.videoWidth > 0 && lv.videoHeight > 0) {
        frame = liveVideoZoom.captureVisibleFrameCanvas();
      } else if (camera.stream && typeof window.ImageCapture !== 'undefined') {
        const track = camera.stream.getVideoTracks()[0];
        if (track) {
          const ic = new window.ImageCapture(track);
          const bmp = await ic.grabFrame();
          const c = document.createElement('canvas');
          c.width = bmp.width;
          c.height = bmp.height;
          c.getContext('2d').drawImage(bmp, 0, 0);
          frame = c;
        }
      }
      if (!frame) {
        throw new Error('Camera video frame is not ready yet. Wait a second or use "Snap Photo".');
      }
      loadCanvasIntoAnalyzer(frame, `Sample ${state.history.length + 1}`, '');
      if (!$('chkKeepCamOpen').checked) {
        closeCameraPanel();
      }
      document.querySelector('.canvas-card')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      alert(err.message);
    }
  });

  $('btnFreezeCamera').addEventListener('click', () => {
    const frozen = camera.toggleFreeze();
    $('btnFreezeCamera').textContent = frozen ? 'Resume' : 'Freeze';
  });

  $('btnSwitchCamera').addEventListener('click', async () => {
    try {
      liveVideoZoom.reset();
      const info = await camera.switchCamera();
      $('cameraMetaLabel').textContent = info.width
        ? `${info.label} (${info.width}×${info.height})`
        : `${info.label} (Live)`;
      updateHardwareZoomUI(info.zoomCaps);
    } catch (err) {
      alert(`Unable to switch camera: ${err.message}`);
    }
  });

  $('btnRecordVideo').addEventListener('click', () => {
    if (!camera.isRecording) {
      try {
        camera.startRecording((blob) => {
          closeCameraPanel();
          openVideoInScrubber(blob);
        });
        $('recordingIndicator').classList.remove('hidden');
        $('btnRecordVideo').textContent = 'Stop Recording';
      } catch (err) {
        alert(err.message);
      }
    } else {
      camera.stopRecording();
    }
  });

  $('btnCloseCamera').addEventListener('click', closeCameraPanel);

  // Video playback transport & zoomed frame extraction
  const playback = $('playbackVideo');
  const syncVideoTimeUI = () => {
    const dur = Number.isFinite(playback.duration) ? playback.duration : 0;
    const cur = playback.currentTime || 0;
    $('rngVideoSeek').max = String(dur || 1);
    $('rngVideoSeek').value = String(cur);
    $('videoTimeReadout').textContent = `${formatVideoTime(cur)} / ${formatVideoTime(dur)}`;
  };

  playback.addEventListener('loadedmetadata', syncVideoTimeUI);
  playback.addEventListener('timeupdate', syncVideoTimeUI);
  playback.addEventListener('ended', () => {
    $('btnVideoPlayPause').textContent = 'Play';
  });

  $('btnVideoPlayPause').addEventListener('click', () => {
    if (playback.paused) {
      playback.play();
      $('btnVideoPlayPause').textContent = 'Pause';
    } else {
      playback.pause();
      $('btnVideoPlayPause').textContent = 'Play';
    }
  });

  $('rngVideoSeek').addEventListener('input', (e) => {
    if (Number.isFinite(playback.duration)) {
      playback.currentTime = parseFloat(e.target.value);
      syncVideoTimeUI();
    }
  });

  $('btnVideoStepBack').addEventListener('click', () => {
    playback.pause();
    $('btnVideoPlayPause').textContent = 'Play';
    playback.currentTime = Math.max(0, (playback.currentTime || 0) - 0.05);
    syncVideoTimeUI();
  });

  $('btnVideoStepFwd').addEventListener('click', () => {
    playback.pause();
    $('btnVideoPlayPause').textContent = 'Play';
    const maxT = Number.isFinite(playback.duration) ? playback.duration : Infinity;
    playback.currentTime = Math.min(maxT, (playback.currentTime || 0) + 0.05);
    syncVideoTimeUI();
  });

  $('btnExtractVideoFrame').addEventListener('click', () => {
    try {
      const frame = playbackVideoZoom.captureVisibleFrameCanvas();
      loadCanvasIntoAnalyzer(frame, `Video Frame #${state.history.length + 1}`, '');
    } catch (err) {
      alert(err.message);
    }
  });

  $('btnCloseVideoScrubber').addEventListener('click', () => {
    playback.pause();
    playbackVideoZoom.reset();
    $('videoScrubberPanel').classList.add('hidden');
  });

  function loadUploadedMediaFile(file, inputEl = null) {
    if (!file) return;
    // Always stop & hide live camera when user uploads or snaps an image/video
    closeCameraPanel();

    const clearInputLater = () => {
      if (inputEl) {
        try {
          inputEl.value = '';
        } catch {
          // ignore
        }
      }
    };

    const isVideo =
      file.type.startsWith('video/') ||
      /\.(mp4|mov|webm|m4v|3gp|avi)$/i.test(file.name || '');

    if (isVideo) {
      openVideoInScrubber(file);
      setTimeout(clearInputLater, 500);
      return;
    }

    $('videoScrubberPanel').classList.add('hidden');
    const sampleTitle = (file.name || '').replace(/\.[^.]+$/, '') || `Sample ${state.history.length + 1}`;
    const url = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      try {
        loadCanvasIntoAnalyzer(img, sampleTitle, '');
      } catch (err) {
        alert(`Error loading image: ${err.message}`);
      } finally {
        URL.revokeObjectURL(url);
        clearInputLater();
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      // Fallback: try FileReader dataURL for mobile/browser compatibility
      const reader = new FileReader();
      reader.onload = () => {
        const fallbackImg = new Image();
        fallbackImg.onload = () => {
          try {
            loadCanvasIntoAnalyzer(fallbackImg, sampleTitle, '');
          } catch (err) {
            alert(`Error loading image: ${err.message}`);
          } finally {
            clearInputLater();
          }
        };
        fallbackImg.onerror = () => {
          clearInputLater();
          alert('Could not decode selected image file. Please try JPEG/PNG format.');
        };
        fallbackImg.src = String(reader.result);
      };
      reader.onerror = () => {
        clearInputLater();
        alert('Could not read selected image file.');
      };
      reader.readAsDataURL(file);
    };

    img.src = url;
  }

  ['fileUploadInput', 'videoUploadInput', 'nativeCameraInput'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      loadUploadedMediaFile(file, el);
    });
  });

  // Sample loader
  $('sampleSelect').addEventListener('change', (e) => {
    const id = e.target.value;
    if (!id) return;
    closeCameraPanel();
    $('videoScrubberPanel').classList.add('hidden');
    const spec = SAMPLE_DROPS.find((s) => s.id === id);
    if (spec) {
      const sampleCanvas = renderLabSampleCanvas(spec);
      loadCanvasIntoAnalyzer(sampleCanvas, spec.label, spec.material);
    }
    e.target.value = '';
  });

  // Canvas editing & calibration buttons
  $('btnReanalyze').addEventListener('click', () => {
    if (state.mode === 'manual') recalcManual();
    else runAutoAnalysis();
  });

  $('btnPickDroplet').addEventListener('click', () => {
    if (state.mode !== 'auto') setMeasurementMode('auto');
    exitSubToolModes();
    canvasCtrl.setToolMode('view');
    $('btnPickDroplet').classList.add('active');
    $('measurementCanvas').style.cursor = 'crosshair';
    $('autoHintBar').classList.remove('hidden');
  });

  $('btnToggleCrop').addEventListener('click', () => {
    exitSubToolModes();
    canvasCtrl.setToolMode('crop');
    $('btnToggleCrop').classList.add('hidden');
    $('btnApplyCrop').classList.remove('hidden');
    $('btnCancelCrop').classList.remove('hidden');
  });

  $('btnApplyCrop').addEventListener('click', () => {
    state.targetPoint = null;
    $('btnClearTarget').classList.add('hidden');
    canvasCtrl.applyCrop();
    exitSubToolModes();
    setMeasurementMode(state.mode);
  });

  $('btnCancelCrop').addEventListener('click', () => {
    exitSubToolModes();
    canvasCtrl.setToolMode(state.mode === 'manual' ? 'manual' : 'view');
  });

  $('btnResetCrop').addEventListener('click', () => {
    state.targetPoint = null;
    $('btnClearTarget').classList.add('hidden');
    exitSubToolModes();
    canvasCtrl.resetCropToOriginal();
    setMeasurementMode(state.mode);
  });

  $('btnToggleCalibrate').addEventListener('click', () => {
    const isCalibOpen = !$('calibrationBar').classList.contains('hidden');
    if (isCalibOpen) {
      $('calibrationBar').classList.add('hidden');
      canvasCtrl.setToolMode(state.mode === 'manual' ? 'manual' : 'view');
    } else {
      exitSubToolModes();
      $('calibrationBar').classList.remove('hidden');
      canvasCtrl.setToolMode('calibrate');
    }
  });

  $('btnApplyCalibration').addEventListener('click', () => {
    const mm = parseFloat($('calibMmInput').value);
    if (!Number.isFinite(mm) || mm <= 0 || state.calibPxDist <= 1) {
      alert('Draw the yellow calibration line across a valid pixel distance and enter a positive mm value.');
      return;
    }
    state.pxPerMm = state.calibPxDist / mm;
    $('calibrationBar').classList.add('hidden');
    setMeasurementMode(state.mode);
  });

  $('btnClearCalibration').addEventListener('click', () => {
    state.pxPerMm = null;
    $('calibrationBar').classList.add('hidden');
    setMeasurementMode(state.mode);
  });

  // Zoom controls
  $('btnZoomIn').addEventListener('click', () => canvasCtrl.setZoom(canvasCtrl.zoom * 1.25));
  $('btnZoomOut').addEventListener('click', () => canvasCtrl.setZoom(canvasCtrl.zoom * 0.8));
  $('btnResetView').addEventListener('click', () => canvasCtrl.resetView());

  // Layer toggles
  ['chkOutline', 'chkBaseline', 'chkTangents', 'chkLabels', 'chkOriginalOnly'].forEach((id) => {
    $(id).addEventListener('change', () => {
      canvasCtrl.setLayers({
        outline: $('chkOutline').checked,
        baseline: $('chkBaseline').checked,
        tangents: $('chkTangents').checked,
        labels: $('chkLabels').checked,
        originalOnly: $('chkOriginalOnly').checked,
      });
    });
  });

  // Brightness, Contrast & Polarity adjustments
  const onAdjustInput = () => {
    const b = parseInt($('rngBrightness').value, 10);
    const c = parseInt($('rngContrast').value, 10);
    $('valBrightness').textContent = String(b);
    $('valContrast').textContent = String(c);
    canvasCtrl.setAdjustments(b, c);
    if (state.mode === 'auto' && canvasCtrl.hasImage()) {
      clearTimeout(adjustDebounce);
      adjustDebounce = setTimeout(() => runAutoAnalysis(), 180);
    }
  };
  $('rngBrightness').addEventListener('input', onAdjustInput);
  $('rngContrast').addEventListener('input', onAdjustInput);
  $('selPolarity').addEventListener('change', () => {
    if (state.mode === 'auto' && canvasCtrl.hasImage()) runAutoAnalysis();
  });

  $('btnResetAdjust').addEventListener('click', () => {
    $('rngBrightness').value = '0';
    $('rngContrast').value = '0';
    $('selPolarity').value = 'auto';
    onAdjustInput();
  });

  // Download PNG
  $('btnDownloadPNG').addEventListener('click', () => {
    const url = canvasCtrl.exportAnnotatedDataURL(1200);
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = `droplet-contact-angle-${Date.now()}.png`;
    a.click();
  });

  // Save Experiment History
  $('saveExperimentForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const m = state.currentMeasurement;
    if (!m || !Number.isFinite(m.avgAngle)) return;

    const now = new Date();
    const thumbCanvasUrl = canvasCtrl.exportAnnotatedDataURL(320, 'image/jpeg', 0.8);
    // Convert PNG thumbnail to compact JPEG for localStorage efficiency
    const record = {
      id: `exp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestampIso: now.toISOString(),
      dateFormatted: now.toLocaleString(),
      sampleName: $('inpSampleName').value.trim() || `Sample ${state.history.length + 1}`,
      material: $('inpMaterial').value.trim() || 'Unspecified',
      notes: $('inpNotes').value.trim(),
      leftAngle: m.leftAngle,
      rightAngle: m.rightAngle,
      avgAngle: m.avgAngle,
      classificationLabel: m.classification.label,
      classificationShort: m.classification.shortLabel,
      badgeClass: m.classification.badgeClass,
      mode: m.mode,
      confidence: m.confidence ?? null,
      baseWidthPx: m.baseWidthPx ?? null,
      baseWidthMm: m.baseWidthMm ?? null,
      heightMm: m.heightMm ?? null,
      volumeUl: m.volumeUl ?? null,
      pxPerMm: state.pxPerMm,
      thumbnail: thumbCanvasUrl,
    };

    state.history = addExperimentRecord(record);
    renderHistory();
    $('saveFeedback').textContent = `Saved "${record.sampleName}" (${record.avgAngle.toFixed(1)}°) to History.`;
    setTimeout(() => {
      $('saveFeedback').textContent = '';
    }, 3500);
  });

  // History actions
  $('chkSelectAllHistory').addEventListener('change', (e) => {
    state.selectedCompareIds.clear();
    if (e.target.checked) {
      state.history.forEach((r) => state.selectedCompareIds.add(r.id));
    }
    renderHistory();
  });

  $('btnCompareSelected').addEventListener('click', renderComparison);
  $('btnCloseComparison').addEventListener('click', () => $('comparisonPanel').classList.add('hidden'));

  $('btnExportCSV').addEventListener('click', () => {
    try {
      exportHistoryAsCSV(state.history);
    } catch (err) {
      alert(err.message);
    }
  });

  $('btnExportPDF').addEventListener('click', async () => {
    try {
      await exportHistoryAsPDF(state.history);
    } catch (err) {
      alert(`PDF export error: ${err.message}`);
    }
  });

  $('btnClearHistory').addEventListener('click', () => {
    if (!state.history.length) return;
    if (confirm('Clear all saved contact angle experiments?')) {
      state.selectedCompareIds.clear();
      state.history = clearExperimentHistory();
      $('comparisonPanel').classList.add('hidden');
      renderHistory();
    }
  });

  renderHistory();
}

document.addEventListener('DOMContentLoaded', init);
