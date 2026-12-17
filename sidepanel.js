import { MODELS, estimateCost, calculateActualCost, formatUsd, formatKrw } from './lib/pricing.js';
import {
  getSettings,
  saveSettings,
  getUsageSummary,
  recordUsage,
  resetUsage,
  makeCacheKey,
  getCachedDoc,
  saveCachedDoc,
  listCachedDocs,
  deleteCachedDoc,
  clearCache,
  saveViewerSession
} from './lib/storage.js';
import {
  loadPdfDocument,
  parsePageRange,
  renderPageToCanvas,
  cropFigureFromCanvas
} from './lib/pdf-renderer.js';
import { convertPageChunk, testApiKey } from './lib/gemini-client.js';
import { buildStandaloneHtml } from './lib/html-builder.js';

// --- State ---
const state = {
  settings: null,
  activeTabUrl: null,
  activeTabFileName: null,
  fileAccessAllowed: true,
  currentPdf: null, // { pdfDoc, numPages, sha256, fileName }
  cachedMatch: null,
  lastOutput: null, // { html, fileName, downloadId }
  isConverting: false,
  abortController: null
};

// --- DOM Helpers ---
const $ = (id) => document.getElementById(id);

function showToast(msg, durationMs = 2800) {
  const el = $('global-toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => {
    el.classList.add('hidden');
  }, durationMs);
}

function getEffectiveModelId() {
  const selected = $('model-select').value;
  if (selected === '__custom__' && state.settings?.customModel?.trim()) {
    return state.settings.customModel.trim();
  }
  return selected || state.settings?.model || 'gemini-3.5-flash-lite';
}

function populateModelSelects() {
  const convertSel = $('model-select');
  const defaultSel = $('setting-default-model');
  convertSel.innerHTML = '';
  defaultSel.innerHTML = '';

  for (const model of Object.values(MODELS)) {
    const opt1 = document.createElement('option');
    opt1.value = model.id;
    opt1.textContent = model.label;
    convertSel.appendChild(opt1);

    const opt2 = document.createElement('option');
    opt2.value = model.id;
    opt2.textContent = model.label;
    defaultSel.appendChild(opt2);
  }

  const customId = state.settings?.customModel?.trim();
  if (customId) {
    const optCustom = document.createElement('option');
    optCustom.value = '__custom__';
    optCustom.textContent = `커스텀: ${customId}`;
    convertSel.appendChild(optCustom);
    convertSel.value = '__custom__';
  } else {
    convertSel.value = state.settings?.model || 'gemini-3.5-flash-lite';
  }
  defaultSel.value = state.settings?.model || 'gemini-3.5-flash-lite';
}

// --- Tab Navigation ---
function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'history') {
    renderHistoryList();
  } else if (tabName === 'settings') {
    refreshUsageUi();
  }
}

