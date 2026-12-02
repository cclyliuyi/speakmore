import assert from "node:assert/strict";
import { test } from "node:test";
import { createTranslator } from "../../../src/i18n/index.mjs";
import { createBarUi } from "../../../src/renderer/bar/bar-ui.mjs";
import { View } from "../../../src/renderer/bar/bar-view.mjs";

globalThis.CSS ??= { escape: (s) => String(s) };

function makeElement(id = "") {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    id,
    hidden: false,
    textContent: "",
    dataset: {},
    children: [],
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: 40,
    offsetHeight: 24,
    offsetParent: null,
    style: { setProperty() {} },
    replaceChildren(...nodes) {
      this.children = nodes;
    },
    append(...nodes) {
      this.children.push(...nodes);
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
    },
    toggleAttribute(name, force) {
      if (force) attrs.set(name, "");
      else attrs.delete(name);
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    querySelector(selector) {
      const match = /\[data-region="([^"]+)"\]/.exec(selector);
      if (!match) return null;
      const target = match[1].replace(/\\/g, "");
      return this.children.find((c) => c?.dataset?.region === target) ?? null;
    },
    insertAdjacentHTML() {},
  };
  return el;
}

function createFakeDocument() {
  const memoryOpen = makeElement("memory-open");
  memoryOpen.dataset.region = "memory:open";
  const memoryClose = makeElement("memory-close");
  memoryClose.dataset.region = "memory:close";
  const memoryHost = makeElement("memory-capsule");
  memoryHost.hidden = true;
  memoryHost.children = [memoryOpen, memoryClose];

  const elements = new Map([
    ["hint", makeElement("hint")],
    ["chip", makeElement("chip")],
    ["preview", makeElement("preview")],
    ["message", makeElement("message")],
    ["memory-capsule", memoryHost],
    ["memory-text", makeElement("memory-text")],
    ["memory-open", memoryOpen],
    ["cancel", makeElement("cancel")],
    ["confirm", makeElement("confirm")],
    ["wave", makeElement("wave")],
    ["think", makeElement("think")],
  ]);

  const body = makeElement("body");
  body.dataset = { view: "hidden", shown: "false", controls: "false" };

  return {
    body,
    memoryHost,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    createElement(tag) {
      return makeElement(tag);
    },
    defaultView: {
      matchMedia: () => ({ matches: false }),
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      performance: { now: () => 0 },
    },
  };
}

test("DONE 打勾期间收到 showMemory 不会取消收尾定时器，打勾结束后无缝展示共振胶囊并支持点击关闭", async () => {
  const doc = createFakeDocument();
  const captured = [];
  const memoryEvents = [];
  let visible = false;

  const ui = createBarUi({
    document: doc,
    host: {
      setVisible(v) {
        visible = v;
      },
      capture(regions) {
        captured.push(regions);
      },
    },
    keys: { keys: ["左 Alt", "C"], escKeys: ["esc"] },
    t: createTranslator("zh-CN"),
    onMemory: (action, capsule) => memoryEvents.push({ action, id: capsule.id }),
  });

  ui.setControls(true);
  ui.show(View.DONE);
  assert.equal(doc.body.dataset.view, View.DONE);
  assert.equal(visible, true);

  // 在 900ms 打勾尚未收尾前到达共振结果
  await new Promise((r) => setTimeout(r, 120));
  ui.showMemory({ id: "a1", summary: "notes/arch.md 也有类似讨论 · 展开" });
  assert.equal(doc.body.dataset.view, View.DONE);

  // 等 900ms 打勾定时结束，应自动切换成 memory 胶囊且不再卡在打勾画面
  await new Promise((r) => setTimeout(r, 950));
  assert.equal(doc.body.dataset.view, "memory");
  assert.equal(doc.memoryHost.hidden, false);
  assert.ok(captured.at(-1)?.some((r) => r.id === "memory:open"));

  // 点击展开后应关闭胶囊并上报动作
  assert.equal(ui.click("memory:open"), true);
  assert.deepEqual(memoryEvents, [{ action: "open", id: "a1" }]);
  assert.equal(doc.memoryHost.hidden, true);
});
