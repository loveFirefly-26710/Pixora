import {scheduleDialog} from "../pages/scheduled";
import {albumTree} from "../core/album-tree";
import { linkDialog } from "../core/links";
/**
 * 可复用的上传面板。
 *
 * 上传页与广场页共用同一块面板，几个入口（拖拽 / 选文件 / 选文件夹 / 粘贴）效果一样，
 * 最终都进同一个队列（upload/queue.ts 的单例），所以两个页面来回切不会丢队列。
 *
 * 面板只负责「展示 + 收集设置」，不自己发请求：状态变化全部来自队列事件，
 * 这里只把事件翻成 DOM 更新，避免出现两套互相打架的进度来源。
 */

import { ApiError, request } from "../core/api";
import { h } from "../core/dom";
import { formatBytes, formatDuration, formatNumber, shortHash } from "../core/format";
import { getState, subscribe as subscribeState } from "../core/state";
import { toastError, toastRateLimited } from "../core/toast";
import type { AlbumList, UploadResult } from "../core/types";
import { badge, qtip, statCard } from "../ui/widgets";
import {
  concurrencyCap,
  concurrencyOptions,
  getUploadQueue,
  type IncomingFile,
  type QueueItem,
  type QueueStats,
} from "./queue";

/** 并发档位超过这个数就改用数字输入：下拉里塞 40 个选项没人愿意滚。 */
const CONCURRENCY_SELECT_MAX = 12;

/** 目标相册下拉的候选。上传页与广场页共用；`uid` 只在管理员看别人的空间时有值。 */
export async function loadAlbumOptions(
  uid?: string | null,
): Promise<Array<{ id: number; name: string; slug: string }>> {
  const data = await request<AlbumList>("/albums", { query: { uid: uid ?? undefined } });
  return albumTree(data.albums).map(({album,path}) => ({ id: album.id, name: path, slug: album.slug }));
}

export interface UploadPanelOptions {
  /** 目标相册候选。广场页可以传空数组，面板会隐藏相册选择。 */
  albums?: Array<{ id: number; name: string; slug: string }>;
  /** 预选的目标相册 */
  albumId?: number | null;
  /** 每张上传成功后的回调（广场页用来把新图插进列表） */
  onUploaded?: (result: UploadResult) => void;
  /** 一次队列跑完后的回调 */
  onFinished?: (stats: QueueStats) => void;
  /**
   * 访客模式：没有账号、也没有自建相册。
   *
   * 上传落到站点统一的访客相册里，所以相册选择整个收起来——摆一个只有一个
   * 选项的下拉只会让人以为还能改。
   */
  guest?: boolean;
  /**
   * 紧凑形态：广场只留一条投放条，设置卡收进上传页。
   * 选择文件后预览与队列仍会出现，不影响上传本身。
   */
  compact?: boolean;
  /** 管理员用户视图：上传归到目标用户名下；普通页面不传 */
  ownerUid?: string | null;
}

export interface UploadPanelHandle {
  root: HTMLElement;
  /** 相册列表异步到手后回填 */
  refreshAlbums(albums: Array<{ id: number; name: string; slug: string }>, albumId?: number | null): void;
  destroy(): void;
}

/** 支持哪些格式、单张上限多少——登录后按「我的生效策略」（管理员可能按用户覆盖过），
 *  未登录才回落到 /site 的全局值。上限单独加粗标出来，扫一眼就能看到。 */
function supportedHintNodes(): Node[] {
  const limits = getState().user?.limits;
  const formats = (limits?.formats ?? getState().site?.formats ?? []).map((ext) =>
    // 库里存的是 jpg（JPEG 归一后的名字），写 JPG 更贴近用户看到的扩展名
    ext.toUpperCase() === "JPG" ? "JPG" : ext.toUpperCase(),
  );
  const maxBytes = limits?.max_file_size ?? getState().site?.max_file_bytes;
  const size = maxBytes ? formatBytes(maxBytes) : "";
  const nodes: Node[] = [];
  if (formats.length > 0) {
    nodes.push(document.createTextNode(`支持 ${formats.join(" · ")}`));
  }
  if (size) {
    nodes.push(document.createTextNode(formats.length > 0 ? "；单张最大 " : "单张最大 "));
    nodes.push(h("b.upload-limit", { text: size }));
  }
  return nodes;
}

/**
 * 预览格一页放几张。
 *
 * 队列可能有几千张，一次全铺出来会把首屏拖垮，所以分页：一页 24 张，
 * 翻页按钮在预览区下面。以前是硬截断到 64 张，多出来的只能看数字。
 */
const PREVIEW_PAGE_SIZE = 24;
/** 明细表一页多少行，理由同上。 */
const ROW_PAGE_SIZE = 50;
const NOTICE_LIMIT = 3;

/**
 * 翻页条：上一页 / 第几页 / 下一页。
 *
 * 只有一页时只留一句「共 N 张」，不摆两个点不动的按钮。
 */
function mountPager(
  host: HTMLElement,
  total: number,
  page: number,
  pages: number,
  pageSize: number,
  onPage: (next: number) => void,
): void {
  if (pages <= 1) {
    host.replaceChildren(h("span.qpager-info", { text: `共 ${total} 张` }));
    return;
  }
  const prev = h("button.btn.sm.gho", { type: "button", text: "上一页" });
  prev.disabled = page <= 1;
  prev.addEventListener("click", () => onPage(page - 1));
  const next = h("button.btn.sm.gho", { type: "button", text: "下一页" });
  next.disabled = page >= pages;
  next.addEventListener("click", () => onPage(page + 1));
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  host.replaceChildren(
    prev,
    h("span.qpager-info", { text: `第 ${page} / ${pages} 页 · ${from}–${to}，共 ${total} 张` }),
    next,
  );
}

