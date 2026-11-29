import { createChatClient } from "../server/chat/client.mjs";
import { normalizeContext } from "../server/context.mjs";
import { createMeter } from "../server/refine/meter.mjs";
import {
  extractTermsLocal,
  LEARN_SYSTEM_PROMPT,
  learnUserInput,
  locateEditedSegment,
  parseLearnedTerms,
} from "../vocabulary/learn.mjs";
import { normalizeTerm, termKey } from "../vocabulary/terms.mjs";

// 贴字后编辑跟踪与自动词典学习（类似 Typeless 的自动记忆用户改错）：
// 1. 只在刚刚完成语音输入粘贴（且功能开启）时短时观察聚焦的输入框（最多约 15 秒）；
// 2. 检测到用户手动修改了刚刚贴入的那一段（例如改对了中文姓/名、英文专有名词），在用户停顿、切换窗口或回车发送后
//    抽取修正后的完整词条，自动写进本机词典（vocabulary.json）；
// 3. 在数据隐私模式下严格只做本机规则抽取，不发任何网络请求；在线模式下请求失败也会回落到本机抽取。

const DEFAULT_TIMINGS = Object.freeze({
  initialDelayMs: 250,
  pollIntervalMs: 900,
  idleSettleMs: 3500,
  noEditTimeoutMs: 10_000,
  maxWindowMs: 15_000,
  modelTimeoutMs: 4_000,
});

const fullTextOf = (ctx) => `${ctx.before ?? ""}${ctx.selected ?? ""}${ctx.after ?? ""}`;

function filterAgainstExisting(candidates, existingTerms) {
  const existing = new Set(existingTerms.map((t) => termKey(normalizeTerm(t))));
  const out = [];
  for (const term of candidates) {
    const clean = normalizeTerm(term);
    if (!clean) continue;
    const key = termKey(clean);
    if (existing.has(key)) continue;
    existing.add(key);
    out.push(clean);
  }
  return out;
}

async function defaultGenerateGemini({ apiKey, model, systemPrompt, userPrompt, signal }) {
  const { GoogleGenAI } = await import("@google/genai");
  const sdk = new GoogleGenAI({ apiKey });
  const response = await sdk.models.generateContent({
    model,
    contents: userPrompt,
    config: {
      systemInstruction: systemPrompt,
      thinkingConfig: { thinkingLevel: "MINIMAL" },
      abortSignal: signal,
    },
  });
  const text = response?.text ?? "";
  const usage = response?.usageMetadata ?? {};
  const inputTokens = usage.promptTokenCount ?? 0;
  const cachedTokens = usage.cachedContentTokenCount ?? 0;
  const outputTokens = usage.candidatesTokenCount ?? 0;
  const thinkingTokens = usage.thoughtsTokenCount ?? 0;
  return {
    text,
    usage: {
      model,
      inputTokens,
      audioTokens: 0,
      cachedTokens,
      outputTokens,
      thinkingTokens,
      costUsd: null,
    },
  };
}

/**
 * @param {object} deps
 * @param {() => Promise<object | null>} deps.readContext
 * @param {() => boolean} deps.isEnabled
 * @param {() => object} deps.currentRoute
 * @param {(id: string) => { apiKey: string } | null} deps.keyOf
 * @param {{ terms(): readonly string[], add(term: string): string }} deps.vocabulary
 * @param {(call: object) => void} [deps.onCall]
 * @param {(added: string[]) => void} [deps.onLearned]
 * @param {{ info: Function, warn: Function }} deps.log
 * @param {typeof createChatClient} [deps.createChat]
 * @param {typeof defaultGenerateGemini} [deps.generateGemini]
 * @param {() => number} [deps.now]
 * @param {typeof globalThis.setTimeout} [deps.setTimer]
 * @param {typeof globalThis.clearTimeout} [deps.clearTimer]
 * @param {Partial<typeof DEFAULT_TIMINGS>} [deps.timings]
 */