// --- Active Tab Detection & File Scheme Access ---
function isPdfUrl(url) {
  if (!url) return false;
  if (/\.pdf($|[?#])/i.test(url)) return true;
  if (/arxiv\.org\/pdf\//i.test(url)) return true;
  return false;
}

function extractFileNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const rawName = decodeURIComponent(parsed.pathname.split('/').pop() || 'paper.pdf');
    return rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
  } catch {
    return 'paper.pdf';
  }
}

async function checkFileAccessAndTab() {
  try {
    state.fileAccessAllowed = await new Promise((resolve) => {
      if (chrome.extension?.isAllowedFileSchemeAccess) {
        chrome.extension.isAllowedFileSchemeAccess(resolve);
      } else {
        resolve(true);
      }
    });
  } catch {
    state.fileAccessAllowed = true;
  }

  let activeTab = null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
  } catch {
    activeTab = null;
  }

  const url = activeTab?.url || '';
  const isPdf = isPdfUrl(url);
  const isFileUrl = url.startsWith('file://');

  $('file-access-warning').hidden = !(isFileUrl && !state.fileAccessAllowed);

  if (isPdf) {
    state.activeTabUrl = url;
    state.activeTabFileName = extractFileNameFromUrl(url);
    $('active-tab-box').classList.remove('hidden');
    $('active-tab-badge').textContent = isFileUrl ? '로컬 PDF' : '웹 PDF';
    $('active-tab-name').textContent = state.activeTabFileName;
    $('active-tab-url').textContent = url;
  } else {
    state.activeTabUrl = null;
    state.activeTabFileName = null;
    $('active-tab-box').classList.add('hidden');
  }
}

// --- Load PDF ---
async function handleArrayBufferPdf(arrayBuffer, fileName) {
  try {
    showToast('PDF 분석 중...');
    const { pdfDoc, numPages, sha256 } = await loadPdfDocument(arrayBuffer);
    state.currentPdf = { pdfDoc, numPages, sha256, fileName };

    $('doc-card').classList.remove('hidden');
    $('doc-name').textContent = fileName;
    $('doc-meta').textContent = `총 ${numPages}페이지 · SHA-256 ${sha256.slice(0, 10)}...`;
    $('page-range-input').value = `1-${numPages}`;
    $('progress-card').classList.add('hidden');
    $('result-box').classList.add('hidden');
    $('convert-error-box').classList.add('hidden');

    await updateRangeAndCostUi();
    showToast(`${fileName} (${numPages}p) 로드 완료`);
  } catch (err) {
    console.error(err);
    showToast(`PDF 로드 실패: ${err.message}`, 4000);
  }
}

async function loadFromActiveTab() {
  if (!state.activeTabUrl) return;
  if (state.activeTabUrl.startsWith('file://') && !state.fileAccessAllowed) {
    showToast('‘파일 URL에 대한 액세스 허용’을 먼저 켜거나 아래에 파일을 끌어다 놓으세요.', 4000);
    return;
  }

  try {
    showToast('현재 탭에서 PDF 가져오는 중...');
    const resp = await fetch(state.activeTabUrl, { credentials: 'include' });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const buf = await resp.arrayBuffer();
    await handleArrayBufferPdf(buf, state.activeTabFileName || 'paper.pdf');
  } catch (err) {
    console.error(err);
    showToast(`불러오기 실패: ${err.message}. PDF를 직접 끌어다 놓아 주세요.`, 4500);
  }
}

async function loadFromFile(file) {
  if (!file) return;
  if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
    showToast('PDF 파일만 지원합니다.');
    return;
  }
  const buf = await file.arrayBuffer();
  await handleArrayBufferPdf(buf, file.name);
}

