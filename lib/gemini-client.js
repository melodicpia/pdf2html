// Gemini API client for academic paper PDF-to-structured-JSON conversion

const SYSTEM_PROMPT = `You are an expert academic document parser converting PDF page images of research papers into clean, semantic JSON optimized for web reading and machine translation (such as Immersive Translate).

Return ONLY valid JSON matching this exact schema:
{
  "lang": "en",
  "pages": [
    {
      "pageNumber": 1,
      "blocks": [
        { "type": "title", "text": "..." },
        { "type": "authors", "text": "..." },
        { "type": "abstract", "text": "..." },
        { "type": "heading", "level": 1, "text": "..." },
        { "type": "paragraph", "text": "..." },
        { "type": "math", "latex": "..." },
        { "type": "list", "ordered": false, "items": ["..."] },
        { "type": "blockquote", "text": "..." },
        { "type": "table", "caption": "...", "html": "<table>...</table>" },
        { "type": "figure", "caption": "...", "bbox": [ymin, xmin, ymax, xmax] },
        { "type": "footnote", "text": "..." }
      ]
    }
  ]
}

CRITICAL RULES:
1. Reading order: For 2-column or multi-column layouts, read the full left column top-to-bottom first, then the right column top-to-bottom. Full-width spans (title, abstract, full-width tables/figures) appear in their natural vertical order.
2. Prose reconstruction: Merge soft line breaks inside a paragraph into continuous sentences. Rejoin words hyphenated across line breaks (e.g. "eco-\\nnomics" -> "economics"). Keep real hyphens in compound words (e.g. "long-term").
3. Omit noise: Exclude running headers, running footers, journal watermarks, and standalone page numbers.
4. Math formatting:
   - Inline math inside text/captions/table cells: wrap in single dollar signs like $x_i$, $\\alpha + \\beta$, $p < 0.05$. Do NOT wrap literal currency amounts (like $100 or $5.2M) in math delimiters; keep currency as plain text like $100.
   - Display/block equations: use { "type": "math", "latex": "..." } with raw LaTeX (do NOT include outer $$ or \\[ \\]). Preserve equation numbers like (1) via \\tag{1} if present.
5. Tables: Extract tables as clean semantic HTML ("<table><thead>...</thead><tbody>...</tbody></table>") with accurate colspan/rowspan when needed, and put any table title/notes in "caption".
6. Figures & Charts: For any chart, graph, diagram, or illustration, emit { "type": "figure", "caption": "...", "bbox": [ymin, xmin, ymax, xmax] } where bbox uses normalized integers 0 to 1000 relative to that page image ([top, left, bottom, right]). Box should tightly cover the visual graphic (including axis labels), excluding the separate caption paragraph if outside.
7. Language: Set "lang" to the primary ISO 639-1 language code of the paper (e.g., "en", "ko", "ja", "zh").
8. Keep each page's "pageNumber" matching the page number provided in the prompt.
9. Valid JSON escaping: Inside JSON string values, ALWAYS double-escape every LaTeX backslash (e.g., "\\alpha", "\\frac{a}{b}", "\\mathbb{R}", "\\(x\\)"). Never emit single-backslash LaTeX escapes inside JSON strings.`;

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const LATEX_TN_COMMANDS = /^(?:theta|tau|text|times|tilde|to|top|triangle|nabla|neq|nu|norm|not|natural|neg)(?![a-zA-Z])/;

/**
 * Repair invalid JSON escape sequences (such as single-escaped LaTeX backslashes),
 * unescaped control characters inside strings, and trailing commas outside strings.
 */
function repairJsonEscapes(text) {
  let out = '';
  let inString = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inString) {
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === undefined) {
          out += '\\\\';
          break;
        }
        if (next === '\\' || next === '"' || next === '/') {
          out += ch + next;
          i += 2;
          continue;
        }
        if (next === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += ch + 'u' + hex;
            i += 6;
          } else {
            out += '\\\\u';
            i += 2;
          }
          continue;
        }
        if (next === 'b' || next === 'f' || next === 'r') {
          const after = text[i + 2] || '';
          if (/[a-zA-Z]/.test(after)) {
            out += '\\\\' + next;
          } else {
            out += ch + next;
          }
          i += 2;
          continue;
        }
        if (next === 't' || next === 'n') {
          if (LATEX_TN_COMMANDS.test(text.slice(i + 1))) {
            out += '\\\\' + next;
          } else {
            out += ch + next;
          }
          i += 2;
          continue;
        }
        // Any other invalid JSON escape (e.g. \s, \a, \l, \c, \p, \(, \{, \_, \$, \%)
        out += '\\\\' + next;
        i += 2;
        continue;
      }

      if (ch === '"') {
        inString = false;
        out += ch;
        i++;
        continue;
      }

      if (ch === '\n') {
        out += '\\n';
        i++;
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        i++;
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        i++;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
        i++;
        continue;
      }

      out += ch;
      i++;
    } else {
      if (ch === '"') {
        inString = true;
        out += ch;
        i++;
        continue;
      }

      if (ch === ',') {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j++;
        if (text[j] === '}' || text[j] === ']') {
          i++;
          continue;
        }
      }

      out += ch;
      i++;
    }
  }

  return out;
}

