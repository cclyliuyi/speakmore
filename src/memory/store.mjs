import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  cosineSimilarity,
  decodeVector,
  encodeVector,
  hybridScore,
  isFatalCloudConfigError,
  LOCAL_EMBED_MODEL,
  sanitizeEmbedInput,
} from "./embedder.mjs";
import { chunkMarkdown, scanMarkdownFolderAsync } from "./markdown.mjs";

// 跨时间语义共振的独立向量存储（<SPEAKMORE_HOME>/data/memory.db）。
// 独立于 history.db，不会影响现有历史表的版本迁移和回退。

export const MEMORY_THRESHOLDS = Object.freeze(["high", "medium", "low"]);
export const DEFAULT_MEMORY_THRESHOLD = "medium";
export const MEMORY_THRESHOLD_VALUES = Object.freeze({
  high: Object.freeze({ cloud: 0.78, local: 0.38 }),
  medium: Object.freeze({ cloud: 0.72, local: 0.3 }),
  low: Object.freeze({ cloud: 0.62, local: 0.22 }),
});

export const DEFAULT_LOCAL_THRESHOLD = MEMORY_THRESHOLD_VALUES.medium.local;
export const DEFAULT_CLOUD_THRESHOLD = MEMORY_THRESHOLD_VALUES.medium.cloud;

/**
 * 按用户设置的严格度档位与向量引擎类型给出默认触发阈值。
 * @param {"high" | "medium" | "low"} [level]
 * @param {{ isLocal?: boolean }} [options]
 */
export function thresholdFor(level = DEFAULT_MEMORY_THRESHOLD, { isLocal = false } = {}) {
  const preset = MEMORY_THRESHOLD_VALUES[level] ?? MEMORY_THRESHOLD_VALUES[DEFAULT_MEMORY_THRESHOLD];
  return isLocal ? preset.local : preset.cloud;
}

const SCHEMA_VERSION = 2;
const MIN_INDEX_CHARS = 25;
const MAX_SCAN_CHUNKS = 100000;
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 12000, 25000]);
const yieldTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

function abortError(signal) {
  return signal?.reason instanceof Error ? signal.reason : Object.assign(new Error("Aborted"), { name: "AbortError" });
}

