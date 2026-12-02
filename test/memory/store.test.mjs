import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createEmbedder } from "../../src/memory/embedder.mjs";
import { openMemoryStore } from "../../src/memory/store.mjs";

let dir;
let store;
const embedder = createEmbedder();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-memory-store-"));
  store = openMemoryStore(join(dir, "data", "memory.db"));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("检索历史语音：遵循冷却期、短句过滤、排除当前条与 dismiss 负反馈", async () => {
  const now = new Date("2026-12-01T12:00:00.000Z");
  await store.syncHistory(
    [
      {
        id: "old-arch",
        text: "端侧语音模型长期运行必须控制功耗上限，电池续航和发热是最大瓶颈，建议空闲自动释放模型内存",
        createdAt: "2026-11-10T10:00:00.000Z", // 21 天前
      },
      {
        id: "recent-arch",
        text: "端侧语音模型长期运行必须控制功耗上限，电池续航和发热是最大瓶颈",
        createdAt: "2026-12-01T10:00:00.000Z", // 2 小时前（冷却期内）
      },
    ],
    { embedder },
  );

  const query = "这次端侧语音模型改造，我们需要把功耗上限、电池续航和发热瓶颈重点压下来";

  // 短句不触发
  const tooShort = await store.search({ text: "功耗瓶颈", duration: 4, embedder, now: () => now });
  assert.equal(tooShort.length, 0);

  // 长口述只命中 21 天前，跳过 2 小时内的近期记录
  const hits = await store.search({
    text: query,
    duration: 32,
    excludeId: "cur-1",
    embedder,
    now: () => now,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sourceId, "old-arch");
  assert.ok(hits[0].score >= 0.34);

  // 标记不相关后不再出现
  store.dismiss(query, hits[0].id, () => now);
  const afterDismiss = await store.search({
    text: query,
    duration: 32,
    excludeId: "cur-1",
    embedder,
    now: () => now,
  });
  assert.equal(afterDismiss.length, 0);
});

test("syncFolders 增量索引授权笔记目录、清理已删除文件与移除的目录，且 clear 不碰原笔记", async () => {
  const vault = join(dir, "vault");
  mkdirSync(vault, { recursive: true });
  const noteA = join(vault, "a.md");
  const noteB = join(vault, "b.md");
  writeFileSync(noteA, "# 数据库选型\n\n本地存储优先采用 SQLite WAL 模式，避免并发读写锁死和引入原生编译依赖。");
  writeFileSync(noteB, "# 备份策略\n\n每天凌晨自动压缩归档重要配置并保留最近七天的校验快照。");

  const first = await store.syncFolders([vault], { embedder });
  assert.equal(first.scannedFiles, 2);
  assert.equal(first.updatedFiles, 2);
  assert.equal(store.stats().noteFiles, 2);

  // 未改动文件时增量跳过
  const second = await store.syncFolders([vault], { embedder });
  assert.equal(second.updatedFiles, 0);

  // 说话撞中本地笔记
  const hits = await store.search({
    text: "我觉得本地存储还是直接用 SQLite WAL 模式比较稳妥，不要引入额外的原生编译依赖",
    duration: 28,
    embedder,
  });
  assert.ok(hits.some((h) => h.source === "markdown" && h.title === "a.md"));

  // 切换到云端 Embedding 模型后，即使原文件没改动也自动用新模型重算向量
  const cloudEmbedder = createEmbedder({
    cloud: {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "BAAI/bge-m3",
      fetch: async (_url, init) => {
        const { input } = JSON.parse(init.body);
        const texts = Array.isArray(input) ? input : [input];
        return Response.json({
          data: texts.map((_, index) => ({ index, embedding: [0.6, 0.8, 0, 0] })),
        });
      },
    },
  });
  const switched = await store.syncFolders([vault], { embedder: cloudEmbedder });
  assert.equal(switched.updatedFiles, 2);
  assert.deepEqual(store.stats().models, [{ model: "BAAI/bge-m3", dim: 4, chunks: 2 }]);

  // 从磁盘删除 b.md 后同步，索引跟着清理
  rmSync(noteB);
  await store.syncFolders([vault], { embedder: cloudEmbedder });
  assert.equal(store.stats().noteFiles, 1);

  // clear 只清空索引，不删原笔记 noteA
  store.clear();
  assert.equal(store.stats().noteChunks, 0);
  assert.equal(store.stats().noteFiles, 0);
});

test("syncFolders 支持 AbortSignal 中途取消且保留原有索引完整", async () => {
  const vault = join(dir, "vault-abort");
  mkdirSync(vault, { recursive: true });
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(vault, `f-${i}.md`), `# 笔记 ${i}\n\n这是一段用于验证可中止同步的长文本内容 ${i}。`);
  }
  const ac = new AbortController();
  let calls = 0;
  const slowEmbedder = {
    model: "slow-cloud",
    isLocal: false,
    async embed(t) {
      return { model: "slow-cloud", vec: embedder.embed(t), isLocal: false };
    },
    async embedBatch(texts) {
      calls++;
      if (calls === 2) ac.abort();
      return texts.map(() => ({ model: "slow-cloud", vec: new Float32Array([1, 0, 0, 0]), isLocal: false }));
    },
  };
  const res = await store.syncFolders([vault], { embedder: slowEmbedder, signal: ac.signal });
  assert.equal(res.aborted, true);
  assert.equal(calls, 2);
  assert.equal(store.stats().noteFiles, 1);
});

