import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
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

/** 去掉开头的 YAML frontmatter（--- ... ---），避免属性配置干扰正文语义 */
function stripFrontmatter(text) {
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return text;
  const after = text.indexOf("\n", end + 4);
  return after === -1 ? "" : text.slice(after + 1);
}

/**
 * 纯只读扫描授权文件夹下的 Markdown 文件。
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
        if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
        visit(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!MARKDOWN_EXTS.has(extname(entry.name).toLowerCase())) continue;

      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > maxFileBytes) continue;

      let raw;
      try {
        raw = readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      const sha256 = createHash("sha256").update(raw).digest("hex");
      const rel = relative(root, fullPath).replaceAll("\\", "/");
      results.push({
        filePath: fullPath,
        relativePath: rel,
        title: basename(entry.name, extname(entry.name)),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256,
        content: raw,
      });
    }
  };

  visit(root);
  return results;
}

/**
 * 把一篇 Markdown 按标题与空行段落切成适合检索的语义块，保留章节名。
 * @param {{ title: string, relativePath?: string, content: string, maxChars?: number, minChars?: number }} note
 * @returns {Array<{ heading: string | null, content: string }>}
 */
export function chunkMarkdown({ title, content, maxChars = 650, minChars = 25 }) {
  const body = stripFrontmatter(String(content ?? "").replace(/\r\n?/g, "\n")).trim();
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
