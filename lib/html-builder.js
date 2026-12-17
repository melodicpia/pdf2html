// Standalone, Immersive-Translate-optimized HTML builder with KaTeX pre-rendering

const KATEX_CSS_URL = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css';

const ALLOWED_TABLE_TAGS = new Set([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'sup',
  'sub',
  'strong',
  'b',
  'em',
  'i',
  'br',
  'span'
]);

const ALLOWED_TABLE_ATTRS = new Set(['colspan', 'rowspan', 'scope']);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderKatexHtml(latex, displayMode) {
  const cleaned = String(latex ?? '').trim();
  if (!cleaned) return '';
  if (typeof window !== 'undefined' && window.katex && typeof window.katex.renderToString === 'function') {
    try {
      return window.katex.renderToString(cleaned, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        output: 'htmlAndMathml'
      });
    } catch {
      // Fall back to escaped text below
    }
  }
  return `<code>${escapeHtml(cleaned)}</code>`;
}

/**
 * Heuristic guard so prose currency spans like "$100 million and $200" are not parsed as LaTeX math.
 */
function looksLikeCurrencyProse(inner) {
  const hasMathSyntax = /[\\_^=+<>{}]/.test(inner);
  if (hasMathSyntax) return false;
  return /^\d[\d,.]*(\s+[A-Za-z]{2,}){2,}/.test(inner.trim());
}

/**
 * Escape prose and pre-render inline $...$ and \(...\) math with translate="no".
 */
function renderInlineText(text) {
  const src = String(text ?? '');
  if (!src) return '';

  // Match \( ... \) or single-line $ ... $ (without leading/trailing space inside $)
  const tokenRegex = /\\\((.+?)\\\)|(?<!\\)\$(?!\s)((?:[^$\n]|\\\$)+?)(?<!\s)\$(?!\d)/g;

  let out = '';
  let lastIndex = 0;
  let match;

  while ((match = tokenRegex.exec(src)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(src.slice(lastIndex, match.index));
    }

    const parenLatex = match[1];
    const dollarLatex = match[2];

    if (parenLatex !== undefined) {
      out += `<span class="math-inline notranslate" translate="no">${renderKatexHtml(parenLatex, false)}</span>`;
    } else if (dollarLatex !== undefined) {
      if (looksLikeCurrencyProse(dollarLatex)) {
        out += escapeHtml(match[0]);
      } else {
        out += `<span class="math-inline notranslate" translate="no">${renderKatexHtml(dollarLatex, false)}</span>`;
      }
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < src.length) {
    out += escapeHtml(src.slice(lastIndex));
  }

  return out;
}

/**
 * Sanitize table HTML with DOMParser whitelist and pre-render inline math inside text nodes.
 */
function sanitizeTableHtml(rawHtml) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(rawHtml || ''), 'text/html');
  const tableEl = doc.body.querySelector('table');
  if (!tableEl) {
    return `<p>${renderInlineText(rawHtml || '')}</p>`;
  }

  function cleanNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const span = doc.createElement('span');
      span.innerHTML = renderInlineText(node.nodeValue || '');
      const frag = doc.createDocumentFragment();
      while (span.firstChild) {
        frag.appendChild(span.firstChild);
      }
      return frag;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return doc.createDocumentFragment();
    }

    const tag = node.tagName.toLowerCase();
    if (!ALLOWED_TABLE_TAGS.has(tag)) {
      const frag = doc.createDocumentFragment();
      for (const child of Array.from(node.childNodes)) {
        frag.appendChild(cleanNode(child));
      }
      return frag;
    }

    const el = doc.createElement(tag);
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (ALLOWED_TABLE_ATTRS.has(name)) {
        el.setAttribute(name, attr.value);
      }
    }
    for (const child of Array.from(node.childNodes)) {
      el.appendChild(cleanNode(child));
    }
    return el;
  }

  const sanitizedTable = cleanNode(tableEl);
  const wrapper = doc.createElement('div');
  wrapper.appendChild(sanitizedTable);
  return wrapper.innerHTML;
}

/**
 * Merge paragraphs split across consecutive pages when the first ends mid-sentence
 * and the next starts with a lowercase letter.
 */
