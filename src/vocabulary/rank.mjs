import { normalizeTerm, termKey } from "./terms.mjs";

// 动态上下文热词排序：只在第一跳（尤其是热词上限只有 800–1200 字的本机 ASR 模型）使用，
// 按用户当前窗口和光标前后文字，从几百上千词的个人词典里挑出当下最可能说到的词排进热词窗口；
// 第二跳整理大模型继续收到按原词典顺序排列的完整词表，确保提示词前缀完全稳定以命中 prompt cache。

const LATIN_TOKENS = /[A-Za-z0-9][A-Za-z0-9._+-]{1,}/g;
const HAN_CHAR = /^\p{Script=Han}$/u;

const TECH_CONTEXT_HINTS =
  /(code|vscode|antigravity|windsurf|cursor|github|gitlab|terminal|claude|gemini|deepseek|openai|anthropic|python|node|electron|typescript|llm|agent|api|prompt|大模型|智能体|代码|仓库|模型)/i;
const RF_CONTEXT_HINTS =
  /(天线|射频|微波|电磁|超表面|相控阵|雷达|波束|极化|驻波|馈电|仿真|hfss|cst|matlab|feko|ads|metasurface|rf|mmwave|s11|s21)/i;

const HAS_ALPHA = /[A-Za-z]/;

function extractContextSignals(context) {
  const joined = [context?.app, context?.title, context?.before, context?.selected, context?.after]
    .filter((v) => typeof v === "string" && v.length > 0)
    .join("\n");
  const lower = joined.toLowerCase();
  const asciiTokens = new Set((lower.match(LATIN_TOKENS) ?? []).filter((tok) => tok.length >= 2));

  const cjkBigrams = new Set();
  const chars = [...lower];
  for (let i = 0; i < chars.length - 1; i += 1) {
    if (HAN_CHAR.test(chars[i]) && HAN_CHAR.test(chars[i + 1])) {
      cjkBigrams.add(chars[i] + chars[i + 1]);
    }
  }

  return {
    lower,
    asciiTokens,
    cjkBigrams,
    isTechContext: TECH_CONTEXT_HINTS.test(joined),
    isRfContext: RF_CONTEXT_HINTS.test(joined),
  };
}

function scoreTerm(term, signals, targetKeys) {
  let score = 0;
  const lowerTerm = term.toLowerCase();
  const normalizedKey = termKey(normalizeTerm(term));

  // 1. 当前窗口或光标周围原文直接出现该词
  if (signals.lower && lowerTerm.length >= 2 && signals.lower.includes(lowerTerm)) {
    score += 100;
  }

  // 2. 词内英文单词或中文双字切片与上下文重叠
  if (signals.lower) {
    let overlap = 0;
    const latin = lowerTerm.match(LATIN_TOKENS) ?? [];
    for (const token of latin) {
      if (signals.asciiTokens.has(token)) overlap += 30;
    }
    const chars = [...lowerTerm];
    for (let i = 0; i < chars.length - 1; i += 1) {
      if (HAN_CHAR.test(chars[i]) && HAN_CHAR.test(chars[i + 1])) {
        if (signals.cjkBigrams.has(chars[i] + chars[i + 1])) overlap += 30;
      }
    }
    score += Math.min(90, overlap);
  }

  // 3. 场景领域亲和度加权
  if (signals.isTechContext && HAS_ALPHA.test(term)) {
    score += 15;
  }
  if (signals.isRfContext && RF_CONTEXT_HINTS.test(term)) {
    score += 20;
  }

  // 4. 历史易错映射的目标词（用户曾经手动改对过的高频易错词）
  if (targetKeys.has(normalizedKey)) {
    score += 40;
  }

  return score;
}

/**
 * 结合当前光标上下文与易错映射目标词对词典动态重排（仅用于第一跳本机/云端 ASR 选词）。
 * 前 pinnedTop 个词始终原位保留，保证最近自动学到、用户手动置顶的词永远排在最前。
 * @param {readonly string[]} terms 个人词典全集
 * @param {object | null | undefined} context 当前聚焦窗口/光标上下文
 * @param {{ pinnedTop?: number, correctionTargets?: readonly string[] }} [options]
 * @returns {string[]}
 */
export function rankVocabularyForContext(terms, context = null, { pinnedTop = 20, correctionTargets = [] } = {}) {
  if (!Array.isArray(terms) || terms.length === 0) return [];
  const hasContext =
    context &&
    typeof context === "object" &&
    Boolean(context.app || context.title || context.before || context.selected || context.after);
  if (!hasContext && correctionTargets.length === 0) return [...terms];

  const pinCount = Math.max(0, Math.min(pinnedTop, terms.length));
  const pinned = terms.slice(0, pinCount);
  const tail = terms.slice(pinCount);
  if (tail.length <= 1) return [...pinned, ...tail];

  const signals = extractContextSignals(context ?? {});
  const targetKeys = new Set(correctionTargets.map((t) => termKey(normalizeTerm(t))).filter(Boolean));

  const ranked = tail
    .map((term, index) => ({ term, index, score: scoreTerm(term, signals, targetKeys) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .map(({ term }) => term);

  return [...pinned, ...ranked];
}