// --- Range, Cost Estimate & Cache Check ---
function normalizeRangeKey(pages) {
  if (!pages.length) return '';
  // Compact continuous ranges like 1-20 or 1-3,5-8
  const ranges = [];
  let start = pages[0];
  let prev = pages[0];
  for (let i = 1; i < pages.length; i++) {
    if (pages[i] === prev + 1) {
      prev = pages[i];
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = pages[i];
      prev = pages[i];
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(',');
}

async function updateRangeAndCostUi() {
  if (!state.currentPdf) return null;

  const { numPages, sha256 } = state.currentPdf;
  const rangeStr = $('page-range-input').value;
  let pages = [];

  try {
    pages = parsePageRange(rangeStr, numPages);
    $('range-error').classList.add('hidden');
  } catch (err) {
    $('range-error').textContent = err.message;
    $('range-error').classList.remove('hidden');
    $('est-pages').textContent = '0';
    $('est-cost-text').textContent = '-';
    $('est-tokens-text').textContent = '유효한 페이지 범위를 입력해 주세요.';
    $('btn-start-convert').disabled = true;
    $('cache-hit-banner').classList.add('hidden');
    return null;
  }

  const modelId = getEffectiveModelId();
  const est = estimateCost(pages.length, modelId);
  $('est-pages').textContent = String(pages.length);
  $('est-cost-text').textContent = `${formatUsd(est.usd)} (${formatKrw(est.usd)})`;
  $('est-tokens-text').textContent = `입력 ~${est.inputTokens.toLocaleString()} / 출력 ~${est.outputTokens.toLocaleString()} 토큰`;

  const maxCost = Number(state.settings?.maxCostPerRunUsd) || 0.5;
  if (est.usd > maxCost) {
    $('cost-cap-desc').textContent = `예상 비용(${formatUsd(est.usd)})이 설정된 1회 상한(${formatUsd(
      maxCost
    )})을 초과합니다. 페이지 범위를 줄이거나 [설정]에서 상한을 조정하세요.`;
    $('cost-cap-warning').classList.remove('hidden');
  } else {
    $('cost-cap-warning').classList.add('hidden');
  }

  $('btn-start-convert').disabled = state.isConverting;

  // Check IndexedDB cache
  const rangeKey = normalizeRangeKey(pages);
  const cacheKey = makeCacheKey(sha256, rangeKey);
  const cached = await getCachedDoc(cacheKey);
  state.cachedMatch = cached;
  if (cached) {
    $('cache-hit-desc').textContent = `범위: ${cached.pageRange} · 모델: ${cached.model} · 저장일: ${new Date(
      cached.createdAt
    ).toLocaleString('ko-KR')}`;
    $('cache-hit-banner').classList.remove('hidden');
  } else {
    $('cache-hit-banner').classList.add('hidden');
  }

  return { pages, rangeKey, cacheKey, est };
}

// --- Download & Open Standalone HTML ---
function sanitizeDownloadBaseName(fileName) {
  return String(fileName || 'paper')
    .replace(/\.pdf$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim() || 'paper';
}

function windowsPathToFileUrl(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const encoded = encodeURI(normalized)
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return `file:///${encoded}`;
  }
  return `file://${encoded}`;
}

function waitForDownloadComplete(downloadId) {
  return new Promise((resolve) => {
    function listener(delta) {
      if (delta.id !== downloadId) return;
      if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        chrome.downloads.onChanged.removeListener(listener);
        resolve(delta.state.current);
      }
    }
    chrome.downloads.onChanged.addListener(listener);
  });
}

async function saveAndOpenHtml(html, pdfFileName, shouldAutoOpen = true) {
  const safeBase = sanitizeDownloadBaseName(pdfFileName);
  const targetRelativePath = `Paper2HTML/${safeBase}.html`;

  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: targetRelativePath,
      conflictAction: 'uniquify',
      saveAs: false
    });
    await waitForDownloadComplete(downloadId);
  } finally {
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  }

  state.lastOutput = { html, fileName: pdfFileName, downloadId };

  if (shouldAutoOpen) {
    await openDownloadedHtml(downloadId);
  }
  return downloadId;
}

