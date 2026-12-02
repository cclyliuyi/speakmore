import { $ } from "../shared/dom.mjs";
import { localize, setLocale, t } from "../shared/i18n.mjs";

const FEEDBACK_MS = 1500;

localize();
const card = $("card");
const bodyEl = $("body");

let view = null;
let feedbackTimer = null;

function render() {
  document.body.dataset.phase = view ? "open" : "hidden";
  if (!view) return;

  const hit = view.hits[view.index] ?? view.hits[0];
  if (!hit) return;

  $("source-tag").textContent =
    hit.source === "markdown" ? t("memory.card.markdownSource") : t("memory.card.dictationSource");
  $("meta-text").textContent =
    hit.source === "markdown" ? (hit.heading ? `${hit.title} · ${hit.heading}` : hit.title) : hit.ageLabel;
  $("score-tag").textContent = t("memory.card.similarity", { percent: Math.round(hit.score * 100) });
  $("open-note").hidden = !(hit.source === "markdown" && hit.sourceId);

  const total = view.hits.length;
  $("pager").hidden = total <= 1;
  $("page-label").textContent = `${view.index + 1} / ${total}`;
  $("excerpt").textContent = hit.content;

  const compare = view.compare;
  $("compare-box").hidden = !compare;
  if (compare) {
    const loading = compare.status === "loading";
    $("compare-loading").hidden = !loading;
    $("compare-text").hidden = loading;
    $("compare-badge").textContent = loading
      ? t("memory.card.comparing")
      : compare.mode === "llm"
        ? t("memory.card.compareModeLlm")
        : t("memory.card.compareModeLocal");
    $("compare-text").textContent = compare.text ?? "";
  }

  report();
}

function regionOf(node) {
  const box = node.getBoundingClientRect();
  return { id: node.dataset.region, x: box.left, y: box.top, width: box.width, height: box.height };
}

function report() {
  if (!view) return;
  const buttons = [...card.querySelectorAll("[data-region]")].filter((node) => node.getClientRects().length > 0);
  const regions = [...buttons.map(regionOf), { ...regionOf(card), id: "card" }];
  window.speakmore.memoryCardLayout({ height: card.offsetHeight, regions });
}

function flashLabel(buttonId, labelId, tempKey, resetKey) {
  clearTimeout(feedbackTimer);
  $(labelId).textContent = t(tempKey);
  $(buttonId).querySelector("use").setAttribute("href", "#i-check");
  feedbackTimer = setTimeout(() => {
    $(labelId).textContent = t(resetKey);
    $(buttonId)
      .querySelector("use")
      .setAttribute("href", buttonId === "copy" ? "#i-copy" : "#i-plus");
  }, FEEDBACK_MS);
}

window.speakmore.onMemoryCardView((next) => {
  view = next;
  render();
});

window.speakmore.onMemoryCardClick((id) => {
  if (!view || id === "card") return;
  if (id === "copy") flashLabel("copy", "copy-label", "memory.card.copied", "memory.card.copy");
  if (id === "append") flashLabel("append", "append-label", "memory.card.appended", "memory.card.append");
  window.speakmore.memoryCardAct(id);
});

new ResizeObserver(() => report()).observe(card);

bodyEl.addEventListener("pointerenter", () => {
  if (bodyEl.scrollHeight > bodyEl.clientHeight) window.speakmore.memoryCardScroll(true);
});
bodyEl.addEventListener("pointerleave", () => window.speakmore.memoryCardScroll(false));

window.speakmore.onLocaleChanged((locale) => {
  setLocale(locale);
  localize();
  render();
});
