import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEditTracker } from "../../src/app/edit-tracker.mjs";

const quiet = { info() {}, warn() {} };

function makeMemoryVocab(initial = []) {
  const list = [...initial];
  return {
    terms: () => [...list],
    add(term) {
      list.unshift(term);
      return term;
    },
  };
}

const FAST = {
  initialDelayMs: 5,
  pollIntervalMs: 10,
  idleSettleMs: 30,
  noEditTimeoutMs: 60,
  maxWindowMs: 120,
  modelTimeoutMs: 500,
};

describe("edit tracker", () => {
  it("learns edited name via chat model in local mode and settles after idle pause", async () => {
    let stage = 0;
    const learnedEvents = [];
    const calls = [];
    const vocab = makeMemoryVocab(["OpenAI"]);

    const tracker = createEditTracker({
      readContext: async () => {
        stage += 1;
        if (stage === 1) return { app: "WeChat.exe", title: "项目群", before: "请章伟明天演示" };
        if (stage === 2) return { app: "WeChat.exe", title: "项目群", before: "请章伟明天演示" };
        return { app: "WeChat.exe", title: "项目群", before: "请张伟明天演示" };
      },
      isEnabled: () => true,
      currentRoute: () => ({ mode: "local", polish: { vendor: "deepseek", model: "deepseek-flash" } }),
      keyOf: () => ({ apiKey: "sk-test" }),
      vocabulary: vocab,
      onCall: (call) => calls.push(call),
      onLearned: (added) => learnedEvents.push(added),
      log: quiet,
      createChat: async () => ({
        endpoint: { id: "deepseek", name: "DeepSeek" },
        client: {
          async complete() {
            return {
              text: '["张伟"]',
              problem: null,
              usage: {
                model: "deepseek-flash",
                inputTokens: 20,
                audioTokens: 0,
                cachedTokens: 0,
                outputTokens: 4,
                thinkingTokens: 0,
                costUsd: 0,
              },
            };
          },
        },
      }),
      timings: FAST,
    });

    tracker.track({ audioId: "a1", text: "请章伟明天演示" });
    await new Promise((r) => setTimeout(r, 120));

    assert.deepEqual(vocab.terms(), ["张伟", "OpenAI"]);
    assert.deepEqual(learnedEvents, [["张伟"]]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].audioId, null);
    assert.equal(tracker.isActive(), false);
  });

  it("settles immediately on chat Enter clear or window switch after user edits text", async () => {
    let stage = 0;
    const learnedEvents = [];
    const vocab = makeMemoryVocab();

    const tracker = createEditTracker({
      readContext: async () => {
        stage += 1;
        if (stage === 1) return { app: "WeChat.exe", title: "团队", before: "找司马意沟通" };
        if (stage === 2) return { app: "WeChat.exe", title: "团队", before: "找司马懿沟通" };
        // 第三轮用户按了回车发送，输入框瞬间清空
        return { app: "WeChat.exe", title: "团队", before: "" };
      },
      isEnabled: () => true,
      currentRoute: () => ({ mode: "private" }),
      keyOf: () => null,
      vocabulary: vocab,
      onLearned: (added) => learnedEvents.push(added),
      log: quiet,
      timings: { ...FAST, idleSettleMs: 500 },
    });

    tracker.track({ audioId: "a2", text: "找司马意沟通" });
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(vocab.terms(), ["司马懿"]);
    assert.deepEqual(learnedEvents, [["司马懿"]]);
  });

  it("does not make network calls in private mode and falls back locally if online model errors", async () => {
    let chatCalled = false;
    let stage = 0;
    const vocabPrivate = makeMemoryVocab();
    const privateTracker = createEditTracker({
      readContext: async () => {
        stage += 1;
        return stage === 1
          ? { app: "notepad.exe", title: "note", before: "测试 Speakmore" }
          : { app: "notepad.exe", title: "note", before: "测试 SpeakMore" };
      },
      isEnabled: () => true,
      currentRoute: () => ({ mode: "private" }),
      keyOf: () => ({ apiKey: "sk" }),
      vocabulary: vocabPrivate,
      log: quiet,
      createChat: async () => {
        chatCalled = true;
        throw new Error("should not call");
      },
      timings: FAST,
    });
    privateTracker.track({ audioId: "p1", text: "测试 Speakmore" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(chatCalled, false);
    assert.deepEqual(vocabPrivate.terms(), ["SpeakMore"]);

    // 在线模型报错时自动回落到本地抽取
    let stage2 = 0;
    const vocabFallback = makeMemoryVocab();
    const fallbackTracker = createEditTracker({
      readContext: async () => {
        stage2 += 1;
        return stage2 === 1
          ? { app: "notepad.exe", title: "note", before: "让章伟看看" }
          : { app: "notepad.exe", title: "note", before: "让张伟看看" };
      },
      isEnabled: () => true,
      currentRoute: () => ({ mode: "local", polish: { vendor: "deepseek", model: "deepseek-flash" } }),
      keyOf: () => ({ apiKey: "sk" }),
      vocabulary: vocabFallback,
      log: quiet,
      createChat: async () => {
        throw new Error("network down");
      },
      timings: FAST,
    });
    fallbackTracker.track({ audioId: "f1", text: "让章伟看看" });
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(vocabFallback.terms(), ["张伟"]);
  });

  it("cancels cleanly when a new dictation starts before settling", async () => {
    const vocab = makeMemoryVocab();
    let stage = 0;
    const tracker = createEditTracker({
      readContext: async () => {
        stage += 1;
        return stage === 1
          ? { app: "notepad.exe", title: "note", before: "让章伟看看" }
          : { app: "notepad.exe", title: "note", before: "让张伟看看" };
      },
      isEnabled: () => true,
      currentRoute: () => ({ mode: "private" }),
      keyOf: () => null,
      vocabulary: vocab,
      log: quiet,
      timings: FAST,
    });
    tracker.track({ audioId: "c1", text: "让章伟看看" });
    tracker.cancel("new_dictation");
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(vocab.terms(), []);
    assert.equal(tracker.isActive(), false);
  });
});