async function openInWebViewer(payload) {
  const sessionId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `s_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  await saveViewerSession({
    id: sessionId,
    title: payload.title || payload.fileName || 'Paper2HTML Viewer',
    lang: payload.lang || 'en',
    metaLine: payload.metaLine || '',
    bodyHtml: payload.bodyHtml || '',
    tocHtml: payload.tocHtml || '',
    html: payload.html || '',
    fileName: payload.fileName || 'paper.pdf',
    createdAt: Date.now()
  });

  const viewerUrl = (
    state.settings?.viewerUrl || 'https://melodicpia.github.io/pdf2html/viewer.html'
  ).trim();
  const sep = viewerUrl.includes('?') ? '&' : '?';
  const targetUrl = `${viewerUrl}${sep}session=${encodeURIComponent(sessionId)}`;
  await chrome.tabs.create({ url: targetUrl });
}

async function openDownloadedHtml(downloadId) {
  if (!downloadId) return;
  try {
    const items = await chrome.downloads.search({ id: downloadId });
    const item = items?.[0];
    if (item?.filename && state.fileAccessAllowed) {
      const fileUrl = windowsPathToFileUrl(item.filename);
      await chrome.tabs.create({ url: fileUrl });
      return;
    }
  } catch (err) {
    console.warn('tabs.create(fileUrl) failed, falling back to downloads.open:', err);
  }

  try {
    await chrome.downloads.open(downloadId);
  } catch (err) {
    showToast(`파일 열기 실패: 다운로드 폴더의 Paper2HTML 폴더에서 직접 열어주세요. (${err.message})`, 4500);
  }
}

// --- Conversion Pipeline ---
async function runConversion() {
  if (state.isConverting || !state.currentPdf) return;

  const settings = await getSettings();
  state.settings = settings;
  if (!settings.apiKey?.trim()) {
    $('api-key-warning').hidden = false;
    showToast('설정 탭에서 Gemini API 키를 먼저 입력해 주세요.');
    return;
  }
  $('api-key-warning').hidden = true;

  const info = await updateRangeAndCostUi();
  if (!info) return;

  const { pages, rangeKey, cacheKey, est } = info;
  const maxCost = Number(settings.maxCostPerRunUsd) || 0.5;
  if (est.usd > maxCost) {
    showToast(`예상 비용이 1회 상한(${formatUsd(maxCost)})을 초과하여 차단되었습니다.`, 4000);
    return;
  }

  const modelId = getEffectiveModelId();
  const chunkSize = Math.max(1, Math.min(3, Number(settings.pagesPerChunk) || 2));
  const concurrency = Math.max(1, Math.min(3, Number(settings.concurrency) || 2));

  state.isConverting = true;
  state.abortController = new AbortController();
  const { signal } = state.abortController;

  $('btn-start-convert').classList.add('hidden');
  $('btn-cancel-convert').classList.remove('hidden');
  $('progress-card').classList.remove('hidden');
  $('result-box').classList.add('hidden');
  $('convert-error-box').classList.add('hidden');
  $('progress-bar').style.width = '0%';
  $('progress-pct').textContent = '0%';
  $('progress-status').textContent = '페이지 렌더링 준비 중...';
  $('live-tokens').textContent = '0';
  $('live-cost').textContent = '$0.000';

  const totalPages = pages.length;
  const chunks = [];
  for (let i = 0; i < pages.length; i += chunkSize) {
    chunks.push(pages.slice(i, i + chunkSize));
  }

  let completedPages = 0;
  let totalPromptTokens = 0;
  let totalCandidatesTokens = 0;
  let totalThoughtsTokens = 0;
  let totalCostUsd = 0;
  let detectedLang = 'en';
  const pageResultMap = new Map();
  const failedPages = [];

  function releaseCanvasMap(canvasMap) {
    for (const c of canvasMap.values()) {
      c.width = 0;
      c.height = 0;
    }
    canvasMap.clear();
  }

  function updateProgressUi() {
    const pct = Math.round((completedPages / totalPages) * 100);
    $('progress-bar').style.width = `${pct}%`;
    $('progress-pct').textContent = `${pct}%`;
    $('progress-status').textContent = `${completedPages} / ${totalPages} 페이지 변환 완료`;
    $('live-tokens').textContent = (
      totalPromptTokens +
      totalCandidatesTokens +
      totalThoughtsTokens
    ).toLocaleString();
    $('live-cost').textContent = `${formatUsd(totalCostUsd)} (${formatKrw(totalCostUsd)})`;
  }

  try {
    let nextChunkIdx = 0;

    async function worker() {
      while (nextChunkIdx < chunks.length) {
        if (signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        const chunkIdx = nextChunkIdx++;
        const chunkPages = chunks[chunkIdx];

        // 1. Render PDF pages in this chunk to canvases
        const rendered = [];
        const canvasMap = new Map();
        for (const pNum of chunkPages) {
          if (signal.aborted) {
            releaseCanvasMap(canvasMap);
            throw new DOMException('Aborted', 'AbortError');
          }
          const r = await renderPageToCanvas(state.currentPdf.pdfDoc, pNum, 1.8);
          rendered.push({ pageNumber: pNum, jpegBase64: r.jpegBase64 });
          canvasMap.set(pNum, r.canvas);
        }

        $('progress-status').textContent = `Gemini 변환 중 (${completedPages}/${totalPages} 페이지 완료)...`;

        // 2. Call Gemini API with chunk-level fault tolerance
        try {
          const res = await convertPageChunk({
            apiKey: settings.apiKey.trim(),
            modelId,
            pages: rendered,
            signal
          });

          if (res.lang) {
            detectedLang = res.lang;
          }

          // 3. Crop figures immediately and release page canvases to keep memory low
          for (const pageObj of res.pages) {
            const pNum = Number(pageObj.pageNumber);
            const canvas = canvasMap.get(pNum);
            const blocks = Array.isArray(pageObj.blocks) ? pageObj.blocks : [];
            for (const block of blocks) {
              if (block?.type === 'figure' && block.bbox && canvas) {
                const cropped = cropFigureFromCanvas(canvas, block.bbox);
                if (cropped) {
                  block.imageDataUrl = cropped;
                }
              }
            }
            pageResultMap.set(pNum, { pageNumber: pNum, blocks });
          }

          // 4. Update token & cost stats
          const chunkCost = calculateActualCost(res.usageMetadata, modelId);
          totalPromptTokens += Number(res.usageMetadata?.promptTokenCount) || 0;
          totalCandidatesTokens += Number(res.usageMetadata?.candidatesTokenCount) || 0;
          totalThoughtsTokens += Number(res.usageMetadata?.thoughtsTokenCount) || 0;
          totalCostUsd += chunkCost;
          completedPages += chunkPages.length;
          updateProgressUi();
        } catch (chunkErr) {
          if (chunkErr?.name === 'AbortError') {
            throw chunkErr;
          }
          if (/Gemini API 오류 \((400|401|403|404)\)/.test(chunkErr?.message || '')) {
            state.abortController?.abort();
            throw chunkErr;
          }

          console.warn(`Chunk [${chunkPages.join(', ')}] failed, continuing:`, chunkErr);
          const errMsg = chunkErr?.message || '알 수 없는 오류';
          for (const pNum of chunkPages) {
            failedPages.push(pNum);
            pageResultMap.set(pNum, {
              pageNumber: pNum,
              blocks: [
                {
                  type: 'blockquote',
                  text: `[변환 실패 — ${pNum}페이지를 건너뛰었습니다: ${errMsg}]`
                }
              ]
            });
          }
          completedPages += chunkPages.length;
          updateProgressUi();
        } finally {
          releaseCanvasMap(canvasMap);
        }
      }
    }

    const workers = Array.from({ length: Math.min(concurrency, chunks.length) }, () => worker());
    await Promise.all(workers);

    // Record cumulative usage
    await recordUsage(
      modelId,
      {
        promptTokenCount: totalPromptTokens,
        candidatesTokenCount: totalCandidatesTokens + totalThoughtsTokens
      },
      totalCostUsd,
      true
    );

    // Assemble ordered pagesData
    const orderedPages = pages.map(
      (pNum) => pageResultMap.get(pNum) || { pageNumber: pNum, blocks: [] }
    );

    $('progress-status').textContent = 'HTML 문서 생성 중...';
    const built = buildStandaloneHtml({
      fileName: state.currentPdf.fileName,
      pagesData: orderedPages,
      lang: detectedLang,
      meta: {
        pageRange: rangeKey,
        model: modelId
      }
    });
    const { html, title, lang: builtLang, metaLine, bodyHtml, tocHtml } = built;

    // Save to IndexedDB cache only when every requested page succeeded
    if (failedPages.length === 0) {
      await saveCachedDoc({
        key: cacheKey,
        sha256: state.currentPdf.sha256,
        fileName: state.currentPdf.fileName,
        pageRange: rangeKey,
        title,
        lang: builtLang,
        metaLine,
        bodyHtml,
        tocHtml,
        html,
        createdAt: Date.now(),
        model: modelId,
        costUsd: totalCostUsd,
        pageCount: pages.length
      });
    }

    const viewerMode = settings.viewerMode || 'web';
    const shouldAutoOpen = settings.autoOpenHtml !== false;

    // Always save standalone .html locally; open in HTTPS web viewer or local file per viewerMode
    const downloadId = await saveAndOpenHtml(
      html,
      state.currentPdf.fileName,
      shouldAutoOpen && viewerMode === 'local'
    );
    state.lastOutput = {
      html,
      title,
      lang: builtLang,
      metaLine,
      bodyHtml,
      tocHtml,
      fileName: state.currentPdf.fileName,
      downloadId
    };

    if (shouldAutoOpen && viewerMode !== 'local') {
      await openInWebViewer(state.lastOutput);
    }

    $('progress-status').textContent = failedPages.length ? '일부 페이지 제외 완료' : '완료';
    const failedNote = failedPages.length
      ? ` · 실패한 페이지(${failedPages.sort((a, b) => a - b).join(', ')}p)는 안내 문구로 대체됨`
      : '';
    $('result-desc').textContent = `저장 위치: 다운로드/Paper2HTML/ · 실제 비용: ${formatUsd(
      totalCostUsd
    )} (${formatKrw(totalCostUsd)})${failedNote}`;
    $('result-box').classList.remove('hidden');

    await updateRangeAndCostUi();
  } catch (err) {
    state.abortController?.abort();
    if (err?.name === 'AbortError') {
      $('progress-status').textContent = '사용자에 의해 중단됨';
      showToast('변환이 중단되었습니다.');
    } else {
      console.error(err);
      $('convert-error-text').textContent = err.message || String(err);
      $('convert-error-box').classList.remove('hidden');
      $('progress-status').textContent = '오류로 중단됨';
    }
  } finally {
    state.isConverting = false;
    state.abortController = null;
    $('btn-start-convert').classList.remove('hidden');
    $('btn-cancel-convert').classList.add('hidden');
    $('btn-start-convert').disabled = false;
  }
}

// --- History Tab ---
async function renderHistoryList() {
  const listEl = $('history-list');
  const items = await listCachedDocs();
  if (!items.length) {
    listEl.innerHTML = '<div class="muted-note">저장된 변환 기록이 없습니다.</div>';
    return;
  }

  listEl.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'history-item';

    const titleEl = document.createElement('div');
    titleEl.className = 'history-title';
    titleEl.textContent = item.title || item.fileName;

    const metaEl = document.createElement('div');
    metaEl.className = 'history-meta';
    metaEl.textContent = `${item.fileName} · ${item.pageRange} (${item.pageCount}p) · ${
      item.model
    } · ${formatUsd(item.costUsd)} · ${new Date(item.createdAt).toLocaleDateString('ko-KR')}`;

    const btnRow = document.createElement('div');
    btnRow.className = 'btn-row';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-sm btn-primary';
    openBtn.textContent = (state.settings?.viewerMode || 'web') === 'local' ? 'HTML 저장 및 열기' : '웹 뷰어로 열기';
    openBtn.addEventListener('click', async () => {
      if ((state.settings?.viewerMode || 'web') === 'local') {
        await saveAndOpenHtml(item.html, item.fileName, true);
      } else {
        await openInWebViewer(item);
      }
    });

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn btn-sm btn-secondary';
    saveBtn.textContent = '저장';
    saveBtn.addEventListener('click', async () => {
      await saveAndOpenHtml(item.html, item.fileName, false);
      showToast('HTML을 저장했습니다.');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-sm btn-ghost';
    delBtn.textContent = '삭제';
    delBtn.addEventListener('click', async () => {
      await deleteCachedDoc(item.key);
      await renderHistoryList();
      await updateRangeAndCostUi();
    });

    btnRow.appendChild(openBtn);
    btnRow.appendChild(saveBtn);
    btnRow.appendChild(delBtn);
    row.appendChild(titleEl);
    row.appendChild(metaEl);
    row.appendChild(btnRow);
    listEl.appendChild(row);
  }
}

// --- Settings & Usage ---
async function loadSettingsToUi() {
  const s = await getSettings();
  state.settings = s;
  populateModelSelects();

  $('setting-api-key').value = s.apiKey || '';
  $('setting-default-model').value = s.model || 'gemini-3.5-flash-lite';
  $('setting-custom-model').value = s.customModel || '';
  $('setting-max-cost').value = s.maxCostPerRunUsd ?? 0.5;
  $('setting-chunk-size').value = String(s.pagesPerChunk ?? 2);
  $('setting-concurrency').value = String(s.concurrency ?? 2);
  $('setting-auto-open').checked = s.autoOpenHtml !== false;
  $('setting-viewer-mode').value = s.viewerMode || 'web';
  $('setting-viewer-url').value =
    s.viewerUrl || 'https://melodicpia.github.io/pdf2html/viewer.html';

  $('api-key-warning').hidden = Boolean(s.apiKey?.trim());
}

async function refreshUsageUi() {
  const summary = await getUsageSummary();
  $('usage-month-label').textContent = `${summary.monthKey} 사용량`;
  $('usage-month-cost').textContent = `${formatUsd(summary.monthly.estimatedUsd)} (${formatKrw(
    summary.monthly.estimatedUsd
  )})`;
  const mTokens = summary.monthly.promptTokens + summary.monthly.candidatesTokens;
  $('usage-month-detail').textContent = `${summary.monthly.runs}회 · ${mTokens.toLocaleString()} 토큰`;

  $('usage-total-cost').textContent = `${formatUsd(summary.total.estimatedUsd)} (${formatKrw(
    summary.total.estimatedUsd
  )})`;
  const tTokens = summary.total.promptTokens + summary.total.candidatesTokens;
  $('usage-total-detail').textContent = `${summary.total.runs}회 · ${tTokens.toLocaleString()} 토큰`;
}

// --- Event Wiring ---
function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-goto-settings').addEventListener('click', () => switchTab('settings'));

  $('btn-open-ext-settings').addEventListener('click', () => {
    chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });

  $('btn-load-tab-pdf').addEventListener('click', loadFromActiveTab);

  const dropzone = $('dropzone');
  const fileInput = $('file-input');
  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('dragover');
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) loadFromFile(file);
  });
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadFromFile(file);
    fileInput.value = '';
  });

  $('page-range-input').addEventListener('input', () => {
    updateRangeAndCostUi();
  });
  $('model-select').addEventListener('change', () => {
    updateRangeAndCostUi();
  });

  $('preset-all').addEventListener('click', () => {
    if (!state.currentPdf) return;
    $('page-range-input').value = `1-${state.currentPdf.numPages}`;
    updateRangeAndCostUi();
  });
  $('preset-3').addEventListener('click', () => {
    if (!state.currentPdf) return;
    $('page-range-input').value = `1-${Math.min(3, state.currentPdf.numPages)}`;
    updateRangeAndCostUi();
  });
  $('preset-10').addEventListener('click', () => {
    if (!state.currentPdf) return;
    $('page-range-input').value = `1-${Math.min(10, state.currentPdf.numPages)}`;
    updateRangeAndCostUi();
  });

  $('btn-open-cached').addEventListener('click', async () => {
    if (!state.cachedMatch) return;
    if ((state.settings?.viewerMode || 'web') === 'local') {
      await saveAndOpenHtml(state.cachedMatch.html, state.cachedMatch.fileName, true);
    } else {
      await openInWebViewer(state.cachedMatch);
    }
    showToast('캐시된 HTML을 열었습니다.');
  });

  $('btn-force-reconvert').addEventListener('click', runConversion);
  $('btn-start-convert').addEventListener('click', runConversion);
  $('btn-cancel-convert').addEventListener('click', () => {
    state.abortController?.abort();
  });

  $('btn-reopen-html').addEventListener('click', async () => {
    if (!state.lastOutput) return;
    if ((state.settings?.viewerMode || 'web') === 'local') {
      if (state.lastOutput.downloadId) {
        await openDownloadedHtml(state.lastOutput.downloadId);
      }
    } else {
      await openInWebViewer(state.lastOutput);
    }
  });
  $('btn-redownload-html').addEventListener('click', async () => {
    if (state.lastOutput?.html) {
      await saveAndOpenHtml(state.lastOutput.html, state.lastOutput.fileName, false);
      showToast('HTML을 다시 저장했습니다.');
    }
  });

  $('btn-clear-cache').addEventListener('click', async () => {
    await clearCache();
    await renderHistoryList();
    await updateRangeAndCostUi();
    showToast('로컬 캐시를 모두 비웠습니다.');
  });

  $('btn-toggle-key').addEventListener('click', () => {
    const input = $('setting-api-key');
    const isPass = input.type === 'password';
    input.type = isPass ? 'text' : 'password';
    $('btn-toggle-key').textContent = isPass ? '숨기기' : '보기';
  });

  $('btn-test-key').addEventListener('click', async () => {
    const key = $('setting-api-key').value.trim();
    const modelId =
      $('setting-custom-model').value.trim() || $('setting-default-model').value || 'gemini-3.5-flash-lite';
    const box = $('key-test-result');
    box.className = 'key-test-result';
    box.textContent = '연결 확인 중...';
    box.classList.remove('hidden');

    try {
      const info = await testApiKey({ apiKey: key, modelId });
      box.className = 'key-test-result ok';
      box.textContent = `연결 성공! (${info.name})`;
    } catch (err) {
      box.className = 'key-test-result err';
      box.textContent = err.message;
    }
  });

  $('btn-save-settings').addEventListener('click', async () => {
    const next = await saveSettings({
      apiKey: $('setting-api-key').value.trim(),
      model: $('setting-default-model').value,
      customModel: $('setting-custom-model').value.trim(),
      maxCostPerRunUsd: Math.max(0.01, Number($('setting-max-cost').value) || 0.5),
      pagesPerChunk: Number($('setting-chunk-size').value) || 2,
      concurrency: Number($('setting-concurrency').value) || 2,
      autoOpenHtml: $('setting-auto-open').checked,
      viewerMode: $('setting-viewer-mode').value || 'web',
      viewerUrl:
        $('setting-viewer-url').value.trim() ||
        'https://melodicpia.github.io/pdf2html/viewer.html'
    });
    state.settings = next;
    populateModelSelects();
    $('api-key-warning').hidden = Boolean(next.apiKey);
    await updateRangeAndCostUi();
    showToast('설정이 저장되었습니다.');
  });

  $('btn-reset-usage').addEventListener('click', async () => {
    await resetUsage();
    await refreshUsageUi();
    showToast('사용량 기록이 초기화되었습니다.');
  });

  chrome.tabs.onActivated.addListener(() => {
    checkFileAccessAndTab();
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (tab.active && (changeInfo.url || changeInfo.status === 'complete')) {
      checkFileAccessAndTab();
    }
  });
}

// --- Init ---
async function init() {
  bindEvents();
  await loadSettingsToUi();
  await checkFileAccessAndTab();
  await refreshUsageUi();
}

init();
