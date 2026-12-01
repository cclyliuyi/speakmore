import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cosineSimilarity,
  createEmbedder,
  decodeVector,
  encodeVector,
  extractTerms,
  hybridScore,
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  localEmbed,
} from "../../src/memory/embedder.mjs";

test("extractTerms 提取中英文词元并过滤常见停用词", () => {
  const terms = extractTerms("这个方案我觉得功耗是最大瓶颈，WebSocket 重连要处理好");
  assert.ok(terms.includes("websocket"));
  assert.ok(terms.includes("功耗"));
  assert.ok(terms.includes("瓶颈"));
  assert.ok(!terms.includes("这个"));
  assert.ok(!terms.includes("觉得"));
});

test("localEmbed 输出 L2 归一化的 512 维向量，相似语义高于无关主题", () => {
  const a = localEmbed("我们需要重新设计音频采样管线，目前功耗和内存占用都是最大瓶颈");
  const b = localEmbed("之前讨论过音频管线方案，功耗限制是核心瓶颈，内存不能超标");
  const c = localEmbed("明天中午记得去超市买牛奶、苹果和全麦面包");

  assert.equal(a.length, LOCAL_EMBED_DIM);
  const scoreAB = hybridScore(
    "我们需要重新设计音频采样管线，目前功耗和内存占用都是最大瓶颈",
    a,
    "之前讨论过音频管线方案，功耗限制是核心瓶颈，内存不能超标",
    b,
    { mode: "local" },
  );
  const scoreAC = hybridScore(
    "我们需要重新设计音频采样管线，目前功耗和内存占用都是最大瓶颈",
    a,
    "明天中午记得去超市买牛奶、苹果和全麦面包",
    c,
    { mode: "local" },
  );
  assert.ok(scoreAB >= 0.25, `相似句得分过低: ${scoreAB}`);
  assert.ok(scoreAC < 0.12, `无关句得分过高: ${scoreAC}`);
  assert.ok(cosineSimilarity(a, a) > 0.99);
});

test("encodeVector 与 decodeVector 往返保持数值一致", () => {
  const vec = localEmbed("测试向量序列化与反序列化");
  const roundtrip = decodeVector(encodeVector(vec));
  assert.equal(roundtrip.length, vec.length);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(roundtrip[i] - vec[i]) < 1e-6);
});

test("createEmbedder 在云端失败时自动回退到本地向量", async () => {
  const warnings = [];
  const embedder = createEmbedder({
    cloud: {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "bge-m3",
      fetch: async () => new Response("error", { status: 503 }),
    },
    log: { warn: (event) => warnings.push(event) },
  });

  const single = await embedder.embed("功耗是最大瓶颈");
  assert.equal(single.model, LOCAL_EMBED_MODEL);
  assert.equal(single.isLocal, true);
  assert.equal(single.vec.length, LOCAL_EMBED_DIM);

  const batch = await embedder.embedBatch(["第一段", "第二段"]);
  assert.equal(batch.length, 2);
  assert.equal(batch[0].isLocal, true);
  assert.equal(warnings.length, 2);
});