export function createEditTracker({
  readContext,
  isEnabled,
  currentRoute,
  keyOf,
  vocabulary,
  onCall = () => {},
  onLearned = () => {},
  log,
  createChat = createChatClient,
  generateGemini = defaultGenerateGemini,
  now = () => Date.now(),
  setTimer = globalThis.setTimeout,
  clearTimer = globalThis.clearTimeout,
  timings = {},
}) {
  const cfg = { ...DEFAULT_TIMINGS, ...timings };
  let active = null;

  function cancel(reason = "cancelled") {
    if (!active) return;
    active.aborted = true;
    if (active.timer !== null) {
      clearTimer(active.timer);
      active.timer = null;
    }
    active.abortController.abort(new Error(reason));
    active = null;
  }

  const sleep = (ms, session) =>
    new Promise((resolve) => {
      if (session.aborted) {
        resolve(false);
        return;
      }
      session.timer = setTimer(() => {
        session.timer = null;
        resolve(!session.aborted);
      }, ms);
    });

  async function extractWithRoute({ pastedText, editedSegment, existingTerms, signal }) {
    const route = currentRoute?.();
    if (!route || route.mode === "private") {
      return {
        terms: filterAgainstExisting(extractTermsLocal(pastedText, editedSegment), existingTerms),
        usedModel: false,
      };
    }

    const requestTimeout = AbortSignal.timeout(cfg.modelTimeoutMs);
    const combinedSignal = AbortSignal.any([signal, requestTimeout]);
    const userPrompt = learnUserInput({ pastedText, editedSegment });

    try {
      let rawText = "";
      if (route.mode === "local" && route.polish) {
        const key = keyOf(route.polish.vendor)?.apiKey;
        if (key && (route.polish.vendor !== "custom" || route.customUrl)) {
          const { endpoint, client } = await createChat({
            choice: route.polish,
            customUrl: route.customUrl ?? null,
            customParams: route.customParams ?? null,
            apiKey: key,
          });
          const metered = createMeter({ provider: endpoint, log, onCall });
          const reply = await metered("dictation", null, () =>
            client.complete({ system: LEARN_SYSTEM_PROMPT, user: userPrompt, signal: combinedSignal }),
          );
          rawText = reply?.text ?? "";
        }
      } else if (route.mode === "native" && route.model) {
        if (route.model.provider === "gemini") {
          const key = keyOf("gemini")?.apiKey;
          if (key) {
            const metered = createMeter({ provider: { id: "gemini", name: "Gemini" }, log, onCall });
            const reply = await metered("dictation", null, () =>
              generateGemini({
                apiKey: key,
                model: route.model.model,
                systemPrompt: LEARN_SYSTEM_PROMPT,
                userPrompt,
                signal: combinedSignal,
              }),
            );
            rawText = reply?.text ?? "";
          }
        } else if (route.model.provider === "bailian") {
          const key = keyOf("bailian")?.apiKey;
          if (key) {
            const { endpoint, client } = await createChat({
              choice: { vendor: "bailian", model: "qwen3.8-flash" },
              apiKey: key,
            });
            const metered = createMeter({ provider: endpoint, log, onCall });
            const reply = await metered("dictation", null, () =>
              client.complete({ system: LEARN_SYSTEM_PROMPT, user: userPrompt, signal: combinedSignal }),
            );
            rawText = reply?.text ?? "";
          }
        }
      }

      if (rawText) {
        return {
          terms: parseLearnedTerms(rawText, { pastedText, editedSegment, existingTerms }),
          usedModel: true,
        };
      }
    } catch (error) {
      if (!signal.aborted) {
        log.warn("auto_learn_model_failed", { error: String(error?.message ?? error).slice(0, 200) });
      }
    }

    return {
      terms: filterAgainstExisting(extractTermsLocal(pastedText, editedSegment), existingTerms),
      usedModel: false,
    };
  }

  async function settle({ pasted, anchorBefore, anchorAfter, latestCurrentText, session }) {
    if (session.aborted) return;
    const loc = locateEditedSegment(anchorBefore, pasted, latestCurrentText, anchorAfter);
    if (!loc) return;

    let existingTerms = [];
    try {
      existingTerms = vocabulary.terms();
    } catch (error) {
      log.warn("auto_learn_vocabulary_unreadable", { error: String(error?.message ?? error) });
      return;
    }

    const { terms, usedModel } = await extractWithRoute({
      pastedText: loc.pastedText,
      editedSegment: loc.editedSegment,
      existingTerms,
      signal: session.abortController.signal,
    });
    if (session.aborted || terms.length === 0) return;

    const added = [];
    // add() 会把新词放在最前面；倒序添加使列表里的先后顺序与识别顺序一致
    for (const term of [...terms].reverse()) {
      try {
        const stored = vocabulary.add(term);
        added.unshift(stored);
      } catch (error) {
        log.warn("auto_learn_add_skipped", { reason: error?.problem?.key ?? error?.code ?? error?.name });
      }
    }
    if (added.length > 0) {
      // 日志只记数量与方式，绝不记学到的具体词条
      log.info("vocabulary_learned", { count: added.length, source: usedModel ? "model" : "local" });
      onLearned(added);
    }
  }

  async function runSession(session, pastedText) {
    try {
      const ok = await sleep(cfg.initialDelayMs, session);
      if (!ok) return;

      const rawBase = await readContext();
      const baseline = normalizeContext(rawBase);
      if (session.aborted || !baseline) return;

      const pasted = pastedText.replace(/\r\n?/g, "\n").trim();
      const baseFull = fullTextOf(baseline);
      // 必须能在贴字后的聚焦文本框里找到本次贴入的内容，找不到则说明应用不支持 UIA 读字或已发送，静默结束
      let idx = (baseline.before ?? "").lastIndexOf(pasted);
      if (idx === -1) idx = baseFull.lastIndexOf(pasted);
      if (idx === -1) return;

      const anchorBefore = baseFull.slice(0, idx);
      const anchorAfter = baseFull.slice(idx + pasted.length);
      const startedAt = now();
      let dirty = false;
      let lastEditAt = startedAt;
      let lastSeenFull = baseFull;
      let latestEditedFull = baseFull;

      while (!session.aborted) {
        const woke = await sleep(cfg.pollIntervalMs, session);
        if (!woke) return;

        const rawCtx = await readContext();
        const ctx = normalizeContext(rawCtx);
        if (session.aborted) return;

        // 切换到了别的窗口或应用：若已编辑则立即结算，否则安静退出
        if (!ctx || ctx.app !== baseline.app || ctx.title !== baseline.title) {
          if (dirty) {
            await settle({ pasted, anchorBefore, anchorAfter, latestCurrentText: latestEditedFull, session });
          }
          return;
        }

        const currentFull = fullTextOf(ctx);
        // 聊天框改完错直接回车发送（输入框瞬间清空）：立即按清空前那份改动学习
        if (dirty && currentFull.trim() === "") {
          await settle({ pasted, anchorBefore, anchorAfter, latestCurrentText: latestEditedFull, session });
          return;
        }

        const elapsed = now() - startedAt;
        if (currentFull !== lastSeenFull) {
          lastSeenFull = currentFull;
          if (locateEditedSegment(anchorBefore, pasted, currentFull, anchorAfter)) {
            dirty = true;
            lastEditAt = now();
            latestEditedFull = currentFull;
          }
        }

        if (dirty && (now() - lastEditAt >= cfg.idleSettleMs || elapsed >= cfg.maxWindowMs)) {
          await settle({ pasted, anchorBefore, anchorAfter, latestCurrentText: latestEditedFull, session });
          return;
        }
        if (!dirty && elapsed >= cfg.noEditTimeoutMs) return;
      }
    } catch (error) {
      if (!session.aborted) {
        log.warn("edit_tracker_failed", { error: String(error?.message ?? error) });
      }
    } finally {
      if (active === session) active = null;
    }
  }

  return {
    /** 开始跟踪刚刚贴进输入框的文字；前一次未结束的跟踪立即取消。 */
    track({ audioId = null, text }) {
      cancel("new_session");
      if (!isEnabled()) return;
      const clean = String(text ?? "").trim();
      if (clean.length < 2 || clean.length > 600) return;

      const session = {
        audioId,
        aborted: false,
        abortController: new AbortController(),
        timer: null,
      };
      active = session;
      void runSession(session, clean);
    },

    cancel,

    /** 仅测试用：判断当前是否仍在观察中 */
    isActive: () => active !== null,
  };
}
