import { LOCALES, SYSTEM_LOCALE } from "../../i18n/index.mjs";
import { fillSelect } from "../shared/dom.mjs";
import { createHotkeyEditor, recordBlocker } from "../shared/hotkey-editor.mjs";
import { t } from "../shared/i18n.mjs";
import { describeError, homeText, keyMissing, permissionDenied, permissionText } from "../shared/setup-text.mjs";
import { createTranslatePane } from "./translate-pane.mjs";

// 设置对话框：原版的"设置中心"，左边一列菜单，按功能分栏：通用（主题、界面语言、开机启动、存储位置、软件更新、源代码）、
// 快捷键（动作目录里的每个动作、悬浮条上的按键提示）、翻译（语音翻译译成哪几种，translate-pane.mjs；划词翻译译成哪一种）、
// 本机模型（下载源、加速、内存）、权限。只有一两行的分栏不单开（原来的划词翻译、关于），设置的分栏越少越好找。
// 识别方式、模型和 key 不在这里：在侧栏的"引擎"一页（engine/）。
// 状态都在主进程，这里只负责画出来和转达用户的操作。

const $ = (id) => document.getElementById(id);

const PANES = ["general", "hotkeys", "translation", "local-models", "permissions"];
/** 上一次看的是哪一页：只是打开设置（侧栏的齿轮、菜单的"设置…"）时回到那一页，照苹果的做法 */
const LAST_PANE = "settings.pane";

/**
 * 还差的东西在哪补：key 在侧栏"引擎"一页的密钥表；权限、小帮手停了在设置的权限页（重新检查在那页）；
 * 装不上的热键在快捷键那一页。几样都差时按这个先后
 * @returns {{ route: "models", tab: "keys" } | { pane: string }}
 */
export function fixTarget(setup) {
  if (keyMissing(setup)) return { route: "models", tab: "keys" };
  if (permissionDenied(setup) || setup.helper === "stopped") return { pane: "permissions" };
  if (hotkeysTroubled(setup)) return { pane: "hotkeys" };
  return { pane: "general" };
}

/** 有动作的组合装不上、或退回了默认 */
const hotkeysTroubled = (setup) => (setup.hotkeyActions ?? []).some((action) => action.problems?.length);

/**
 * 软件更新那一行怎么显示：一句状态（语气、图标）和按钮做什么。按钮总是下一步该做的事：
 * 检查、更新到新版本、重试；进行中不给按。
 * @param {object} update 主进程给的（app/updates.mjs 的 describe）
 * @returns {{ text: string, tone: string, icon: string | null, action: "check" | "start" | null, label: string,
 *   primary: boolean, busy: boolean }}
 */
export function describeUpdate(update, t) {
  const check = t("preferences.update.check");
  const view = { tone: "", icon: null, action: "check", label: check, primary: false, busy: false };
  const { progress, current, latest } = update;
  if (update.fromSource) return { ...view, text: t("preferences.update.fromSource"), action: null };
  if (update.disabled) {
    return { ...view, text: t("preferences.update.disabled", { version: current }), action: null };
  }
  if (progress?.state === "running") {
    const text =
      progress.by === "cli"
        ? t("preferences.update.cliRunning", { version: progress.version ?? "…" })
        : progress.phase === "downloading"
          ? t("preferences.update.downloading", { version: progress.version })
          : progress.phase === "installing"
            ? t("preferences.update.installing")
            : t("preferences.update.checking");
    return { ...view, text, icon: "i-loader-circle", action: null, busy: true };
  }
  if (update.checking) {
    return { ...view, text: t("preferences.update.checking"), icon: "i-loader-circle", busy: true };
  }
  const retry = { tone: "problem", icon: "i-circle-alert", action: "start", label: t("preferences.update.retry") };
  if (update.launchProblem) {
    return { ...view, ...retry, text: t("preferences.update.startFailed", { reason: t.text(update.launchProblem) }) };
  }
  if (progress?.state === "failed") {
    return {
      ...view,
      ...retry,
      primary: true,
      text: t("preferences.update.failed", { problem: t.text(progress.problem) }),
    };
  }
  if (update.available) {
    // 这个 App 自己旧了说"新版本可用"；只是另一份（终端安装的、或者 SpeakMore.app）旧了，说是哪一份
    const { other } = update;
    const text = other
      ? t("preferences.update.otherBehind", {
          copy: t(`update.copies.${other.kind}`),
          current: other.version,
          latest,
        })
      : t("preferences.update.available", { latest, current });
    return {
      ...view,
      text,
      tone: "new",
      icon: "i-download",
      action: "start",
      label: t("preferences.update.updateTo", { version: latest }),
      primary: true,
    };
  }
  if (update.checkProblem) {
    return {
      ...view,
      text: t("preferences.update.checkFailed", { problem: t.text(update.checkProblem) }),
      tone: "problem",
      icon: "i-circle-alert",
    };
  }
  if (update.justUpdated) {
    return {
      ...view,
      text: t("preferences.update.updated", { version: update.justUpdated }),
      tone: "ok",
      icon: "i-check",
    };
  }
  // 还没问到过最新版本（没网、刚装好）：只说现在的版本
  if (latest === null) return { ...view, text: `v${current}` };
  return { ...view, text: t("preferences.update.upToDate", { version: current }), tone: "ok", icon: "i-check" };
}

