/** 公开广场。筛选、分页和漫游共用同一个可取消的列表请求流程。 */
import { reportImage } from "./reports";
import { ApiError, request, requestPage, type Page } from "../core/api";
import { orderRoamPage, startRoaming } from "../core/roaming";
import { buildPlazaHero } from "../ui/plaza-hero";
import { canUpload } from "../ui/navigation";
import { h, svg } from "../core/dom";
import { relativeTime } from "../core/format";
import {
  autoPlayIfConfigured,
  currentTrack,
  musicState,
  subscribeMusic,
  toggleMusic,
} from "../core/music";
import { navigate, type PageContext } from "../core/router";
import { currentUser, getState } from "../core/state";
import {
  acknowledgeAnnouncement,
  announcementAcknowledged,
  announcementShownThisSession,
  loadPlazaAuto,
  loadPlazaColumns,
  markAnnouncementShown,
  savePlazaAuto,
  savePlazaColumns,
} from "../core/store";
import { toastError } from "../core/toast";
import type { ImageItem, TagRow } from "../core/types";
import { openAnnouncementModal } from "../ui/announcement";
import { openLightbox, type LightboxHandle } from "../ui/lightbox";
import { applyMasonry } from "../ui/masonry";
import {
  emptyState,
  imageTile,
  newShuffleSeed,
  qtip,
  select,
  skeletonTiles,
  sortSelect,
  spinner,
  viewHead,
} from "../ui/widgets";

/** 一页取多少：与列表页一致。 */
const PER_PAGE = 24;

interface PlazaQuery {
  q: string | null;
  /** 多选标签；空数组表示不过滤 */
  tags: string[];
  /** 多选标签是「任一命中」还是「全部命中」 */
  tagMode: "any" | "all";
  sort: string;
  /** 随机排序的种子：翻页要带同一个，否则每页各洗一次牌会重复与漏图 */
  seed: number;
}

const KNOWN_SORTS = [
  "shuffle",
  "new",
  "old",
  "name_desc",
  "name",
  "size",
  "smallest",
  "type",
  "hot",
];

function readTags(ctx: PageContext): string[] {
  const raw = ctx.query.get("tags") ?? ctx.query.get("tag") ?? "";
  const tags: string[] = [];
  for (const piece of raw.split(/[,，]/)) {
    const tag = piece.trim();
    if (tag && !tags.includes(tag)) tags.push(tag);
    if (tags.length > 40) break;
  }
  return tags;
}

function readQuery(ctx: PageContext): PlazaQuery {
  const sortParam = ctx.query.get("sort");
  const sort = sortParam && KNOWN_SORTS.includes(sortParam) ? sortParam : "shuffle";
  const seedParam = Number(ctx.query.get("seed"));
  return {
    q: ctx.query.get("q")?.trim() || null,
    tags: readTags(ctx),
    tagMode: ctx.query.get("tag_mode") === "all" ? "all" : "any",
    sort,
    // 链接里带了种子就用它（翻页、后退时顺序不变），否则现取一个
    seed: Number.isSafeInteger(seedParam) && seedParam > 0 ? seedParam : newShuffleSeed(),
  };
}

/** 广场的列数：用户可以在工具条里改，默认取后台配置（3 列）。 */
function gridColumnsStyle(columns: number): string {
  const clamped = Math.min(6, Math.max(2, Math.round(columns) || 3));
  return `--plaza-cols: ${clamped};`;
}

/**
 * 广场没有内容时的占位提示，占满网格区并上下居中（`.empty.fill`）。
 *
 * 「一张公开图都没有」和「搜索没命中」是两件事：前者要说清广场现在是空的、
 * 以及怎么让它有内容；后者只要提醒换个词。都落在网格区里，别留一排灰框。
 */
function emptyGridHint(query: PlazaQuery, loggedIn: boolean): HTMLElement {
  const node =
    query.q || query.tags.length > 0
      ? emptyState("✦", "没有匹配的图片，请更换关键词或标签。")
      : emptyState(
          "✦",
          "广场还没有公开图片",
          h("div.tip", {
            style: { margin: "0" },
            text: loggedIn && canUpload() ? "上传时选择公开，图片审核通过后会出现在这里。" : "等有新的公开图片后再来看看。",
          }),
        );
  node.classList.add("fill");
  return node;
}

