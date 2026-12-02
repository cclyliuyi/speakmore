import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";

// 本地 Markdown / Obsidian 笔记扫描与分块。
// 严格只读：绝不向用户授权的文件夹写入、修改、重命名或删除任何文件。

export const IGNORED_DIRS = new Set([
  ".obsidian",
  ".git",
  ".trash",
  ".vscode",
  ".idea",
  "node_modules",
  "dist",
  "build",
]);

const MARKDOWN_EXTS = new Set([".md", ".markdown"]);

const PURE_TAG_LINE = /^(?:[-*]\s*)?(?:#(?!\s)[\p{L}\p{N}_/-]+[\s,，、;；/]*)+$/u;
const DATAVIEW_META_LINE = /^(?:[-*]\s*)?[A-Za-z0-9_\u4e00-\u9fff-]{1,32}::\s*.*$/;
const ONLY_IMAGE_EMBED_LINE = /^!(?:\[\[[^\]]+\]\]|\[[^\]]*\]\([^)]+\))$/;
const DIVIDER_LINE = /^[-*_]{3,}\s*$/;

/** 去掉开头的 BOM 与 YAML frontmatter（--- ... ---），避免属性配置干扰正文语义 */
export function stripFrontmatter(text) {
  const normalized = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  const trimmed = normalized.replace(/^\s+/, "");
  if (!trimmed.startsWith("---")) return normalized;
  const end = trimmed.indexOf("\n---", 3);
  if (end === -1) return normalized;
  const after = trimmed.indexOf("\n", end + 4);
  return after === -1 ? "" : trimmed.slice(after + 1);
}

/** 清理笔记中纯 #标签行、Dataview 键值属性（key:: value）、图片嵌入与分隔线等非正文噪声 */
export function cleanMarkdownNoise(text) {
  const lines = String(text ?? "").split("\n");
  const kept = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s) {
      kept.push("");
      continue;
    }
    if (PURE_TAG_LINE.test(s) || DATAVIEW_META_LINE.test(s) || ONLY_IMAGE_EMBED_LINE.test(s) || DIVIDER_LINE.test(s)) {
      continue;
    }
    kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildNoteEntry(root, fullPath, entryName, mtimeMs, size, raw) {
  const sha256 = createHash("sha256").update(raw).digest("hex");
  return {
    filePath: fullPath,
    relativePath: relative(root, fullPath).replaceAll("\\", "/"),
    title: basename(entryName, extname(entryName)),
    mtimeMs,
    size,
    sha256,
    content: raw,
  };
}

const isSkippedDir = (name) => name.startsWith(".") || IGNORED_DIRS.has(name);
const isMarkdownFile = (name) => MARKDOWN_EXTS.has(extname(name).toLowerCase());
const yieldLoop = () => new Promise((resolveTurn) => setTimeout(resolveTurn, 0));

/**
 * 纯只读扫描授权文件夹下的 Markdown 文件（同步版）。
 * 跳过隐藏目录、IGNORED_DIRS、符号链接和超大文件（默认 512 KB）。
 * @param {string} folderPath
 * @param {{ maxFileBytes?: number }} [options]
 * @returns {Array<{ filePath: string, relativePath: string, title: string, mtimeMs: number, size: number, sha256: string, content: string }>}
 */
export function scanMarkdownFolder(folderPath, { maxFileBytes = 512 * 1024 } = {}) {
  const root = resolve(folderPath);
  if (!existsSync(root)) return [];
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory()) return [];

  const results = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name)) visit(fullPath);
        continue;
      }
      if (!entry.isFile() || !isMarkdownFile(entry.name)) continue;

      let fileStat;
      try {
        fileStat = statSync(fullPath);
      } catch {
        continue;
      }
      if (fileStat.size === 0 || fileStat.size > maxFileBytes) continue;

      let raw;
      try {
        raw = readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      results.push(buildNoteEntry(root, fullPath, entry.name, fileStat.mtimeMs, fileStat.size, raw));
    }
  };

  visit(root);
  return results;
}

/**
 * 非阻塞异步只读扫描授权文件夹下的 Markdown 文件：分片让出事件循环，避免大量文件导致界面假死。
 * @param {string} folderPath
 * @param {{ maxFileBytes?: number, yieldEvery?: number }} [options]
 */
export async function scanMarkdownFolderAsync(
  folderPath,
  { maxFileBytes = 512 * 1024, yieldEvery = 4, signal = null } = {},
) {
  if (signal?.aborted) return [];
  const root = resolve(folderPath);
  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];

  const results = [];
  let seen = 0;

  const visit = async (dir) => {
    if (signal?.aborted) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedDir(entry.name)) await visit(fullPath);
        continue;
      }
      if (!entry.isFile() || !isMarkdownFile(entry.name)) continue;

      let fileStat;
      try {
        fileStat = await stat(fullPath);
      } catch {
        continue;
      }
      if (fileStat.size === 0 || fileStat.size > maxFileBytes) continue;

      let raw;
      try {
        raw = await readFile(fullPath, "utf8");
      } catch {
        continue;
      }
      results.push(buildNoteEntry(root, fullPath, entry.name, fileStat.mtimeMs, fileStat.size, raw));
      seen++;
      if (seen % yieldEvery === 0) await yieldLoop();
    }
  };

  await visit(root);
  return results;
}

/**
 * 把一篇 Markdown 按标题与空行段落切成适合检索的语义块，保留章节名。
 * @param {{ title: string, relativePath?: string, content: string, maxChars?: number, minChars?: number }} note
 * @returns {Array<{ heading: string | null, content: string }>}
 */
export function chunkMarkdown({ title, content, maxChars = 650, minChars = 25 }) {
  const body = cleanMarkdownNoise(stripFrontmatter(content));
  if (!body) return [];

  const sections = [];
  let currentHeading = null;
  let buffer = [];

  const flushSection = () => {
    const text = buffer.join("\n").trim();
    if (text) sections.push({ heading: currentHeading, text });
    buffer = [];
  };

  for (const line of body.split("\n")) {
    const match = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      flushSection();
      currentHeading = match[2].trim();
      continue;
    }
    buffer.push(line);
  }
  flushSection();

  const chunks = [];
  for (const section of sections) {
    const paragraphs = section.text
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    let current = "";
    const pushChunk = (text) => {
      const cleaned = text.trim();
      if (cleaned.length < minChars) return;
      const prefix = section.heading && section.heading !== title ? `${section.heading}：` : "";
      chunks.push({ heading: section.heading, content: `${prefix}${cleaned}` });
    };

    for (const para of paragraphs) {
      if (current && current.length + 2 + para.length > maxChars) {
        pushChunk(current);
        current = para.length > maxChars ? para.slice(0, maxChars) : para;
      } else {
        current = current ? `${current}\n\n${para}` : para;
      }
    }
    if (current) pushChunk(current);
  }

  // 如果整篇分下来没有足够长的块，但正文整体达到最小长度，就合成一块
  if (chunks.length === 0 && body.length >= minChars) {
    chunks.push({ heading: null, content: body.slice(0, maxChars) });
  }
  return chunks;
}