/** 状态徽标：与队列的七种状态一一对应，文案沿用原型。 */
function statusBadge(item: QueueItem): HTMLElement {
  switch (item.status) {
    case "hashing":
      return badge("计算哈希", "mute");
    case "ready":
      return item.retryAt !== null ? badge("退避重试中", "warn") : badge("等待中", "mute");
    case "uploading":
      return badge(`上传中 ${item.progress}%`, "warn");
    case "done":
    case "skipped":
      return badge("已完成", "ok");
    case "failed":
      return badge("失败", "err");
    case "needs-reselect":
      return badge("需重新选择", "warn");
  }
}

/** 上传文件的 accept：图片通配 + 站点白名单扩展名，HEIC/TIFF 这种没有 image/* 的也能选。
 *
 *  白名单里的名字是归一后的（jpg / tiff / heic），用户的文件名却常见
 *  .jpeg / .tif / .heif。accept 里不带上这些写法，文件对话框会默认把它们
 *  滤掉——用户看到的印象是「我的图明明在文件夹里，选不到」。 */
function acceptAttr(): string {
  const formats = getState().site?.formats ?? [];
  const ACCEPT_ALIASES: Record<string, string[]> = {
    jpg: ["jpeg", "jpe"],
    tiff: ["tif"],
    heic: ["heif"],
  };
  const extensions = formats.flatMap((ext) => [`${ext}`, ...(ACCEPT_ALIASES[ext] ?? [])]);
  return ["image/*", ...extensions.map((ext) => `.${ext}`)].join(",");
}

interface DirEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (onSuccess: (file: File) => void, onError: (error: unknown) => void) => void;
  createReader?: () => {
    readEntries: (
      onSuccess: (entries: DirEntryLike[]) => void,
      onError: (error: unknown) => void,
    ) => void;
  };
}

/** 递归读取拖进来的目录。readEntries 一次最多回 100 条，必须循环读到空。 */
function walkEntry(entry: DirEntryLike, prefix: string, out: IncomingFile[]): Promise<void> {
  if (entry.isFile && entry.file) {
    return new Promise((resolve) => {
      entry.file!(
        (file) => {
          out.push({ file, path: `${prefix}${entry.name}` });
          resolve();
        },
        () => resolve(),
      );
    });
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader();
    const dirPath = `${prefix}${entry.name}/`;
    return (async () => {
      for (;;) {
        const batch = await new Promise<DirEntryLike[]>((resolve) => {
          reader.readEntries(
            (entries) => resolve(entries),
            () => resolve([]),
          );
        });
        if (batch.length === 0) break;
        for (const child of batch) await walkEntry(child, dirPath, out);
      }
    })();
  }
  return Promise.resolve();
}

/** 把一次拖放/粘贴的数据翻成待入队文件；没有 entries API 时退回扁平文件列表。 */
export async function collectFiles(dataTransfer: DataTransfer): Promise<IncomingFile[]> {
  const out: IncomingFile[] = [];
  const entries: DirEntryLike[] = [];
  const items = dataTransfer.items;
  if (items && items.length > 0) {
    for (const item of Array.from(items)) {
      if (item.kind !== "file") continue;
      const getter = (item as DataTransferItem & { webkitGetAsEntry?: () => DirEntryLike | null })
        .webkitGetAsEntry;
      const entry = typeof getter === "function" ? getter.call(item) : null;
      if (entry) entries.push(entry as DirEntryLike);
    }
  }
  if (entries.length === 0) {
    for (const file of Array.from(dataTransfer.files)) out.push({ file });
    return out;
  }
  for (const entry of entries) await walkEntry(entry, "", out);
  return out;
}

