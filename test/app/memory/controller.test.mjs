import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createMemoryController } from "../../../src/app/memory/controller.mjs";

let dir;
let controller;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sm-memory-ctrl-"));
});

afterEach(() => {
  controller?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

test("完整闭环：上屏撞库推送细胶囊 → 点击展开记忆卡片 → 一键对比差异 → 补充到输入框 → 不相关关闭", async () => {
  const capsules = [];
  const cardViews = [];
  const pasted = [];
  const copied = [];
  let cardOpen = false;

  controller = createMemoryController({
    dbFile: join(dir, "data", "memory.db"),
    isEnabled: () => true,
    folders: () => [],
    readHistory: () => [
      {
        id: "hist-old",
        text: "端侧语音架构必须控制功耗和内存上限，否则笔记本电池续航撑不住，绝对不能常驻大模型",
        createdAt: new Date(Date.now() - 21 * 86400 * 1000).toISOString(),
      },
    ],
    pushCapsule: (payload) => capsules.push(payload),
    card: {
      get isOpen() {
        return cardOpen;
      },
      show(view) {
        cardOpen = true;
        cardViews.push(view);
      },
      update(view) {
        cardViews.push(view);
      },
      hide() {
        cardOpen = false;
      },
    },
    paste: async (text) => {
      pasted.push(text);
      return { ok: true };
    },
    copy: (text) => copied.push(text),
    complete: async () => "1. 延续与共识：端侧架构控制。\n2. 变化：关注冷启动。\n3. 遗漏约束：不能常驻大模型。",
  });

  await controller.syncAll();

  await controller.onDelivered({
    audioId: "cur-1",
    kind: "dictate",
    text: "这次端侧语音架构我想优化一下冷启动耗时，同时注意控制功耗和内存上限以免影响电池续航",
    durationSeconds: 32,
  });

  assert.equal(capsules.length, 1);
  assert.match(capsules[0].summary, /3 周前你也提过类似想法/);

  controller.onBarAction({ action: "open", id: capsules[0].id });
  assert.equal(controller.open, true);
  assert.equal(cardViews.at(-1).hits[0].sourceId, "hist-old");

  await controller.onCardAction("compare");
  assert.equal(cardViews.at(-1).compare.status, "done");
  assert.equal(cardViews.at(-1).compare.mode, "llm");
  assert.match(cardViews.at(-1).compare.text, /不能常驻大模型/);

  await controller.onCardAction("append");
  assert.equal(pasted.length, 1);
  assert.match(pasted[0], /绝对不能常驻大模型/);

  await controller.onCardAction("copy");
  assert.equal(copied.length, 1);

  await controller.onCardAction("dismiss");
  assert.equal(controller.open, false);
});

test("scheduleSync 后台单飞队列并发合并与实时进度上报", async () => {
  const vault = join(dir, "vault");
  mkdirSync(vault, { recursive: true });
  for (let i = 0; i < 4; i++) {
    writeFileSync(
      join(vault, `n-${i}.md`),
      `# 笔记 ${i}\n\n这是一段用于验证后台分片进度回调与非阻塞队列的笔记内容 ${i}。`,
    );
  }
  const progressEvents = [];
  controller = createMemoryController({
    dbFile: join(dir, "data", "memory.db"),
    isEnabled: () => true,
    folders: () => [vault],
    readHistory: () => [],
    pushCapsule: () => {},
    card: { isOpen: false, show() {}, update() {}, hide() {} },
    paste: async () => ({ ok: true }),
    copy: () => {},
    onProgress: (state) => progressEvents.push(state),
  });

  const p1 = controller.scheduleSync({ includeHistory: false });
  const p2 = controller.scheduleSync({ includeHistory: false });
  const result = await Promise.all([p1, p2]);
  assert.equal(result[0].scannedFiles, 4);
  assert.ok(progressEvents.some((e) => e.running === true));
  assert.equal(progressEvents.at(-1).running, false);
  assert.equal(controller.syncState().running, false);
});
