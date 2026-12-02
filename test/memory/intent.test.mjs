import assert from "node:assert/strict";
import { test } from "node:test";
import { parseVoiceSearchCommand } from "../../src/memory/intent.mjs";

test("parseVoiceSearchCommand 识别去笔记里查找的语音口令并剥离前缀套话", () => {
  const sample = "去我的笔记里找一下有没有电磁空间、具身智能相关的，当时说过一些天线方面东西的";
  const parsed = parseVoiceSearchCommand(sample);
  assert.ok(parsed);
  assert.equal(parsed.query, "电磁空间、具身智能相关的，当时说过一些天线方面东西的");

  const polite = parseVoiceSearchCommand("哎，帮我查一下我笔记里面关于端侧功耗优化的笔记");
  assert.ok(polite);
  assert.equal(polite.query, "端侧功耗优化的笔记");

  const verbFirst = parseVoiceSearchCommand("帮我找一下本地知识库里有关低功耗蓝牙的方案。");
  assert.ok(verbFirst);
  assert.equal(verbFirst.query, "低功耗蓝牙的方案");
});

test("parseVoiceSearchCommand 不误触普通口述与空内容口令", () => {
  assert.equal(parseVoiceSearchCommand("我今天整理了一下我的笔记，把语音识别的提示词优化了一下"), null);
  assert.equal(parseVoiceSearchCommand("请记得把刚才开会的纪要发到我的笔记里面"), null);
  assert.equal(parseVoiceSearchCommand("去我的笔记里找一下"), null);
  assert.equal(parseVoiceSearchCommand(""), null);
});
