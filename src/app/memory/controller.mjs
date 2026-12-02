import {
  compareResonance,
  createEmbedder,
  formatRelativeAge,
  openMemoryStore,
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
  getEmbedder = null,
  onProgress = null,
  log = {},
}) {
  const store = openMemoryStore(dbFile);
  const defaultEmbedder = createEmbedder({ log });
  const currentEmbedder = () => (typeof getEmbedder === "function" ? getEmbedder() : defaultEmbedder);

  let active = null;
  let compareAbort = null;
  let closed = false;

  let syncRun = null;
  let queuedSync = null;
  let lastNotifyAt = 0;
  let syncStatus = {
    running: false,
    phase: "idle",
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
      hits: session.hits.map((item) => ({
        ...item,
        ageLabel: item.source === "markdown" ? item.title : formatRelativeAge(item.createdAt),
      })),
      compare,
    };
  };

  function close(reason = "close") {
    compareAbort?.abort();
    compareAbort = null;
    if (card.isOpen) card.hide();
    if (active) {
      log.info?.("memory_card_closed", { reason });
      active = null;
    }
  }

  return {
    get open() {
      return card.isOpen;
    },

    async runSync({ includeHistory = true } = {}) {
      if (closed) return { scannedFiles: 0, updatedFiles: 0, indexedChunks: 0 };
      syncStatus = {
        running: true,
        phase: "scanning",
        totalFiles: 0,
        processedFiles: 0,
        updatedFiles: 0,
        indexedChunks: 0,
        lastCompleted: syncStatus.lastCompleted,
      };
      emitProgress(true);
      try {
        const embedder = currentEmbedder();
        if (includeHistory) {
          await store.syncHistory(readHistory(), { embedder });
        }
        const result = await store.syncFolders(folders(), {
          embedder,
          onProgress: (progress) => {
            syncStatus = { ...syncStatus, running: true, ...progress };
            emitProgress(false);
          },
        });
        syncStatus = {
          running: false,
          phase: "idle",
          totalFiles: result.scannedFiles,
          processedFiles: result.scannedFiles,
          updatedFiles: result.updatedFiles,
          indexedChunks: result.indexedChunks,
          lastCompleted: result,
        };
        emitProgress(true);
        return result;
      } catch (error) {
        syncStatus = { ...syncStatus, running: false, phase: "idle" };
        emitProgress(true);
        throw error;
      }
    },

    /** 后台全量增量同步历史语音与授权笔记文件夹 */
    async syncAll() {
      return this.scheduleSync({ includeHistory: true });
    },

    /** 重新扫描已授权的笔记文件夹 */
    async rescanFolders() {
      return this.scheduleSync({ includeHistory: false });
    },

    /**
     * 后台单飞排队执行同步：已有任务在跑时合并下一次请求，立即返回 Promise 供后台等待而不阻塞界面。
     */
    scheduleSync({ includeHistory = true } = {}) {
      if (closed) return Promise.resolve({ scannedFiles: 0, updatedFiles: 0, indexedChunks: 0 });
      if (syncRun) {
        queuedSync = { includeHistory: Boolean(queuedSync?.includeHistory || includeHistory) };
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

    clear() {
      close("cleared");
      store.clear();
    },

    dispose() {
      closed = true;
      close("quit");
      store.close();
    },
  };
}