function tryParseWithRepair(candidate) {
  try {
    return JSON.parse(candidate);
  } catch {
    return JSON.parse(repairJsonEscapes(candidate));
  }
}

function parseJsonResilient(rawText) {
  let text = (rawText || '').trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try {
    return tryParseWithRepair(text);
  } catch (firstErr) {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return tryParseWithRepair(text.slice(firstBrace, lastBrace + 1));
      } catch {
        // Fall through to throw tagged error
      }
    }
    const err = new Error(`Gemini 응답 JSON 파싱 실패: ${firstErr.message}`);
    err.isJsonParseError = true;
    throw err;
  }
}

/**
 * Convert a chunk of rendered PDF pages via Gemini generateContent API.
 * @param {Object} params
 * @param {string} params.apiKey
 * @param {string} params.modelId
 * @param {Array<{pageNumber: number, jpegBase64: string}>} params.pages
 * @param {AbortSignal} [params.signal]
 */
export async function convertPageChunk({ apiKey, modelId, pages, signal }) {
  if (!apiKey) {
    throw new Error('Gemini API 키가 설정되지 않았습니다.');
  }
  if (!pages || pages.length === 0) {
    throw new Error('변환할 페이지가 없습니다.');
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    modelId
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const parts = [
    {
      text: `Convert the following ${pages.length} PDF page image(s) into structured JSON. Page numbers in order: ${pages
        .map((p) => p.pageNumber)
        .join(', ')}.`
    }
  ];

  for (const page of pages) {
    parts.push({ text: `--- Page ${page.pageNumber} ---` });
    parts.push({
      inlineData: {
        mimeType: 'image/jpeg',
        data: page.jpegBase64
      }
    });
  }

  const body = {
    systemInstruction: {
      parts: [{ text: SYSTEM_PROMPT }]
    },
    contents: [
      {
        role: 'user',
        parts
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: 0.1
    }
  };

  const maxRetries = 2;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal
      });

      if (!response.ok) {
        const errPayload = await response.json().catch(() => ({}));
        const apiMsg = errPayload?.error?.message || response.statusText || `HTTP ${response.status}`;

        if ([429, 500, 503].includes(response.status) && attempt < maxRetries) {
          const delayMs = 1500 * Math.pow(2, attempt);
          await sleepWithAbort(delayMs, signal);
          continue;
        }
        throw new Error(`Gemini API 오류 (${response.status}): ${apiMsg}`);
      }

      const data = await response.json();
      const candidate = data?.candidates?.[0];
      const text = candidate?.content?.parts?.map((p) => p.text || '').join('') || '';
      if (!text) {
        const finishReason = candidate?.finishReason || 'UNKNOWN';
        const emptyErr = new Error(`Gemini 응답이 비어 있습니다 (finishReason: ${finishReason}).`);
        emptyErr.isEmptyResponse = true;
        throw emptyErr;
      }

      const parsed = parseJsonResilient(text);
      const parsedPages = Array.isArray(parsed.pages) ? parsed.pages : [];

      return {
        lang: typeof parsed.lang === 'string' && parsed.lang.trim() ? parsed.lang.trim() : 'en',
        pages: parsedPages,
        usageMetadata: data.usageMetadata || {}
      };
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw err;
      }
      lastError = err;
      const shouldRetry =
        err?.isJsonParseError ||
        err?.isEmptyResponse ||
        /Failed to fetch|NetworkError/i.test(err?.message || '');
      if (attempt < maxRetries && shouldRetry) {
        await sleepWithAbort(1500 * Math.pow(2, attempt), signal);
        continue;
      }
      throw err;
    }
  }

  throw lastError || new Error('Gemini API 요청에 실패했습니다.');
}

/**
 * Quick lightweight API key & model connectivity check.
 */
export async function testApiKey({ apiKey, modelId }) {
  if (!apiKey) {
    throw new Error('API 키를 입력해 주세요.');
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    modelId
  )}?key=${encodeURIComponent(apiKey)}`;

  const response = await fetch(endpoint, { method: 'GET' });
  if (!response.ok) {
    const errPayload = await response.json().catch(() => ({}));
    const msg = errPayload?.error?.message || `HTTP ${response.status}`;
    throw new Error(`연결 실패 (${response.status}): ${msg}`);
  }
  const info = await response.json();
  return {
    name: info.displayName || info.name || modelId
  };
}
