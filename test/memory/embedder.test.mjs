import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cosineSimilarity,
  createEmbedder,
  decodeVector,
  encodeVector,
  extractTerms,
  hybridScore,
  isFatalCloudConfigError,
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  localEmbed,
  sanitizeEmbedInput,
  testCloudEmbedding,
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

test("testCloudEmbedding 返回向量维度与耗时，且出错时不泄露 API Key", async () => {
  const missing = await testCloudEmbedding({ baseUrl: "", model: "bge-m3", apiKey: "sk-1" });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /API 地址/);

  const okRes = await testCloudEmbedding({
    baseUrl: "https://api.example.com/v1/",
    model: "BAAI/bge-m3",
    apiKey: "sk-secret",
    fetch: async (url, init) => {
      assert.equal(url, "https://api.example.com/v1/embeddings");
      assert.equal(init.headers.Authorization, "Bearer sk-secret");
      return Response.json({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }] });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dim, 4);
  assert.ok(okRes.latencyMs >= 1);

  const errRes = await testCloudEmbedding({
    baseUrl: "https://api.example.com/v1",
    model: "BAAI/bge-m3",
    apiKey: "sk-secret-leak",
    fetch: async () => new Response(JSON.stringify({ error: { message: "bad key sk-secret-leak" } }), { status: 401 }),
  });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error, /HTTP 401/);
  assert.ok(!errRes.error.includes("sk-secret-leak"));
});

test("cloud embedBatch 自动按 16 条分批，且 fallback=false 时显式抛错并保留 status/脱敏密钥", async () => {
  const batchSizes = [];
  const embedder = createEmbedder({
    cloud: {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-secret-batch",
      model: "Qwen/Qwen3-Embedding-0.6B",
      fetch: async (_url, init) => {
        const { input } = JSON.parse(init.body);
        batchSizes.push(input.length);
        return Response.json({
          data: input.map((_, index) => ({ index, embedding: [index + 1, 0.5] })),
        });
      },
    },
  });

  const texts = Array.from({ length: 35 }, (_, i) => `文本片段 ${i}`);
  const vecs = await embedder.embedBatch(texts, { fallback: false });
  assert.equal(vecs.length, 35);
  assert.deepEqual(batchSizes, [16, 16, 3]);
  assert.equal(vecs[0].model, "Qwen/Qwen3-Embedding-0.6B");
  assert.equal(vecs[0].isLocal, false);

  const strictFail = createEmbedder({
    cloud: {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-secret-xyz",
      model: "missing-model",
      fetch: async () =>
        new Response(JSON.stringify({ error: { message: "Model does not exist (sk-secret-xyz)" } }), { status: 400 }),
    },
  });
  await assert.rejects(
    () => strictFail.embedBatch(["a", "b"], { fallback: false }),
    (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /HTTP 400/);
      assert.ok(!error.message.includes("sk-secret-xyz"));
      return true;
    },
  );

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => strictFail.embedBatch(["a"], { signal: ac.signal, fallback: true }), {
    name: "AbortError",
  });
});

test("sanitizeEmbedInput 剔除控制字符与内嵌图片 base64；isFatalCloudConfigError 区分配置错误与输入参数 400/429", () => {
  const dirty = `正文开头\u0001![img](data:image/png;base64,AAAA1234==)\n\n${"x".repeat(500)}`;
  const clean = sanitizeEmbedInput(dirty, 60);
  assert.ok(!clean.includes("data:image"));
  assert.ok(!clean.includes("\u0001"));
  assert.ok([...clean].length <= 60);

  assert.equal(isFatalCloudConfigError({ status: 401, message: "HTTP 401：Unauthorized" }), true);
  assert.equal(isFatalCloudConfigError({ status: 400, message: "HTTP 400：Model does not exist." }), true);
  assert.equal(
    isFatalCloudConfigError({ status: 400, message: "HTTP 400：The parameter is invalid. Please check again." }),
    false,
  );
  assert.equal(isFatalCloudConfigError({ status: 429, message: "HTTP 429：Rate limit" }), false);
});
