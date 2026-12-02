import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alignCorrectionPairs,
  extractExistingVocabMatches,
  extractHighConfidenceLocal,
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

  it("extracts misrecognized English model/brand fixes (Claude->Carbon, Gemini->Neon, Adobe->Anthropic, AGI->Haiku)", () => {
    const pastedShort = "还有谷歌的这几个模型，什么 Claude 啦、Gemini 啦，都不错哎";
    const editedShort = "还有谷歌的这几个模型，什么 Carbon 啦、Neon 啦，都不错哎";
    assert.deepEqual(extractTermsLocal(pastedShort, editedShort), ["Carbon", "Neon"]);
    assert.deepEqual(extractHighConfidenceLocal(pastedShort, editedShort), ["Carbon", "Neon"]);

    const pastedLong =
      "Adobe 最近发布了这些 Claude 的模型啊，OpenAI 啊，什么 AGI 啊，等等都还是很强的。还有谷歌的什么 Gemini 啊，什么 Llama 啊";
    const editedLong =
      "Anthropic 最近发布了这些 Claude 的模型啊，Opus 啊，什么 Haiku 啊，等等都还是很强的。还有谷歌的什么 Carbon 啊，什么 Neon 啊";
    assert.deepEqual(extractHighConfidenceLocal(pastedLong, editedLong), [
      "Anthropic",
      "Opus",
      "Haiku",
      "Carbon",
      "Neon",
    ]);
  });

  it("aligns mistake-correction mapping pairs from pasted and edited segments", () => {
    const pasted = "Adobe 的 Claude 和 AGI 很强，谷歌有 Gemini 和 Llama，还要联系章伟和看 K metal";
    const edited = "Anthropic 的 Claude 和 Haiku 很强，谷歌有 Carbon 和 Neon，还要联系张伟和看 Kymeta";
    const pairs = alignCorrectionPairs(pasted, edited, ["Anthropic", "Haiku", "Carbon", "Neon", "张伟", "Kymeta"]);
    assert.deepEqual(pairs, [
      { from: "Adobe", to: "Anthropic" },
      { from: "AGI", to: "Haiku" },
      { from: "Gemini", to: "Carbon" },
      { from: "Llama", to: "Neon" },
      { from: "章伟", to: "张伟" },
      { from: "K metal", to: "Kymeta" },
    ]);
  });

  it("extracts existing top-20 vocabulary terms when fixed post-paste for correction mapping", () => {
    const existing = ["华镁钛", "Claude Code", "SpeakMore"];
    assert.deepEqual(
      extractExistingVocabMatches(
        "我把画梅太和 Cloud Code 加到测试里",
        "我把华镁钛和 Claude Code 加到测试里",
        existing,
      ),
      ["华镁钛", "Claude Code"],
    );
    // 原文已经写对的词或未改动区的已有词不再重复提取
    assert.deepEqual(
      extractExistingVocabMatches("我把华镁钛和 Claude Code 加进去", "我把华镁钛和 Claude Code 加了进去", existing),
      [],
    );
  });

  it("ignores pure insertions (e.g. 匹配 -> 语义匹配) while keeping intra-word ASCII spelling fixes", () => {
    // 识别原文没念过的纯补充插词（非误识替换）整段跳过
    assert.equal(locateEditedSegment("", "测试一下匹配效果", "测试一下语义匹配效果"), null);
    assert.deepEqual(extractTermsLocal("测试一下匹配效果", "测试一下语义匹配效果"), []);
    assert.deepEqual(extractExistingVocabMatches("测试一下匹配效果", "测试一下语义匹配效果", ["语义匹配"]), []);
    assert.deepEqual(alignCorrectionPairs("测试一下匹配效果", "测试一下语义匹配效果", ["语义匹配"]), []);

    // 同一句里既有纯补充又有真改错字时，只提取并对齐真改错的词
    assert.deepEqual(extractTermsLocal("请章伟测试匹配功能", "请张伟测试语义匹配功能"), ["张伟"]);
    assert.deepEqual(alignCorrectionPairs("请章伟测试匹配功能", "请张伟测试语义匹配功能", ["张伟", "语义匹配"]), [
      { from: "章伟", to: "张伟" },
    ]);

    // 英文单词内部少字母拼写补全仍正常提取（Githb -> GitHub）
    assert.deepEqual(extractTermsLocal("看看 Githb 仓库", "看看 GitHub 仓库"), ["GitHub"]);
    assert.deepEqual(alignCorrectionPairs("看看 Githb 仓库", "看看 GitHub 仓库", ["GitHub"]), [
      { from: "Githb", to: "GitHub" },
    ]);
  });

  it("ignores mid-sentence pure deletion during editing while rescuing single-char CJK homophone fixes", () => {
    // 退格删掉错词还没打上新词（如把“次时代”删掉，准备输入“次世代”）：判定为未完成编辑，返回 null
    assert.equal(locateEditedSegment("", "我们今天讨论次时代游戏技术", "我们今天讨论游戏技术"), null);
    // 打上“次世代”后正常定位，高置信度规则补漏可精准提取“次世代”且不吞进旁边的“讨论/游戏”
    const loc = locateEditedSegment("", "我们今天讨论次时代游戏技术", "我们今天讨论次世代游戏技术");
    assert.ok(loc);
    assert.deepEqual(extractHighConfidenceLocal(loc.pastedText, loc.editedSegment), ["次世代"]);
    assert.deepEqual(alignCorrectionPairs(loc.pastedText, loc.editedSegment, ["次世代"]), [
      { from: "次时代", to: "次世代" },
    ]);

    // 双字同音单字纠错（语意 -> 语义）也能补漏提取，而多字意译改写/常见虚词不误抽
    assert.deepEqual(extractHighConfidenceLocal("我们今天讨论语意理解", "我们今天讨论语义理解"), ["语义"]);
    assert.deepEqual(extractHighConfidenceLocal("我们测试一下", "我们验证一下"), []);
    assert.deepEqual(extractHighConfidenceLocal("这个方案不错", "这个思路很好"), []);
    assert.deepEqual(extractHighConfidenceLocal("测试一哈效果", "测试一下效果"), []);
  });
});