/** 设置菜单、侧栏的设置图标上要不要标个点：有新版本，或者上一次更新没成（正在更新或禁用更新时不标） */
export const updateFlagged = (update) =>
  Boolean(update) &&
  !update.disabled &&
  update.progress?.state !== "running" &&
  (update.available || update.progress?.state === "failed");

function lastPane() {
  try {
    return localStorage.getItem(LAST_PANE) ?? "general";
  } catch {
    return "general";
  }
}

/**
 * @param {{ refresh: () => Promise<object> }} options refresh：重新问主进程要一份状态，并让整个窗口跟着更新
 */
export function createSettings({ refresh }) {
  const dialog = $("settings");

  function showPane(pane) {
    const name = PANES.includes(pane) ? pane : "general";
    try {
      localStorage.setItem(LAST_PANE, name);
    } catch {
      // 存不下（存储被禁用）只是下次不回到这一页，不影响打开
    }
    for (const section of dialog.querySelectorAll(".pane")) section.hidden = section.dataset.pane !== name;
    for (const item of dialog.querySelectorAll(".menu-item")) {
      if (item.dataset.pane === name) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
  }

  // ---------- 通用：主题、界面语言、开机启动 ----------

  function renderGeneral(setup) {
    fillSelect(
      $("theme"),
      setup.theme.choices.map((id) => [id, t(`themes.${id}.name`)]),
      setup.theme.value,
    );
    // 跟随系统，再列出每种语言（名字用它自己的语言写）
    fillSelect(
      $("language"),
      [[SYSTEM_LOCALE, t("language.system")], ...LOCALES.map(({ id, name }) => [id, name])],
      setup.language.value,
    );
    // 听写成品的中文字形：简体，或者繁体（香港、台湾字形）
    fillSelect(
      $("output-script"),
      setup.outputScript.choices.map((id) => [id, t(`outputScripts.${id}`)]),
      setup.outputScript.value,
    );
    $("open-at-login").checked = setup.openAtLogin.enabled;
    $("open-at-login-row").hidden = !setup.openAtLogin.supported;
    $("dock-icon").checked = setup.dockIcon.shown;
    $("dock-icon-row").hidden = !setup.dockIcon.supported;
    // 录音时在悬浮条上预览暂定文字：只有本机识别能做
    $("live-preview").checked = setup.livePreview;
    $("context-aware").checked = setup.contextAware !== false;
    $("auto-learn").checked = setup.autoLearn !== false;
    $("memory-resurfacing").checked = setup.memoryResurfacing === true;
    renderMemory(setup.memory, setup.memoryResurfacing === true);
  }

  let embedEditorOpen = false;
  let embedDraft = null;
  let wasSyncRunning = false;

  function captureEmbedDraft() {
    embedDraft = {
      mode: $("memory-embed-mode").value,
      url: $("memory-embed-url").value,
      model: $("memory-embed-model").value,
      apiKey: $("memory-embed-key").value,
    };
  }

  function applyEmbedView(embed) {
    const mode = embedEditorOpen && embedDraft ? embedDraft.mode : (embed.mode ?? "local");
    const isApi = mode === "api";
    const configured = Boolean(embed.url && embed.model);
    if (!isApi) {
      $("memory-embed-local-note").hidden = false;
      $("memory-embed-api-summary").hidden = true;
      $("memory-embed-api-fields").hidden = true;
      return;
    }
    $("memory-embed-local-note").hidden = true;
    const showEditor = embedEditorOpen || !configured;
    $("memory-embed-api-summary").hidden = showEditor;
    $("memory-embed-api-fields").hidden = !showEditor;
    if (!showEditor) {
      let host = embed.url;
      try {
        host = new URL(embed.url).host;
      } catch {
        // 保持原始文本
      }
      $("memory-embed-summary-text").textContent = t("preferences.memory.embedConfigured", {
        model: embed.model,
        host,
      });
    }
  }

  const THRESHOLD_PCT = {
    high: { cloud: 78, local: 38 },
    medium: { cloud: 72, local: 30 },
    low: { cloud: 62, local: 22 },
  };

  function formatEmbedEngine(model, isLocal) {
    if (isLocal || !model || model === "local-hash-v1") return t("preferences.memory.engineLocal");
    return t("preferences.memory.engineCloud", { model });
  }

  function renderMemory(memory, enabled) {
    $("memory-config-panel").hidden = !enabled;
    if (!memory) return;
    const baseStats = t("preferences.memory.stats", {
      dictations: memory.stats?.dictations ?? 0,
      files: memory.stats?.noteFiles ?? 0,
      chunks: memory.stats?.noteChunks ?? 0,
    });
    const indexedModels = memory.stats?.models ?? [];
    const primaryModel = indexedModels[0]?.model;
    const statsSuffix =
      indexedModels.length === 0
        ? ""
        : indexedModels.length === 1
          ? t("preferences.memory.statsModel", {
              engine: formatEmbedEngine(primaryModel, primaryModel === "local-hash-v1"),
            })
          : t("preferences.memory.statsMixed", {
              engine: formatEmbedEngine(primaryModel, primaryModel === "local-hash-v1"),
            });
    $("memory-stats").textContent = `${baseStats}${statsSuffix}`;

    const sync = memory.sync ?? {};
    const engineLabel = formatEmbedEngine(sync.model, sync.isLocal);
    if (sync.running) {
      wasSyncRunning = true;
      const note =
        sync.phase === "scanning" || !sync.totalFiles
          ? t("preferences.memory.syncScanning", { engine: engineLabel })
          : t("preferences.memory.syncProgress", {
              engine: engineLabel,
              processed: sync.processedFiles,
              total: sync.totalFiles,
            });
      showNote("memory-note", note);
    } else if (sync.phase === "error" && sync.error) {
      wasSyncRunning = false;
      showNote(
        "memory-note",
        t("preferences.memory.syncError", { engine: engineLabel, reason: sync.error }),
        "problem",
      );
    } else if (wasSyncRunning) {
      wasSyncRunning = false;
      const completedEngine = formatEmbedEngine(
        sync.lastCompleted?.model ?? sync.model,
        sync.lastCompleted?.isLocal ?? sync.isLocal,
      );
      showNote(
        "memory-note",
        t("preferences.memory.scanned", {
          engine: completedEngine,
          files: sync.lastCompleted?.scannedFiles ?? memory.stats?.noteFiles ?? 0,
          updated: sync.lastCompleted?.updatedFiles ?? 0,
        }),
        "ok",
      );
    }

    const embed = memory.embed ?? {};
    const modes = embed.modes ?? ["local", "api"];
    const selectedMode = embedEditorOpen && embedDraft ? embedDraft.mode : (embed.mode ?? "local");
    fillSelect(
      $("memory-embed-mode"),
      modes.map((id) => [id, t(`memoryEmbedModes.${id}`)]),
      selectedMode,
    );
    if (embedEditorOpen && embedDraft) {
      $("memory-embed-url").value = embedDraft.url;
      $("memory-embed-model").value = embedDraft.model;
      $("memory-embed-key").value = embedDraft.apiKey;
    } else {
      $("memory-embed-url").value = embed.url ?? "";
      $("memory-embed-model").value = embed.model ?? "";
      $("memory-embed-key").value = "";
    }
    $("memory-embed-key").placeholder = embed.hasKey
      ? t("preferences.memory.embedKeySaved")
      : t("preferences.memory.embedKeyPlaceholder");
    const hint = $("memory-embed-key-hint");
    if (!embed.hasKey && embed.canReuseCustomKey) {
      hint.textContent = t("preferences.memory.embedKeyReusedHint");
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
    applyEmbedView(embed);

    const threshold = memory.threshold ?? {};
    const thresholdChoices = threshold.choices ?? ["high", "medium", "low"];
    const thresholdValue = threshold.value ?? "medium";
    fillSelect(
      $("memory-threshold"),
      thresholdChoices.map((id) => [id, t(`memoryThresholds.${id}`)]),
      thresholdValue,
    );
    const pct = THRESHOLD_PCT[thresholdValue] ?? THRESHOLD_PCT.medium;
    $("memory-threshold-desc").textContent = t("preferences.memory.thresholdDesc", pct);

    const list = $("memory-folders");
    const folders = memory.folders ?? [];
    if (folders.length === 0) {
      const empty = document.createElement("li");
      empty.className = "memory-folder-empty";
      empty.textContent = t("preferences.memory.empty");
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(
      ...folders.map((folder) => {
        const li = document.createElement("li");
        li.className = "memory-folder-item";
        const code = document.createElement("code");
        code.className = "memory-folder-path";
        code.textContent = folder;
        code.title = folder;
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "button small";
        remove.textContent = t("preferences.memory.removeFolder");
        remove.addEventListener("click", async () => {
          showNote("memory-note", null);
          try {
            await window.speakmore.removeMemoryFolder(folder);
            await refresh();
          } catch (error) {
            showNote("memory-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
          }
        });
        li.append(code, remove);
        return li;
      }),
    );
  }

  // ---------- 快捷键：每个动作的组合、悬浮条上的按键提示 ----------

  const hotkeyEditor = createHotkeyEditor($("hotkey-editor"), { onChanged: refresh });

  function renderHotkeys(setup) {
    hotkeyEditor.render(setup.hotkeyActions, { blocker: recordBlocker(setup) });
    $("bar-hint").checked = setup.barHint === "on";
  }

  // ---------- 语音翻译：译成哪几种 ----------

  const translatePane = createTranslatePane({ refresh });

  // ---------- 划词翻译：译成哪一种 ----------

  function renderLookup(setup) {
    fillSelect(
      $("lookup-to"),
      setup.lookup.choices.map((id) => [id, t(`languages.${id}`)]),
      setup.lookup.to,
    );
  }

  // ---------- 本机模型：下载源、加速、内存 ----------

  function renderLocalModels(setup) {
    fillSelect(
      $("model-source"),
      setup.local.source.choices.map((id) => [id, t(`modelSources.${id}`)]),
      setup.local.source.value,
    );
    fillSelect(
      $("acceleration"),
      setup.local.acceleration.choices.map((id) => [id, t(`accelerations.${id}`)]),
      setup.local.acceleration.value,
    );
    fillSelect(
      $("local-model-memory"),
      setup.local.memory.choices.map((id) => [id, t(`localModelMemories.${id}`)]),
      setup.local.memory.value,
    );
  }

  function showNote(id, message, tone = "") {
    $(id).textContent = t.text(message);
    $(id).dataset.tone = tone;
    $(id).hidden = !message;
  }

  $("theme").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("theme-note", null);
    try {
      const result = await window.speakmore.setTheme(event.target.value);
      showNote("theme-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.themeFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  // 换了语言：主进程把这个窗口按新的语言重新加载，回到这一页；被环境变量盖着时语言不变，留在这里说一句
  $("language").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("language-note", null);
    try {
      const result = await window.speakmore.setLanguage(event.target.value);
      showNote("language-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.languageFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  // 换了字形：存下来就行，悬浮条每次开口现读，下一次听写就按新的
  $("output-script").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("output-script-note", null);
    try {
      const result = await window.speakmore.setOutputScript(event.target.value);
      showNote("output-script-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.outputScriptFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  // 录音时在悬浮条上预览暂定文字：存下来就行，服务端下一次录音现看开关
  $("live-preview").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("live-preview-note", null);
    try {
      const result = await window.speakmore.setLivePreview(event.target.checked);
      showNote("live-preview-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.livePreviewFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("context-aware").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("context-aware-note", null);
    try {
      const result = await window.speakmore.setContextAware(event.target.checked);
      showNote("context-aware-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.contextAwareFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("auto-learn").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("auto-learn-note", null);
    try {
      const result = await window.speakmore.setAutoLearn(event.target.checked);
      showNote("auto-learn-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.autoLearnFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("memory-resurfacing").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("memory-resurfacing-note", null);
    try {
      const result = await window.speakmore.setMemoryResurfacing(event.target.checked);
      showNote("memory-resurfacing-note", result.note ?? null);
    } catch (error) {
      showNote(
        "general-problem",
        t("preferences.memoryResurfacingFailed", { reason: describeError(error) }),
        "problem",
      );
    }
    await refresh();
  });

  $("memory-threshold").addEventListener("change", async (event) => {
    showNote("memory-note", null);
    try {
      await window.speakmore.setMemoryThreshold(event.target.value);
    } catch (error) {
      showNote("memory-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("memory-add-folder").addEventListener("click", async () => {
    showNote("memory-note", t("preferences.memory.scanning"));
    try {
      const result = await window.speakmore.addMemoryFolder();
      if (!result) {
        showNote("memory-note", null);
        return;
      }
      await refresh();
    } catch (error) {
      showNote("memory-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
  });

  $("memory-rescan").addEventListener("click", async () => {
    showNote("memory-note", t("preferences.memory.scanning"));
    try {
      await window.speakmore.rescanMemory();
      await refresh();
    } catch (error) {
      showNote("memory-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
  });

  $("memory-clear").addEventListener("click", async () => {
    showNote("memory-note", null);
    wasSyncRunning = false;
    try {
      await window.speakmore.clearMemoryIndex();
      showNote("memory-note", t("preferences.memory.cleared"));
      await refresh();
    } catch (error) {
      showNote("memory-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
  });

  $("memory-embed-mode").addEventListener("change", async (event) => {
    const mode = event.target.value;
    showNote("memory-embed-note", null);
    if (mode === "api") {
      embedEditorOpen = true;
      captureEmbedDraft();
      applyEmbedView({ mode: "api", url: $("memory-embed-url").value, model: $("memory-embed-model").value });
      return;
    }
    embedEditorOpen = false;
    embedDraft = null;
    applyEmbedView({ mode: "local" });
    try {
      await window.speakmore.saveMemoryEmbed({
        mode: "local",
        url: $("memory-embed-url").value,
        model: $("memory-embed-model").value,
      });
      showNote("memory-embed-note", t("preferences.memory.embedSaved"), "ok");
      await refresh();
    } catch (error) {
      showNote("memory-embed-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
  });

  for (const id of ["memory-embed-url", "memory-embed-model", "memory-embed-key"]) {
    $(id).addEventListener("input", () => {
      embedEditorOpen = true;
      captureEmbedDraft();
    });
  }

  $("memory-embed-edit").addEventListener("click", () => {
    embedEditorOpen = true;
    captureEmbedDraft();
    showNote("memory-embed-note", null);
    applyEmbedView({ mode: "api", url: $("memory-embed-url").value, model: $("memory-embed-model").value });
  });

  $("memory-embed-save").addEventListener("click", async () => {
    showNote("memory-embed-note", null);
    try {
      await window.speakmore.saveMemoryEmbed({
        mode: $("memory-embed-mode").value,
        url: $("memory-embed-url").value,
        model: $("memory-embed-model").value,
        apiKey: $("memory-embed-key").value,
      });
      $("memory-embed-key").value = "";
      embedEditorOpen = false;
      embedDraft = null;
      showNote("memory-embed-note", t("preferences.memory.embedSaved"), "ok");
      await refresh();
    } catch (error) {
      showNote("memory-embed-note", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    }
  });

  async function runEmbedConnectivityTest(btn, payload) {
    btn.disabled = true;
    showNote("memory-embed-note", t("preferences.memory.embedTesting"));
    try {
      const result = await window.speakmore.testMemoryEmbed(payload);
      if (result.ok) {
        showNote(
          "memory-embed-note",
          t("preferences.memory.embedTestOk", { model: result.model, dim: result.dim, ms: result.latencyMs }),
          "ok",
        );
      } else {
        showNote("memory-embed-note", t("preferences.memory.embedTestFailed", { reason: result.error }), "problem");
      }
    } catch (error) {
      showNote(
        "memory-embed-note",
        t("preferences.memory.embedTestFailed", { reason: describeError(error) }),
        "problem",
      );
    } finally {
      btn.disabled = false;
    }
  }

  $("memory-embed-test").addEventListener("click", () =>
    runEmbedConnectivityTest($("memory-embed-test"), {
      url: $("memory-embed-url").value,
      model: $("memory-embed-model").value,
      apiKey: $("memory-embed-key").value,
    }),
  );

  $("memory-embed-summary-test").addEventListener("click", () =>
    runEmbedConnectivityTest($("memory-embed-summary-test"), {}),
  );

  function renderTestSearchResults(hits) {
    const list = $("memory-test-results");
    if (!hits || hits.length === 0) {
      list.replaceChildren();
      list.hidden = true;
      return;
    }
    list.hidden = false;
    list.replaceChildren(
      ...hits.map((hit) => {
        const li = document.createElement("li");
        li.className = "memory-test-item";

        const head = document.createElement("div");
        head.className = "memory-test-head";

        const titleWrap = document.createElement("div");
        titleWrap.className = "memory-test-title";
        const tag = document.createElement("span");
        tag.className = "tag";
        tag.textContent =
          hit.source === "markdown"
            ? t("preferences.memory.testQuerySourceMarkdown")
            : t("preferences.memory.testQuerySourceDictation");
        const titleText = document.createElement("span");
        titleText.className = "memory-test-title-text";
        const label = hit.heading ? `${hit.ageLabel || hit.title} · ${hit.heading}` : hit.ageLabel || hit.title;
        titleText.textContent = label;
        titleText.title = label;
        titleWrap.append(tag, titleText);

        const score = document.createElement("span");
        score.className = "memory-test-score";
        score.dataset.pass = hit.aboveThreshold ? "true" : "false";
        const percent = Math.round((hit.score ?? 0) * 100);
        score.textContent = hit.aboveThreshold
          ? t("preferences.memory.testQueryPass", { percent })
          : t("preferences.memory.testQueryBelow", { percent });

        head.append(titleWrap, score);

        const snippet = document.createElement("p");
        snippet.className = "memory-test-snippet";
        const compact = String(hit.content ?? "")
          .replace(/\s+/g, " ")
          .trim();
        snippet.textContent = compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;

        li.append(head, snippet);
        return li;
      }),
    );
  }

  async function runMemoryTestSearch() {
    const query = $("memory-test-query").value.trim();
    const btn = $("memory-test-run");
    const list = $("memory-test-results");
    list.hidden = true;
    list.replaceChildren();
    if (!query) {
      showNote("memory-test-meta", t("preferences.memory.testQueryPlaceholder"));
      return;
    }
    btn.disabled = true;
    showNote("memory-test-meta", t("preferences.memory.testQuerySearching"));
    try {
      const res = await window.speakmore.testMemorySearch(query);
      if (!res?.ok) {
        showNote("memory-test-meta", t("preferences.memory.failed", { reason: res?.error ?? "" }), "problem");
        return;
      }
      const engine = formatEmbedEngine(res.model, res.isLocal);
      if (res.scanned === 0) {
        showNote("memory-test-meta", t("preferences.memory.testQueryEmptyIndex", { engine }), "problem");
        return;
      }
      const threshold = Math.round((res.threshold ?? 0) * 100);
      const meta = t("preferences.memory.testQueryMeta", {
        engine,
        scanned: res.scanned,
        ms: res.latencyMs,
        threshold,
      });
      if (!res.hits || res.hits.length === 0) {
        showNote("memory-test-meta", `${meta} · ${t("preferences.memory.testQueryNoHit")}`);
        return;
      }
      showNote("memory-test-meta", meta, res.hits[0].aboveThreshold ? "ok" : "");
      renderTestSearchResults(res.hits);
    } catch (error) {
      showNote("memory-test-meta", t("preferences.memory.failed", { reason: describeError(error) }), "problem");
    } finally {
      btn.disabled = false;
    }
  }

  $("memory-test-run").addEventListener("click", runMemoryTestSearch);
  $("memory-test-query").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      runMemoryTestSearch();
    }
  });

  // 程序坞里显示不显示：主进程当场换
  $("dock-icon").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    showNote("dock-icon-note", null);
    try {
      const result = await window.speakmore.setDockIcon(event.target.checked);
      showNote("dock-icon-note", result.note ?? null);
    } catch (error) {
      showNote("general-problem", t("preferences.dockIconFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("lookup-to").addEventListener("change", async (event) => {
    showNote("lookup-problem", null);
    showNote("lookup-note", null);
    try {
      const result = await window.speakmore.setLookupTo(event.target.value);
      if (result.ok === false) {
        showNote("lookup-problem", t("preferences.lookupFailed", { reason: t.text(result.problem) }), "problem");
      } else showNote("lookup-note", result.note ?? null);
    } catch (error) {
      showNote("lookup-problem", t("preferences.lookupFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("model-source").addEventListener("change", async (event) => {
    showNote("local-models-problem", null);
    showNote("source-note", null);
    try {
      const result = await window.speakmore.setModelSource(event.target.value);
      showNote("source-note", result.note ?? null);
    } catch (error) {
      showNote("local-models-problem", t("preferences.sourceFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("acceleration").addEventListener("change", async (event) => {
    showNote("local-models-problem", null);
    showNote("acceleration-note", null);
    try {
      const result = await window.speakmore.setAcceleration(event.target.value);
      showNote("acceleration-note", result.note ?? null);
    } catch (error) {
      showNote(
        "local-models-problem",
        t("preferences.accelerationFailed", { reason: describeError(error) }),
        "problem",
      );
    }
    await refresh();
  });

  $("local-model-memory").addEventListener("change", async (event) => {
    showNote("local-models-problem", null);
    showNote("local-model-memory-note", null);
    try {
      const result = await window.speakmore.setLocalModelMemory(event.target.value);
      showNote("local-model-memory-note", result.note ?? null);
    } catch (error) {
      showNote(
        "local-models-problem",
        t("preferences.localModelMemoryFailed", { reason: describeError(error) }),
        "problem",
      );
    }
    await refresh();
  });

  $("bar-hint").addEventListener("change", async (event) => {
    showNote("hotkeys-problem", null);
    showNote("bar-hint-note", null);
    try {
      const result = await window.speakmore.setBarHint(event.target.checked ? "on" : "off");
      showNote("bar-hint-note", result.note ?? null);
    } catch (error) {
      showNote("hotkeys-problem", t("preferences.barHintFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  $("open-at-login").addEventListener("change", async (event) => {
    showNote("general-problem", null);
    try {
      await window.speakmore.setOpenAtLogin(event.target.checked);
    } catch (error) {
      showNote("general-problem", t("preferences.loginFailed", { reason: describeError(error) }), "problem");
    }
    await refresh();
  });

  // ---------- 通用：软件更新 ----------

  /** 按钮现在做什么（describeUpdate 的 action） */
  let updateAction = null;

  function renderUpdate(update) {
    if (!update) return;
    const view = describeUpdate(update, t);
    const status = $("update-status");
    status.dataset.tone = view.tone;
    if (view.icon) status.dataset.icon = view.icon;
    else delete status.dataset.icon;
    const icon = status.querySelector(".icon");
    icon.classList.toggle("spin", view.icon === "i-loader-circle");
    icon.querySelector("use").setAttribute("href", `#${view.icon ?? "i-check"}`);
    $("update-status-text").textContent = view.text;
    const button = $("update-action");
    updateAction = view.action;
    button.hidden = view.action === null;
    button.textContent = view.label;
    button.disabled = view.busy;
    button.classList.toggle("primary", view.primary);
  }

  $("update-action").addEventListener("click", async () => {
    showNote("general-problem", null);
    const action = updateAction;
    try {
      if (action === "check") await window.speakmore.checkForUpdate();
      else if (action === "start") await window.speakmore.startUpdate();
    } catch (error) {
      const key = action === "start" ? "preferences.update.startFailed" : "preferences.update.checkFailed";
      const param = action === "start" ? { reason: describeError(error) } : { problem: describeError(error) };
      showNote("general-problem", t(key, param), "problem");
    }
    await refresh();
  });

  // ---------- 通用：存储位置 ----------

  $("storage-change").addEventListener("click", async () => {
    showNote("storage-note", null);
    $("storage-change").disabled = true;
    try {
      // 确认了的话主进程起搬家的进度窗口，这个 App 随后会退出
      await window.speakmore.changeStorage();
    } catch (error) {
      showNote("storage-note", t("preferences.storage.failed", { reason: describeError(error) }), "problem");
    } finally {
      $("storage-change").disabled = false;
    }
  });

  // ---------- 权限 ----------

  function renderPermissions(setup) {
    for (const row of dialog.querySelectorAll("[data-permission]")) {
      const name = row.dataset.permission;
      const [label, tone, action] = permissionText(name, setup.permissions[name], t);
      const granted = row.querySelector(".granted");
      granted.textContent = label;
      granted.dataset.tone = tone;
      row.querySelector("button").textContent = action;
    }
  }

  for (const row of dialog.querySelectorAll("[data-permission]")) {
    row
      .querySelector("button")
      .addEventListener("click", () => window.speakmore.openPrivacySettings(row.dataset.permission));
  }
  $("recheck").addEventListener("click", () => window.speakmore.recheckPermissions());

  // ---------- 关于 ----------

  $("open-homepage").addEventListener("click", () => window.speakmore.openHomepage());

  // ---------- 对话框本身 ----------

  for (const item of dialog.querySelectorAll(".menu-item")) {
    item.addEventListener("click", () => showPane(item.dataset.pane));
  }
  $("settings-close").addEventListener("click", () => dialog.close());
  // 点对话框外面的那层暗底也关掉
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside && !embedEditorOpen) dialog.close();
  });

  return {
    /** @param {string} [pane] 打开哪一页；不给或给 "last"：上一次看的那一页 */
    open(pane = "last") {
      showPane(pane === "last" ? lastPane() : pane);
      if (!dialog.open) dialog.showModal();
    },

    render(setup) {
      renderGeneral(setup);
      renderHotkeys(setup);
      translatePane.render(setup);
      renderLookup(setup);
      renderLocalModels(setup);
      renderPermissions(setup);
      $("storage-path").textContent = homeText(setup);
      $("storage-path").title = setup.home;
      renderUpdate(setup.update);
      // 菜单上标个点：权限、快捷键这两页有东西要补（红点），通用这一页有更新的事（见下），侧栏的设置图标上也标
      const update = updateFlagged(setup.update);
      const flagged = { permissions: permissionDenied(setup), hotkeys: hotkeysTroubled(setup), general: update };
      for (const dot of dialog.querySelectorAll(".menu-dot")) dot.hidden = !flagged[dot.dataset.for];
      // 有新版本是主题色的点，上一次没更新成是红点
      const tone = setup.update?.progress?.state === "failed" ? "problem" : "new";
      dialog.querySelector('.menu-dot[data-for="general"]').dataset.tone = tone;
      $("settings-dot").hidden = !update;
      $("settings-dot").dataset.tone = tone;
    },
  };
}
