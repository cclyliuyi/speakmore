import { watch } from "node:fs";
import { extname } from "node:path";
import { msg } from "../../i18n/index.mjs";
import {
  compareResonance,
  createEmbedder,
  DEFAULT_MEMORY_THRESHOLD,
  focusExcerpt,
  formatRelativeAge,
  IGNORED_DIRS,
  openMemoryStore,
  parseVoiceSearchCommand,
  summarizeCapsule,
} from "../../memory/index.mjs";

// 跨时间语义共振的应用层编排：连接 memory.db、悬浮条原地细胶囊与不抢焦点记忆卡片。
// 不直接碰 Electron 窗口与文件系统对话框，方便独立单测。

/**
 * @param {object} options
 * @param {string} options.dbFile memory.db 路径
 * @param {() => boolean} options.isEnabled 是否开启跨时间语义共振
 * @param {() => string[]} options.folders 已授权只读扫描的笔记文件夹列表
 * @param {() => Array<{ id: string, text: string, createdAt: string }>} options.readHistory 读取已有语音历史
 * @param {(payload: object | null) => void} options.pushCapsule 向悬浮条推送或收起细胶囊
 * @param {{ isOpen: boolean, show: Function, update: Function, hide: Function }} options.card 记忆卡片窗口
 * @param {(text: string) => Promise<{ ok: boolean }>} options.paste 贴字到当前光标处
 * @param {(text: string) => void} options.copy 复制到剪贴板
 * @param {(req: { system: string, user: string, signal?: AbortSignal }) => Promise<string | null>} [options.complete]
 * @param {{ info?: Function, warn?: Function, error?: Function }} [options.log]
 */
