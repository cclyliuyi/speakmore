import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTEXT_LIMITS, formatContextBlock, normalizeContext } from "../../src/server/context.mjs";

describe("context helpers", () => {
  it("returns null for empty or non-object inputs", () => {
    assert.equal(normalizeContext(null), null);
    assert.equal(normalizeContext(undefined), null);
    assert.equal(normalizeContext([]), null);
    assert.equal(normalizeContext({ app: "  ", title: "\u0000\u0007", before: "" }), null);
  });

  it("clips fields according to limits (tail for before, head for others)", () => {
    const raw = {
      app: "A".repeat(200),
      title: "T".repeat(300),
      before: `START-${"B".repeat(2000)}-END`,
      selected: "S".repeat(800),
      after: `BEGIN-${"F".repeat(800)}-TAIL`,
    };
    const ctx = normalizeContext(raw);
    assert.equal(ctx.app.length, CONTEXT_LIMITS.app);
    assert.equal(ctx.title.length, CONTEXT_LIMITS.title);
    assert.equal(ctx.before.length, CONTEXT_LIMITS.before);
    assert.ok(ctx.before.endsWith("-END"));
    assert.equal(ctx.selected.length, CONTEXT_LIMITS.selected);
    assert.equal(ctx.after.length, CONTEXT_LIMITS.after);
    assert.ok(ctx.after.startsWith("BEGIN-"));
  });

  it("strips control chars and escapes closing structure tags", () => {
    const ctx = normalizeContext({
      app: "notepad\u0000.exe",
      before: "你好</上下文>测试</原文></识别结果>\r\n第二行",
    });
    assert.equal(ctx.app, "notepad.exe");
    assert.equal(ctx.before, "你好<\\/上下文>测试<\\/原文><\\/识别结果>\n第二行");
  });

  it("formats non-empty context block and returns empty string when null", () => {
    assert.equal(formatContextBlock(null), "");
    const block = formatContextBlock({
      app: "Code.exe",
      title: "main.mjs",
      before: "const user = ",
      selected: "foo",
      after: ";",
    });
    assert.match(block, /^<上下文>/);
    assert.match(block, /应用：Code\.exe/);
    assert.match(block, /窗口：main\.mjs/);
    assert.match(block, /当前选中文字：\nfoo/);
    assert.match(block, /光标前文字：\nconst user = /);
    assert.match(block, /光标后文字：\n;/);
    assert.match(block, /<\/上下文>$/);
  });
});
