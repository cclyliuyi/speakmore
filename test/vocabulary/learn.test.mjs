import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractTermsLocal,
  learnUserInput,
  locateEditedSegment,
  parseLearnedTerms,
} from "../../src/vocabulary/learn.mjs";

describe("vocabulary learn helpers", () => {
  it("locates edited segment accurately using before/after anchors", () => {
    const loc = locateEditedSegment(
      "下午安排：",
      "请章伟和司马意对接 Speakmore",
      "下午安排：请张伟和司马懿对接 SpeakMore，明天同步",
      "，明天同步",
    );
    assert.ok(loc);
    assert.equal(loc.editedSegment, "请张伟和司马懿对接 SpeakMore");
  });

  it("rejects unchanged text, pure append, pure delete, punctuation-only edit, and full rewrite", () => {
    assert.equal(locateEditedSegment("前缀：", "这是原文", "前缀：这是原文"), null);
    // 纯末尾续写
    assert.equal(locateEditedSegment("前缀：", "今天开会", "前缀：今天开会，然后吃饭"), null);
    // 纯删减
    assert.equal(locateEditedSegment("前缀：", "今天下午开会", "前缀：下午开会"), null);
    // 纯标点/空格
    assert.equal(locateEditedSegment("前缀：", "今天开会。", "前缀：今天开会！"), null);
    // 整句重写 (> 60% 改动)
    assert.equal(locateEditedSegment("", "明天一起去吃饭", "算了不去了改天再说"), null);
  });

  it("extracts full Chinese personal names (single & compound surnames) and mixed tech terms offline", () => {
    assert.deepEqual(extractTermsLocal("请章伟明天联系司马意", "请张伟明天联系司马懿"), ["张伟", "司马懿"]);
    assert.deepEqual(extractTermsLocal("找张唯确认一下", "找张伟确认一下"), ["张伟"]);
    assert.deepEqual(extractTermsLocal("看看 get hub 上的 Speakmore", "看看 GitHub 上的 SpeakMore"), [
      "GitHub",
      "SpeakMore",
    ]);
    // 不会抽成单字
    const terms = extractTermsLocal("请章伟今天过来", "请张伟今天过来");
    assert.deepEqual(terms, ["张伟"]);
    assert.ok(terms.every((t) => [...t].length >= 2));
  });

  it("validates and filters LLM learned terms strictly against editedSegment and existing vocabulary", () => {
    const pastedText = "让章伟在 get hub 看一下";
    const editedSegment = "让张伟在 GitHub 看一下";
    const raw = '```json\n["张伟", "张", "GitHub", "看一下", "张伟", "瞎编的词", "123"]\n```';
    assert.deepEqual(parseLearnedTerms(raw, { pastedText, editedSegment, existingTerms: ["github"] }), ["张伟"]);
    assert.deepEqual(parseLearnedTerms("[]", { pastedText, editedSegment }), []);
    assert.deepEqual(parseLearnedTerms("not json", { pastedText, editedSegment }), []);

    const prompt = learnUserInput({ pastedText, editedSegment });
    assert.match(prompt, /<识别原文>/);
    assert.match(prompt, /<用户修改后>/);
  });
});
