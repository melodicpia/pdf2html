// Background Service Worker for Paper2HTML
import { getViewerSession } from './lib/storage.js';

async function configureSidePanel() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } catch (err) {
      console.warn('[Paper2HTML] Failed to set sidePanel behavior:', err);
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'GET_VIEWER_PAYLOAD') {
    getViewerSession(msg.sessionId)
      .then((payload) => {
        if (!payload) {
          sendResponse({
            ok: false,
            error: '변환 세션을 찾을 수 없습니다. (만료되었거나 삭제됨) 사이드 패널에서 다시 열어 주세요.'
          });
          return;
        }
        sendResponse({ ok: true, payload });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || String(err) });
      });
    return true;
  }
  return false;
});

configureSidePanel();
