import { extractTerms } from "./embedder.mjs";

// 跨时间语义共振的文案生成与“对比这次 vs 上次差异 / 遗漏约束”。

/**
 * 把 ISO 时间格式化为友好的相对时间（仅依赖时间差，不依赖系统 Locale 差异）。
 */
export function formatRelativeAge(isoDate, now = () => new Date()) {
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) return "";
  const diffHours = Math.max(1, Math.round((now().getTime() - ts) / 3_600_000));
  if (diffHours < 24) return `${diffHours} 小时前`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays < 14) return `${diffDays} 天前`;
  const diffWeeks = Math.round(diffDays / 7);
  if (diffDays < 60) return `${diffWeeks} 周前`;
  const diffMonths = Math.max(2, Math.round(diffDays / 30));
  if (diffDays < 365) return `${diffMonths} 个月前`;
  return `${Math.max(1, Math.round(diffDays / 365))} 年前`;
}

/** 从文本里摘出最有代表性的一句短语 */
function snippetOf(text, maxChars = 34) {
  const firstLine = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1)}…`;
}

/**
 * 生成悬浮条原地细胶囊上显示的一句话提示。
 * @param {object} hit
 */
export function summarizeCapsule(hit, now = () => new Date()) {
  const snippet = snippetOf(hit.content, 30);
  if (hit.source === "markdown") {
    const label = hit.heading ? `${hit.title} · ${hit.heading}` : hit.title;
    return `笔记《${label}》提过：${snippet}`;
  }
  const age = formatRelativeAge(hit.createdAt, now);
  return `${age || "之前"}你也提过类似想法：${snippet}`;
}

/**
 * 构造发给大模型的“对比差异 & 查漏约束”提示词。
 */
export function buildComparePrompt({ currentText, hit, now = () => new Date() }) {
  const origin =
    hit.source === "markdown"
      ? `本地笔记《${hit.title}${hit.heading ? ` / ${hit.heading}` : ""}》`
      : `${formatRelativeAge(hit.createdAt, now) || "历史"}的语音记录`;

  const system = `你是用户的思维校验副驾驶。用户刚才口述了一段新内容，系统在他的记忆库里找到了一条高度相关的${origin}。
请只根据这两段原文，做简明、直击要害的对比分析，严禁编造两段话里没提到的内容。

严格按下面三段纯文本输出（不要用 Markdown 粗体、代码块或多余客套）：
1. 延续与共识：这次和上次一致的核心方向或关注点（1–2 句）
2. 变化与调整：这次比上次新增、删改或转变的地方（1–2 句；没变化写"基本一致，没有明显推翻"）
3. 上次提过但这次可能遗漏的约束：历史记录/笔记里提到过的重要前提、瓶颈、边界或踩坑点，而这次没讲到的（1–3 条；没有就写"暂无明显遗漏"）`;

  const user = `<上次记录（${origin}）>\n${hit.content}\n</上次记录>\n\n<这次口述>\n${currentText}\n</这次口述>`;
  return { system, user };
}

/**
 * 没有配置对话大模型、或处于纯离线/请求失败时的本地快速对比兜底。
 */
export function localCompareFallback({ currentText, hit }) {
  const curTerms = new Set(extractTerms(currentText));
  const hitTerms = new Set(extractTerms(hit.content));
  const shared = [];
  for (const term of hitTerms) {
    if (curTerms.has(term)) shared.push(term);
  }
  const uniqueInHit = [];
  for (const sentence of String(hit.content)
    .split(/[。！？\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6)) {
    const terms = extractTerms(sentence);
    const hits = terms.filter((t) => curTerms.has(t)).length;
    if (terms.length > 0 && hits / terms.length < 0.35) uniqueInHit.push(sentence);
  }

  const lines = [
    `1. 延续与共识：双方共同聚焦在 ${shared.slice(0, 6).join("、") || "同一主题"}。`,
    "2. 变化与调整：本地离线模式无法做深层语义推演，建议对照下方历史原文确认细节变更。",
    uniqueInHit.length > 0
      ? `3. 上次提过但这次未重点提及的内容：\n${uniqueInHit
          .slice(0, 2)
          .map((s) => `   - ${s}`)
          .join("\n")}`
      : "3. 上次提过但这次未重点提及的内容：暂无明显遗漏。",
  ];
  return lines.join("\n");
}

/**
 * 执行对比：有对话模型就调用大模型，没有或出错时回退到本地快速对比。
 * @returns {Promise<{ mode: "llm" | "local", text: string }>}
 */
export async function compareResonance({
  currentText,
  hit,
  complete = null,
  signal = undefined,
  now = () => new Date(),
}) {
  if (typeof complete === "function") {
    try {
      const { system, user } = buildComparePrompt({ currentText, hit, now });
      const text = await complete({ system, user, signal });
      if (typeof text === "string" && text.trim() !== "") {
        return { mode: "llm", text: text.trim() };
      }
    } catch {
      // 降级到本地快速对比，不让卡片白等出错
    }
  }
  return { mode: "local", text: localCompareFallback({ currentText, hit }) };
}