function sleepAbortable(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function embedWithRetry(embedder, texts, signal, retryDelaysMs) {
  const options = { signal, fallback: embedder.isLocal !== false };
  for (let attempt = 0; ; attempt++) {
    try {
      return await embedder.embedBatch(texts, options);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw error;
      if (embedder.isLocal !== false || isFatalCloudConfigError(error) || error?.status === 400) {
        throw error;
      }
      if (attempt >= retryDelaysMs.length) throw error;
      // 免费或限流接口遇到 429 / 5xx / 网络抖动时按指数退避等待重试
      const delay = Math.min(30_000, Math.max(retryDelaysMs[attempt], error?.retryAfterMs ?? 0));
      await sleepAbortable(delay, signal);
    }
  }
}

async function embedBatchResilient(embedder, texts, signal, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS) {
  try {
    return await embedWithRetry(embedder, texts, signal, retryDelaysMs);
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error;
    if (embedder.isLocal !== false || error?.status !== 400 || isFatalCloudConfigError(error)) {
      throw error;
    }
    // 整批因单条超限/异常字符触发输入级 400：缩紧长度并拆成单条重试，跳过确实无效的那条而不拖垮整库
    const results = [];
    for (const rawText of texts) {
      if (signal?.aborted) throw abortError(signal);
      const compact = sanitizeEmbedInput(rawText, 240);
      try {
        const [item] = await embedWithRetry(embedder, [compact], signal, retryDelaysMs);
        results.push(item ?? null);
      } catch (itemError) {
        if (signal?.aborted || itemError?.name === "AbortError") throw itemError;
        if (isFatalCloudConfigError(itemError) || itemError?.status !== 400) throw itemError;
        results.push(null);
      }
    }
    return results;
  }
}

function migrate(db) {
  const { user_version: current } = db.prepare("PRAGMA user_version").get();
  if (current === SCHEMA_VERSION) return;
  if (current > SCHEMA_VERSION) {
    throw new Error(`memory.db 版本过新（${current} > ${SCHEMA_VERSION}）`);
  }
  db.exec("BEGIN");
  try {
    if (current < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_chunks (
          id         TEXT PRIMARY KEY,
          source     TEXT NOT NULL,
          source_id  TEXT NOT NULL,
          folder     TEXT,
          title      TEXT NOT NULL,
          heading    TEXT,
          content    TEXT NOT NULL,
          created_at TEXT NOT NULL,
          model      TEXT NOT NULL,
          dim        INTEGER NOT NULL,
          vec        BLOB NOT NULL
        );
        CREATE INDEX IF NOT EXISTS memory_chunks_source ON memory_chunks (source, source_id);
        CREATE INDEX IF NOT EXISTS memory_chunks_folder ON memory_chunks (folder);

        CREATE TABLE IF NOT EXISTS memory_files (
          folder     TEXT NOT NULL,
          file_path  TEXT PRIMARY KEY,
          mtime_ms   REAL NOT NULL,
          size       INTEGER NOT NULL,
          sha256     TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS memory_dismissed (
          current_hash TEXT NOT NULL,
          chunk_id     TEXT NOT NULL,
          created_at   TEXT NOT NULL,
          PRIMARY KEY (current_hash, chunk_id)
        );
      `);
    }
    if (current < 2) {
      db.exec("CREATE INDEX IF NOT EXISTS memory_chunks_model_dim ON memory_chunks (model, dim, created_at DESC)");
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const hashText = (text) =>
  createHash("sha256")
    .update(String(text ?? "").trim())
    .digest("hex")
    .slice(0, 24);

/**
 * 打开或新建 memory.db。
 * @param {string} dbFile
 */
export function openMemoryStore(dbFile) {
  mkdirSync(dirname(dbFile), { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec("PRAGMA busy_timeout = 2000");
  migrate(db);

  const upsertChunk = db.prepare(`
    INSERT INTO memory_chunks (id, source, source_id, folder, title, heading, content, created_at, model, dim, vec)
    VALUES (:id, :source, :sourceId, :folder, :title, :heading, :content, :createdAt, :model, :dim, :vec)
    ON CONFLICT(id) DO UPDATE SET
      source = excluded.source,
      source_id = excluded.source_id,
      folder = excluded.folder,
      title = excluded.title,
      heading = excluded.heading,
      content = excluded.content,
      created_at = excluded.created_at,
      model = excluded.model,
      dim = excluded.dim,
      vec = excluded.vec
  `);

  const hasChunkWithModel = db.prepare("SELECT 1 FROM memory_chunks WHERE id = ? AND model = ? LIMIT 1");
  const countMarkdownChunks = db.prepare(
    "SELECT count(*) AS count FROM memory_chunks WHERE source = 'markdown' AND source_id = ?",
  );
  const hasMarkdownWithModel = db.prepare(
    "SELECT 1 FROM memory_chunks WHERE source = 'markdown' AND source_id = ? AND model = ? LIMIT 1",
  );
  const deleteBySourceId = db.prepare("DELETE FROM memory_chunks WHERE source = ? AND source_id = ?");
  const deleteByFolder = db.prepare("DELETE FROM memory_chunks WHERE folder = ?");
  const deleteFileByPath = db.prepare("DELETE FROM memory_files WHERE file_path = ?");
  const deleteFilesByFolder = db.prepare("DELETE FROM memory_files WHERE folder = ?");
  const listFilesInFolder = db.prepare(
    "SELECT file_path AS filePath, mtime_ms AS mtimeMs, size, sha256 FROM memory_files WHERE folder = ?",
  );
  const listAllFolders = db.prepare("SELECT DISTINCT folder FROM memory_files");
  const upsertFile = db.prepare(`
    INSERT INTO memory_files (folder, file_path, mtime_ms, size, sha256, updated_at)
    VALUES (:folder, :filePath, :mtimeMs, :size, :sha256, :updatedAt)
    ON CONFLICT(file_path) DO UPDATE SET
      folder = excluded.folder,
      mtime_ms = excluded.mtime_ms,
      size = excluded.size,
      sha256 = excluded.sha256,
      updated_at = excluded.updated_at
  `);
  const insertDismissed = db.prepare(`
    INSERT OR IGNORE INTO memory_dismissed (current_hash, chunk_id, created_at)
    VALUES (?, ?, ?)
  `);
  const listDismissed = db.prepare("SELECT chunk_id AS chunkId FROM memory_dismissed WHERE current_hash = ?");
  const selectCloudCandidates = db.prepare(
    `SELECT id, source, source_id AS sourceId, created_at AS createdAt, vec
     FROM memory_chunks
     WHERE model = ? AND dim = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  );
  const selectLocalCandidates = db.prepare(
    `SELECT id, source, source_id AS sourceId, folder, title, heading, content, created_at AS createdAt, vec
     FROM memory_chunks
     WHERE model = ? AND dim = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  );
  const selectChunkById = db.prepare(
    `SELECT id, source, source_id AS sourceId, folder, title, heading, content, created_at AS createdAt
     FROM memory_chunks
     WHERE id = ?`,
  );

  function scoreCandidates({
    cleaned,
    query,
    minScore,
    excludeId = null,
    cutoffMs = null,
    dismissed = null,
    limit = 3,
  }) {
    const candidates = query.isLocal
      ? selectLocalCandidates.all(LOCAL_EMBED_MODEL, query.vec.length, MAX_SCAN_CHUNKS)
      : selectCloudCandidates.all(query.model, query.vec.length, MAX_SCAN_CHUNKS);
    const scored = [];

    for (const row of candidates) {
      if (dismissed?.has(row.id)) continue;
      if (excludeId && row.source === "dictation" && row.sourceId === excludeId) continue;
      if (cutoffMs != null && row.source === "dictation" && Date.parse(row.createdAt) > cutoffMs) continue;

      const docVec = decodeVector(row.vec);
      const score = query.isLocal
        ? hybridScore(cleaned, query.vec, row.content, docVec, { mode: "local" })
        : cosineSimilarity(query.vec, docVec);
      if (score >= minScore) scored.push({ row, score });
    }

    scored.sort((a, b) => b.score - a.score);
    // 同一来源文档/同一条语音只留得分最高的一块
    const hits = [];
    const seenSource = new Set();
    for (const { row, score } of scored) {
      const key = `${row.source}:${row.sourceId}`;
      if (seenSource.has(key)) continue;
      seenSource.add(key);
      const detail = query.isLocal ? row : (selectChunkById.get(row.id) ?? row);
      hits.push({
        id: detail.id,
        source: detail.source,
        sourceId: detail.sourceId,
        folder: detail.folder ?? null,
        title: detail.title ?? "",
        heading: detail.heading ?? null,
        content: detail.content ?? "",
        createdAt: detail.createdAt,
        score: Number(score.toFixed(4)),
      });
      if (hits.length >= limit) break;
    }
    return { scanned: candidates.length, hits };
  }

  return {
    /**
     * 为单条语音输入建索引（太短的不建）。
     */
    async indexDictation({ id, text, createdAt, embedder }) {
      const cleaned = String(text ?? "").trim();
      if (!id || cleaned.length < MIN_INDEX_CHARS) return false;
      const chunkId = `dictate:${id}`;
      if (hasChunkWithModel.get(chunkId, embedder.model)) return false;

      const { model, vec } = await embedder.embed(cleaned);
      upsertChunk.run({
        id: chunkId,
        source: "dictation",
        sourceId: id,
        folder: null,
        title: "语音记录",
        heading: null,
        content: cleaned,
        createdAt: createdAt ?? new Date().toISOString(),
        model,
        dim: vec.length,
        vec: encodeVector(vec),
      });
      return true;
    },

    /**
     * 增量补建历史语音索引（仅补尚未按当前模型建索引的记录）。
     * @param {Array<{ id: string, text: string, createdAt: string }>} entries
     */
    async syncHistory(entries, { embedder, signal = null, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS }) {
      const pending = entries.filter((entry) => {
        const cleaned = String(entry?.text ?? "").trim();
        if (!entry?.id || cleaned.length < MIN_INDEX_CHARS) return false;
        return !hasChunkWithModel.get(`dictate:${entry.id}`, embedder.model);
      });
      if (pending.length === 0) return { indexed: 0, aborted: false };

      const batchSize = 8;
      let indexed = 0;
      for (let i = 0; i < pending.length; i += batchSize) {
        if (signal?.aborted) return { indexed, aborted: true };
        const batch = pending.slice(i, i + batchSize);
        const embedded = await embedBatchResilient(
          embedder,
          batch.map((e) => e.text.trim()),
          signal,
          retryDelaysMs,
        );
        if (signal?.aborted) return { indexed, aborted: true };
        db.exec("BEGIN");
        try {
          for (let j = 0; j < batch.length; j++) {
            const item = embedded[j];
            if (!item?.vec) continue;
            const entry = batch[j];
            const { model, vec } = item;
            upsertChunk.run({
              id: `dictate:${entry.id}`,
              source: "dictation",
              sourceId: entry.id,
              folder: null,
              title: "语音记录",
              heading: null,
              content: entry.text.trim(),
              createdAt: entry.createdAt,
              model,
              dim: vec.length,
              vec: encodeVector(vec),
            });
            indexed++;
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        await yieldTurn();
      }
      return { indexed, aborted: false };
    },

    /**
     * 增量只读扫描授权文件夹中的 Markdown 笔记，同步到 memory.db（全程异步让出事件循环，支持中止）。
     * @param {readonly string[]} folders
     */
    async syncFolders(
      folders,
      { embedder, now = () => new Date(), onProgress = null, signal = null, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS },
    ) {
      const wanted = new Set(folders);
      // 清理已经被用户移除授权的文件夹索引
      for (const { folder } of listAllFolders.all()) {
        if (!wanted.has(folder)) {
          deleteByFolder.run(folder);
          deleteFilesByFolder.run(folder);
        }
      }

      onProgress?.({ phase: "scanning", totalFiles: 0, processedFiles: 0, updatedFiles: 0, indexedChunks: 0 });
      const scannedByFolder = [];
      let totalFiles = 0;
      for (const folder of wanted) {
        if (signal?.aborted) {
          return { scannedFiles: totalFiles, updatedFiles: 0, indexedChunks: 0, aborted: true };
        }
        const files = await scanMarkdownFolderAsync(folder, { signal });
        if (signal?.aborted) {
          return { scannedFiles: totalFiles, updatedFiles: 0, indexedChunks: 0, aborted: true };
        }
        scannedByFolder.push({ folder, files });
        totalFiles += files.length;
      }

      let processedFiles = 0;
      let updatedFiles = 0;
      let indexedChunks = 0;
      onProgress?.({ phase: "indexing", totalFiles, processedFiles, updatedFiles, indexedChunks });

      for (const { folder, files } of scannedByFolder) {
        const existingMap = new Map(listFilesInFolder.all(folder).map((row) => [row.filePath, row]));
        const seenPaths = new Set();

        for (const file of files) {
          if (signal?.aborted) {
            return { scannedFiles: totalFiles, updatedFiles, indexedChunks, aborted: true };
          }
          seenPaths.add(file.filePath);
          const prev = existingMap.get(file.filePath);
          const unchanged = prev && prev.sha256 === file.sha256 && prev.size === file.size;
          if (unchanged) {
            const total = countMarkdownChunks.get(file.filePath)?.count ?? 0;
            if (total === 0 || hasMarkdownWithModel.get(file.filePath, embedder.model)) {
              processedFiles++;
              if (processedFiles % 16 === 0) {
                onProgress?.({ phase: "indexing", totalFiles, processedFiles, updatedFiles, indexedChunks });
                await yieldTurn();
              }
              continue;
            }
          }

          const chunks = chunkMarkdown({ title: file.title, content: file.content });
          const embedded =
            chunks.length > 0
              ? await embedBatchResilient(
                  embedder,
                  chunks.map((c) => `${file.title}\n${c.content}`),
                  signal,
                  retryDelaysMs,
                )
              : [];
          if (signal?.aborted) {
            return { scannedFiles: totalFiles, updatedFiles, indexedChunks, aborted: true };
          }

          db.exec("BEGIN");
          try {
            deleteBySourceId.run("markdown", file.filePath);
            for (let idx = 0; idx < chunks.length; idx++) {
              const item = embedded[idx];
              if (!item?.vec) continue;
              const chunk = chunks[idx];
              const { model, vec } = item;
              upsertChunk.run({
                id: `md:${hashText(file.filePath)}:${idx}`,
                source: "markdown",
                sourceId: file.filePath,
                folder,
                title: file.relativePath,
                heading: chunk.heading,
                content: chunk.content,
                createdAt: new Date(file.mtimeMs).toISOString(),
                model,
                dim: vec.length,
                vec: encodeVector(vec),
              });
              indexedChunks++;
            }
            upsertFile.run({
              folder,
              filePath: file.filePath,
              mtimeMs: file.mtimeMs,
              size: file.size,
              sha256: file.sha256,
              updatedAt: now().toISOString(),
            });
            db.exec("COMMIT");
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
          updatedFiles++;
          processedFiles++;
          onProgress?.({ phase: "indexing", totalFiles, processedFiles, updatedFiles, indexedChunks });
          await yieldTurn();
        }

        // 删除已从磁盘移除的文件索引
        for (const oldPath of existingMap.keys()) {
          if (!seenPaths.has(oldPath)) {
            deleteBySourceId.run("markdown", oldPath);
            deleteFileByPath.run(oldPath);
          }
        }
      }

      return { scannedFiles: totalFiles, updatedFiles, indexedChunks, aborted: false };
    },

    /**
     * 用本次深度思考检索跨时间共振记忆。
     */
    async search({
      text,
      duration = 0,
      excludeId = null,
      minDuration = 20,
      minChars = 60,
      cooldownHours = 24,
      limit = 3,
      threshold = null,
      thresholdLevel = DEFAULT_MEMORY_THRESHOLD,
      embedder,
      now = () => new Date(),
    }) {
      const cleaned = String(text ?? "").trim();
      if (!cleaned) return [];
      if (duration < minDuration && cleaned.length < minChars) return [];

      const query = await embedder.embed(cleaned);
      const currentHash = hashText(cleaned);
      const dismissed = new Set(listDismissed.all(currentHash).map((row) => row.chunkId));
      const cutoffMs = now().getTime() - cooldownHours * 3600 * 1000;
      const minScore = threshold ?? thresholdFor(thresholdLevel, { isLocal: query.isLocal });

      return scoreCandidates({ cleaned, query, minScore, excludeId, cutoffMs, dismissed, limit }).hits;
    },

    /**
     * 设置页测试检索：无冷却期和字数门槛，按当前模型返回 Top N 真实命中与是否达到自动提醒阈值。
     */
    async testSearch({ text, embedder, limit = 3, thresholdLevel = DEFAULT_MEMORY_THRESHOLD }) {
      const cleaned = String(text ?? "").trim();
      if (!cleaned) return { ok: false, error: "请输入要测试检索的句子" };

      const startedAt = performance.now();
      const [query] = await embedder.embedBatch([cleaned], { fallback: false });
      const defaultThreshold = thresholdFor(thresholdLevel, { isLocal: query.isLocal });
      const { scanned, hits } = scoreCandidates({ cleaned, query, minScore: 0, limit });

      return {
        ok: true,
        model: query.model,
        isLocal: Boolean(query.isLocal),
        dim: query.vec.length,
        threshold: defaultThreshold,
        thresholdLevel,
        scanned,
        latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
        hits: hits.map((hit) => ({
          ...hit,
          aboveThreshold: hit.score >= defaultThreshold,
        })),
      };
    },

    /** 记下用户主动标记为“不相关”的命中，避免后续再反复浮现 */
    dismiss(currentText, chunkId, now = () => new Date()) {
      insertDismissed.run(hashText(currentText), chunkId, now().toISOString());
    },

    /** 当前索引统计 */
    stats() {
      const counts = db
        .prepare(
          `SELECT
             count(*) FILTER (WHERE source = 'dictation') AS dictations,
             count(*) FILTER (WHERE source = 'markdown') AS noteChunks
           FROM memory_chunks`,
        )
        .get();
      const files = db.prepare("SELECT count(*) AS count FROM memory_files").get();
      const models = db
        .prepare(
          `SELECT model, dim, count(*) AS chunks
           FROM memory_chunks
           GROUP BY model, dim
           ORDER BY chunks DESC`,
        )
        .all();
      return {
        dictations: counts.dictations ?? 0,
        noteChunks: counts.noteChunks ?? 0,
        noteFiles: files.count ?? 0,
        models: models.map((row) => ({ model: row.model, dim: row.dim, chunks: row.chunks })),
        dbFile,
      };
    },

    /** 清空全部记忆索引（绝不影响用户自己的笔记文件） */
    clear() {
      db.exec("DELETE FROM memory_chunks; DELETE FROM memory_files; DELETE FROM memory_dismissed;");
    },

    close() {
      db.close();
    },
  };
}