export function createUploadPanel(options: UploadPanelOptions = {}): UploadPanelHandle {
  const queue = getUploadQueue(options.ownerUid ?? null);
  // 面板是页面级入口：每次挂载都重设归属，避免上一个用户视图的 uid 留在队列上


  let notices: Array<{ tone: "info" | "ok" | "warn" | "err"; text: string }> = [];
  /** 面板内的提示（预检结果、队列完成等）几秒后自动收起，别一直占着位置。 */
  let noticeTimer: number | undefined;
  // 同一类错误（比如审核服务不可用）在 30 秒内只弹一次：一次上传风暴里
  // 八张图同时失败，不该变成八条一模一样的提醒。消息本身不同仍会各弹一次。
  let lastToast = { key: "", at: 0 };
  let destroyed = false;
  /** 面板曾经挂载过：用来区分「还没挂上去」和「切页面后被摘掉」。 */
  let wasConnected = false;

  // ---------- 入口区 ----------

  const fileInput = h("input", { type: "file", accept: acceptAttr(), multiple: true });
  const folderInput = h("input", { type: "file", webkitdirectory: "", multiple: true });
  const albumInput = h("input", { type: "file", accept: "image/*", multiple: true });
  const cameraInput = h("input", { type: "file", accept: "image/*", capture: "environment" });
  const anyFileInput = h("input", { type: "file", accept: acceptAttr(), multiple: true });
  for (const input of [fileInput, folderInput, albumInput, cameraInput, anyFileInput]) {
    input.style.display = "none";
    input.addEventListener("change", () => {
      const files = Array.from(input.files ?? []);
      input.value = "";
      if (files.length === 0) return;
      queue.addFiles(
        files.map((file) => {
          const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
          return relative ? { file, path: relative } : { file };
        }),
      );
    });
  }

  const hintEl = h("div.tip", { style: { marginTop: "8px" } }, ...supportedHintNodes());
  const refreshHint = (): void => {
    hintEl.replaceChildren(...supportedHintNodes());
    // 相册清单也可能刚变（新建/删除相册），下拉跟着重画
    if (albumSelect.options.length === 0) void fetchAlbums();
  };

  const dropzone = h("div.dropzone");
  dropzone.append(
    h("div.ph", { style: { width: "46px", height: "46px", borderRadius: "10px", margin: "0 auto 8px" }, text: "＋" }),
    h("div.drop-title", { style: { fontSize: "13.5px", fontWeight: "600" }, text: "拖入图片或文件夹，也可点击选择文件" }),
    h(
      "div.tip.drop-paste",
      { style: { marginTop: "3px" } },
      "也可以直接按 ",
      h("span.kbd", { text: "Ctrl" }),
      " + ",
      h("span.kbd", { text: "V" }),
      " 粘贴剪贴板里的图片",
    ),
    // 支持哪些格式、单张多大，直接写在这里：进页面就知道，不用先失败一次。
    // 元素留着引用，站点设置变了就重画一次（见 refreshHint）
    hintEl,
  );
  const dropButtons = h(
    "div.flexline",
    { style: { justifyContent: "center", marginTop: "12px" } },
    h("button.btn.sm.pri", { type: "button", text: "选择文件", on: { click: () => fileInput.click() } }),
    h("button.btn.sm", { type: "button", text: "选择文件夹", on: { click: () => folderInput.click() } }),
  );
  dropzone.append(dropButtons);
  dropzone.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest("button, a")) return;
    fileInput.click();
  });

  let dragDepth = 0;
  dropzone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    dragDepth += 1;
    dropzone.classList.add("hot");
  });
  dropzone.addEventListener("dragover", (event) => {
    event.preventDefault();
  });
  dropzone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropzone.classList.remove("hot");
  });
  dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove("hot");
    const transfer = (event as DragEvent).dataTransfer;
    if (!transfer) return;
    void collectFiles(transfer).then((files) => {
      if (files.length > 0) queue.addFiles(files);
    });
  });

  // 桌面端只剩拖拽区本身：四个「入口」卡片只是把同一件事说了四遍
  const desktopCard = h("div.card.upload-desktop", null, dropzone);

  const mobileEntry = (
    icon: string,
    title: string,
    hint: string,
    input: HTMLInputElement,
  ): HTMLButtonElement => {
    return h(
      "button.mentry",
      { type: "button", on: { click: () => input.click() } },
      h("div.ic", { text: icon }),
      h("b", { text: title }),
      h("small", { text: hint }),
    );
  };

  const mobileCard = h(
    "div.card.upload-mobile",
    null,
    h("h4", null, "添加图片"),
    h(
      "div.mentry-row",
      null,
      mobileEntry("▤", "从相册", "可多选", albumInput),
      mobileEntry("◉", "拍照", "打开相机", cameraInput),
      mobileEntry("▧", "从文件", "浏览设备", anyFileInput),
    ),
    qtip(
      "info",
      null,
      "可多次添加图片，确认预览和上传设置后，点击「开始上传」。",
    ),
  );

  // ---------- 预览区 ----------

  const previewHead = h("h4");
  const previewGrid = h("div.grid.g8.qgrid");
  const previewMore = h("div.qpager");
  const previewCard = h("div.card", null, previewHead, previewGrid, previewMore);
  // 翻页位置：队列变化时留在原页，但页码越界就夹回来
  let previewPage = 1;
  let rowPage = 1;

  // ---------- 设置区 ----------

  const albumSelect = h("select.f");
  const tagsInput = h("input.f", { placeholder: "风景,旅行", value: queue.getSettings().tags });
  const visibilitySelect = h(
    "select.f",
    null,
    h("option", { value: "private", text: "私有" }),
    h("option", { value: "public", text: "公开" }),
  );
  // 并发档位按策略上限生成：管理员配 5，下拉里就是 1..5。
  // 档位太多（管理员填了个大数）时换成数字输入，免得下拉长得像一堵墙
  const cap = concurrencyCap();
  const concurrencySelect =
    cap <= CONCURRENCY_SELECT_MAX
      ? h(
          "select.f",
          null,
          ...concurrencyOptions(cap).map((value) =>
            h("option", {
              value: String(value),
              text: value === 1 ? "1（逐张，推荐）" : String(value),
            }),
          ),
        )
      : h("input.f", { type: "number", min: "1", max: String(cap), mono: true });
  const concurrencyValue = (): number => {
    const raw = Number(concurrencySelect.value);
    return Number.isFinite(raw) ? Math.max(1, Math.min(Math.floor(raw), cap)) : 1;
  };
  visibilitySelect.value = queue.getSettings().visibility;
  concurrencySelect.value = String(queue.getSettings().concurrency);

  const settingsTip = h("span.tip.settings-tip", { style: { margin: "0", marginRight: "auto" }, text: "" });
  const startBtn = h("button.btn.pri", { type: "button", text: "开始上传" });
  const inlineActions = h(
    "div.flexline.upload-actions-inline.settings-actions",
    { style: { justifyContent: "flex-end", marginTop: "10px" } },
    startBtn,
  );
  const settingsCard = h(
    "div.card.settings-card",
    null,
    h("h4", null, "上传设置"),
    h(
      "div.row",
      { style: { marginBottom: "12px" } },
      options.guest
        ? null
        : h("div.fld.album-field", { style: { margin: "0" } }, h("label.f", { text: "目标相册" }), albumSelect),
      h("div.fld.tags-field", { style: { margin: "0" } }, h("label.f", { text: "标签（全部共用）" }), tagsInput),
      // 访客没有「隐私」这回事：图片归在访客相册里，而那个账号登不进来，
      // 设成私有等于传完就找不到人认领。所以访客只有公开一种，不摆选择
      options.guest
        ? h(
            "div.fld.visibility-field",
            { style: { margin: "0" } },
            h("label.f", { text: "可见性" }),
            h("div.tip", { style: { margin: "0", paddingTop: "10px" }, text: "公开（访客上传）" }),
          )
        : h("div.fld.visibility-field", { style: { margin: "0" } }, h("label.f", { text: "可见性" }), visibilitySelect),
      h("div.fld.concurrency-field", { style: { margin: "0" } }, h("label.f", { text: "并发数" }), concurrencySelect),
    ),
    h(
      "div.flexline.settings-actions-row",
      { style: { justifyContent: "flex-end" } },
      settingsTip,
      inlineActions,
    ),
  );

  const setAlbumOptions = (
    albums: Array<{ id: number; name: string; slug: string }>,
    albumId?: number | null,
  ): void => {
    const desired = !queue.isRunning() && albumId != null ? albumId : queue.getSettings().albumId;
    // 只列真实存在的相册。以前这里还有个「未分类」选项代表「不指定相册」，
    // 它和「默认相册」并排出现时没人分得清该选哪个——现在不指定相册就等于
    // 进默认相册，下拉里也就只留相册本身。
    albumSelect.replaceChildren(
      ...albums.map((album) => h("option", { value: String(album.id), text: album.name })),
    );

    const wanted = desired != null ? String(desired) : "";
    const hasWanted = wanted !== "" && [...albumSelect.options].some((option) => option.value === wanted);
    if (hasWanted) {
      albumSelect.value = wanted;
    } else {
      // 没选过，或原来选中的相册已经不在了：落到「默认相册」。
      // 下拉里显示哪张，上传就进哪张。
      const fallback = albums.find((album) => album.slug === "default") ?? albums[0] ?? null;
      albumSelect.value = fallback ? String(fallback.id) : "";
    }

    // 页面明确指定了相册，或者我们替用户选定了默认值，都要回写：
    // 只有「用户上次自己选过、而且那张还在」才不回写，免得把他的选择冲掉
    if (!queue.isRunning() && (albumId != null || !hasWanted)) {
      queue.setSettings({ albumId: albumSelect.value ? Number(albumSelect.value) : null });
    }
  };
  /**
   * 相册清单没到位时先摆一行占位。
   *
   * 空着的下拉框看起来像坏了——用户第一次登录时就是这样：面板先渲染，
   * 相册清单还在路上，那一格是白的。占位项是禁用的，选不中，
   * 上传时会走「不指定相册」，服务端把它落进默认相册。
   */
  const setAlbumPlaceholder = (text: string): void => {
    albumSelect.replaceChildren(h("option", { value: "", text, disabled: true }));
    albumSelect.value = "";
  };

  /** 自己把相册清单拉回来。失败的兜底是「默认相册」一项，而不是空白。 */
  const fetchAlbums = async (): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const albums = await loadAlbumOptions(getState().viewingUid);
        setAlbumOptions(albums, options.albumId);
        return;
      } catch {
        // 第一次失败再试一次：多半是首屏几个请求挤在一起
      }
    }
    setAlbumPlaceholder("默认相册（相册清单没读到，按默认相册上传）");
    queue.setSettings({ albumId: null });
  };

  setAlbumOptions(options.albums ?? [], options.albumId);
  if (options.guest) {
    // 访客没有相册清单可读，也不用读：服务端按账号落到访客相册
    setAlbumPlaceholder("访客相册");
    queue.setSettings({ albumId: null });
  } else if ((options.albums?.length ?? 0) === 0) {
    setAlbumPlaceholder("正在读取相册…");
    void fetchAlbums();
  }

  albumSelect.addEventListener("change", () => {
    queue.setSettings({ albumId: albumSelect.value ? Number(albumSelect.value) : null });
  });
  tagsInput.addEventListener("change", () => queue.setSettings({ tags: tagsInput.value }));
  visibilitySelect.addEventListener("change", () => {
    queue.setSettings({ visibility: visibilitySelect.value === "public" ? "public" : "private" });
  });
  concurrencySelect.addEventListener("change", () => {
    // 越界的输入拉回区间：队列也会再夹一次，这里先把界面上的数字摆正
    concurrencySelect.value = String(concurrencyValue());
    queue.setSettings({ concurrency: concurrencyValue() });
  });

  function startOrResume() {
    if (queue.isPaused()) queue.resume();
    else if (queue.queuedCount()) queue.start();
    else fileInput.click();
  }
  startBtn.addEventListener("click", startOrResume);
  albumSelect.setAttribute("aria-label","目标相册");
  visibilitySelect.setAttribute("aria-label","上传可见性");
  concurrencySelect.setAttribute("aria-label","并发数");
  tagsInput.setAttribute("aria-label","本批图片标签");

  // ---------- 队列区 ----------

  const queueTitle = h("div", { style: { fontWeight: "700", fontSize: "13.5px" } });
  const queueSub = h("div.tip", { style: { marginTop: "2px" } });
  const pauseBtn = h("button.btn.sm", { type: "button", text: "暂停" });
  const stopBtn = h("button.btn.sm.dgr", { type: "button", text: "取消" });
  const clearQueueBtn = h("button.btn.sm", { type: "button", text: "清空队列" });
  clearQueueBtn.addEventListener("click", () => {
    queue.clearAll();
  });
  const barInner = h("i", { style: { width: "0%" } });
  const bar = h("div.bar-l", { style: { height: "8px" } }, barInner);
  const doneLabel = h("span");
  const etaLabel = h("span");
  const statHost = h("div.stat", { style: { marginTop: "14px" } });
  const tableHost = h("div", { style: { padding: "0", overflow: "hidden" } });
  const retryAllBtn = h("button.btn", { type: "button", text: "重试失败项" });
  // 一个按钮把上一轮失败清干净，省得一张张点叉
  const clearFailedBtn = h("button.btn", { type: "button", text: "清除失败项", title: "从队列移除上传失败的记录" });
  clearFailedBtn.addEventListener("click", () => {
    const removed = queue.clearFailed();
    if (removed > 0) {
      clearFailedBtn.textContent = `已清空 ${removed} 项`;
      window.setTimeout(() => {
        clearFailedBtn.textContent = "清空失败项";
      }, 1500);
    }
  });
  const exportBtn = h("button.btn", { type: "button", text: "批量获取链接" });
  const clearSuccessBtn = h("button.btn", { type: "button", text: "清除已完成", title: "仅清除队列记录，保留已上传的图片" });
  clearSuccessBtn.addEventListener("click", () => {
    queue.clearSucceeded();
  });
  const queueCard = h(
    "div.card",
    null,
    h(
      "div.flexline",
      { style: { justifyContent: "space-between", marginBottom: "10px" } },
      h("div", { style: { minWidth: "0" } }, queueTitle, queueSub),
      h("div.flexline", null, pauseBtn, stopBtn, clearQueueBtn),
    ),
    bar,
    h(
      "div.flexline",
      { style: { justifyContent: "space-between", marginTop: "8px", fontSize: "12.5px", color: "var(--muted)" } },
      doneLabel,
      etaLabel,
    ),
    statHost,
    h("div", { style: { marginTop: "14px" } }, tableHost),
    h("div.flexline", { style: { marginTop: "14px" } }, retryAllBtn, clearFailedBtn, clearSuccessBtn, exportBtn),
  );

  const uploadBar = h("div.upload-bar");
  const barStartBtn = h("button.btn.pri", { type: "button", text: "开始上传" });
  const barPauseBtn = h("button.btn", { type: "button", text: "暂停" });
  uploadBar.append(barStartBtn, barPauseBtn);

  pauseBtn.addEventListener("click", () => (queue.isPaused() ? queue.resume() : queue.pause()));
  barPauseBtn.addEventListener("click", () => (queue.isPaused() ? queue.resume() : queue.pause()));
  stopBtn.addEventListener("click", () => queue.stop());
  barStartBtn.addEventListener("click", startOrResume);
  retryAllBtn.addEventListener("click", () => queue.retryFailed());
  exportBtn.addEventListener("click", async () => {
    const links = queue.successLinks();
    if (links.length === 0) {
      pushNotice("info", "还没有成功的上传，清单是空的。");
      return;
    }
    linkDialog(queue.snapshot().flatMap(item => item.result?.url ? [{...item.result, name:item.name}] : []));
  });

  const noticesHost = h("div");

  const root = h("div.upload-panel", { class: options.compact ? "is-compact" : "" });
  // 广场首页的紧凑面板也要给登录用户并发选择；游客没有这个选项
  if (options.compact && !options.guest) root.classList.add("show-concurrency");
  root.append(
    noticesHost,
    desktopCard,
    mobileCard,
    previewCard,
    settingsCard,
    queueCard,
    uploadBar,
    fileInput,
    folderInput,
    albumInput,
    cameraInput,
    anyFileInput,
  );

  // ---------- 渲染 ----------

  const previewRefs = new Map<string, HTMLElement>();
  // 行表按 id 记住四个会被就地更新的格子，进度事件只改这几处，不重建整个表
  const rowRefs = new Map<string, { row: HTMLElement; status: HTMLElement; note: HTMLElement; op: HTMLElement }>();

  function renderNotices(): void {
    const children = notices.map((notice) =>
      qtip(notice.tone === "err" ? "err" : notice.tone, null, notice.text),
    );
    noticesHost.replaceChildren(
      ...children.map((node) => h("div", { style: { marginBottom: "10px" } }, node)),
    );
  }

  function pushNotice(tone: "info" | "ok" | "warn" | "err", text: string): void {
    notices = [...notices, { tone, text }].slice(-NOTICE_LIMIT);
    renderNotices();
    // 新提示进来时重新计时；3 秒足够读完一行，也不会把页面长期顶下去
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
    noticeTimer = window.setTimeout(() => {
      noticeTimer = undefined;
      notices = [];
      renderNotices();
    }, 3000);
  }

  function renderPreview(): void {
    const items = queue.snapshot();
    const stats = queue.stats();
    previewCard.style.display = items.length > 0 ? "" : "none";
    if (items.length === 0) return;

    previewHead.replaceChildren(
      document.createTextNode("待上传预览 "),
      h(
        "small",
        {
          text: `${stats.total} 张 · 合计 ${formatBytes(stats.bytesTotal)}${
            stats.success + stats.skipped > 0
              ? ` · 已完成 ${stats.success + stats.skipped} 张`
              : ""
          }`,
        },
      ),
    );
    previewGrid.replaceChildren();
    previewRefs.clear();
    const previewPages = Math.max(1, Math.ceil(items.length / PREVIEW_PAGE_SIZE));
    if (previewPage > previewPages) previewPage = previewPages;
    const from = (previewPage - 1) * PREVIEW_PAGE_SIZE;
    for (const item of items.slice(from, from + PREVIEW_PAGE_SIZE)) {
      previewGrid.append(previewItem(item));
    }
    mountPager(previewMore, items.length, previewPage, previewPages, PREVIEW_PAGE_SIZE, (next) => {
      previewPage = next;
      renderPreview();
    });
  }

  function previewItem(item: QueueItem): HTMLElement {
    const thumb = h("div.ph");
    if (item.previewUrl) {
      thumb.append(h("img", { src: item.previewUrl, alt: item.name, loading: "lazy", decoding: "async" }));
    } else {
      thumb.append(h("span", { text: item.status === "done" || item.status === "skipped" ? "✓" : "—" }));
    }
    const status = statusBadge(item);
    pathClass(thumb, item.id);
    previewRefs.set(item.id, status);
    return h(
      "div.qitem",
      { title: `${item.name}（${formatBytes(item.size)}）` },
      h("button.rm", {
        type: "button",
        text: "×",
        "aria-label": `移除 ${item.name}`,
        on: { click: () => queue.removeItem(item.id) },
      }),
      thumb,
      h("div.nm", { text: item.name }),
      h("span.st", null, status),
    );
  }

  function pathClass(node: HTMLElement, seed: string): void {
    let hash = 0;
    for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) % 997;
    node.classList.add(`c${(hash % 6) + 1}`);
  }

  function rowNote(item: QueueItem): { text: string; mono: boolean; danger: boolean } {
    if ((item.status === "done" || item.status === "skipped") && item.result) {
      // 去重与正常完成显示同一种说明，不暴露服务端是否已有同一份文件
      return { text: shortHash(item.result.sha256, "webp"), mono: true, danger: false };
    }
    if (item.status === "failed") {
      return { text: item.error ?? "上传失败", mono: false, danger: true };
    }
    return { text: item.note ?? "—", mono: false, danger: false };
  }

  let rowSortKey: "name" | "size" | "status" = "name";
  let rowSortAsc = true;
  const statusRank = (status: QueueItem["status"]): number => {
    if (status === "failed") return 0;
    if (status === "needs-reselect") return 1;
    if (status === "uploading") return 2;
    if (status === "ready" || status === "hashing") return 3;
    return 4;
  };
  const sortedRows = (items: QueueItem[]): QueueItem[] => {
    const copy = [...items];
    copy.sort((a, b) => {
      let delta = 0;
      if (rowSortKey === "name") delta = a.name.localeCompare(b.name, "zh-CN");
      else if (rowSortKey === "size") delta = a.size - b.size;
      else delta = statusRank(a.status) - statusRank(b.status);
      return rowSortAsc ? delta : -delta;
    });
    return copy;
  };
  const sortHead = (
    label: string,
    key: "name" | "size" | "status",
    width?: string,
  ): HTMLElement =>
    h(
      "th",
      { style: width ? { width } : undefined },
      h("button.th-sort", {
        type: "button",
        text: `${label}${rowSortKey === key ? (rowSortAsc ? " ↑" : " ↓") : ""}`,
        "aria-label": `按${label}排序`,
        on: {
          click: () => {
            if (rowSortKey === key) rowSortAsc = !rowSortAsc;
            else {
              rowSortKey = key;
              rowSortAsc = true;
            }
            renderRows();
          },
        },
      }),
    );

  function fillOp(op: HTMLElement, item: QueueItem): void {
    const url = item.result?.url ?? null;
    const mode =
      item.status === "failed" || item.status === "needs-reselect" ? "retry" : "remove";
    if (op.dataset.link === (url ?? "") && op.dataset.mode === mode) return;
    op.dataset.link = url ?? "";
    op.dataset.mode = mode;
    const copy = h("button.btn.sm", {
      type: "button",
      text: "获取链接",
      disabled: !url,
      title: url ? "选择格式并复制链接" : "上传成功后才有直链",
      on: {
        click: async () => {
          if (!url) return;
          linkDialog([{...item.result!,name:item.name}]);
        },
      },
    });
    const action =
      item.status === "failed" || item.status === "needs-reselect"
        ? h("button.btn.sm", { type: "button", text: "重试", on: { click: () => queue.retry(item.id) } })
        : h("button.btn.sm.gho", { type: "button", text: "移除", on: { click: () => queue.removeItem(item.id) } });
    op.replaceChildren(copy, action);
    const id=item.result?.id;
    if(id && !options.ownerUid)op.append(h("button.btn.sm",{type:"button",text:"定时回收",on:{click:()=>scheduleDialog([id])}}));
  }

  function renderRows(): void {
    const items = sortedRows(queue.snapshot());
    rowRefs.clear();
    if (items.length === 0) {
      tableHost.replaceChildren();
      return;
    }
    const pages = Math.max(1, Math.ceil(items.length / ROW_PAGE_SIZE));
    if (rowPage > pages) rowPage = pages;
    const shown = items.slice((rowPage - 1) * ROW_PAGE_SIZE, rowPage * ROW_PAGE_SIZE);
    const tbody = h("tbody");
    for (const item of shown) {
      const note = rowNote(item);
      const statusCell = h("td", { "data-label": "状态" }, statusBadge(item));
      const noteCell = h("td", {
        "data-label": "说明",
        class: note.mono ? "mono" : "",
        style: {
          fontSize: note.mono ? "11px" : "12.5px",
          color: note.danger ? "var(--danger)" : note.mono ? "var(--faint)" : "var(--muted)",
        },
        text: note.text,
      });
      const op = h("td", { "data-label": "操作" });
      fillOp(op, item);
      const row = h(
        "tr",
        { "data-id": item.id },
        h("td", { "data-label": "文件", text: item.name, style: { wordBreak: "break-all" } }),
        h("td", { "data-label": "大小", text: formatBytes(item.size) }),
        statusCell,
        noteCell,
        op,
      );
      rowRefs.set(item.id, { row, status: statusCell, note: noteCell, op });
      tbody.append(row);
    }
    const thead = h(
      "thead",
      null,
      h(
        "tr",
        null,
        sortHead("文件", "name", "40%"),
        sortHead("大小", "size", "96px"),
        sortHead("状态", "status", "132px"),
        h("th", { text: "说明" }),
        h("th", { style: { width: "170px" }, text: "操作" }),
      ),
    );
    const table = h("table.responsive", null, thead, tbody);
    const wrap = h("div.table-wrap", { style: { maxHeight: "260px", overflow: "auto" } }, table);
    const pager = h("div.qpager", { style: { padding: "8px 10px" } });
    mountPager(pager, items.length, rowPage, pages, ROW_PAGE_SIZE, (next) => {
      rowPage = next;
      renderRows();
    });
    tableHost.replaceChildren(wrap, pager);
  }

  function updateRow(item: QueueItem): void {
    const refs = rowRefs.get(item.id);
    if (!refs) return;
    refs.status.replaceChildren(statusBadge(item));
    const note = rowNote(item);
    refs.note.textContent = note.text;
    refs.note.className = note.mono ? "mono" : "";
    refs.note.style.color = note.danger ? "var(--danger)" : note.mono ? "var(--faint)" : "var(--muted)";
    refs.note.style.fontSize = note.mono ? "11px" : "12.5px";
    fillOp(refs.op, item);
  }

  function updatePreviewItem(item: QueueItem): void {
    // 预览格里的徽标是队列建的那个节点，就地换内容；行表则用 rowRefs
    previewRefs.get(item.id)?.replaceChildren(statusBadge(item));
  }

  function updateProgress(): void {
    const stats = queue.stats();
    const items = queue.snapshot();
    queueCard.style.display = items.length > 0 ? "" : "none";
    uploadBar.classList.toggle("on", items.length > 0);

    barInner.style.width = `${stats.percent}%`;
    doneLabel.replaceChildren(
      document.createTextNode("已处理 "),
      h("b", { style: { color: "var(--text)" }, text: formatNumber(stats.success + stats.skipped + stats.failed) }),
      document.createTextNode(` / ${formatNumber(stats.total)}`),
    );
    const eta = queue.estimatedRemainingMs();
    etaLabel.textContent =
      queue.isRunning() && !queue.isPaused() && eta > 0 ? `预计剩余 ${formatDuration(eta / 1000)}` : "";

    const running = queue.isRunning();
    const paused = queue.isPaused();
    const processed = stats.total > 0 && stats.waiting === 0;
    // 用 queuedCount 而不是 readyCount：刚选完文件的瞬间全在算哈希，
    // 这时按钮也该是可点的（点了就先置运行态，就绪后自动开传）
    const queued = queue.queuedCount();
    queueTitle.textContent = paused
      ? `已暂停（剩余 ${formatNumber(stats.waiting)} 张）`
      : running
        ? `正在上传 ${formatNumber(stats.total)} 张图片`
        : stats.total > 0
          ? `队列：${formatNumber(stats.total)} 张`
          : "";
    const settings = queue.getSettings();
    const albumName =
      [...albumSelect.options].find((option) => option.value === String(settings.albumId ?? ""))?.text ?? "默认相册";
    queueSub.textContent = options.guest
      ? `目标相册「访客相册」${settings.tags ? ` · 标签「${settings.tags}」` : ""} · 可见性 公开 · 并发 ${
          settings.concurrency
        }`
      : `目标相册「${albumName}」${settings.tags ? ` · 标签「${settings.tags}」` : ""} · 可见性 ${
          settings.visibility === "public" ? "公开" : "私有"
        } · 并发 ${settings.concurrency}`;

    statHost.replaceChildren(
      // 成功与去重都算「已完成」，不把服务端已有文件这件事暴露在统计里
      statCard("已完成", formatNumber(stats.success + stats.skipped), "ok"),
      statCard("等待中", formatNumber(stats.waiting), "muted"),
      statCard("失败", formatNumber(stats.failed), stats.failed > 0 ? "err" : "muted"),
      statCard("总计", formatNumber(stats.total), "muted"),
    );

    pauseBtn.textContent = paused ? "继续" : "暂停";
    barPauseBtn.textContent = paused ? "继续" : "暂停";
    pauseBtn.hidden = !running || processed;
    stopBtn.hidden = !running || processed;
    clearQueueBtn.hidden = running && !processed;
    const label = paused ? "继续上传" : running ? "正在上传…" :
      queued ? "开始上传（" + formatNumber(queued) + " 张）" : "选择图片";
    for (const button of [startBtn,barStartBtn]) {
      button.textContent = label;
      button.disabled = running && !paused;
    }
    // 整批保持同一个目标相册和可见性，防止待传文件意外公开。
    for (const input of [albumSelect, visibilitySelect, tagsInput]) input.disabled = running;
    barPauseBtn.hidden = !running || paused || processed;
    retryAllBtn.disabled = queue.failedItems().length === 0;
    clearFailedBtn.disabled = retryAllBtn.disabled;
    clearSuccessBtn.disabled = stats.success + stats.skipped === 0;
    exportBtn.disabled = queue.successLinks().length === 0;
    clearQueueBtn.disabled = items.length === 0;

    // 队列不跨刷新保留：刷新后这张清单就该是空的（文件本身浏览器也存不下）
    const hasReselect = stats.needsReselect > 0;
    // 这句每次更新都会重写，所以「访客」那一版也写在这里——
    // 写进初始值里会被紧接着的这次更新覆盖掉
    settingsTip.classList.toggle("public-warning",!!options.guest || settings.visibility==="public");
    settingsTip.textContent = hasReselect
      ? `${stats.needsReselect} 张需要重新选择文件（刷新后文件需要重新选）。`
      : options.guest
        ? "访客上传的图片将公开显示，站点会记录上传来源。请勿上传敏感内容。"
        : settings.visibility==="public"
          ? "持有公开直链的人可查看和保存图片。含个人信息的图片建议设为私有。"
          : "私有图片不会出现在公开广场。创建分享后，获得访问权限的人也能查看。";
  }

  function renderAll(): void {
    renderPreview();
    renderRows();
    updateProgress();
  }

  // ---------- 事件绑定 ----------

  // 站点或用户设置变了（管理员改了格式白名单、配额调整）就刷新提示：
  // 这一页一直开着的时候，清单不该还停在进页面时那份
  // 调用方在 createUploadPanel 返回后立刻挂载；microtask 里确认它确实上过页面。
  // 不能只靠「收到过队列事件」判断，否则从头到尾没上传过的旧面板会漏掉 detach。
  queueMicrotask(() => {
    if (root.isConnected) wasConnected = true;
  });
  const stateUnsubscribe = subscribeState(() => {
    if (destroyed) return;
    if (wasConnected && !root.isConnected) return;
    refreshHint();
  });
  let progressFrame = 0;
  function scheduleProgress() {
    if (progressFrame) return;
    progressFrame = requestAnimationFrame(()=>{
      progressFrame = 0;
      if(!destroyed) updateProgress();
    });
  }
  const unsubscribe = queue.subscribe((event) => {
    if (destroyed) return;
    // 页面切走后旧面板还挂在队列上：必须在第一次事件时断开，
    // 否则同一个失败事件会在隐藏面板上再弹一次 toast（用户会看到两遍）。
    if (root.isConnected) wasConnected = true;
    else if (wasConnected) {
      detach();
      return;
    }
    switch (event.kind) {
      case "items":
        renderAll();
        break;
      case "item": {
        const item = queue.snapshot().find((entry) => entry.id === event.id);
        if (!item) break;
        updateRow(item);
        updatePreviewItem(item);
        scheduleProgress();
        break;
      }
      case "state": {
        updateProgress();
        // 相册清单与上传设置是两条异步线：迟到的旧设置（尤其是 null）
        // 不能把已经选好的相册冲掉，否则下拉会只剩一个空框。
        const wanted = queue.getSettings().albumId;
        const available = [...albumSelect.options]
          .map((option) => option.value)
          .filter((value) => value !== "");
        if (wanted != null && available.includes(String(wanted))) {
          if (albumSelect.value !== String(wanted)) albumSelect.value = String(wanted);
        } else if (albumSelect.value !== "" && available.includes(albumSelect.value)) {
          const fallback = Number(albumSelect.value);
          if (Number.isFinite(fallback)) queue.setSettings({ albumId: fallback });
        } else if (available.length > 0) {
          const first = Number(available[0]);
          if (Number.isFinite(first)) {
            albumSelect.value = String(first);
            queue.setSettings({ albumId: first });
          }
        }
        tagsInput.value = queue.getSettings().tags;
        visibilitySelect.value = queue.getSettings().visibility;
        concurrencySelect.value = String(queue.getSettings().concurrency);
        break;
      }
      case "notice":
        pushNotice(event.tone, event.text);
        break;
      case "error": {
        const err = event.error;
        const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
        // 失败风暴不能变成一屏 toast：按「错误码 + 文案」合并，30 秒内只提示一次。
        // 同一批里多张图因同一个后端故障失败时，用户只需要知道一次。
        const key = err instanceof ApiError ? `${err.code}:${message}` : message;
        const now = Date.now();
        if (key !== lastToast.key || now - lastToast.at > 30_000) {
          lastToast = { key, at: now };
          if (err instanceof ApiError && (err.code === "RATE_LIMITED" || err.code === "QUEUE_FULL")) {
            toastRateLimited(err);
          } else {
            toastError(err);
          }
        }
        break;
      }
      case "finished":
        options.onFinished?.(event.stats);
        break;
    }
  });

  const uploadUnsubscribe = options.onUploaded ? queue.onUploaded(options.onUploaded) : () => undefined;

  const onPaste = (event: ClipboardEvent): void => {
    if (destroyed || !root.isConnected) return;
    const target = event.target as HTMLElement | null;
    // 在输入框里粘贴文本不要触发上传
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    queue.addFiles(files.map((file) => ({ file })));
  };
  document.addEventListener("paste", onPaste);

  // 拖到面板外松手时不要让浏览器直接打开这个文件
  const preventDrop = (event: DragEvent): void => {
    if (!destroyed && root.isConnected) event.preventDefault();
  };
  document.addEventListener("dragover", preventDrop);
  document.addEventListener("drop", preventDrop);

  renderAll();

  /** 拆掉面板的全部订阅与全局监听；重复调用无副作用。 */
  function detach(): void {
    if (destroyed) return;
    destroyed = true;
    cancelAnimationFrame(progressFrame);
    if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
    unsubscribe();
    stateUnsubscribe();
    uploadUnsubscribe();
    document.removeEventListener("paste", onPaste);
    document.removeEventListener("dragover", preventDrop);
    document.removeEventListener("drop", preventDrop);
    root.remove();
  }

  return {
    root,
    refreshAlbums(albums, albumId) {
      setAlbumOptions(albums, albumId);
      updateProgress();
    },
    destroy: detach,
  };
}
