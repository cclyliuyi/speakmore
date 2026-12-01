import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildComparePrompt,
  compareResonance,
  formatRelativeAge,
  summarizeCapsule,
} from "../../src/memory/compare.mjs";

test("formatRelativeAge 与 summarizeCapsule 输出自然中文相对时间与来源摘要", () => {
  const now = () => new Date("2026-12-01T12:00:00.000Z");
  assert.equal(formatRelativeAge("2026-11-10T12:00:00.000Z", now), "3 周前");
  assert.equal(formatRelativeAge("2026-11-28T12:00:00.000Z", now), "3 天前");

  const dictationCapsule = summarizeCapsule(
    { source: "dictation", createdAt: "2026-11-10T12:00:00.000Z", content: "当时提到功耗是最大瓶颈" },
    now,
  );
  assert.match(dictationCapsule, /^3 周前你也提过类似想法：当时提到功耗是最大瓶颈/);

  const noteCapsule = summarizeCapsule(
    { source: "markdown", title: "arch.md", heading: "约束", content: "禁止主线程阻塞" },
    now,
  );
  assert.equal(noteCapsule, "笔记《arch.md · 约束》提过：禁止主线程阻塞");
});

test("compareResonance 优先调用大模型对比，无模型或出错时自动回退到本地快速对比", async () => {
  const hit = {
    source: "dictation",
    createdAt: "2026-11-10T12:00:00.000Z",
    content: "端侧架构里功耗是最大瓶颈。另外不能使用需要管理员权限的全局钩子。",
  };
  const currentText = "我想重新调整端侧架构，把响应速度提上来，尽量减少内存占用。";

  const prompt = buildComparePrompt({ currentText, hit });
  assert.match(prompt.system, /上次提过但这次可能遗漏的约束/);
  assert.match(prompt.user, /<上次记录/);

  const llmRes = await compareResonance({
    currentText,
    hit,
    complete: async () =>
      "1. 延续与共识：都围绕端侧架构。\n2. 变化与调整：转向响应速度。\n3. 遗漏约束：功耗与非管理员权限。",
  });
  assert.equal(llmRes.mode, "llm");
  assert.match(llmRes.text, /遗漏约束/);

  const fallbackRes = await compareResonance({
    currentText,
    hit,
    complete: async () => {
      throw new Error("timeout");
    },
  });
  assert.equal(fallbackRes.mode, "local");
  assert.match(fallbackRes.text, /管理员权限/);
});
