import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { focusExcerpt } from "../../src/memory/excerpt.mjs";
import { chunkMarkdown, scanMarkdownFolder, scanMarkdownFolderAsync } from "../../src/memory/markdown.mjs";

let vaultDir;
beforeEach(() => {
  vaultDir = mkdtempSync(join(tmpdir(), "sm-obsidian-vault-"));
});
afterEach(() => rmSync(vaultDir, { recursive: true, force: true }));

function snapshotTree(root) {
  const records = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = statSync(full);
      records.push(`${full}:${entry.isDirectory() ? "d" : "f"}:${st.size}:${st.mtimeMs}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return records.sort();
}

test("scanMarkdownFolder 仅只读扫描 .md/.markdown，跳过 .obsidian/.git/.trash 且绝不写入或修改任何文件", () => {
  mkdirSync(join(vaultDir, ".obsidian"), { recursive: true });
  mkdirSync(join(vaultDir, ".git"), { recursive: true });
  mkdirSync(join(vaultDir, ".trash"), { recursive: true });
  mkdirSync(join(vaultDir, "architecture"), { recursive: true });

  writeFileSync(join(vaultDir, ".obsidian", "workspace.md"), "# 内部配置不该被扫");
  writeFileSync(join(vaultDir, ".git", "HEAD.md"), "# git 内部");
  writeFileSync(join(vaultDir, ".trash", "deleted.md"), "# 已删除笔记");
  writeFileSync(join(vaultDir, "architecture", "audio-pipeline.md"), "# 音频架构\n\n功耗与延迟是端侧推理的核心约束。");
  writeFileSync(join(vaultDir, "notes.markdown"), "这是一篇 markdown 扩展名的有效技术笔记，讨论缓存策略。");
  writeFileSync(join(vaultDir, "image.png"), "not-markdown");

  const before = snapshotTree(vaultDir);
  const found = scanMarkdownFolder(vaultDir);
  const after = snapshotTree(vaultDir);

  assert.deepEqual(after, before, "扫描操作不得新增、删除或修改用户笔记目录中的任何文件");
  assert.deepEqual(found.map((f) => f.relativePath).sort(), ["architecture/audio-pipeline.md", "notes.markdown"]);
});

test("scanMarkdownFolderAsync 非阻塞异步扫描与同步结果一致且零修改原目录", async () => {
  mkdirSync(join(vaultDir, "sub"), { recursive: true });
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(vaultDir, "sub", `note-${i}.md`), `# 笔记 ${i}\n\n这是第 ${i} 篇足够长的测试笔记正文内容。`);
  }
  const before = snapshotTree(vaultDir);
  const asyncFound = await scanMarkdownFolderAsync(vaultDir, { yieldEvery: 2 });
  const after = snapshotTree(vaultDir);
  assert.deepEqual(after, before);
  assert.equal(asyncFound.length, 6);
});

test("chunkMarkdown 剔除 YAML frontmatter 并按标题保留章节名称", () => {
  const content = `---
tags: [architecture, embedded]
created: 2026-10-01
---

# 端侧推理笔记

这里是前言介绍，说明为什么要把模型放到端侧运行以降低云端成本和延迟。

## 功耗约束

在低功耗设备上持续推理时，热设计和功耗上限是第一瓶颈，必须做按需唤醒。
`;
  const chunks = chunkMarkdown({ title: "端侧推理笔记", content });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].heading, "端侧推理笔记");
  assert.ok(!chunks[0].content.includes("tags:"));
  assert.equal(chunks[1].heading, "功耗约束");
  assert.match(chunks[1].content, /^功耗约束：/);
});

test("chunkMarkdown 与 focusExcerpt 自动清理 BOM、标签行与 Dataview 属性并定位到关键词所在段", () => {
  const raw = `\uFEFF
---
tags: [obsidian, ai]
---
#ai #电磁空间 #笔记
source:: https://example.com
![[diagram.png]]

这里是开头很长的无关废话介绍，主要讲了一些背景寒暄和今天天气。

到了后面这一段才真正开始讨论：电磁空间中的具身智能需要结合超表面天线阵列的波束成形约束来实现低功耗感知。

最后再写一点收尾总结，感谢大家的阅读与反馈。`;

  const chunks = chunkMarkdown({ title: "研究记录", content: raw, maxChars: 900 });
  assert.equal(chunks.length, 1);
  assert.ok(!chunks[0].content.includes("#ai #电磁空间"));
  assert.ok(!chunks[0].content.includes("source::"));
  assert.ok(!chunks[0].content.includes("diagram.png"));

  const focused = focusExcerpt(raw, "电磁空间 具身智能 天线", { maxChars: 130 });
  assert.match(focused.text, /电磁空间/);
  assert.match(focused.text, /天线/);
  assert.ok(!focused.text.includes("#ai"));
  assert.ok(!focused.text.includes("source::"));
  assert.ok(focused.highlights.includes("电磁"));
  assert.ok(focused.highlights.includes("天线"));
});
