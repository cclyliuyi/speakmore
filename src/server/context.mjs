// 光标上下文的规范化、裁剪与用户消息格式化。
// 上下文只拼进用户消息，绝不修改 system prompt，以免破坏大模型 prompt cache。

export const CONTEXT_LIMITS = Object.freeze({
  app: 120,
  title: 200,
  before: 1500,
  selected: 500,
  after: 500,
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: 需要剥除零宽与不可打印控制字符，防止干扰模型或注入分隔符
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const CLOSING_TAG = /<\/(上下文|原文|识别结果)>/g;

/** 剥除控制字符（保留换行与制表符），并转义闭合边界标签以免文本伪造结构结束。 */
function sanitizeField(value, maxLength, { trim = false, tail = false } = {}) {
  if (typeof value !== "string") return "";
  let clean = value.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, "").replace(CLOSING_TAG, "<\\/$1>");
  if (trim) clean = clean.trim();
  if (!clean) return "";
  if (clean.length <= maxLength) return clean;
  return tail ? clean.slice(clean.length - maxLength) : clean.slice(0, maxLength);
}

/**
 * 规范化来自原生辅助程序或客户端的上下文载荷。
 * 无任何有效字段时返回 null。
 */
export function normalizeContext(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const app = sanitizeField(raw.app, CONTEXT_LIMITS.app, { trim: true });
  const title = sanitizeField(raw.title, CONTEXT_LIMITS.title, { trim: true });
  const before = sanitizeField(raw.before, CONTEXT_LIMITS.before, { tail: true });
  const selected = sanitizeField(raw.selected, CONTEXT_LIMITS.selected);
  const after = sanitizeField(raw.after, CONTEXT_LIMITS.after);
  if (!app && !title && !before && !selected && !after) return null;
  const normalized = {};
  if (app) normalized.app = app;
  if (title) normalized.title = title;
  if (before) normalized.before = before;
  if (selected) normalized.selected = selected;
  if (after) normalized.after = after;
  return normalized;
}

/**
 * 把规范化后的光标上下文渲染为只进 user turn 的参考块。
 * 没有上下文时返回空字符串。
 */
export function formatContextBlock(context) {
  const ctx = normalizeContext(context);
  if (!ctx) return "";
  const lines = ["<上下文>"];
  if (ctx.app) lines.push(`应用：${ctx.app}`);
  if (ctx.title) lines.push(`窗口：${ctx.title}`);
  if (ctx.selected) lines.push(`当前选中文字：\n${ctx.selected}`);
  if (ctx.before) lines.push(`光标前文字：\n${ctx.before}`);
  if (ctx.after) lines.push(`光标后文字：\n${ctx.after}`);
  lines.push("</上下文>");
  return lines.join("\n");
}