export function createMemoryController({
  dbFile,
  isEnabled,
  folders,
  readHistory,
  pushCapsule,
  card,
  paste,
  copy,
  complete = null,
  openFile = null,
  getEmbedder = null,
  getThresholdLevel = () => DEFAULT_MEMORY_THRESHOLD,
  onProgress = null,
  watchFolders = false,
  watchDebounceMs = 8000,
  autoSyncIntervalMs = 15 * 60 * 1000,
  log = {},
}) {
  const store = openMemoryStore(dbFile);
  const defaultEmbedder = createEmbedder({ log });
  const currentEmbedder = () => (typeof getEmbedder === "function" ? getEmbedder() : defaultEmbedder);

  let active = null;
  let compareAbort = null;
  let closed = false;

  let syncRun = null;
  let syncAbort = null;
  let queuedSync = null;
  let lastNotifyAt = 0;
  let syncStatus = {
    running: false,
    phase: "idle",
    model: null,
    isLocal: true,
    error: null,
    totalFiles: 0,
    processedFiles: 0,
    updatedFiles: 0,
    indexedChunks: 0,
    lastCompleted: null,
  };

  function emitProgress(force = false) {
    const now = Date.now();
    if (!force && now - lastNotifyAt < 350) return;
    lastNotifyAt = now;
    onProgress?.({ ...syncStatus });
  }

  const viewOf = (session) => {
    if (!session || session.hits.length === 0) return null;
    const hit = session.hits[session.index] ?? session.hits[0];
    const compare = session.comparisons.get(hit.id) ?? null;
    return {
      id: session.id,
      index: session.index,
      hits: session.hits.map((item) => {
        const focused = focusExcerpt(item.content, session.currentText);
        return {
          ...item,
          excerpt: focused.text,
          highlights: focused.highlights,
          fullPath: item.source === "markdown" ? item.sourceId : null,
          ageLabel: item.source === "markdown" ? item.title : formatRelativeAge(item.createdAt),
        };
      }),
      compare,
    };
  };

  const watchers = new Map();
  let watchTimer = null;
  let pollTimer = null;

  function shouldTriggerForFile(filename) {
    if (!filename) return true;
    const normalized = String(filename).replaceAll("\\", "/");
    for (const seg of normalized.split("/")) {
      if (!seg) continue;
      if (seg.startsWith(".") || IGNORED_DIRS.has(seg)) return false;
    }
    const ext = extname(normalized).toLowerCase();
    return ext === "" || ext === ".md" || ext === ".markdown";
  }

  function stopAutoSync() {
    clearTimeout(watchTimer);
    watchTimer = null;
    clearInterval(pollTimer);
    pollTimer = null;
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {
        // 关闭旧监听器时忽略已关闭错误
      }
    }
    watchers.clear();
  }

  function close(reason = "close") {
    compareAbort?.abort();
    compareAbort = null;
    if (card.isOpen) card.hide();
    if (active) {
      log.info?.("memory_card_closed", { reason });
      active = null;
    }
  }

  const controller = {
    get open() {
      return card.isOpen;
    },

    async runSync({ includeHistory = true } = {}) {
      if (closed) return { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0 };
      const embedder = currentEmbedder();
      const abort = new AbortController();
      syncAbort = abort;
      syncStatus = {
        running: true,
        phase: "scanning",
        model: embedder.model,
        isLocal: Boolean(embedder.isLocal),
        error: null,
        totalFiles: 0,
        processedFiles: 0,
        updatedFiles: 0,
        indexedChunks: 0,
        lastCompleted: syncStatus.lastCompleted,
      };
      emitProgress(true);
      try {
        if (includeHistory) {
          const histRes = await store.syncHistory(readHistory(), { embedder, signal: abort.signal });
          if (histRes?.aborted || abort.signal.aborted) {
            if (!queuedSync) {
              syncStatus = { ...syncStatus, running: false, phase: "idle", error: null };
              emitProgress(true);
            }
            return { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0, aborted: true };
          }
        }
        const result = await store.syncFolders(folders(), {
          embedder,
          signal: abort.signal,
          onProgress: (progress) => {
            if (abort.signal.aborted) return;
            syncStatus = { ...syncStatus, running: true, ...progress };
            emitProgress(false);
          },
        });
        if (result?.aborted || abort.signal.aborted) {
          if (!queuedSync) {
            syncStatus = { ...syncStatus, running: false, phase: "idle", error: null };
            emitProgress(true);
          }
          return {
            scannedFiles: result.scannedFiles,
            updatedFiles: result.updatedFiles,
            indexedChunks: result.indexedChunks,
            aborted: true,
          };
        }
        const completed = { ...result, model: embedder.model, isLocal: Boolean(embedder.isLocal) };
        syncStatus = {
          running: false,
          phase: "idle",
          model: embedder.model,
          isLocal: Boolean(embedder.isLocal),
          error: null,
          totalFiles: result.scannedFiles,
          processedFiles: result.scannedFiles,
          updatedFiles: result.updatedFiles,
          indexedChunks: result.indexedChunks,
          lastCompleted: completed,
        };
        emitProgress(true);
        return completed;
      } catch (error) {
        if (abort.signal.aborted || error?.name === "AbortError") {
          if (!queuedSync) {
            syncStatus = { ...syncStatus, running: false, phase: "idle", error: null };
            emitProgress(true);
          }
          return { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0, aborted: true };
        }
        const reason = String(error?.message ?? error);
        log.warn?.("memory_sync_failed", { model: embedder.model, error: reason });
        syncStatus = {
          ...syncStatus,
          running: false,
          phase: "error",
          model: embedder.model,
          isLocal: Boolean(embedder.isLocal),
          error: reason,
        };
        emitProgress(true);
        return { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0, error: reason };
      } finally {
        if (syncAbort === abort) syncAbort = null;
      }
    },

    /** 后台全量增量同步历史语音与授权笔记文件夹 */
    async syncAll({ restart = false } = {}) {
      return this.scheduleSync({ includeHistory: true, restart });
    },

    /** 重新扫描已授权的笔记文件夹 */
    async rescanFolders({ restart = false } = {}) {
      return this.scheduleSync({ includeHistory: false, restart });
    },

    /**
     * 后台单飞排队执行同步：已有任务在跑时合并下一次请求；restart=true 时立刻中止旧任务并用最新配置重跑。
     */
    scheduleSync({ includeHistory = true, restart = false } = {}) {
      if (closed) return Promise.resolve({ scannedFiles: 0, updatedFiles: 0, indexedChunks: 0 });
      if (syncRun) {
        queuedSync = { includeHistory: Boolean(queuedSync?.includeHistory || includeHistory) };
        if (restart) syncAbort?.abort();
        return syncRun;
      }
      syncRun = (async () => {
        let next = { includeHistory };
        let lastResult = { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0 };
        while (next && !closed) {
          queuedSync = null;
          lastResult = await this.runSync(next);
          next = queuedSync;
        }
        return lastResult;
      })().finally(() => {
        syncRun = null;
      });
      return syncRun;
    },

    /** 中止当前与排队中的后台同步 */
    cancelSync() {
      queuedSync = null;
      syncAbort?.abort();
      if (!syncRun) {
        syncStatus = { ...syncStatus, running: false, phase: "idle", error: null };
        emitProgress(true);
      }
    },

    syncState() {
      return { ...syncStatus };
    },

    /**
     * 一次听写上屏之后异步跑：先写入本次索引，再检索是否命中跨时间共振。
     */
    async onDelivered({ audioId, kind, text, durationSeconds }) {
      if (closed || kind !== "dictate" || !text || text.trim() === "") return;
      if (!isEnabled()) return;
      try {
        const embedder = currentEmbedder();
        await store.indexDictation({
          id: audioId,
          text,
          createdAt: new Date().toISOString(),
          embedder,
        });
        const hits = await store.search({
          text,
          duration: durationSeconds ?? 0,
          excludeId: audioId,
          thresholdLevel: getThresholdLevel(),
          embedder: currentEmbedder(),
        });
        if (hits.length === 0 || closed || !isEnabled()) return;
        close("replaced");
        active = {
          id: audioId,
          currentText: text,
          hits,
          index: 0,
          comparisons: new Map(),
        };
        pushCapsule({
          id: active.id,
          summary: summarizeCapsule(hits[0]),
        });
        log.info?.("memory_resonance_hit", { audio_id: audioId, hits: hits.length, top_score: hits[0].score });
      } catch (error) {
        log.warn?.("memory_resonance_failed", { error: String(error?.message ?? error) });
      }
    },

    /**
     * 方案 A：识别到“去笔记里找”口令后直接按语义查 Top 5 笔记并弹出卡片，不贴文字到当前输入框。
     */
    async onVoiceCommand({ audioId, text }) {
      if (closed || !isEnabled()) return { handled: false };
      const intent = parseVoiceSearchCommand(text);
      if (!intent) return { handled: false };

      try {
        const res = await store.testSearch({
          text: intent.query,
          embedder: currentEmbedder(),
          limit: 5,
          thresholdLevel: getThresholdLevel(),
        });
        if (!res.ok) {
          return { handled: true, hits: 0, notice: msg("memory.voiceSearch.failed", { reason: res.error }) };
        }
        if (res.scanned === 0 || res.hits.length === 0) {
          return { handled: true, hits: 0, notice: msg("memory.voiceSearch.empty") };
        }
        close("voice_search");
        active = {
          id: audioId ?? `voice-${Date.now()}`,
          currentText: intent.query,
          hits: res.hits,
          index: 0,
          comparisons: new Map(),
        };
        pushCapsule(null);
        card.show(viewOf(active));
        log.info?.("memory_voice_search_hit", {
          audio_id: active.id,
          hits: res.hits.length,
          top_score: res.hits[0].score,
        });
        return {
          handled: true,
          hits: res.hits.length,
          notice: msg("memory.voiceSearch.found", { count: res.hits.length }),
        };
      } catch (error) {
        const reason = String(error?.message ?? error);
        log.warn?.("memory_voice_search_failed", { error: reason });
        return { handled: true, hits: 0, notice: msg("memory.voiceSearch.failed", { reason }) };
      }
    },

    /** 悬浮条原地细胶囊上的点击 */
    onBarAction({ action, id }) {
      if (action !== "open" || !active || active.id !== id) return;
      const view = viewOf(active);
      if (view) card.show(view);
    },

    /** 记忆卡片里的按钮动作 */
    async onCardAction(action) {
      if (!active) return;
      const current = active;
      const hit = current.hits[current.index] ?? current.hits[0];
      if (!hit) return;

      if (action === "close") {
        close("button");
        return;
      }
      if (action === "prev" || action === "next") {
        const delta = action === "prev" ? -1 : 1;
        current.index = (current.index + delta + current.hits.length) % current.hits.length;
        card.update(viewOf(current));
        return;
      }
      if (action === "copy") {
        copy(hit.content);
        return;
      }
      if (action === "openNote") {
        if (hit.source === "markdown" && hit.sourceId && typeof openFile === "function") {
          Promise.resolve(openFile(hit.sourceId)).catch((error) =>
            log.warn?.("memory_open_note_failed", { error: String(error?.message ?? error) }),
          );
          close("open_note");
        }
        return;
      }
      if (action === "append") {
        const result = await paste(`\n${hit.content}`).catch(() => ({ ok: false }));
        if (!result?.ok) copy(hit.content);
        return;
      }
      if (action === "dismiss") {
        store.dismiss(current.currentText, hit.id);
        current.hits = current.hits.filter((item) => item.id !== hit.id);
        if (current.hits.length === 0) {
          close("dismissed");
          return;
        }
        current.index = Math.min(current.index, current.hits.length - 1);
        card.update(viewOf(current));
        return;
      }
      if (action === "compare") {
        const existing = current.comparisons.get(hit.id);
        if (existing && existing.status !== "loading") return;
        compareAbort?.abort();
        compareAbort = new AbortController();
        current.comparisons.set(hit.id, { status: "loading", mode: "local", text: "" });
        card.update(viewOf(current));

        const result = await compareResonance({
          currentText: current.currentText,
          hit,
          complete: typeof complete === "function" ? complete : null,
          signal: compareAbort.signal,
        });
        if (active !== current || compareAbort.signal.aborted) return;
        current.comparisons.set(hit.id, { status: "done", ...result });
        card.update(viewOf(current));
      }
    },

    onOutside() {
      close("outside");
    },

    close,

    stats() {
      return store.stats();
    },

    async testSearch(text) {
      try {
        const res = await store.testSearch({
          text,
          embedder: currentEmbedder(),
          limit: 3,
          thresholdLevel: getThresholdLevel(),
        });
        if (!res.ok) return res;
        return {
          ...res,
          hits: res.hits.map((item) => ({
            ...item,
            ageLabel: item.source === "markdown" ? item.title : formatRelativeAge(item.createdAt),
          })),
        };
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) };
      }
    },

    clear() {
      this.cancelSync();
      close("cleared");
      store.clear();
    },

    /** 同步或停止授权目录的实时文件监听与定期增量扫描兜底 */
    refreshAutoSync() {
      if (!watchFolders || closed || !isEnabled()) {
        stopAutoSync();
        return;
      }
      if (!pollTimer && autoSyncIntervalMs > 0) {
        pollTimer = setInterval(() => {
          if (!closed && isEnabled() && !syncStatus.running && folders().length > 0) {
            controller
              .scheduleSync({ includeHistory: false })
              .catch((error) => log.warn?.("memory_auto_poll_failed", { error: String(error?.message ?? error) }));
          }
        }, autoSyncIntervalMs);
        pollTimer.unref?.();
      }

      const wanted = new Set(folders());
      for (const [folder, watcher] of watchers.entries()) {
        if (!wanted.has(folder)) {
          try {
            watcher.close();
          } catch {
            // 忽略关闭异常
          }
          watchers.delete(folder);
        }
      }

      for (const folder of wanted) {
        if (watchers.has(folder)) continue;
        try {
          const watcher = watch(folder, { recursive: true }, (_event, filename) => {
            if (!shouldTriggerForFile(filename)) return;
            clearTimeout(watchTimer);
            watchTimer = setTimeout(() => {
              watchTimer = null;
              if (!closed && isEnabled()) {
                controller
                  .scheduleSync({ includeHistory: false })
                  .catch((error) => log.warn?.("memory_watch_sync_failed", { error: String(error?.message ?? error) }));
              }
            }, watchDebounceMs);
            watchTimer.unref?.();
          });
          watcher.on("error", (error) => {
            log.warn?.("memory_folder_watch_error", { folder, error: String(error?.message ?? error) });
            try {
              watcher.close();
            } catch {
              // 忽略关闭异常
            }
            watchers.delete(folder);
          });
          watchers.set(folder, watcher);
        } catch (error) {
          // 若平台/目录不支持递归监听，退化为定时增量扫描兜底
          log.warn?.("memory_folder_watch_failed", { folder, error: String(error?.message ?? error) });
        }
      }
    },

    dispose() {
      closed = true;
      stopAutoSync();
      controller.cancelSync();
      close("quit");
      store.close();
    },
  };

  if (watchFolders && isEnabled()) controller.refreshAutoSync();
  return controller;
}
