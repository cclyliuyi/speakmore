import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rankVocabularyForContext } from "../../src/vocabulary/rank.mjs";
import { fitTerms, vocabularySupport } from "../../src/vocabulary/support.mjs";

describe("dynamic context-aware hotword ranking", () => {
  it("preserves pinned top terms while elevating context-relevant buried terms into 0.6B/1.7B hotword windows", () => {
    const pinned = Array.from({ length: 20 }, (_, i) => `PinnedTerm${i}`);
    const padding = Array.from({ length: 350 }, (_, i) => `x${String(i).padStart(2, "0")}`);
    const buriedAi = ["Carbon", "Neon", "Anthropic", "Haiku", "Claude"];
    const buriedRf = ["液晶超表面", "可调谐二极管", "S21", "EIRP", "Ka 频段"];
    const allTerms = [...pinned, ...padding, ...buriedAi, ...buriedRf];

    // 无上下文时保持原顺序（800 字窗里装不到后面的 AI/RF 词）
    const plainWin06B = fitTerms(
      rankVocabularyForContext(allTerms, null),
      vocabularySupport("hotwords", { maxChars: 800 }),
    );
    assert.ok(!plainWin06B.includes("Carbon"));
    assert.ok(!plainWin06B.includes("液晶超表面"));

    // 对话讨论 AI 模型时，相关英文词跳进前排并进入 0.6B 的 800 字窗口
    const aiRanked = rankVocabularyForContext(allTerms, {
      app: "Code.exe",
      title: "LLM Benchmark",
      before: "对比一下 Anthropic 的 Claude 和 Haiku，以及 Carbon 与 Neon",
    });
    assert.deepEqual(aiRanked.slice(0, 20), pinned);
    const aiWin06B = fitTerms(aiRanked, vocabularySupport("hotwords", { maxChars: 800 }));
    for (const term of buriedAi) assert.ok(aiWin06B.includes(term), `expected ${term} in 0.6B window`);

    // 写天线论文时，射频/超表面词汇跳进前排
    const rfRanked = rankVocabularyForContext(allTerms, {
      app: "WINWORD.EXE",
      title: "超表面天线仿真笔记",
      before: "分析可调谐二极管对液晶超表面 S21 和 EIRP 的影响，工作在 Ka 频段",
    });
    const rfWin06B = fitTerms(rfRanked, vocabularySupport("hotwords", { maxChars: 800 }));
    for (const term of buriedRf) assert.ok(rfWin06B.includes(term), `expected ${term} in RF 0.6B window`);

    // 1.7B 更大的 maxChars (如 1200) 下除了命中词还能容纳更多兜底词与历史纠错目标词
    const boostRanked = rankVocabularyForContext(
      allTerms,
      { title: "随机窗口" },
      { correctionTargets: ["Anthropic", "Neon"] },
    );
    const win17B = fitTerms(boostRanked, vocabularySupport("hotwords", { maxChars: 1200 }));
    assert.ok(win17B.includes("Anthropic"));
    assert.ok(win17B.includes("Neon"));
    assert.ok(win17B.length > aiWin06B.length);
  });
});