test("按当前 model+dim 在 SQL 过滤候选且云端默认阈值 0.62 生效；testSearch 返回 Top3 与阈值判定", async () => {
  const vault = join(dir, "vault-mixed");
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(vault, "arch.md"), "# 端侧音频架构\n\n功耗与内存占用是端侧音频采样链路的首要工程约束。");
  writeFileSync(join(vault, "other.md"), "# 采购清单\n\n本周采购咖啡豆、过滤纸和手冲壶温度计，顺便核对物流单号。");

  // 先用本地模型索引，制造 local-hash-v1 历史片段
  await store.syncFolders([vault], { embedder });

  // 再单独追加云端模型向量：[1, 0, 0, 0] vs [0.68, 0.7332, 0, 0] 余弦相似度约为 0.68（大于 0.62、小于旧的 0.78）
  const cloudDocs = {
    arch: [0.68, Math.sqrt(1 - 0.68 * 0.68), 0, 0],
    other: [0.2, Math.sqrt(1 - 0.2 * 0.2), 0, 0],
  };
  const cloudEmbedder = {
    model: "Qwen/Qwen3-Embedding-0.6B",
    isLocal: false,
    async embed(text) {
      if (text.includes("端侧") && text.includes("测试检索")) {
        return { model: "Qwen/Qwen3-Embedding-0.6B", vec: new Float32Array([1, 0, 0, 0]), isLocal: false };
      }
      const vec = text.includes("端侧音频") ? cloudDocs.arch : cloudDocs.other;
      return { model: "Qwen/Qwen3-Embedding-0.6B", vec: new Float32Array(vec), isLocal: false };
    },
    async embedBatch(texts) {
      return Promise.all(texts.map((t) => this.embed(t)));
    },
  };

  await store.syncFolders([vault], { embedder: cloudEmbedder });
  // 再插入一条只存在于 local-hash-v1 下的记录，验证云端检索不被无关模型干扰
  await store.indexDictation({
    id: "local-only",
    text: "测试检索端侧音频架构功耗与内存占用瓶颈的本地旧模型记录",
    createdAt: "2026-10-01T00:00:00.000Z",
    embedder,
  });

  const hits = await store.search({
    text: "测试检索一下端侧音频架构相关的历史笔记与功耗约束，看看这次能不能达到触发阈值",
    duration: 28,
    embedder: cloudEmbedder,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "arch.md");
  assert.ok(hits[0].score >= 0.62 && hits[0].score < 0.78);

  const probe = await store.testSearch({
    text: "测试检索一下端侧音频架构",
    embedder: cloudEmbedder,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.model, "Qwen/Qwen3-Embedding-0.6B");
  assert.equal(probe.dim, 4);
  assert.equal(probe.threshold, 0.62);
  assert.equal(probe.scanned, 2);
  assert.equal(probe.hits.length, 2);
  assert.equal(probe.hits[0].title, "arch.md");
  assert.equal(probe.hits[0].aboveThreshold, true);
  assert.equal(probe.hits[1].title, "other.md");
  assert.equal(probe.hits[1].aboveThreshold, false);
});