function mergeCrossPageParagraphs(pagesData) {
  const cloned = pagesData.map((p) => ({
    pageNumber: p.pageNumber,
    blocks: Array.isArray(p.blocks) ? p.blocks.map((b) => ({ ...b })) : []
  }));

  const terminalPunctuation = /[.?!:"'”’)\]]\s*$/;

  for (let i = 0; i < cloned.length - 1; i++) {
    const currBlocks = cloned[i].blocks;
    const nextBlocks = cloned[i + 1].blocks;
    if (!currBlocks.length || !nextBlocks.length) continue;

    // Find last non-footnote block on current page
    let lastIdx = currBlocks.length - 1;
    while (lastIdx >= 0 && currBlocks[lastIdx].type === 'footnote') {
      lastIdx--;
    }
    if (lastIdx < 0) continue;

    const lastBlock = currBlocks[lastIdx];
    const firstNextBlock = nextBlocks[0];

    if (
      lastBlock.type === 'paragraph' &&
      firstNextBlock.type === 'paragraph' &&
      typeof lastBlock.text === 'string' &&
      typeof firstNextBlock.text === 'string'
    ) {
      const prevText = lastBlock.text.trim();
      const nextText = firstNextBlock.text.trim();
      if (prevText && nextText && !terminalPunctuation.test(prevText) && /^[a-z]/.test(nextText)) {
        if (prevText.endsWith('-')) {
          lastBlock.text = prevText.slice(0, -1) + nextText;
        } else {
          lastBlock.text = `${prevText} ${nextText}`;
        }
        nextBlocks.shift();
      }
    }
  }

  return cloned;
}

function slugify(text, idx) {
  const base = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9가-힣\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48);
  return `sec-${idx}-${base || 'section'}`;
}

/**
 * Build a complete standalone HTML5 document ready for Immersive Translate.
 */
