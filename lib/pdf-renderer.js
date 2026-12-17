// PDF.js rendering, SHA-256 hashing, page-range parsing, and figure cropping
import * as pdfjsLib from '../vendor/pdfjs/pdf.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.mjs');

/**
 * Compute hex SHA-256 digest for an ArrayBuffer.
 */
export async function computeSha256(arrayBuffer) {
  const hashBuffer = await crypto.subtle.digest('SHA-256', arrayBuffer);
  const bytes = new Uint8Array(hashBuffer);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Load a PDF document from an ArrayBuffer and return { pdfDoc, numPages, sha256 }.
 */
export async function loadPdfDocument(arrayBuffer) {
  const sha256 = await computeSha256(arrayBuffer);
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    useSystemFonts: true
  });
  const pdfDoc = await loadingTask.promise;
  return {
    pdfDoc,
    numPages: pdfDoc.numPages,
    sha256
  };
}

/**
 * Parse page range strings like "1-20", "1-5, 8, 10-12", or "" (all pages).
 * Returns sorted unique 1-based page numbers.
 */
export function parsePageRange(rangeStr, totalPages) {
  const maxPages = Math.max(1, Number(totalPages) || 1);
  const trimmed = (rangeStr || '').trim();
  if (!trimmed) {
    return Array.from({ length: maxPages }, (_, i) => i + 1);
  }

  const pageSet = new Set();
  const parts = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new Error('페이지 범위가 비어 있습니다.');
  }

  for (const part of parts) {
    if (/^\d+$/.test(part)) {
      const p = Number(part);
      if (p < 1 || p > maxPages) {
        throw new Error(`페이지 ${p}는 전체 범위(1-${maxPages})를 벗어납니다.`);
      }
      pageSet.add(p);
    } else if (/^\d+\s*-\s*\d+$/.test(part)) {
      const [startStr, endStr] = part.split('-').map((s) => s.trim());
      const start = Number(startStr);
      const end = Number(endStr);
      if (start < 1 || end > maxPages || start > end) {
        throw new Error(`잘못된 페이지 범위입니다: "${part}" (유효 범위: 1-${maxPages})`);
      }
      for (let p = start; p <= end; p++) {
        pageSet.add(p);
      }
    } else {
      throw new Error(`페이지 범위 형식이 올바르지 않습니다: "${part}" (예: 1-15, 18)`);
    }
  }

  return Array.from(pageSet).sort((a, b) => a - b);
}

/**
 * Render a single PDF page onto an offscreen canvas and return JPEG base64 (without data URI prefix).
 */
export async function renderPageToCanvas(pdfDoc, pageNumber, scale = 1.8) {
  const page = await pdfDoc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, viewport }).promise;
  page.cleanup();

  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  const jpegBase64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');

  return {
    canvas,
    width: canvas.width,
    height: canvas.height,
    jpegBase64
  };
}

/**
 * Crop a figure/chart region from a rendered page canvas using normalized [ymin, xmin, ymax, xmax] (0..1000).
 * Adds ~1.5% padding and returns a JPEG data URI, or null if invalid/too small.
 */
export function cropFigureFromCanvas(canvas, bbox) {
  if (!canvas || !Array.isArray(bbox) || bbox.length !== 4) {
    return null;
  }

  const [rawYmin, rawXmin, rawYmax, rawXmax] = bbox.map(Number);
  if ([rawYmin, rawXmin, rawYmax, rawXmax].some((n) => Number.isNaN(n))) {
    return null;
  }

  const pad = 15; // 1.5% in 0..1000 normalized space
  const ymin = Math.max(0, Math.min(1000, rawYmin - pad));
  const xmin = Math.max(0, Math.min(1000, rawXmin - pad));
  const ymax = Math.max(0, Math.min(1000, rawYmax + pad));
  const xmax = Math.max(0, Math.min(1000, rawXmax + pad));

  if (ymax <= ymin || xmax <= xmin) {
    return null;
  }

  const sx = Math.floor((xmin / 1000) * canvas.width);
  const sy = Math.floor((ymin / 1000) * canvas.height);
  const sw = Math.ceil(((xmax - xmin) / 1000) * canvas.width);
  const sh = Math.ceil(((ymax - ymin) / 1000) * canvas.height);

  if (sw < 15 || sh < 15) {
    return null;
  }

  const clampedW = Math.min(sw, canvas.width - sx);
  const clampedH = Math.min(sh, canvas.height - sy);
  if (clampedW < 15 || clampedH < 15) {
    return null;
  }

  const out = document.createElement('canvas');
  out.width = clampedW;
  out.height = clampedH;
  const ctx = out.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, clampedW, clampedH);
  ctx.drawImage(canvas, sx, sy, clampedW, clampedH, 0, 0, clampedW, clampedH);

  return out.toDataURL('image/jpeg', 0.90);
}
