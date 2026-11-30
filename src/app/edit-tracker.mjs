import { createChatClient } from "../server/chat/client.mjs";
import { normalizeContext } from "../server/context.mjs";
import { createMeter } from "../server/refine/meter.mjs";
import {
  alignCorrectionPairs,
  extractExistingVocabMatches,
  extractHighConfidenceLocal,
  extractTermsLocal,
  LEARN_SYSTEM_PROMPT,
  learnUserInput,
  locateEditedSegment,
  parseLearnedTerms,
} from "../vocabulary/learn.mjs";
import { normalizeTerm, termKey } from "../vocabulary/terms.mjs";

// 贴字后编辑跟踪与自动词典学习：
// 1. 贴入文字后按 200 / 500 / 900 / 1500ms 最多尝试 4 次读取焦点输入框基线，兼容部分应用粘贴上屏略晚或边粘贴边改的情况；
// 2. 在 60 秒观察窗口内检测到手动修改后，用户停顿 1.8 秒、切走窗口、聊天回车发送或立刻开始下一次听写（flush）时结算；
// 3. 在线模式下用当前模型提取完整人名与中英文专有名词；若模型过于保守返回空列表，用高置信度英文/姓氏规则与已有词典热词补漏；
// 4. 新词添加到词典最前面；若该词原本排在词典 20 名之后（本机转写热词窗口带不到），自动提到第 1 位；同步记下错词映射对并经悬浮条通知。

const DEFAULT_TIMINGS = Object.freeze({
  initialDelaysMs: Object.freeze([200, 500, 900, 1500]),
  pollIntervalMs: 350,
  idleSettleMs: 1800,
  noEditTimeoutMs: 30_000,
  maxWindowMs: 60_000,
  modelTimeoutMs: 5_000,
});

const PROMOTE_PROTECT_TOP = 20;

const fullTextOf = (ctx) => `${ctx.before ?? ""}${ctx.selected ?? ""}${ctx.after ?? ""}`;

function findPastedSpan(baseline, pasted, { allowFuzzy = false } = {}) {
  const before = baseline.before ?? "";
  const full = fullTextOf(baseline);
  let idx = before.lastIndexOf(pasted);
  const matchLen = pasted.length;
  if (idx === -1) idx = full.lastIndexOf(pasted);
  if (idx !== -1) {
    return {
      anchorBefore: full.slice(0, idx),
      anchorAfter: full.slice(idx + matchLen),
      baseFull: full,
      pastedNormalized: pasted,
      alreadyEdited: false,
    };
  }
  // 部分编辑器会把换行或连续空格合并掉；降级匹配压缩空白后的片段
  const compact = pasted.replace(/\s+/g, " ");
  const normFull = full.replace(/\s+/g, " ");
  const normIdx = normFull.lastIndexOf(compact);
  if (normIdx !== -1) {
    return {
      anchorBefore: normFull.slice(0, normIdx),
      anchorAfter: normFull.slice(normIdx + compact.length),
      baseFull: normFull,
      pastedNormalized: compact,
      alreadyEdited: false,
    };
  }
  // 长句粘贴后用户手速很快（在 200-1500ms 取基线窗口内已改了几个字）时，用首尾各 10 字作锚点兜底捕获
  if (allowFuzzy && pasted.length >= 16) {
    const head = pasted.slice(0, 10);
    const tail = pasted.slice(-10);
    const headPos = full.lastIndexOf(head);
    if (headPos !== -1) {
      const tailPos = full.indexOf(tail, headPos + head.length);
      return {
        anchorBefore: full.slice(0, headPos),
        anchorAfter: tailPos !== -1 ? full.slice(tailPos + tail.length) : (baseline.after ?? ""),
        baseFull: full,
        pastedNormalized: pasted,
        alreadyEdited: true,
      };
    }
    const tailPos = full.lastIndexOf(tail);
    if (tailPos !== -1) {
      const estStart = Math.max(0, tailPos + tail.length - pasted.length);
      return {
        anchorBefore: estStart <= 4 ? "" : full.slice(0, Math.max(0, estStart - 4)),
        anchorAfter: full.slice(tailPos + tail.length),
        baseFull: full,
        pastedNormalized: pasted,
        alreadyEdited: true,
      };
    }
  }
  return null;
}

