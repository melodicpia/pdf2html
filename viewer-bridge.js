// Content script injected into the HTTPS GitHub Pages viewer shell (viewer.html)
// Loads the converted paper directly from local extension IndexedDB without any server upload.

(async function () {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('session');
  if (!sessionId) {
    return;
  }

  const articleEl = document.getElementById('viewer-article');
  const metaEl = document.getElementById('viewer-meta');
  const tocListEl = document.getElementById('toc-list');
  const btnTocEl = document.getElementById('btn-toc');

  function showError(message) {
    if (!articleEl) return;
    articleEl.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'viewer-placeholder notranslate';
    box.setAttribute('translate', 'no');
    const h2 = document.createElement('h2');
    h2.textContent = '문서를 불러올 수 없습니다';
    const p = document.createElement('p');
    p.textContent = message;
    box.appendChild(h2);
    box.appendChild(p);
    articleEl.appendChild(box);
  }

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_VIEWER_PAYLOAD',
      sessionId
    });

    if (!response?.ok || !response?.payload) {
      showError(response?.error || '변환된 문서 데이터를 찾지 못했습니다.');
      return;
    }

    const payload = response.payload;
    let bodyHtml = payload.bodyHtml || '';
    let tocHtml = payload.tocHtml || '';
    let lang = payload.lang || '';
    let title = payload.title || '';
    let metaLine = payload.metaLine || '';

    // Backward compatibility for older IndexedDB cached items that only stored full `html`
    if (!bodyHtml && payload.html) {
      const parser = new DOMParser();
      const parsed = parser.parseFromString(payload.html, 'text/html');
      bodyHtml = parsed.querySelector('article.paper-content')?.innerHTML || '';
      tocHtml = parsed.querySelector('#toc-sidebar ul')?.innerHTML || '';
      lang = lang || parsed.documentElement.getAttribute('lang') || 'en';
      title = title || parsed.title || '';
      metaLine = metaLine || parsed.querySelector('.meta-info')?.innerHTML || '';
    }

    if (!bodyHtml) {
      showError('렌더링할 본문 HTML이 비어 있습니다.');
      return;
    }

    document.documentElement.lang = lang || 'en';
    document.title = title || payload.fileName || 'Paper2HTML Viewer';

    if (metaEl) {
      if (metaLine) {
        metaEl.innerHTML = metaLine;
      } else {
        metaEl.textContent = payload.fileName || '';
      }
    }

    if (articleEl) {
      articleEl.innerHTML = bodyHtml;
    }

    if (tocListEl && btnTocEl) {
      if (tocHtml && tocHtml.trim()) {
        tocListEl.innerHTML = tocHtml;
        btnTocEl.hidden = false;
      } else {
        tocListEl.innerHTML = '';
        btnTocEl.hidden = true;
      }
    }
  } catch (err) {
    showError(`익스텐션 통신 오류: ${err?.message || String(err)}`);
  }
})();
