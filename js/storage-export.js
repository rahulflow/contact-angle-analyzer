/**
 * Experiment History Storage (localStorage), Comparison, CSV Export & PDF Report Export.
 */

import { computeStats } from './angle-math.js';

const STORAGE_KEY = 'contact_angle_analyzer_history_v1';
const LOCAL_JSPDF_URL = './vendor/jspdf.umd.min.js';
const CDN_JSPDF_URL = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js';

let jspdfPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.head.appendChild(s);
  });
}

async function ensureJsPDF() {
  if (window.jspdf && window.jspdf.jsPDF) return window.jspdf.jsPDF;
  if (jspdfPromise) return jspdfPromise;

  jspdfPromise = (async () => {
    try {
      await loadScript(LOCAL_JSPDF_URL);
    } catch {
      await loadScript(CDN_JSPDF_URL);
    }
    if (!window.jspdf || !window.jspdf.jsPDF) {
      throw new Error('jsPDF library failed to initialize.');
    }
    return window.jspdf.jsPDF;
  })().catch((err) => {
    jspdfPromise = null;
    throw err;
  });

  return jspdfPromise;
}

export function loadHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveHistory(records) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    return true;
  } catch {
    // If quota exceeded due to thumbnails, strip oldest thumbnails and retry
    const trimmed = records.map((r, idx) => (idx > 8 ? { ...r, thumbnail: null } : r));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      return true;
    } catch {
      return false;
    }
  }
}

export function addExperimentRecord(record) {
  const list = loadHistory();
  list.unshift(record);
  saveHistory(list);
  return list;
}

export function deleteExperimentRecord(id) {
  const list = loadHistory().filter((r) => r.id !== id);
  saveHistory(list);
  return list;
}

export function clearExperimentHistory() {
  saveHistory([]);
  return [];
}

function csvEscape(value) {
  const str = value == null ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Download experiment records as RFC-4180 CSV.
 */
export function exportHistoryAsCSV(records) {
  if (!records.length) {
    throw new Error('No experiment records to export.');
  }

  const headers = [
    'ID',
    'Timestamp',
    'Sample Name',
    'Surface Material',
    'Left Contact Angle (deg)',
    'Right Contact Angle (deg)',
    'Average Contact Angle (deg)',
    'Surface Classification',
    'Measurement Mode',
    'Confidence (%)',
    'Base Width (mm)',
    'Droplet Height (mm)',
    'Estimated Volume (uL)',
    'Calibration (px/mm)',
    'Notes',
  ];

  const rows = records.map((r) => [
    r.id,
    r.timestampIso,
    r.sampleName,
    r.material,
    r.leftAngle.toFixed(2),
    r.rightAngle.toFixed(2),
    r.avgAngle.toFixed(2),
    r.classificationLabel,
    r.mode,
    r.confidence != null ? r.confidence : '',
    r.baseWidthMm != null ? r.baseWidthMm.toFixed(3) : '',
    r.heightMm != null ? r.heightMm.toFixed(3) : '',
    r.volumeUl != null ? r.volumeUl.toFixed(3) : '',
    r.pxPerMm != null ? r.pxPerMm.toFixed(2) : '',
    r.notes || '',
  ]);

  const csvContent =
    [headers, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `contact-angle-report-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Generate and download a multi-page scientific PDF report using jsPDF.
 */
export async function exportHistoryAsPDF(records) {
  if (!records.length) {
    throw new Error('No experiment records to export.');
  }

  const jsPDF = await ensureJsPDF();
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const margin = 14;
  let y = 16;

  // Header band
  doc.setFillColor(29, 78, 216);
  doc.rect(0, 0, pageW, 24, 'F');
  doc.setTextColor(255, 255, 255);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(15);
  doc.text('Contact Angle Analyzer - Laboratory Report', margin, 11);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Generated: ${new Date().toLocaleString()}   |   Total Measurements: ${records.length}`, margin, 18);

  y = 32;

  // Summary statistics box
  const stats = computeStats(records.map((r) => r.avgAngle));
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(margin, y, pageW - margin * 2, 18, 2, 2, 'FD');

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.text('Batch Summary Statistics (Average Contact Angle)', margin + 4, y + 6.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  if (stats.mean != null) {
    doc.text(
      `Mean: ${stats.mean.toFixed(1)} deg   |   SD: ${stats.std.toFixed(2)} deg   |   Range: ${stats.min.toFixed(1)} - ${stats.max.toFixed(1)} deg`,
      margin + 4,
      y + 13
    );
  }
  y += 24;

  // Table header
  const drawTableHeader = () => {
    doc.setFillColor(241, 245, 249);
    doc.rect(margin, y, pageW - margin * 2, 8, 'F');
    doc.setTextColor(51, 65, 85);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.text('Sample / Material', margin + 2, y + 5.5);
    doc.text('Left', margin + 62, y + 5.5);
    doc.text('Right', margin + 79, y + 5.5);
    doc.text('Average', margin + 97, y + 5.5);
    doc.text('Classification', margin + 118, y + 5.5);
    doc.text('Mode', margin + 162, y + 5.5);
    y += 10;
  };

  drawTableHeader();

  for (const r of records) {
    const rowHeight = r.thumbnail ? 28 : 14;
    if (y + rowHeight > pageH - 16) {
      doc.addPage();
      y = 16;
      drawTableHeader();
    }

    doc.setDrawColor(226, 232, 240);
    doc.line(margin, y + rowHeight - 1, pageW - margin, y + rowHeight - 1);

    doc.setTextColor(15, 23, 42);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.5);
    doc.text((r.sampleName || 'Unnamed').slice(0, 26), margin + 2, y + 5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(`${(r.material || 'Unknown').slice(0, 26)} | ${r.dateFormatted}`, margin + 2, y + 10);

    doc.setTextColor(15, 23, 42);
    doc.setFontSize(8.5);
    doc.text(`${r.leftAngle.toFixed(1)}°`, margin + 62, y + 6);
    doc.text(`${r.rightAngle.toFixed(1)}°`, margin + 79, y + 6);
    doc.setFont('helvetica', 'bold');
    doc.text(`${r.avgAngle.toFixed(1)}°`, margin + 97, y + 6);

    doc.setFont('helvetica', 'normal');
    doc.text((r.classificationShort || r.classificationLabel).slice(0, 22), margin + 118, y + 6);
    doc.text(r.mode === 'manual' ? 'Manual' : `Auto (${r.confidence ?? '-'}%)`, margin + 162, y + 6);

    if (r.baseWidthMm != null || r.notes) {
      const extraParts = [];
      if (r.baseWidthMm != null) extraParts.push(`Base: ${r.baseWidthMm.toFixed(2)} mm`);
      if (r.heightMm != null) extraParts.push(`H: ${r.heightMm.toFixed(2)} mm`);
      if (r.volumeUl != null) extraParts.push(`Vol: ${r.volumeUl.toFixed(2)} uL`);
      if (r.notes) extraParts.push(`Note: ${r.notes.slice(0, 42)}`);
      doc.setFontSize(7.5);
      doc.setTextColor(71, 85, 105);
      doc.text(extraParts.join('  |  '), margin + 2, y + 15.5);
    }

    if (r.thumbnail) {
      try {
        doc.addImage(r.thumbnail, 'JPEG', pageW - margin - 34, y + 2, 32, 22);
      } catch {
        // ignore thumbnail error
      }
    }

    y += rowHeight;
  }

  doc.save(`contact-angle-report-${new Date().toISOString().slice(0, 10)}.pdf`);
}
