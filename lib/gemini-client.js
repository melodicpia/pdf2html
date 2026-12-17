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
8. Keep each page's "pageNumber" matching the page number provided in the prompt.`;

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

function parseJsonResilient(rawText) {
  let text = (rawText || '').trim();
  if (text.startsWith('```')) {
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  try {
    return JSON.parse(text);
  } catch {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(text.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Gemini 응답을 JSON으로 파싱하지 못했습니다.');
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
        throw new Error(`Gemini 응답이 비어 있습니다 (finishReason: ${finishReason}).`);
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
      if (attempt < maxRetries && /Failed to fetch|NetworkError/i.test(err?.message || '')) {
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
