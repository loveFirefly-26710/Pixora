import { h, svg } from "../core/dom";
import type { RoamPhase } from "../core/roaming";
import type { ImageItem, MusicTrack } from "../core/types";
import { thumbImage } from "./widgets";

export interface PlazaHeroOptions {
  signal: AbortSignal;
  uploadLabel?: string;
  onUpload: () => void;
  onOpen: (item: ImageItem) => void;
  onToggleAuto: () => void;
  onToggleMusic: () => void;
  autoSeconds: number;
  musicEnabled: boolean;
  onRandom: () => void;
}

function countdownText(seconds: number): string {
  if (seconds < 60) return seconds + " 秒";
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

/** 顶部预览与背景音乐共享圆形画框，图片更新不影响播放进度。 */
export function buildPlazaHero(options: PlazaHeroOptions) {
  let featured: ImageItem | null = null;
  let playing = false;
  let fadeTimer = 0;
  const count = h("span", { text: "正在加载公开图片…" });
  const chipTitle = h("div.hero-chip-title");
  const chipSub = h("div.hero-chip-sub");
  const sourceChip = h("div.hero-chip.one", { hidden: true }, chipTitle, chipSub);
  const trackTitle = h("div.hero-chip-title");
  const trackSub = h("div.hero-chip-sub");
  const trackChip = h("div.hero-chip.two", { hidden: true }, trackTitle, trackSub);

  const core = h("span.hero-core", { "aria-hidden": "true" });
  const artwork = h("div.hero-artwork", null, core);
  const frame = h("button.hero-frame", { type: "button" }, h("div.hero-frame-inner", null, artwork));
  const pulse = () => {
    frame.classList.remove("is-tapping");
    void frame.offsetWidth;
    frame.classList.add("is-tapping");
  };
  frame.addEventListener("animationend", () => frame.classList.remove("is-tapping"));
  frame.onclick = () => {
    if (options.musicEnabled) {
      pulse();
      options.onToggleMusic();
    } else if (featured) options.onOpen(featured);
  };

  const random = h("button.btn.pri.plaza-random", {
    type: "button", disabled: true, title: "随机打开一张公开图片", on: { click: options.onRandom },
  }, svg("M3 6h3c5 0 7 12 12 12h3m-3-3 3 3-3 3M3 18h3c2 0 3-2 4-3.5M14 9c1-2 2-3 4-3h3m-3-3 3 3-3 3"), "随机看图");
  const upload = options.uploadLabel ? h("button.btn.gho.plaza-upload", {
    type: "button", text: options.uploadLabel, on: { click: options.onUpload },
  }) : null;
  const autoLabel = h("span.auto-label");
  const pause = svg("M9 7v10M15 7v10");
  const play = svg("M9 6l9 6-9 6Z");
  const dial = h("span.roam-dial", { "aria-hidden": "true" }, pause);
  const autoButton = h("button.btn.gho.auto-roam", {
    type: "button", hidden: true, on: { click: options.onToggleAuto },
  }, dial, autoLabel);

  const visual = h("div.plaza-hero-visual", null,
    h("div.hero-halo", { "aria-hidden": "true" }),
    h("div.hero-ring.r1", { "aria-hidden": "true" }),
    h("div.hero-ring.r2", { "aria-hidden": "true" }),
    h("div.hero-arc", { "aria-hidden": "true" }),
    frame, sourceChip, options.musicEnabled ? trackChip : null,
  );
  const root = h("section.plaza-hero", { "aria-label": "公开广场" },
    h("div.plaza-hero-copy", null,
      h("div.view-eyebrow", { text: "Firefly · 公开图库" }),
      h("h1.plaza-hero-title", null, "萤火", h("em", { text: "广场" })),
      h("p.plaza-hero-desc", null, count),
    ),
    h("div.plaza-hero-actions", null, random, autoButton, upload),
    visual,
  );

  function setTotal(total: number): void {
    count.textContent = total ? "共 " + total.toLocaleString("zh-CN") + " 张公开图片" : "暂无公开图片";
    random.disabled = !total;
  }

  function labelFrame() {
    const title = featured?.title?.trim() || featured?.tags[0] || "当前图片";
    frame.disabled = !featured && !options.musicEnabled;
    const action = options.musicEnabled
      ? (playing ? "暂停背景音乐" : "播放背景音乐")
      : featured ? "预览" + title : "暂无预览";
    frame.setAttribute("aria-label", action);
    frame.title = action;
  }

  function paintChip(item: ImageItem) {
    chipTitle.textContent = item.title?.trim() || item.tags[0] || "当前预览";
    chipSub.textContent = item.views.toLocaleString("zh-CN") + " 次浏览";
  }

  function setFeatured(item: ImageItem | null) {
    const previous = featured;
    featured = item;
    sourceChip.hidden = !item;
    labelFrame();
    core.replaceChildren();
    if (!item) {
      frame.removeAttribute("aria-busy");
      window.clearTimeout(fadeTimer);
      artwork.replaceChildren(core);
      return;
    }
    paintChip(item);
    const url = item.has_thumb && item.thumb_url ? item.thumb_url : item.url;
    const old = previous?.has_thumb && previous.thumb_url ? previous.thumb_url : previous?.url;
    const description = item.title || item.tags[0] || "广场预览";
    const current = artwork.querySelector<HTMLImageElement>(":scope > img:last-child:not(.ff-unavailable)");
    if (url === old && current) {
      current.dataset.imageId = String(item.id);
      current.alt = description;
      return;
    }

    window.clearTimeout(fadeTimer);
    frame.setAttribute("aria-busy", "true");
    const img = thumbImage(item);
    img.loading = "eager";
    img.dataset.imageId = String(item.id);
    img.alt = description;
    img.classList.add("hero-img-enter");
    // 慢网下旧图留到新图加载完成。连续点击时至多保留一个底图。
    const base = Array.from(artwork.querySelectorAll(":scope > img:not(.hero-img-enter, .ff-unavailable)")).pop() ?? core;
    artwork.replaceChildren(base, img);
    const reveal = () => {
      if (options.signal.aborted || artwork.lastElementChild !== img) return;
      frame.removeAttribute("aria-busy");
      img.classList.remove("hero-img-enter");
      fadeTimer = window.setTimeout(() => base.remove(), 750);
    };
    img.addEventListener("load", reveal, { once: true });
    img.addEventListener("error", () => {
      if (options.signal.aborted || artwork.lastElementChild !== img || !img.classList.contains("ff-unavailable")) return;
      frame.removeAttribute("aria-busy");
      core.append(h("span.hero-preview-error", { text: "预览暂不可用" }));
      artwork.replaceChildren(core);
      chipSub.textContent = "图片加载失败";
      if (!options.musicEnabled) {
        frame.title = "预览加载失败，点击重试原图";
        frame.setAttribute("aria-label", frame.title);
      }
    });
  }

  function setMusic(nextPlaying: boolean, track: MusicTrack | null) {
    if (!options.musicEnabled) return;
    playing = nextPlaying;
    frame.classList.toggle("is-playing", playing);
    visual.classList.toggle("is-playing", playing);
    labelFrame();
    trackChip.hidden = !track;
    if (track) {
      trackTitle.textContent = track.title;
      trackSub.textContent = (track.artist || "未知艺术家") + (playing ? " · 播放中" : " · 已暂停");
    }
  }

  function setAutoState(visible: boolean, enabled: boolean) {
    autoButton.hidden = !visible;
    autoButton.setAttribute("aria-pressed", String(enabled));
    autoButton.classList.toggle("on", enabled);
    const action = enabled ? "暂停自动漫游" : "继续自动漫游";
    autoButton.setAttribute("aria-label", action);
    autoButton.title = action;
    dial.replaceChildren(enabled ? pause : play);
    if (enabled) paintCountdown(options.autoSeconds, "countdown");
    else {
      autoLabel.textContent = "继续漫游";
      dial.style.setProperty("--turn", "0turn");
    }
  }

  function paintCountdown(seconds: number, phase: RoamPhase) {
    const label = phase === "refreshing" ? "正在换图…"
      : phase === "pending" ? "等待继续"
      : phase === "retry" ? "重试 · " + countdownText(seconds)
      : "自动漫游 · " + countdownText(seconds);
    if (autoLabel.textContent !== label) autoLabel.textContent = label;
    const progress = 1 - Math.min(1, seconds / Math.max(1, options.autoSeconds));
    dial.style.setProperty("--turn", progress + "turn");
  }

  options.signal.addEventListener("abort", () => window.clearTimeout(fadeTimer), { once: true });
  labelFrame();
  return {
    root, setFeatured, setTotal, setAutoState, paintCountdown, setMusic,
    featuredUrl: () => featured?.url,
    setFeaturedViews(item: ImageItem) {
      if (item.id === featured?.id) paintChip(item);
    },
    setPanelOpen(open: boolean) {
      sourceChip.classList.toggle("is-hidden", open);
      sourceChip.setAttribute("aria-hidden", String(open));
    },
  };
}