/**
 * 首页公告：管理员开启后，进入广场自动弹出。
 *
 * 只在一个浏览器会话里第一次进首页时弹；用户点了「不再提示」才会跨会话
 * 永久记住这个版本。公告更新后版本号变化，两条记忆同时失效，会再弹一次。
 * 遮罩不可点穿、没有关闭按钮，只有「我知道了」——公告是站点要通知的事，
 * 不该被顺手点掉。
 */
function maybeShowAnnouncement(): void {
  const announcement = getState().site?.announcement;
  if (!announcement?.enabled || !announcement.body.trim()) return;
  // 登录用户的服务端已读优先：换设备、清缓存都不会重复弹
  if (announcement.read) return;
  if (announcementAcknowledged(announcement.version)) return;
  if (announcementShownThisSession(announcement.version)) return;

  const title = announcement.title.trim() || "站点公告";
  const never = h("input", { type: "checkbox" });
  const ack = h(
    "label.announcement-ack",
    null,
    never,
    h("span", { text: "不再提示（公告更新前）" }),
  );
  const confirm = h("button.btn.pri", { type: "button", text: "我知道了" });
  const handle = openAnnouncementModal({
    title,
    body: announcement.body,
    footer: [ack, confirm],
  });
  confirm.addEventListener("click", () => {
    markAnnouncementShown(announcement.version);
    if (never.checked) acknowledgeAnnouncement(announcement.version);
    if (getState().user) {
      // 服务端已读不阻塞关闭：失败也先让用户走，下一次会话本地状态仍能兜底
      void request(`/announcements/${encodeURIComponent(announcement.version)}/read`, {
        method: "POST",
      }).catch(() => undefined);
    }
    handle.close();
  });
}
export async function render(ctx: PageContext): Promise<void> {
  const query = readQuery(ctx);
  const user = currentUser();
  const site = getState().site;
  const readOnly = Boolean(site?.maintenance?.enabled) && user?.role !== "admin";
  const root = h("div.pad.plaza-pad");
  ctx.outlet.append(root);
  if (ctx.signal.aborted) return;
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  ctx.signal.addEventListener("abort", () => lifecycle.abort(), { once: true });

  function accessChanged() {
    lifecycle.abort();
    root.replaceChildren(
      qtip("warn", user ? "广场访问权限已变化" : "广场仅对登录用户开放",
        user ? "请刷新页面，确认当前账号和访问权限。" : "登录后可查看公开图片。"),
      user ? h("button.btn.pri", { text: "刷新页面", on: { click: () => location.reload() } })
        : h("a.btn.pri", { href: "#/login?next=%2Fplaza", text: "登录后查看" }),
    );
  }

  if (!user && site && !site.plaza_public) {
    accessChanged();
    return;
  }
  if (Array.from(query.q ?? "").length > 120 || query.tags.length > 40 ||
      query.tags.some(tag => Array.from(tag).length > 32)) {
    root.append(qtip("warn", "筛选条件过长", "可搜索 120 个字符，最多选择 40 个标签，每个标签最多 32 个字符。"),
      h("a.btn.pri", { href: "#/plaza", text: "清除筛选" }));
    return;
  }

  const isPlazaHome = !query.q && !query.tags.length;
  const configured = site?.plaza_auto_refresh_seconds ?? 0;
  const autoSeconds = isPlazaHome && configured > 0 ? Math.min(3600, Math.max(5, configured)) : 0;
  let autoUserEnabled = loadPlazaAuto() ?? true;
  let stopClock: (() => void) | undefined;
  let columns = loadPlazaColumns(site?.plaza_grid_columns ?? 3);

  // 只有手动换批或排序才回到第一页。翻页后，漫游一次只刷新视口所在页。
  interface Batch { items: ImageItem[]; tiles: HTMLElement[] }
  const batches: Batch[] = [];
  // 分页去重只访问更新的批次，避免漫游时反复扫描整座图库。
  const loadedIds = new Set<number>();
  const allItems = () => batches.flatMap(batch => batch.items);
  const musicEnabled = Boolean(site?.music?.enabled);
  const uploadLabel = readOnly || site?.site_mode === "gallery" ? undefined
    : !user ? "登录上传" : canUpload() ? "上传图片" : undefined;
  const hero = isPlazaHome ? buildPlazaHero({
    signal, autoSeconds, musicEnabled, uploadLabel,
    onUpload: () => navigate("/upload"),
    onOpen: openPlazaItem,
    onToggleMusic: () => void toggleMusic(),
    onToggleAuto: () => {
      autoUserEnabled = !autoUserEnabled;
      savePlazaAuto(autoUserEnabled);
      syncClock();
    },
    onRandom: () => {
      const items = allItems();
      if (items.length) openPlazaItem(items[Math.floor(Math.random() * items.length)]);
    },
  }) : null;

  function paintTileViews(item: ImageItem): void {
    const tile = grid.querySelector<HTMLElement>(`.tile[data-image-id="${item.id}"]`);
    const sub = tile?.querySelector<HTMLElement>(".meta .s");
    if (!sub) return;
    let view = sub.querySelector<HTMLElement>(".v");
    if (!view) {
      view = h("span.v");
      sub.append(view);
    }
    view.textContent = `浏览 ${item.views}`;
    view.setAttribute("aria-label", item.views + " 次浏览");
  }

  async function recordView(item: ImageItem): Promise<void> {
    // 每次点击都记一次；属主自己看也计数（服务端只对公开图累加）。
    // 并发点击时响应可能乱序回来，浏览量只增不减，别让先到的旧数字盖掉新数字。
    try {
      const result = await request<{ views: number }>(`/images/${item.id}/view`, {
        method: "POST", signal,
      });
      if (result.views > item.views) {
        item.views = result.views;
        paintTileViews(item);
        hero?.setFeaturedViews(item);
      }
    } catch {
      // 计数失败不影响看图；网络恢复后下一次点击会继续累计
    }
  }

  let preview: LightboxHandle | undefined;
  function openPlazaItem(item: ImageItem): void {
    void recordView(item);
    preview = openLightbox(allItems(), item, {
      onClose: () => { preview = undefined; },
      onReport: getState().user ? current => reportImage(current.id) : undefined,
    });
  }

  if (hero) {
    root.append(hero.root);
    if (musicEnabled) {
      // 播放时间每 250ms 变化，圆形预览只需响应曲目和播放状态。
      let lastTrackId: string | null = null;
      let lastPlaying: boolean | null = null;
      let lastPanelOpen: boolean | null = null;
      const syncHeroMusic = () => {
        const { playing, panelOpen } = musicState();
        const track = currentTrack();
        if (playing !== lastPlaying || (track?.id ?? null) !== lastTrackId) {
          lastPlaying = playing;
          lastTrackId = track?.id ?? null;
          hero.setMusic(playing, track);
        }
        if (panelOpen !== lastPanelOpen) {
          lastPanelOpen = panelOpen;
          hero.setPanelOpen(panelOpen);
        }
      };
      const unsubscribe = subscribeMusic(syncHeroMusic);
      signal.addEventListener("abort", unsubscribe, { once: true });
      syncHeroMusic();
      void autoPlayIfConfigured();
    }
  } else {
    const heading = viewHead("公开广场", "搜索结果",
      query.q ? "正在查找“" + query.q + "”" : "正在按标签筛选公开图片");
    root.append(h("div.plaza-results-head", null, heading,
      h("a.btn.gho", { href: "#/plaza", text: "清除筛选" })));
  }

  const grid = h("div.grid.igrid", { style: gridColumnsStyle(columns), "aria-label": "公开图片" });
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const footer = h("div.plaza-footer", { role: "status" });
  const keyword = h("input.f", {
    type: "search", value: query.q ?? "", maxLength: 120,
    placeholder: "搜索标题或标签", "aria-label": "搜索公开图片",
  });
  const search = h("form.plaza-search", { role: "search" },
    svg("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6"),
    keyword, h("button.btn", { text: "搜索", type: "submit" }),
  );
  search.onsubmit = event => {
    event.preventDefault();
    update({ q: keyword.value.trim() || null });
  };
  const tagRow = h("div.plaza-toolbar");
  const tagsRow = h("div.plaza-tags", { id: "public-tags", hidden: true });
  const tagToggle = h("button.btn.plaza-tag-toggle", {
    type: "button", "aria-controls": "public-tags", "aria-expanded": String(!!query.tags.length),
    hidden: !query.tags.length,
  }, svg("M3 3h9l9 9-9 9-9-9zM7.5 6.5a1 1 0 1 0 0 2 1 1 0 1 0 0-2Z"),
    query.tags.length ? "标签 (" + query.tags.length + ")" : "标签");
  tagToggle.onclick = () => {
    tagsRow.hidden = !tagsRow.hidden;
    tagToggle.setAttribute("aria-expanded", String(!tagsRow.hidden));
  };
  root.append(tagRow, tagsRow, grid, footer);

  let plazaTags: TagRow[] = [];
  let tagQuery = "";
  const tagsChips = h("div.plaza-tags-chips");
  const tagSearch = h("input.plaza-tag-search", {
    type: "search", placeholder: "查找标签", "aria-label": "查找标签", maxLength: 80,
    autocomplete: "off",
  });
  tagSearch.addEventListener("input", () => {
    tagQuery = tagSearch.value.trim();
    renderTags();
  });
  const tagReset = h("button.btn.sm.gho", {
    type: "button", text: "清空标签", title: "清除标签搜索和已选标签",
  });
  tagReset.onclick = () => {
    tagQuery = "";
    tagSearch.value = "";
    if (query.tags.length) update({ tags: [], tagMode: "any" });
    else renderTags();
  };
  tagsRow.append(h("div.plaza-tag-controls", null, tagSearch, tagReset), tagsChips);

  // 排序下拉。默认「随机」；「最热」按浏览量，后端有 views 统计，所以保留。
  // 换排序时换一个种子：不然「随机」切回来还是同一份顺序，看着像没生效
  const sortControl = sortSelect(query.sort, (value) => applySort(value), [
    { value: "hot", label: "浏览最多" },
  ]);
  sortControl.classList.add("f", "plaza-sort");
  for (const option of sortControl.options) {
    if (option.value === "name_desc") option.textContent = "标题降序";
    if (option.value === "name") option.textContent = "标题升序";
  }
  const reshuffle = h("button.btn.sm.gho", { type: "button", text: "换一批" });
  reshuffle.addEventListener("click", () => {
    reshuffleNow();
  });
  // 列数：用户临时想看得更大/更密时不必去后台改设置
  const columnControl = select(
    [2, 3, 4, 5, 6].map((value) => ({ value: String(value), label: `${value} 列` })),
    String(columns),
  );
  columnControl.classList.add("f", "plaza-columns");
  columnControl.style.maxWidth = "104px";
  columnControl.setAttribute("aria-label", "广场每行显示几列");
  columnControl.title = "广场每行显示几列";
  columnControl.addEventListener("change", () => {
    columns = Math.min(6, Math.max(2, Number(columnControl.value) || 3));
    grid.style.setProperty("--plaza-cols", String(columns));
    savePlazaColumns(columns);
    applyMasonry(grid);
  });
  tagRow.append(search, tagToggle, columnControl, sortControl, reshuffle);

  function renderTags(): void {
    // URL 里带来的标签可能不在前 40 个热门标签里，也要摆出来，否则用户
    // 看不到自己当前筛了什么，只能靠地址栏猜
    const merged = [...plazaTags];
    for (const name of query.tags) {
      if (!merged.some((tag) => tag.name === name)) merged.push({ name, usage: 0 });
    }
    const needle = tagQuery.toLowerCase();
    const filtered = needle
      ? merged.filter((tag) => tag.name.toLowerCase().includes(needle))
      : merged;
    // 没有标签时收起筛选面板，仍可直接按标题搜索。
    tagToggle.hidden = !merged.length;
    tagsRow.hidden = !merged.length || tagToggle.getAttribute("aria-expanded") !== "true";
    tagReset.disabled = !tagQuery && !query.tags.length;

    const chips: Node[] = [
      h("span.plaza-tags-label", { text: "广场标签" }),
      h("button.chip", {
        type: "button",
        class: query.tags.length === 0 ? "on" : "",
        text: "全部",
        title: "清除标签筛选",
        on: { click: () => update({ tags: [] }) },
      }),
    ];
    for (const tag of filtered) {
      const active = query.tags.includes(tag.name);
      const chip = h("button.chip", {
        type: "button",
        class: active ? "on" : "",
        disabled: !active && query.tags.length >= 40,
        text: tag.usage > 0 ? `${tag.name} ${tag.usage}` : tag.name,
        "aria-pressed": String(active),
        title: active ? `取消标签「${tag.name}」` : `加上标签「${tag.name}」（可多选）`,
      });
      chip.addEventListener("click", () => {
        const next = active
          ? query.tags.filter((item) => item !== tag.name)
          : [...query.tags, tag.name];
        update({ tags: next });
      });
      chips.push(chip);
    }
    if (filtered.length === 0) {
      chips.push(h("span.plaza-tags-empty", { text: "没有匹配的标签，换个词试试" }));
    }
    if (query.tags.length >= 2) {
      const modeChip = (mode: "any" | "all", text: string, title: string) =>
        h("button.chip", {
          type: "button",
          class: query.tagMode === mode ? "on" : "",
          text,
          title,
          "aria-pressed": String(query.tagMode === mode),
          on: { click: () => update({ tagMode: mode }) },
        });
      chips.push(
        h("span.plaza-tags-mode-label", { text: "匹配" }),
        modeChip("any", "任一", "图片带有其中任意一个标签"),
        modeChip("all", "同时", "图片必须同时带有所有已选标签"),
      );
    }
    if (query.tags.length > 0) {
      chips.push(
        h("span.plaza-tags-hint", {
          text: `已选 ${query.tags.length} 个 · ${query.tagMode === "all" ? "全部命中" : "命中任一"}`,
        }),
      );
    }
    tagsChips.replaceChildren(...chips);
  }

  async function loadPlazaTags(): Promise<void> {
    try {
      plazaTags = await request<TagRow[]>("/tags", {
        query: { scope: "plaza", limit: 40 }, signal,
      });
      if (!tagsRow.isConnected) return;
      renderTags();
    } catch {
      if (!signal.aborted) renderTags();
    }
  }

  void loadPlazaTags();

  let totalPages = 1;
  let total = 0;
  let requestInFlight: AbortController | undefined;
  let refreshing = false;
  let pendingMore = false;
  let failed = false;
  let sentinelVisible = false;

  function paintFooter(): void {
    if (requestInFlight) {
      footer.replaceChildren(spinner(), h("span", { text: "正在加载…" }));
      return;
    }
    if (failed) {
      footer.replaceChildren(h("span", { text: "未能加载更多图片" }),
        h("button.btn.sm", { text: "重试", on: { click: () => void loadMore() } }));
      return;
    }
    if (batches.length >= totalPages) {
      const status = total ? "已展示全部 " + total.toLocaleString("zh-CN") + " 张图片" : "";
      if (footer.textContent !== status) footer.textContent = status;
    } else if (footer.textContent !== "加载更多") {
      footer.replaceChildren(h("button.btn.sm", {
        text: "加载更多", on: { click: () => void loadMore() },
      }));
    }
  }

  async function readPage(page: number, seed: number, requestSignal: AbortSignal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (requestSignal.aborted) abort();
    else requestSignal.addEventListener("abort", abort, { once: true });
    // 请求长时间挂起也要结束当前轮，让暂停、手动重试和退避仍可工作。
    const timeout = window.setTimeout(abort, 20_000);
    try {
      return await requestPage<ImageItem>("/plaza", {
        query: {
          q: query.q ?? undefined,
          tags: query.tags.length ? query.tags.join(",") : undefined,
          tag_mode: query.tags.length ? query.tagMode : undefined,
          sort: query.sort, seed, page, per_page: PER_PAGE,
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (!requestSignal.aborted && !signal.aborted) {
        if (controller.signal.aborted) {
          throw new ApiError(408, { code: "NETWORK", message: "加载图片超时，请稍后重试。" });
        }
        if (err instanceof ApiError && [401, 403, 409].includes(err.status)) accessChanged();
      }
      throw err;
    } finally {
      window.clearTimeout(timeout);
      requestSignal.removeEventListener("abort", abort);
    }
  }

  function setBatch(index: number, items: ImageItem[], roam: boolean): void {
    const previous = batches[index];
    const focused = previous?.tiles.indexOf(document.activeElement as HTMLElement) ?? -1;
    // 换序复用已解码的图片节点。标题、标签、缩略图或浏览量更新后重新生成卡片。
    const reusable = roam && previous
      ? new Map(previous.items.map((item, i) => [item.id, { item, tile: previous.tiles[i]! }]))
      : null;
    const tiles = items.map((item, i) => {
      const subtitle = relativeTime(item.upload_time);
      const cached = reusable?.get(item.id);
      const old = cached?.item;
      if (cached && old && old.url === item.url && old.thumb_url === item.thumb_url &&
          old.title === item.title && old.views === item.views &&
          old.width === item.width && old.height === item.height &&
          old.tags.length === item.tags.length && old.tags.every((tag, k) => tag === item.tags[k]) &&
          cached.tile.dataset.displayTime === subtitle && !cached.tile.querySelector(".ff-unavailable")) {
        // 复用事件处理器所指的同一条记录。
        items[i] = Object.assign(old, item);
        return cached.tile;
      }
      const tile = imageTile(item, {
        title: item.title, subtitle,
        alwaysShowViews: true, onOpen: openPlazaItem,
      });
      tile.dataset.batch = String(index);
      tile.dataset.displayTime = subtitle;
      if (!reducedMotion.matches) {
        tile.classList.add(roam ? "roam-in" : "plaza-in");
        tile.style.setProperty("--stagger", Math.min(i * 16, 110) + "ms");
      }
      return tile;
    });

    // 单次同步替换。保留其它页和用户此刻的滚动位置，不回写请求发起前的位置。
    const batch = { items, tiles };
    batches[index] = batch;
    if (!items.length && !total) {
      grid.replaceChildren(emptyGridHint(query, Boolean(user)));
      return;
    }
    if (!index && batches.length === 1) {
      grid.replaceChildren(...tiles);
    } else {
      const next = batches.slice(index + 1).find(part => part.tiles.length);
      previous?.tiles.forEach(tile => tile.remove());
      grid.insertBefore(fragmentOf(tiles), next?.tiles[0] ?? null);
    }
    applyMasonry(grid, tiles);
    if (focused >= 0) tiles[focused]?.focus({ preventScroll: true });
  }

  function fragmentOf(tiles: HTMLElement[]) {
    const fragment = document.createDocumentFragment();
    fragment.append(...tiles);
    return fragment;
  }

  function updateBatch(index: number, page: Page<ImageItem>, roam: boolean, previous?: ImageItem[]) {
    total = page.meta.total;
    totalPages = Math.max(1, page.meta.total_pages);
    for (const extra of batches.splice(totalPages)) {
      extra.items.forEach(item => loadedIds.delete(item.id));
      extra.tiles.forEach(tile => tile.remove());
    }
    const target = Math.min(index, totalPages - 1);
    hero?.setTotal(total);
    if (index !== target && total > 0) {
      hero?.setFeatured(batches[target]?.items[0] ?? null);
      return;
    }
    // 删除或上传导致页边界变化时，同时去掉跨页重复和单页内的重复记录。
    batches[target]?.items.forEach(item => loadedIds.delete(item.id));
    const unique = page.items.filter(item => {
      if (loadedIds.has(item.id)) return false;
      loadedIds.add(item.id);
      return true;
    });
    const next = roam || previous
      ? orderRoamPage(unique, previous ?? batches[target]?.items ?? [], hero?.featuredUrl())
      : unique;
    setBatch(target, next, roam);
    if (target === 0 || roam) hero?.setFeatured(next[0] ?? batches[0]?.items[0] ?? null);
  }

  function canRoam() {
    return autoSeconds > 0 && query.sort === "shuffle";
  }

  function stopRoaming() {
    stopClock?.();
    stopClock = undefined;
  }

  function syncClock(): void {
    stopRoaming();
    const visible = canRoam();
    const enabled = visible && autoUserEnabled;
    hero?.setAutoState(visible, enabled);
    if (!enabled || !hero || signal.aborted || !batches.length) return;
    stopClock = startRoaming({
      seconds: autoSeconds,
      blocked: () => !!requestInFlight || previewOpen(),
      paint: hero.paintCountdown,
      refresh: quietRefresh,
    });
  }

  function previewOpen(): boolean {
    return !!document.querySelector(".lb, .modal, dialog[open]");
  }

  // 按屏幕中部的缩略图定位当前页。仅到期时读取，无需监听滚轮或触摸。
  function batchInView(): number {
    if (batches.length < 2) return 0;
    const bounds = grid.getBoundingClientRect();
    for (const y of [0.5, 0.7, 0.3]) {
      for (const x of [0.5, 0.28, 0.75]) {
        const tile = document.elementFromPoint(bounds.left + bounds.width * x, innerHeight * y)
          ?.closest<HTMLElement>(".tile[data-batch]");
        if (tile && grid.contains(tile)) return Number(tile.dataset.batch);
      }
    }
    return bounds.top > 0 ? 0 : batches.length - 1;
  }

  function roamBatchIndex(): number {
    const index = batchInView();
    // 末页只有一张时，改换紧邻的上一页，避免到达页尾后只重复当前预览。
    return index > 0 && batches[index]?.items.length < 2 ? index - 1 : index;
  }

  async function quietRefresh(requestSignal: AbortSignal): Promise<boolean> {
    refreshing = true;
    try {
      // 首屏换新种子。翻页后固定种子，只在当前页内换序，后续页仍可连续加载。
      let index = roamBatchIndex();
      const seed = batches.length === 1 ? newShuffleSeed() : query.seed;
      const blocked = () => requestSignal.aborted || signal.aborted || document.hidden || previewOpen();
      let page = await readPage(index + 1, seed, requestSignal);
      if (blocked()) return false;
      // 慢请求期间可能滚到了另一页，或者删除导致最后一页消失。
      // 最多顺序追赶一页，避免一直滚动时无限重发。尚未展示的旧响应直接丢弃。
      const visible = Math.min(roamBatchIndex(), Math.max(0, page.meta.total_pages - 1));
      if (visible !== index && page.meta.total > 0) {
        index = visible;
        page = await readPage(index + 1, seed, requestSignal);
        if (blocked()) return false;
      }
      query.seed = seed;
      updateBatch(index, page, true);
      paintFooter();
      return true;
    } finally {
      refreshing = false;
      // 用户暂停漫游时，已触发的翻页需求仍然有效。
      if (!signal.aborted) flushMore();
    }
  }

  function flushMore() {
    if (pendingMore && !failed && !refreshing && !requestInFlight) {
      pendingMore = false;
      if (sentinelVisible) void loadMore();
    }
  }

  async function loadMore(reset = false, previous?: ImageItem[]): Promise<void> {
    if (signal.aborted) return;
    if (reset) {
      stopRoaming();
      requestInFlight?.abort();
      pendingMore = false;
      batches.length = 0;
      loadedIds.clear();
      totalPages = 1;
      total = 0;
      grid.replaceChildren(...skeletonTiles(8));
      footer.replaceChildren();
    } else {
      if (batches.length >= totalPages) return;
      if (requestInFlight || refreshing) {
        pendingMore = true;
        return;
      }
    }
    const controller = requestInFlight = new AbortController();
    failed = false;
    if (!reset) paintFooter();
    grid.setAttribute("aria-busy", "true");
    const index = batches.length;
    try {
      const page = await readPage(index + 1, query.seed, controller.signal);
      if (controller.signal.aborted) return;
      updateBatch(index, page, false, previous);
    } catch (err) {
      if (controller.signal.aborted) return;
      failed = true;
      if (!index) {
        hero?.setFeatured(null);
        hero?.setTotal(0);
        grid.replaceChildren(emptyState("⚠", "图片暂时无法加载，请检查网络后重试。",
          h("button.btn", { text: "重新加载", on: { click: () => void loadMore(true) } })));
      }
      toastError(err);
    } finally {
      if (requestInFlight === controller) {
        requestInFlight = undefined;
        grid.removeAttribute("aria-busy");
        if (batches.length) paintFooter();
        if (reset) syncClock();
        flushMore();
      }
    }
  }

  const sentinel = h("div", { style: { height: "1px" } });
  footer.after(sentinel);
  const observer = typeof IntersectionObserver === "function" ? new IntersectionObserver(entries => {
    sentinelVisible = !!entries[entries.length - 1]?.isIntersecting;
    if (sentinelVisible && !failed) void loadMore();
  }, { rootMargin: "600px 0px" }) : null;
  let announcement = 0;
  signal.addEventListener("abort", () => {
    observer?.disconnect();
    preview?.close();
    stopRoaming();
    batches.length = 0;
    loadedIds.clear();
    requestInFlight?.abort();
    window.clearTimeout(announcement);
  }, { once: true });

  /** 广场自己的查询串：默认值（shuffle、空标签）不进 URL，链接才干净。 */
  function plazaUrl(): string {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    if (query.tags.length > 0) params.set("tags", query.tags.join(","));
    if (query.tags.length > 0 && query.tagMode === "all") params.set("tag_mode", "all");
    if (query.sort !== "shuffle") params.set("sort", query.sort);
    if (query.sort === "shuffle") params.set("seed", String(query.seed));
    const encoded = params.toString();
    return encoded ? `/plaza?${encoded}` : "/plaza";
  }

  /**
   * 排序是就地切换，不重新渲染整页。
   *
   * 重新渲染会把 hero 拆掉重来，自动漫游按钮的收起/展开动效根本看不见；
   * 也让每次换排序都闪一次骨架屏。这里只换列表数据，地址栏用 replaceState
   * 同步，搜索与标签条件原样保留。
   */
  function applySort(value: string): void {
    if (value === query.sort) return;
    query.sort = value;
    if (value === "shuffle") query.seed = newShuffleSeed();
    window.history.replaceState(null, "", `#${plazaUrl()}`);
    hero?.setAutoState(canRoam(), canRoam() && autoUserEnabled);
    void loadMore(true);
  }

  /** 「换一批」：无论当前排序是什么都回到随机并换一局，和按钮文案一致。 */
  function reshuffleNow(): void {
    query.sort = "shuffle";
    query.seed = newShuffleSeed();
    if (sortControl.value !== "shuffle") sortControl.value = "shuffle";
    window.history.replaceState(null, "", `#${plazaUrl()}`);
    hero?.setAutoState(canRoam(), canRoam() && autoUserEnabled);
    void loadMore(true, batches[0]?.items);
  }

  function update(patch: {
    q?: string | null;
    tags?: string[] | null;
    tagMode?: "any" | "all";
  }): void {
    if (patch.q !== undefined) query.q = patch.q;
    if (patch.tags !== undefined) query.tags = patch.tags ?? [];
    if (patch.tagMode !== undefined) query.tagMode = patch.tagMode;
    navigate(plazaUrl());
  }

  hero?.setAutoState(canRoam(), canRoam() && autoUserEnabled);
  await loadMore(true);
  if (signal.aborted) return;
  observer?.observe(sentinel);
  // 等首屏与 hero 先出来，再把公告盖上来；不挡第一眼的加载过程
  if (isPlazaHome) announcement = window.setTimeout(maybeShowAnnouncement, 350);
}