export function buildStandaloneHtml({ fileName, pagesData, lang = 'en', meta = {} }) {
  const mergedPages = mergeCrossPageParagraphs(pagesData || []);
  let docTitle = '';
  let authorsText = '';
  const tocItems = [];
  const bodyParts = [];

  // Extract title & authors if present at top
  for (const page of mergedPages) {
    for (const block of page.blocks) {
      if (!docTitle && block.type === 'title' && block.text) {
        docTitle = block.text.trim();
      }
      if (!authorsText && block.type === 'authors' && block.text) {
        authorsText = block.text.trim();
      }
    }
    if (docTitle) break;
  }

  const fallbackTitle = String(fileName || 'Converted Paper').replace(/\.pdf$/i, '');
  const finalTitle = docTitle || fallbackTitle;
  let headingCounter = 0;

  for (const page of mergedPages) {
    const pNum = page.pageNumber;
    bodyParts.push(
      `<div class="page-marker notranslate" translate="no" id="page-${pNum}"><span>p. ${pNum}</span></div>`
    );

    for (const block of page.blocks) {
      const type = block?.type;

      if (type === 'title') {
        bodyParts.push(`<h1 class="paper-title">${renderInlineText(block.text)}</h1>`);
      } else if (type === 'authors') {
        bodyParts.push(`<p class="paper-authors">${renderInlineText(block.text)}</p>`);
      } else if (type === 'abstract') {
        bodyParts.push(
          `<section class="abstract-box"><h2 class="abstract-label">Abstract</h2><p>${renderInlineText(
            block.text
          )}</p></section>`
        );
      } else if (type === 'heading') {
        const lvl = Math.min(4, Math.max(2, Number(block.level || 1) + 1));
        headingCounter++;
        const id = slugify(block.text, headingCounter);
        tocItems.push({ id, level: lvl, text: String(block.text || '').trim() });
        bodyParts.push(`<h${lvl} id="${escapeHtml(id)}">${renderInlineText(block.text)}</h${lvl}>`);
      } else if (type === 'paragraph') {
        if (String(block.text || '').trim()) {
          bodyParts.push(`<p>${renderInlineText(block.text)}</p>`);
        }
      } else if (type === 'math') {
        bodyParts.push(
          `<div class="math-block notranslate" translate="no">${renderKatexHtml(block.latex, true)}</div>`
        );
      } else if (type === 'list') {
        const tag = block.ordered ? 'ol' : 'ul';
        const items = Array.isArray(block.items) ? block.items : [];
        const liHtml = items.map((item) => `<li>${renderInlineText(item)}</li>`).join('');
        bodyParts.push(`<${tag}>${liHtml}</${tag}>`);
      } else if (type === 'blockquote') {
        bodyParts.push(`<blockquote><p>${renderInlineText(block.text)}</p></blockquote>`);
      } else if (type === 'table') {
        const cap = block.caption
          ? `<div class="table-caption">${renderInlineText(block.caption)}</div>`
          : '';
        const tableHtml = sanitizeTableHtml(block.html);
        bodyParts.push(`<div class="table-block">${cap}<div class="table-wrap">${tableHtml}</div></div>`);
      } else if (type === 'figure') {
        const cap = block.caption ? `<figcaption>${renderInlineText(block.caption)}</figcaption>` : '';
        if (block.imageDataUrl) {
          bodyParts.push(
            `<figure class="paper-figure"><img src="${block.imageDataUrl}" alt="${escapeHtml(
              block.caption || 'Figure'
            )}" loading="lazy">${cap}</figure>`
          );
        } else if (cap) {
          bodyParts.push(`<figure class="paper-figure paper-figure-missing">${cap}</figure>`);
        }
      } else if (type === 'footnote') {
        if (String(block.text || '').trim()) {
          bodyParts.push(`<aside class="footnote">${renderInlineText(block.text)}</aside>`);
        }
      }
    }
  }

  const tocListHtml = tocItems
    .map(
      (item) =>
        `<li class="toc-lvl-${item.level}"><a href="#${escapeHtml(item.id)}">${escapeHtml(
          item.text
        )}</a></li>`
    )
    .join('\n');

  const tocHtml = tocItems.length
    ? `<nav id="toc-sidebar" class="toc-sidebar notranslate" translate="no" aria-label="목차">
        <div class="toc-header">
          <strong>Contents</strong>
          <button type="button" id="toc-close" aria-label="Close">✕</button>
        </div>
        <ul>
          ${tocListHtml}
        </ul>
      </nav>`
    : '';

  const bodyHtml = bodyParts.join('\n      ');

  const createdDate = new Date().toLocaleString('ko-KR');
  const metaLine = [
    meta.pageRange ? `Pages: ${escapeHtml(meta.pageRange)}` : '',
    meta.model ? `Model: ${escapeHtml(meta.model)}` : '',
    `Converted: ${escapeHtml(createdDate)}`
  ]
    .filter(Boolean)
    .join(' · ');

  const html = `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(finalTitle)}</title>
  <link rel="stylesheet" href="${KATEX_CSS_URL}">
  <style>
    :root {
      --bg: #ffffff;
      --bg-subtle: #f8fafc;
      --text: #1e293b;
      --text-muted: #64748b;
      --border: #e2e8f0;
      --accent: #3b82f6;
      --toolbar-bg: rgba(255, 255, 255, 0.92);
      --font-body: "Georgia", "Noto Serif KR", "Batang", serif;
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Malgun Gothic", sans-serif;
      --font-size: 18px;
    }
    html.dark {
      --bg: #0f172a;
      --bg-subtle: #1e293b;
      --text: #e2e8f0;
      --text-muted: #94a3b8;
      --border: #334155;
      --accent: #60a5fa;
      --toolbar-bg: rgba(15, 23, 42, 0.92);
    }
    html.sans-mode {
      --font-body: var(--font-sans);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-body);
      font-size: var(--font-size);
      line-height: 1.75;
      transition: background 0.2s, color 0.2s;
    }
    .reader-toolbar {
      position: sticky;
      top: 0;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 18px;
      background: var(--toolbar-bg);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      font-family: var(--font-sans);
      font-size: 13px;
    }
    .toolbar-left {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }
    .brand-pill {
      font-weight: 700;
      color: var(--accent);
      white-space: nowrap;
    }
    .meta-info {
      color: var(--text-muted);
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .toolbar-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .toolbar-btn {
      border: 1px solid var(--border);
      background: var(--bg-subtle);
      color: var(--text);
      border-radius: 6px;
      padding: 4px 9px;
      font-size: 12px;
      cursor: pointer;
      font-family: var(--font-sans);
    }
    .toolbar-btn:hover {
      border-color: var(--accent);
    }
    .layout-wrap {
      display: flex;
      justify-content: center;
      padding: 28px 20px 80px;
    }
    .toc-sidebar {
      position: fixed;
      top: 48px;
      left: 0;
      bottom: 0;
      width: 280px;
      background: var(--bg-subtle);
      border-right: 1px solid var(--border);
      padding: 16px;
      overflow-y: auto;
      font-family: var(--font-sans);
      font-size: 13px;
      z-index: 40;
      transform: translateX(-100%);
      transition: transform 0.2s ease;
    }
    .toc-sidebar.open {
      transform: translateX(0);
    }
    .toc-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
    }
    .toc-header button {
      background: none;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      font-size: 15px;
    }
    .toc-sidebar ul {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .toc-sidebar li {
      margin: 6px 0;
    }
    .toc-sidebar li.toc-lvl-3 { padding-left: 14px; font-size: 12px; }
    .toc-sidebar li.toc-lvl-4 { padding-left: 26px; font-size: 12px; }
    .toc-sidebar a {
      color: var(--text);
      text-decoration: none;
    }
    .toc-sidebar a:hover {
      color: var(--accent);
      text-decoration: underline;
    }
    article.paper-content {
      width: 100%;
      max-width: 780px;
    }
    h1.paper-title {
      font-family: var(--font-sans);
      font-size: 1.85em;
      line-height: 1.3;
      margin: 0 0 12px;
      font-weight: 700;
    }
    p.paper-authors {
      font-family: var(--font-sans);
      font-size: 0.92em;
      color: var(--text-muted);
      margin: 0 0 24px;
    }
    .abstract-box {
      background: var(--bg-subtle);
      border-left: 4px solid var(--accent);
      padding: 16px 20px;
      border-radius: 0 8px 8px 0;
      margin: 20px 0 28px;
    }
    .abstract-label {
      font-family: var(--font-sans);
      font-size: 0.85em;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--accent);
      margin: 0 0 8px;
    }
    .abstract-box p { margin: 0; }
    h2, h3, h4 {
      font-family: var(--font-sans);
      line-height: 1.35;
      margin-top: 1.8em;
      margin-bottom: 0.6em;
      scroll-margin-top: 64px;
    }
    h2 { font-size: 1.35em; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
    h3 { font-size: 1.15em; }
    h4 { font-size: 1.02em; }
    p {
      margin: 0 0 1.05em;
      text-align: justify;
    }
    ul, ol {
      margin: 0 0 1.1em;
      padding-left: 1.6em;
    }
    li { margin-bottom: 0.35em; }
    blockquote {
      margin: 1.2em 0;
      padding: 8px 16px;
      border-left: 3px solid var(--border);
      color: var(--text-muted);
    }
    .math-block {
      margin: 1.3em 0;
      padding: 10px 14px;
      overflow-x: auto;
      text-align: center;
    }
    .math-inline {
      display: inline-block;
      vertical-align: baseline;
    }
    .table-block {
      margin: 1.8em 0;
    }
    .table-caption {
      font-family: var(--font-sans);
      font-size: 0.88em;
      font-weight: 600;
      margin-bottom: 8px;
      color: var(--text);
    }
    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-family: var(--font-sans);
      font-size: 0.82em;
      line-height: 1.45;
    }
    th, td {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }
    th:last-child, td:last-child { border-right: none; }
    thead th {
      background: var(--bg-subtle);
      font-weight: 600;
    }
    figure.paper-figure {
      margin: 1.8em 0;
      padding: 12px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      border-radius: 8px;
      text-align: center;
    }
    figure.paper-figure img {
      max-width: 100%;
      height: auto;
      border-radius: 4px;
      cursor: zoom-in;
      background: #ffffff;
    }
    figure.paper-figure figcaption {
      font-family: var(--font-sans);
      font-size: 0.86em;
      color: var(--text-muted);
      margin-top: 10px;
      text-align: left;
    }
    aside.footnote {
      font-family: var(--font-sans);
      font-size: 0.82em;
      line-height: 1.5;
      color: var(--text-muted);
      background: var(--bg-subtle);
      border-left: 2px solid var(--border);
      padding: 8px 12px;
      margin: 0.9em 0;
      border-radius: 0 6px 6px 0;
    }
    .page-marker {
      display: flex;
      align-items: center;
      margin: 2em 0 1em;
      font-family: var(--font-sans);
      font-size: 11px;
      color: var(--text-muted);
      user-select: none;
    }
    .page-marker::before,
    .page-marker::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--border);
    }
    .page-marker span {
      padding: 2px 10px;
      border: 1px solid var(--border);
      border-radius: 999px;
      background: var(--bg-subtle);
      margin: 0 10px;
    }
    .lightbox {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.82);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 100;
      padding: 24px;
      cursor: zoom-out;
    }
    .lightbox.open { display: flex; }
    .lightbox img {
      max-width: 96vw;
      max-height: 92vh;
      border-radius: 6px;
      background: #ffffff;
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
    }
    @media print {
      .reader-toolbar, .toc-sidebar, .lightbox { display: none !important; }
      .layout-wrap { padding: 0; }
      article.paper-content { max-width: 100%; }
    }
  </style>
</head>
<body>
  <header class="reader-toolbar notranslate" translate="no">
    <div class="toolbar-left">
      <span class="brand-pill">Paper2HTML</span>
      <span class="meta-info">${metaLine}</span>
    </div>
    <div class="toolbar-actions">
      ${tocItems.length ? '<button type="button" class="toolbar-btn" id="btn-toc">목차</button>' : ''}
      <button type="button" class="toolbar-btn" id="btn-font-dec">A-</button>
      <button type="button" class="toolbar-btn" id="btn-font-inc">A+</button>
      <button type="button" class="toolbar-btn" id="btn-font-family">Serif/Sans</button>
      <button type="button" class="toolbar-btn" id="btn-theme">다크/라이트</button>
    </div>
  </header>

  ${tocHtml}

  <main class="layout-wrap">
    <article class="paper-content">
      ${bodyHtml}
    </article>
  </main>

  <div id="lightbox" class="lightbox notranslate" translate="no">
    <img id="lightbox-img" src="" alt="Zoomed Figure">
  </div>

  <script>
    (function () {
      var root = document.documentElement;
      var fontSize = 18;
      var btnTheme = document.getElementById('btn-theme');
      var btnFontFamily = document.getElementById('btn-font-family');
      var btnInc = document.getElementById('btn-font-inc');
      var btnDec = document.getElementById('btn-font-dec');
      var btnToc = document.getElementById('btn-toc');
      var toc = document.getElementById('toc-sidebar');
      var tocClose = document.getElementById('toc-close');
      var lightbox = document.getElementById('lightbox');
      var lightboxImg = document.getElementById('lightbox-img');

      if (btnTheme) {
        btnTheme.addEventListener('click', function () {
          root.classList.toggle('dark');
        });
      }
      if (btnFontFamily) {
        btnFontFamily.addEventListener('click', function () {
          root.classList.toggle('sans-mode');
        });
      }
      if (btnInc) {
        btnInc.addEventListener('click', function () {
          fontSize = Math.min(26, fontSize + 1);
          root.style.setProperty('--font-size', fontSize + 'px');
        });
      }
      if (btnDec) {
        btnDec.addEventListener('click', function () {
          fontSize = Math.max(13, fontSize - 1);
          root.style.setProperty('--font-size', fontSize + 'px');
        });
      }
      if (btnToc && toc) {
        btnToc.addEventListener('click', function () {
          toc.classList.toggle('open');
        });
      }
      if (tocClose && toc) {
        tocClose.addEventListener('click', function () {
          toc.classList.remove('open');
        });
      }
      document.querySelectorAll('figure.paper-figure img').forEach(function (img) {
        img.addEventListener('click', function () {
          if (lightbox && lightboxImg) {
            lightboxImg.src = img.src;
            lightbox.classList.add('open');
          }
        });
      });
      if (lightbox) {
        lightbox.addEventListener('click', function () {
          lightbox.classList.remove('open');
        });
      }
    })();
  </script>
</body>
</html>`;

  return {
    html,
    title: finalTitle,
    lang,
    metaLine,
    bodyHtml,
    tocHtml: tocListHtml
  };
}
