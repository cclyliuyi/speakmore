import { extractTerms } from "./embedder.mjs";
import { cleanMarkdownNoise, stripFrontmatter } from "./markdown.mjs";

const MAX_HIGHLIGHTS = 12;

function splitReadableSegments(text) {
  const out = [];
  for (const rawLine of text.split(/\n+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length <= 140) {
      out.push(line);
      continue;
    }
    const parts = line
      .split(/(?<=[。！？.!?])/)
      .map((s) => s.trim())
      .filter(Boolean);
    out.push(...(parts.length > 0 ? parts : [line]));
  }
  return out;
}

function sliceAroundMatch(segment, terms, maxChars) {
  const lower = segment.toLowerCase();
  let hitAt = -1;
  for (const term of terms) {
    const pos = lower.indexOf(term);
    if (pos !== -1) {
      hitAt = pos;
      break;
    }
  }
  if (hitAt === -1) return `${segment.slice(0, maxChars).trimEnd()}…`;
  const start = Math.max(0, hitAt - Math.floor(maxChars * 0.25));
  const end = Math.min(segment.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < segment.length ? "…" : "";
  return `${prefix}${segment.slice(start, end).trim()}${suffix}`;
}

/**
 * 清理笔记摘录开头的标签/元信息噪声，定位到最命中检索词的段落窗口，并返回高亮词列表。
 * @param {string} content
 * @param {string} queryText
 * @param {{ maxChars?: number }} [options]
 * @returns {{ text: string, highlights: string[] }}
 */
export function focusExcerpt(content, queryText, { maxChars = 340 } = {}) {
  const cleaned = cleanMarkdownNoise(stripFrontmatter(content)) || String(content ?? "").trim();
  if (!cleaned) return { text: "", highlights: [] };

  const qTerms = [...new Set(extractTerms(queryText))].sort((a, b) => [...b].length - [...a].length);
  const segments = splitReadableSegments(cleaned);
  if (segments.length === 0) return { text: cleaned.slice(0, maxChars), highlights: [] };

  let bestIdx = 0;
  let bestScore = 0;
  for (let i = 0; i < segments.length; i++) {
    const lower = segments[i].toLowerCase();
    let score = 0;
    for (const term of qTerms) {
      if (lower.includes(term)) score += [...term].length >= 4 ? 1.5 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  let text;
  if (segments[bestIdx].length > maxChars) {
    text = sliceAroundMatch(segments[bestIdx], qTerms, maxChars);
  } else {
    let start = bestIdx;
    let end = bestIdx;
    let totalLen = segments[bestIdx].length;
    while (start > 0 || end < segments.length - 1) {
      let grew = false;
      if (end < segments.length - 1 && totalLen + 1 + segments[end + 1].length <= maxChars) {
        end += 1;
        totalLen += 1 + segments[end].length;
        grew = true;
      }
      if (start > 0 && totalLen + 1 + segments[start - 1].length <= maxChars) {
        start -= 1;
        totalLen += 1 + segments[start].length;
        grew = true;
      }
      if (!grew) break;
    }
    const core = segments.slice(start, end + 1).join("\n");
    const prefix = start > 0 ? "…\n" : "";
    const suffix = end < segments.length - 1 ? "\n…" : "";
    text = `${prefix}${core}${suffix}`;
  }

  const lowerResult = text.toLowerCase();
  const highlights = [];
  for (const term of qTerms) {
    if (lowerResult.includes(term)) {
      highlights.push(term);
      if (highlights.length >= MAX_HIGHLIGHTS) break;
    }
  }

  return { text, highlights };
}