function filterCandidates(candidates, topExisting) {
  const topKeys = new Set(topExisting.map((t) => termKey(normalizeTerm(t))));
  const seen = new Set();
  const out = [];
  for (const raw of candidates) {
    const clean = normalizeTerm(raw);
    if (!clean) continue;
    const key = termKey(clean);
    if (topKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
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
 * @param {{ terms(): readonly string[], add(term: string): string, learn?: (term: string) => { term: string, action: string } }} deps.vocabulary
 * @param {{ record(from: string, to: string): object | null } | null} [deps.corrections]
 * @param {(call: object) => void} [deps.onCall]
 * @param {(added: string[]) => void} [deps.onLearned]
 * @param {{ info: Function, warn: Function }} deps.log
 * @param {typeof createChatClient} [deps.createChat]
 * @param {typeof defaultGenerateGemini} [deps.generateGemini]
 * @param {() => number} [deps.now]
 * @param {typeof globalThis.setTimeout} [deps.setTimer]
 * @param {typeof globalThis.clearTimeout} [deps.clearTimer]
 * @param {Partial<typeof DEFAULT_TIMINGS> & { initialDelayMs?: number }} [deps.timings]
 */
export function createEditTracker({
  readContext,
  isEnabled,
  currentRoute,
  keyOf,
  vocabulary,
  corrections = null,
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
  const initialDelays =
    Array.isArray(timings.initialDelaysMs) && timings.initialDelaysMs.length > 0
      ? timings.initialDelaysMs
      : typeof timings.initialDelayMs === "number"
        ? [timings.initialDelayMs]
        : DEFAULT_TIMINGS.initialDelaysMs;
  const cfg = { ...DEFAULT_TIMINGS, ...timings, initialDelaysMs: initialDelays };

  let active = null;
  const inFlightSettles = new Set();

  function stopPolling(session) {
    session.polling = false;
    if (session.timer !== null) {
      clearTimer(session.timer);
      session.timer = null;
    }
  }

  function cancel(reason = "cancelled") {
    if (active) {
      active.aborted = true;
      stopPolling(active);
      active.abortController.abort(new Error(reason));
      active = null;
    }
    for (const controller of inFlightSettles) controller.abort(new Error(reason));
    inFlightSettles.clear();
  }

  /**
   * 马上结束当前轮询：如果用户已经改过文字（比如改完直接按热键开始下一句），不丢弃改动，转到后台完成抽取；
   * 还没改过字则静默结束。
   */
  function flush(reason = "flushed") {
    const session = active;
    if (!session) return;
    active = null;
    stopPolling(session);
    if (session.aborted) return;
    if (!session.dirty || !session.snapshot) {
      session.aborted = true;
      session.abortController.abort(new Error(reason));
      return;
    }
    const controller = new AbortController();
    inFlightSettles.add(controller);
    void settle({ ...session.snapshot, signal: controller.signal })
      .catch((error) => {
        if (!controller.signal.aborted) {
          log.warn("edit_tracker_flush_failed", { reason, error: String(error?.message ?? error) });
        }
      })
      .finally(() => inFlightSettles.delete(controller));
  }

  const sleep = (ms, session) =>
    new Promise((resolve) => {
      if (session.aborted || !session.polling) {
        resolve(false);
        return;
      }
      session.timer = setTimer(() => {
        session.timer = null;
        resolve(!session.aborted && session.polling);
      }, ms);
    });

  async function extractWithRoute({ pastedText, editedSegment, topProtected, signal }) {
    const route = currentRoute?.();
    if (!route || route.mode === "private") {
      return {
        terms: filterCandidates(extractTermsLocal(pastedText, editedSegment), topProtected),
        source: "local",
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
        const modelTerms = parseLearnedTerms(rawText, { pastedText, editedSegment, existingTerms: topProtected });
        if (modelTerms.length > 0) return { terms: modelTerms, source: "model" };
        // 模型过于保守漏提了明确改错的英文词/姓名时，用高置信度规则补漏
        const rescued = filterCandidates(extractHighConfidenceLocal(pastedText, editedSegment), topProtected);
        if (rescued.length > 0) return { terms: rescued, source: "fallback" };
        return { terms: [], source: "model" };
      }
    } catch (error) {
      if (!signal.aborted) {
        log.warn("auto_learn_model_failed", { error: String(error?.message ?? error).slice(0, 200) });
      }
    }

    return {
      terms: filterCandidates(extractTermsLocal(pastedText, editedSegment), topProtected),
      source: "local",
    };
  }

  async function settle({ audioId, pasted, anchorBefore, anchorAfter, latestCurrentText, signal, reason }) {
    if (signal.aborted) return;
    const loc = locateEditedSegment(anchorBefore, pasted, latestCurrentText, anchorAfter);
    if (!loc) return;

    let existingTerms = [];
    try {
      existingTerms = vocabulary.terms();
    } catch (error) {
      log.warn("auto_learn_vocabulary_unreadable", { error: String(error?.message ?? error) });
      return;
    }

    const topProtected = existingTerms.slice(0, PROMOTE_PROTECT_TOP);
    const { terms, source } = await extractWithRoute({
      pastedText: loc.pastedText,
      editedSegment: loc.editedSegment,
      topProtected,
      signal,
    });
    log.info("edit_tracker_settled", {
      audio_id: audioId,
      reason,
      candidates: terms.length,
      source,
    });
    if (signal.aborted) return;

    const changed = [];
    if (terms.length > 0) {
      // add/learn 会把新词放到最前面；倒序处理使词典顶部的排列与句中出现顺序一致
      for (const term of [...terms].reverse()) {
        try {
          if (typeof vocabulary.learn === "function") {
            const res = vocabulary.learn(term);
            if (res.action === "added" || res.action === "promoted") changed.unshift(res.term);
          } else {
            changed.unshift(vocabulary.add(term));
          }
        } catch (error) {
          log.warn("auto_learn_add_skipped", { reason: error?.problem?.key ?? error?.code ?? error?.name });
        }
      }
    }

    // 即使改成的词本来就在词典前 20 位，依然要抽出“听错 → 改对”映射对供下一跳纠偏并提示用户
    const existingMatches = extractExistingVocabMatches(loc.pastedText, loc.editedSegment, existingTerms);
    const pairTargets = [...changed];
    const targetKeys = new Set(pairTargets.map((t) => termKey(t)));
    for (const term of existingMatches) {
      const k = termKey(term);
      if (targetKeys.has(k)) continue;
      targetKeys.add(k);
      pairTargets.push(term);
    }
    if (changed.length === 0 && pairTargets.length === 0) return;

    const recordedPairs = [];
    if (pairTargets.length > 0 && corrections && typeof corrections.record === "function") {
      const pairs = alignCorrectionPairs(loc.pastedText, loc.editedSegment, pairTargets);
      for (const { from, to } of pairs) {
        try {
          if (corrections.record(from, to)) recordedPairs.push({ from, to });
        } catch (error) {
          log.warn("auto_learn_pair_skipped", { reason: error?.problem?.key ?? error?.code ?? error?.name });
        }
      }
    }

    if (changed.length > 0 || recordedPairs.length > 0) {
      // 日志只记数量与来源，绝不记具体词条
      log.info("vocabulary_learned", { count: changed.length, pairs: recordedPairs.length, source });
      onLearned(changed, recordedPairs);
    }
  }

  async function acquireBaseline(session, pasted) {
    let prevDelay = 0;
    let lastBaseline = null;
    for (let attempt = 0; attempt < cfg.initialDelaysMs.length; attempt += 1) {
      const targetAt = cfg.initialDelaysMs[attempt];
      const waitMs = Math.max(0, targetAt - prevDelay);
      prevDelay = targetAt;
      if (!(await sleep(waitMs, session))) return null;

      const rawBase = await readContext();
      const baseline = normalizeContext(rawBase);
      if (session.aborted || !session.polling) return null;
      if (!baseline) continue;
      lastBaseline = baseline;

      const matched = findPastedSpan(baseline, pasted, { allowFuzzy: attempt === cfg.initialDelaysMs.length - 1 });
      if (matched) return { baseline, ...matched };
    }
    log.info("edit_tracker_baseline_missed", {
      audio_id: session.audioId,
      attempts: cfg.initialDelaysMs.length,
      text_length: pasted.length,
      has_ctx: lastBaseline !== null,
      before_len: lastBaseline?.before?.length ?? 0,
      after_len: lastBaseline?.after?.length ?? 0,
    });
    return null;
  }

  async function runSession(session, pastedText) {
    try {
      const pasted = pastedText.replace(/\r\n?/g, "\n").trim();
      const base = await acquireBaseline(session, pasted);
      if (!base) return;

      const { baseline, anchorBefore, anchorAfter, baseFull, pastedNormalized, alreadyEdited } = base;
      const startedAt = now();
      let lastEditAt = startedAt;
      let lastSeenFull = baseFull;

      const snapshotFor = (latestCurrentText, reason) => ({
        audioId: session.audioId,
        pasted: pastedNormalized,
        anchorBefore,
        anchorAfter,
        latestCurrentText,
        reason,
      });

      if (alreadyEdited && locateEditedSegment(anchorBefore, pastedNormalized, baseFull, anchorAfter)) {
        session.dirty = true;
        session.snapshot = snapshotFor(baseFull, "idle");
      }

      while (!session.aborted && session.polling) {
        if (!(await sleep(cfg.pollIntervalMs, session))) return;

        const rawCtx = await readContext();
        const ctx = normalizeContext(rawCtx);
        if (session.aborted || !session.polling) return;

        // 切走窗口或应用：如果用户刚才改过，立即按最后一版改动结算
        if (!ctx || ctx.app !== baseline.app || ctx.title !== baseline.title) {
          if (session.dirty && session.snapshot) {
            await settle({ ...session.snapshot, reason: "window_switched", signal: session.abortController.signal });
          }
          return;
        }

        const currentFull = fullTextOf(ctx);
        // 聊天软件改完直接回车发送，输入框瞬间清空
        if (session.dirty && currentFull.trim() === "" && session.snapshot) {
          await settle({ ...session.snapshot, reason: "field_cleared", signal: session.abortController.signal });
          return;
        }

        const elapsed = now() - startedAt;
        if (currentFull !== lastSeenFull) {
          lastSeenFull = currentFull;
          if (locateEditedSegment(anchorBefore, pastedNormalized, currentFull, anchorAfter)) {
            session.dirty = true;
            lastEditAt = now();
            session.snapshot = snapshotFor(currentFull, "idle");
          }
        }

        if (session.dirty && session.snapshot) {
          if (now() - lastEditAt >= cfg.idleSettleMs) {
            await settle({ ...session.snapshot, reason: "idle", signal: session.abortController.signal });
            return;
          }
          if (elapsed >= cfg.maxWindowMs) {
            await settle({ ...session.snapshot, reason: "max_window", signal: session.abortController.signal });
            return;
          }
        } else if (elapsed >= cfg.noEditTimeoutMs) {
          return;
        }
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
    /** 开始跟踪刚刚贴进输入框的文字；如果前一次已经修改过还没结算，先刷入后台结算。 */
    track({ audioId = null, text }) {
      flush("superseded");
      if (!isEnabled()) return;
      const clean = String(text ?? "").trim();
      if (clean.length < 2 || clean.length > 600) return;

      const session = {
        audioId,
        aborted: false,
        polling: true,
        dirty: false,
        snapshot: null,
        abortController: new AbortController(),
        timer: null,
      };
      active = session;
      void runSession(session, clean);
    },

    flush,
    cancel,

    /** 仅测试用：判断当前是否仍在轮询观察中 */
    isActive: () => active !== null,
  };
}
