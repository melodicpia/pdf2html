// Gemini API pricing and cost estimation utilities

export const KRW_PER_USD = 1400;
export const DEFAULT_MODEL_ID = 'gemini-3.5-flash-lite';

export const MODELS = {
  'gemini-3.5-flash-lite': {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite (추천 · 가성비 최고)',
    inputPer1M: 0.30,
    outputPer1M: 2.50
  },
  'gemini-3.5-flash': {
    id: 'gemini-3.5-flash',
    label: 'Gemini 3.5 Flash (고정밀 · 복잡한 수식/표)',
    inputPer1M: 1.50,
    outputPer1M: 9.00
  }
};

export function getModelPricing(modelId) {
  return MODELS[modelId] || MODELS[DEFAULT_MODEL_ID];
}

/**
 * Estimate token usage and cost before running conversion.
 * Assumes ~1,300 input tokens (image + prompt) and ~900 output tokens per page.
 */
export function estimateCost(pageCount, modelId) {
  const count = Math.max(0, Number(pageCount) || 0);
  const pricing = getModelPricing(modelId);
  const inputTokens = count * 1300;
  const outputTokens = count * 900;
  const usd =
    (inputTokens / 1_000_000) * pricing.inputPer1M +
    (outputTokens / 1_000_000) * pricing.outputPer1M;
  const krw = Math.round(usd * KRW_PER_USD);
  return { usd, krw, inputTokens, outputTokens };
}

/**
 * Compute actual USD cost from Gemini API usageMetadata.
 */
export function calculateActualCost(usageMetadata, modelId) {
  if (!usageMetadata) return 0;
  const pricing = getModelPricing(modelId);
  const promptTokens = Number(usageMetadata.promptTokenCount) || 0;
  const candidatesTokens = Number(usageMetadata.candidatesTokenCount) || 0;
  const thoughtsTokens = Number(usageMetadata.thoughtsTokenCount) || 0;
  const outputTokens = candidatesTokens + thoughtsTokens;
  return (
    (promptTokens / 1_000_000) * pricing.inputPer1M +
    (outputTokens / 1_000_000) * pricing.outputPer1M
  );
}

export function formatUsd(usd) {
  const val = Number(usd) || 0;
  if (val > 0 && val < 0.001) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(3)}`;
}

export function formatKrw(usd) {
  const krw = Math.round((Number(usd) || 0) * KRW_PER_USD);
  return `약 ${krw.toLocaleString('ko-KR')}원`;
}
