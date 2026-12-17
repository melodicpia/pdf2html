// Chrome storage (settings & usage) and IndexedDB cache for Paper2HTML

const SETTINGS_KEY = 'paper2html_settings';
const USAGE_KEY = 'paper2html_usage';

const DB_NAME = 'Paper2HTMLCache';
const DB_VERSION = 2;
const STORE_NAME = 'documents';
const VIEWER_STORE = 'viewer_sessions';

export const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  customModel: '',
  maxCostPerRunUsd: 0.50,
  concurrency: 2,
  pagesPerChunk: 2,
  autoOpenHtml: true,
  viewerMode: 'web',
  viewerUrl: 'https://melodicpia.github.io/pdf2html/viewer.html'
};

function getCurrentMonthKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function emptyBucket() {
  return {
    promptTokens: 0,
    candidatesTokens: 0,
    estimatedUsd: 0,
    runs: 0
  };
}

export async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = data[SETTINGS_KEY] || {};
  const merged = { ...DEFAULT_SETTINGS, ...stored };

  if (!merged.model || /^gemini-2\.5-/i.test(merged.model)) {
    merged.model = DEFAULT_SETTINGS.model;
    if (stored.model && /^gemini-2\.5-/i.test(stored.model)) {
      await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
    }
  }

  return merged;
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function getUsageSummary() {
  const data = await chrome.storage.local.get(USAGE_KEY);
  const raw = data[USAGE_KEY] || { total: emptyBucket(), monthly: {} };
  const monthKey = getCurrentMonthKey();
  return {
    monthKey,
    monthly: { ...emptyBucket(), ...(raw.monthly?.[monthKey] || {}) },
    total: { ...emptyBucket(), ...(raw.total || {}) }
  };
}

export async function recordUsage(modelId, usageMetadata, costUsd, countRun = true) {
  const data = await chrome.storage.local.get(USAGE_KEY);
  const raw = data[USAGE_KEY] || { total: emptyBucket(), monthly: {} };
  const monthKey = getCurrentMonthKey();

  const promptTokens = Number(usageMetadata?.promptTokenCount) || 0;
  const candidatesTokens = Number(usageMetadata?.candidatesTokenCount) || 0;
  const cost = Number(costUsd) || 0;
  const runInc = countRun ? 1 : 0;

  const total = { ...emptyBucket(), ...(raw.total || {}) };
  total.promptTokens += promptTokens;
  total.candidatesTokens += candidatesTokens;
  total.estimatedUsd += cost;
  total.runs += runInc;

  const monthlyMap = { ...(raw.monthly || {}) };
  const monthBucket = { ...emptyBucket(), ...(monthlyMap[monthKey] || {}) };
  monthBucket.promptTokens += promptTokens;
  monthBucket.candidatesTokens += candidatesTokens;
  monthBucket.estimatedUsd += cost;
  monthBucket.runs += runInc;
  monthlyMap[monthKey] = monthBucket;

  await chrome.storage.local.set({
    [USAGE_KEY]: { total, monthly: monthlyMap, lastModel: modelId }
  });
}

export async function resetUsage() {
  await chrome.storage.local.set({
    [USAGE_KEY]: { total: emptyBucket(), monthly: {} }
  });
}

// --- IndexedDB cache helpers ---

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
        store.createIndex('sha256', 'sha256', { unique: false });
      }
      if (!db.objectStoreNames.contains(VIEWER_STORE)) {
        const viewerStore = db.createObjectStore(VIEWER_STORE, { keyPath: 'id' });
        viewerStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function makeCacheKey(sha256, pageRangeKey) {
  return `${sha256}_${pageRangeKey}`;
}

export async function getCachedDoc(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCachedDoc(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });
}

export async function listCachedDocs() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = () => {
      const items = req.result || [];
      items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      resolve(items);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteCachedDoc(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function clearCache() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// --- Viewer session helpers (for HTTPS web viewer shell) ---

export async function saveViewerSession(record) {
  const db = await openDb();
  const saved = await new Promise((resolve, reject) => {
    const tx = db.transaction(VIEWER_STORE, 'readwrite');
    const store = tx.objectStore(VIEWER_STORE);
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = () => reject(req.error);
  });

  // Prune entries beyond the latest 15
  try {
    const all = await new Promise((resolve, reject) => {
      const tx = db.transaction(VIEWER_STORE, 'readonly');
      const store = tx.objectStore(VIEWER_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    if (all.length > 15) {
      all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      const stale = all.slice(15);
      await new Promise((resolve, reject) => {
        const tx = db.transaction(VIEWER_STORE, 'readwrite');
        const store = tx.objectStore(VIEWER_STORE);
        for (const item of stale) {
          store.delete(item.id);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
  } catch (err) {
    console.warn('[Paper2HTML] Failed to prune old viewer sessions:', err);
  }

  return saved;
}

export async function getViewerSession(id) {
  if (!id) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(VIEWER_STORE, 'readonly');
    const store = tx.objectStore(VIEWER_STORE);
    const req = store.get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}
