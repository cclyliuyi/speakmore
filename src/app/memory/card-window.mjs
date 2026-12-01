import { join } from "node:path";
import { floatAboveAll, floatingWindowOptions, showAboveAll } from "../on-top.mjs";

// 跨时间语义共振的记忆卡片窗口：透明、置顶、不抢焦点，由小帮手截下卡片按钮及卡片外点击。
// 定位在屏幕可用区域的底部居中（紧贴悬浮条上方）。

const PAD = 32;
const CARD_WIDTH = 448;
const INITIAL_HEIGHT = 560;
const BOTTOM_OFFSET = 64;
const CAPTURE_REFRESH_MS = 5 * 60_000;

/**
 * @param {object} options
 * @param {typeof import("electron").BrowserWindow} options.BrowserWindow
 * @param {import("electron").Screen} options.screen
 * @param {import("electron").IpcMain} options.ipcMain
 * @param {string} options.sourceDir
 * @param {object} options.webPreferences
 * @param {boolean} options.windows
 * @param {(regions: object[] | null) => void} options.capture
 * @param {(action: string) => void} options.onAct
 * @param {() => void} options.onGone
 * @param {{ info: Function, warn: Function, error: Function }} options.log
 */
export function createMemoryCardWindow({
  BrowserWindow,
  screen,
  ipcMain,
  sourceDir,
  webPreferences,
  windows,
  capture,
  onAct,
  onGone,
  log,
}) {
  const window = new BrowserWindow({
    width: CARD_WIDTH + 2 * PAD,
    height: INITIAL_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    focusable: false,
    webPreferences,
    ...floatingWindowOptions({ mac: !windows }),
  });
  window.setIgnoreMouseEvents(true, { forward: true });
  floatAboveAll(window, { mac: !windows });
  window.loadFile(join(sourceDir, "renderer", "memory", "card.html"));

  let open = false;
  let refreshTimer = null;
  let captured = null;

  const send = (channel, payload) => {
    if (!window.isDestroyed()) window.webContents.send(channel, payload);
  };

  function toScreen({ id, x, y, width, height }) {
    const origin = window.getBounds();
    const rect = { x: origin.x + x, y: origin.y + y, width, height };
    return { id, ...(windows ? screen.dipToScreenRect(window, rect) : rect) };
  }

  function place(height) {
    const { workArea } = screen.getPrimaryDisplay();
    const winWidth = CARD_WIDTH + 2 * PAD;
    const winHeight = Math.ceil(height + 2 * PAD);
    const x = Math.round(workArea.x + (workArea.width - winWidth) / 2);
    const y = Math.max(workArea.y, Math.round(workArea.y + workArea.height - winHeight - BOTTOM_OFFSET));
    window.setBounds({ x, y, width: winWidth, height: winHeight });
    if (!window.isVisible()) showAboveAll(window);
  }

  function stopRefresh() {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }

  ipcMain.on("memory:card-layout", (event, layout) => {
    if (event.sender !== window.webContents || !open) return;
    if (!Number.isFinite(layout?.height) || !Array.isArray(layout.regions)) {
      log.error("memory_card_layout_invalid", { type: typeof layout });
      return;
    }
    place(layout.height);
    captured = layout.regions.map(toScreen);
    capture(captured);
    if (!refreshTimer) refreshTimer = setInterval(() => captured && capture(captured), CAPTURE_REFRESH_MS);
  });

  ipcMain.on("memory:card-act", (event, action) => {
    if (event.sender !== window.webContents || typeof action !== "string") return;
    onAct(action);
  });

  ipcMain.on("memory:card-scroll", (event, on) => {
    if (event.sender !== window.webContents || window.isDestroyed()) return;
    window.setIgnoreMouseEvents(!on, { forward: true });
  });

  window.webContents.on("render-process-gone", (_event, details) => {
    log.error("memory_card_gone", { reason: details.reason });
    open = false;
    capture(null);
    onGone();
    if (!window.isDestroyed()) window.webContents.reload();
  });

  return {
    get isOpen() {
      return open;
    },
    show(view) {
      open = true;
      window.setIgnoreMouseEvents(true, { forward: true });
      send("memory:card-view", view);
    },
    update(view) {
      if (!open) return;
      send("memory:card-view", view);
    },
    hide() {
      if (!open) return;
      open = false;
      captured = null;
      stopRefresh();
      capture(null);
      if (!window.isDestroyed()) {
        window.hide();
        window.setIgnoreMouseEvents(true, { forward: true });
      }
      send("memory:card-view", null);
    },
    click(id) {
      send("memory:card-click", id);
    },
    localeChanged(locale) {
      send("locale:changed", locale);
    },
    destroy() {
      stopRefresh();
      if (!window.isDestroyed()) window.destroy();
    },
  };
}
