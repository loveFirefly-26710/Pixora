import {currentArt} from "../core/state";
import {formatBytes} from "../core/format";
import {accountLabel as displayUser} from "../core/state";
import {preferenceCard} from "../ui/preferences";
import { ApiError, request, requestPage } from "../core/api";
import { absUrl } from "../core/config";
import { h, keepScroll, mount } from "../core/dom";
import { confirmDialog, openModal, promptDialog } from "../core/modal";
import { openMailTemplates } from "./mail-templates";
import { loginMethodsCard } from "./login-methods-card";
import type { PageContext } from "../core/router";
import { toastError, toastOk } from "../core/toast";
import { currentUser, loadMe, loadSite } from "../core/state";
import { reloadMusic, syncMusicDefaults } from "../core/music";
import { openAnnouncementModal } from "../ui/announcement";
import { BUILTIN_AVATAR } from "../ui/brand";
import { refreshNav } from "../ui/shell";
import type { AdminSettings, ImageItem, MusicPlaylist } from "../core/types";
import type { AnimSelect } from "../ui/widgets";
import {
  animSelect,
  badge,
  card,
  cardHead,
  cardNode,
  field,
  pageHead,
  qtip,
  select,
  spinner,
  switchRow,
  textarea,
  textInput,
} from "../ui/widgets";

/** 广场每行几张图。列数越少，单张预览越大。 */
const GRID_COLUMN_OPTIONS = [
  { value: "2", label: "2 列 · 最大" },
  { value: "3", label: "3 列 · 推荐" },
  { value: "4", label: "4 列" },
  { value: "5", label: "5 列" },
  { value: "6", label: "6 列 · 最小" },
];

const SECURITY_OPTIONS = [
  { value: "ssl", label: "SSL（465，隐式加密）" },
  { value: "starttls", label: "STARTTLS（587）" },
  { value: "plain", label: "不加密（仅内网自建）" },
];

/** Firefly 常用的两条公共备用 Meting 源，一键追加，省得手敲。 */
const COMMON_MUSIC_BACKUPS = [
  "https://api.injahow.cn/meting/?server=:server&type=:type&id=:id",
  "https://api.moeyao.cn/meting/?server=:server&type=:type&id=:id",
];

/** Meting 支持的平台名。与 core::music::PLATFORMS 保持一致。 */
const MUSIC_PLATFORMS = [
  { value: "netease", label: "网易云音乐" },
  { value: "tencent", label: "QQ 音乐" },
  { value: "kugou", label: "酷狗音乐" },
  { value: "kuwo", label: "酷我音乐" },
  { value: "migu", label: "咪咕音乐" },
  { value: "baidu", label: "百度音乐" },
  { value: "xiami", label: "虾米音乐" },
  { value: "joox", label: "JOOX" },
];

/** 一个命名集合：名字 + 勾选的相册 id。 */
interface PlazaCollectionDraft {
  name: string;
  albumIds: Set<number>;
}

/** 页面上可编辑的值集中在这一份里。 */
interface SettingsDraft {
  siteName: HTMLInputElement;
  baseUrl: HTMLInputElement;
  siteMode: HTMLSelectElement;
  plazaPublic: boolean;
  plazaColumns: HTMLSelectElement;
  plazaAutoRefresh: HTMLInputElement;
  /** 首页公告：打开广场后自动弹出 */
  announcementEnabled: boolean;
  announcementTitle: HTMLInputElement;
  announcementBody: HTMLTextAreaElement;
  announcementStarts: HTMLInputElement;
  announcementEnds: HTMLInputElement;
  /** 维护模式：开启后非管理员只读 */
  maintenanceEnabled: boolean;
  maintenanceMessage: HTMLInputElement;
  /** 首页只展示这些公开相册；空 = 全部公开图片 */
  plazaAlbumIds: Set<number>;
  /** 命名集合：每个集合从公开相册里勾选 */
  plazaCollections: PlazaCollectionDraft[];
  recycleRetention: HTMLInputElement;
  musicEnabled: boolean;
  musicAutoplay: boolean;
  /** 新访客默认音量，0～1 */
  musicDefaultVolume: HTMLInputElement;
  musicSource: HTMLSelectElement;
  /** 主 API 在前，备用 API 按顺序排在后面 */
  musicApiUrls: string[];
  /** 环境变量指定的容器内目录；有值时本地目录输入框只读 */
  musicLocalDirEnv: string | null;
  musicPlatform: HTMLSelectElement;
  musicPlaylistId: HTMLInputElement;
  musicLocalDir: HTMLInputElement;
  registerEnabled: boolean;
  /** 允许注册的邮箱域名白名单，逗号分隔；空清单关闭注册 */
  emailDomains: HTMLInputElement;

  sessionIdle: HTMLInputElement;
  sessionAbsolute: HTMLInputElement;
  sessionRemember: HTMLInputElement;
  sessionHistoryDays: HTMLInputElement;
  hotlinkEnabled: boolean;
  hotlinkAllowEmpty: boolean;
  hotlinkDomains: HTMLInputElement;
  moderationEnabled: boolean;
  moderationProvider: HTMLSelectElement;
  moderationThreshold: HTMLInputElement;
  moderationEndpoint: HTMLInputElement;
  moderationScoreField: HTMLInputElement;
  moderationRegion: HTMLInputElement;
  moderationAppId: HTMLInputElement;
  moderationAccessKey: HTMLInputElement;
  moderationSecretKey: HTMLInputElement;
  moderationToken: HTMLInputElement;
  moderationUserEnabled: boolean;
  moderationAdminEnabled: boolean;
  moderationBanAfter: HTMLInputElement;
  moderationBanMinutes: HTMLInputElement;
  moderationNotify: boolean;
  moderationFailOpen: boolean;
  thumbClient: boolean;
  thumbFallback: boolean;
  smtpHost: HTMLInputElement;
  smtpPort: HTMLInputElement;
  smtpSecurity: HTMLSelectElement;
  smtpUser: HTMLInputElement;
  smtpPassword: HTMLInputElement;
  fromName: HTMLInputElement;
  fromEmail: HTMLInputElement;
  appealEmail: HTMLInputElement;
  disposableCheck: boolean;
  mxCheck: boolean;
  thirdPartyCheck: boolean;
  /** 亮色主题的桌面端背景图（上传后的公开地址） */
  backgrounds: string[];
  /** 亮色主题的移动端背景图；空数组表示沿用桌面端 */
  backgroundsMobile: string[];
  /** 暗色主题的桌面端背景图；空数组表示暗色下没有壁纸 */
  backgroundsDark: string[];
  /** 暗色主题的移动端背景图；空数组表示暗色手机上没有壁纸 */
  backgroundsMobileDark: string[];
  backgroundMode: AnimSelect;
  /** 四组随机图配置：亮/暗 × 桌面/移动，来源为空就是不设置 */
  randomLight: RandomSourceDraft;
  randomLightMobile: RandomSourceDraft;
  randomDark: RandomSourceDraft;
  randomDarkMobile: RandomSourceDraft;
  backgroundOpacity: HTMLInputElement;
  backgroundBlur: HTMLInputElement;
  backgroundInterval: HTMLInputElement;
  /** 壁纸上卡片的不透明度（百分比） */
  cardOpacity: HTMLInputElement;

}

/** 加载态。 */
function loadingBlock(text: string): HTMLElement {
  return h(
    "div.card",
    { style: { display: "flex", alignItems: "center", gap: "8px", color: "var(--muted)", fontSize: "13px" } },
    spinner(),
    text,
  );
}

/** 错误态：服务端原话 + 重试。 */
function errorBlock(err: unknown, onRetry: () => void): HTMLElement {
  const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
  const detail = err instanceof ApiError ? err.detail : null;
  return card(
    null,
    qtip("err", "加载失败", detail ? `${message}（${detail}）` : message),
    h("button.btn", { type: "button", text: "重试", on: { click: onRetry } }),
  );
}

function intOf(input: HTMLInputElement): number {
  const value = Number(input.value.trim());
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

/** 自动刷新间隔：0 = 关闭；正数进 5–3600 秒。后端还会再钳一次。 */
function autoRefreshSeconds(input: HTMLInputElement): number {
  const value = Math.min(3600, intOf(input));
  return value > 0 ? Math.max(5, value) : 0;
}

/** `<input type="datetime-local">` 与 RFC3339 互转。 */
function toLocalDateTime(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalDateTime(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function unitInput(input: HTMLInputElement, unit: string): HTMLElement {
  return h(
    "div.row",
    null,
    input,
    h("span", { style: { flex: "0 0 60px", lineHeight: "34px", color: "var(--muted)" }, text: unit }),
  );
}

export async function render(ctx: PageContext): Promise<void> {
  // 保存设置走的就是这个函数，先把滚动位置记下来
  const restoreScroll = keepScroll();
  const hash=location.hash;
  const reload = (): void => {if(location.hash===hash)void render(ctx)};
  // 只有第一次进页面才摆加载占位。重画的时候旧内容还撑着页面高度，
  // 先清空的话文档会矮到一屏以内，滚动位置就被浏览器夹回顶部了
  const firstPaint = !ctx.outlet.hasChildNodes();
  if (firstPaint) {
    const boot = h("div.pad");
    mount(ctx.outlet, boot);
    boot.append(loadingBlock("正在读取系统设置…"));
  }

  try {
    // 请求限速和上传限制由各自页面独立加载。
    const data = await request<AdminSettings>("/admin/settings");
    if(location.hash!==hash)return;
    mount(ctx.outlet, h("div.pad", null, ...view(reload, data,ctx)));
    restoreScroll();
  } catch (err) {
    if(location.hash!==hash)return;
    mount(ctx.outlet, h("div.pad", null, errorBlock(err, reload)));
  }
}

function view(reload: () => void, data: AdminSettings,ctx:PageContext): Node[] {
  if(ctx.path==="/admin/avatars")return avatarSettings(data,reload);
  const draft: SettingsDraft = {
    siteName: textInput({ value: data.site.name }),
    baseUrl: textInput({ value: data.site.base_url, mono: true }),
    siteMode: select([{value:"personal",label:"私人图床 · 登录后进入我的图片"},{value:"public",label:"公共图床 · 广场与上传"},{value:"gallery",label:"图库展示 · 收起上传面板"}],data.site.site_mode ?? "public"),
    plazaPublic: data.site.plaza_public,
    plazaColumns: select(GRID_COLUMN_OPTIONS, String(data.site.plaza_grid_columns ?? 3)),
    plazaAutoRefresh: textInput({
      value: String(data.site.plaza_auto_refresh_seconds ?? 5),
      type: "number",
      mono: true,
      min: "0",
      max: "3600",
    }),
    announcementEnabled: data.site.announcement?.enabled ?? false,
    announcementTitle: textInput({
      value: data.site.announcement?.title ?? "",
      placeholder: "例如：站点维护通知",
    }),
    announcementBody: textarea({
      value: data.site.announcement?.body ?? "",
      rows: 5,
      placeholder: "公告正文。支持换行；留空时即使开启也不会弹出。",
    }),
    announcementStarts: h("input.f", {
      type: "datetime-local",
      value: toLocalDateTime(data.site.announcement?.starts_at ?? null),
      "aria-label": "公告开始时间",
    }),
    announcementEnds: h("input.f", {
      type: "datetime-local",
      value: toLocalDateTime(data.site.announcement?.ends_at ?? null),
      "aria-label": "公告结束时间",
    }),
    maintenanceEnabled: data.site.maintenance_enabled ?? false,
    maintenanceMessage: textInput({
      value: data.site.maintenance_message ?? "",
      placeholder: "站点正在维护，暂时只能浏览公开图片。",
    }),
    plazaAlbumIds: new Set(data.site.plaza_album_ids ?? []),
    plazaCollections: Object.entries(data.site.plaza_collections ?? {})
      .map(([name, ids]) => ({ name, albumIds: new Set(ids) }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN")),
    recycleRetention: textInput({
      value: String(data.site.recycle_retention_days ?? 30),
      type: "number",
      mono: true,
      min: "0",
      max: "365",
    }),
    musicEnabled: data.music?.enabled ?? false,
    musicAutoplay: data.music?.autoplay ?? false,
    musicDefaultVolume: (() => {
      const input = h("input.music-default-volume", {
        type: "range",
        min: "0",
        max: "1",
        step: "0.01",
        value: String(Math.max(0, Math.min(1, data.music?.default_volume ?? 0.3))),
        "aria-label": "默认音量",
      });
      input.id = "music-default-volume";
      return input;
    })(),
    musicSource: select(
      [
        { value: "api", label: "Meting API（推荐）" },
        { value: "local", label: "服务器本地目录" },
      ],
      data.music?.source === "local" ? "local" : "api",
    ),
    musicApiUrls: (() => {
      const urls = (data.music?.api_urls ?? [])
        .map((url) => url.trim())
        .filter((url) => url.length > 0);
      return urls.length > 0 ? urls : [data.music?.api_url ?? ""];
    })(),
    musicLocalDirEnv: data.music?.local_dir_env ?? null,
    musicPlatform: select(MUSIC_PLATFORMS, data.music?.platform ?? "netease"),
    musicPlaylistId: textInput({
      value: data.music?.playlist_id ?? "",
      mono: true,
      placeholder: "歌单 ID，例如 2884035",
    }),
    musicLocalDir: textInput({
      value: data.music?.local_dir ?? "",
      mono: true,
      placeholder: "例如 /srv/pixora/music 或 D:\\Music",
    }),
    registerEnabled: data.site.register_enabled,
    emailDomains: textInput({
      value: data.site.email_domains ?? "",
      mono: true,
      placeholder: "qq.com, 163.com, outlook.com",
    }),

    thumbClient: data.thumb.client,
    thumbFallback: data.thumb.server_fallback,
    smtpHost: textInput({ value: data.mail.smtp_host, mono: true }),
    smtpPort: textInput({ value: String(data.mail.smtp_port), type: "number", mono: true }),
    smtpSecurity: select(SECURITY_OPTIONS, data.mail.smtp_security || "ssl"),
    smtpUser: textInput({ value: data.mail.smtp_user, mono: true }),
    smtpPassword: textInput({
      type: "password",
      placeholder: data.mail.password_set ? "已配置（留空表示不修改）" : "还没配置 SMTP 密码",
    }),
    fromName: textInput({ value: data.mail.from_name }),
    fromEmail: textInput({ value: data.mail.from_email, mono: true }),
    appealEmail: textInput({ value: data.mail.appeal_email, mono: true }),
    disposableCheck: data.mail.disposable_check,
    mxCheck: data.mail.mx_check,
    thirdPartyCheck: data.mail.third_party_check,
    backgrounds: [...(data.appearance.backgrounds ?? [])],
    backgroundsMobile: [...(data.appearance.backgrounds_mobile ?? [])],
    backgroundsDark: [...(data.appearance.backgrounds_dark ?? [])],
    backgroundsMobileDark: [...(data.appearance.backgrounds_mobile_dark ?? [])],
    backgroundMode: animSelect(
      [
        { value: "single", label: "单图", hint: "只用第一张，适合一张主视觉" },
        { value: "slideshow", label: "多图轮播", hint: "按顺序淡入淡出" },
        { value: "random", label: "随机图 API", hint: "每次换一批，来源可配" },
      ],
      data.appearance.background_mode ?? "single",
    ),
    randomLight: randomDraft(data, false, false),
    randomLightMobile: randomDraft(data, true, false),
    randomDark: randomDraft(data, false, true),
    randomDarkMobile: randomDraft(data, true, true),
    backgroundOpacity: (() => {
      const input = h("input", {
        type: "range",
        min: "0",
        max: "100",
        step: "1",
        value: String(Math.round((data.appearance.background_opacity ?? 0.32) * 100)),
        "aria-label": "背景图透明度",
      });
      return input;
    })(),
    backgroundBlur: textInput({
      value: String(data.appearance.background_blur ?? 0),
      type: "number",
      mono: true,
      min: "0",
      max: "40",
    }),
    backgroundInterval: textInput({
      value: String(data.appearance.background_interval ?? 12),
      type: "number",
      mono: true,
      min: "3",
      max: "3600",
    }),
    cardOpacity: h("input", {
      type: "range",
      min: "0",
      max: "100",
      step: "1",
      value: String(data.appearance.card_opacity ?? 94),
      "aria-label": "卡片不透明度",
    }),

    sessionIdle: textInput({
      value: String(data.session?.idle_minutes ?? 120),
      type: "number",
      mono: true,
      min: "0",
    }),
    sessionAbsolute: textInput({
      value: String(data.session?.absolute_days ?? 30),
      type: "number",
      mono: true,
      min: "0",
    }),
    sessionRemember: textInput({
      value: String(data.session?.remember_days ?? 30),
      type: "number",
      mono: true,
      min: "1",
    }),
    sessionHistoryDays: textInput({
      value: String(data.session?.history_retention_days ?? 90),
      type: "number",
      mono: true,
      min: "0",
    }),
    hotlinkEnabled: data.security?.hotlink_enabled ?? false,
    hotlinkAllowEmpty: data.security?.hotlink_allow_empty ?? true,
    hotlinkDomains: textInput({ value: data.security?.hotlink_domains ?? "", mono: true }),
    moderationEnabled: data.moderation?.enabled ?? false,
    moderationProvider: select(
      [
        { value: "aliyun", label: "阿里云内容安全" },
        { value: "tencent", label: "腾讯云图片内容安全" },
        { value: "baidu", label: "百度图像审核" },
        { value: "nsfwjs", label: "自建 NSFWJS 服务" },
      ],
      data.moderation?.provider ?? "aliyun",
    ),
    moderationThreshold: textInput({
      value: String(data.moderation?.threshold ?? 70),
      type: "number",
      mono: true,
      min: "1",
      max: "100",
    }),
    moderationEndpoint: textInput({
      value: data.moderation?.endpoint ?? "",
      mono: true,
      placeholder: "https://nsfw.example.com/check",
    }),
    moderationScoreField: textInput({ value: data.moderation?.score_field ?? "nsfw", mono: true }),
    moderationRegion: textInput({ value: data.moderation?.region ?? "", mono: true }),
    moderationAppId: textInput({ value: data.moderation?.app_id ?? "", mono: true }),
    moderationAccessKey: textInput({
      type: "password",
      placeholder: data.moderation?.access_key_set ? "已配置（留空表示不修改）" : "AccessKeyId / SecretId / API Key",
    }),
    moderationSecretKey: textInput({
      type: "password",
      placeholder: data.moderation?.secret_key_set ? "已配置（留空表示不修改）" : "AccessKeySecret / SecretKey",
    }),
    moderationToken: textInput({
      type: "password",
      placeholder: data.moderation?.token_set ? "已配置（留空表示不修改）" : "自建服务的 Bearer Token（可留空）",
    }),
    moderationUserEnabled: data.moderation?.user_enabled ?? true,
    moderationAdminEnabled: data.moderation?.admin_enabled ?? false,
    moderationBanAfter: textInput({
      value: String(data.moderation?.ban_after ?? 3),
      type: "number",
      mono: true,
      min: "0",
    }),
    moderationBanMinutes: textInput({
      value: String(data.moderation?.ban_minutes ?? 1440),
      type: "number",
      mono: true,
      min: "0",
    }),
    moderationNotify: data.moderation?.notify_admin ?? true,
    moderationFailOpen: data.moderation?.fail_open ?? true,
  };
  // 登录方式那张卡自己拉配置：整页草稿里塞不下密钥这类东西
  const section=ctx.path==="/admin/mail"?"mail":ctx.query.get("section");
  const cards=h("div.cardflow");
  let title="站点信息";
  if(section==="login"){
    title="登录与会话";
    const methods=h("div");
    void loginMethodsCard().then(node=>methods.replaceChildren(node));
    cards.append(sessionCard(draft),methods);
  }else if(section==="images"){
    title="图片与审核";
    cards.append(thumbCard(draft),securityCard(draft),moderationCard(draft));
  }else if(section==="appearance"){
    title="外观与音乐";
    cards.append(h("a.profile-shortcut",{href:"#/admin/avatars",text:"默认头像合集 · 选择公开相册、清理未引用素材 →"}),pageArtCard(),appearanceCard(reload,draft,data),musicCard(draft));
  }else if(section==="mail"){
    title="邮件与通知";
    cards.append(mailCard(draft));
  }else{
    cards.append(siteCard(draft,data),preferenceCard(),plazaAlbumsCard(draft,data));
  }
  return [pageHead(title),settingsActionBar(draft,data,reload,section),cards];
}

/** 各分区只提交当前页面展示的配置。 */
function settingsActionBar(
  draft: SettingsDraft,
  data: AdminSettings,
  reload: () => void,
  section:string|null,
): HTMLElement {
  const saveBtn = h("button.btn.pri", { type: "button", text: "保存设置" });
  saveBtn.addEventListener("click", (event) =>
    void save(reload, draft, data, event.currentTarget as HTMLButtonElement,section),
  );
  return h(
    "div.settings-bar",
    null,
    h(
      "div.settings-bar-main",
      null,
      h("b", { text: "当前分区" }),
      h("span.settings-bar-sub", {
        text: "保存当前分区后再切换页面。带独立保存按钮的设置需单独提交。",
      }),
    ),
    h("span.spacer"),
    h("div.settings-bar-actions", null, saveBtn),
  );
}

/** 首页展示范围：从全站公开相册里勾选；一个都不选就沿用「全部公开图片」。 */
function plazaAlbumsCard(draft: SettingsDraft, data: AdminSettings): HTMLElement {
  const albums = data.plaza_albums ?? [];
  const list = h("div", {
    style: {
      display: "grid",
      gap: "6px",
      maxHeight: "280px",
      overflowY: "auto",
      padding: "2px",
    },
  });
  if (albums.length === 0) {
    list.append(
      h("div.tip", {
        text: "目前没有公开相册。不选时广场仍会展示全部公开图片。",
      }),
    );
  } else {
    for (const album of albums) {
      const box = h("input", { type: "checkbox", checked: draft.plazaAlbumIds.has(album.id) });
      box.addEventListener("change", () => {
        if (box.checked) draft.plazaAlbumIds.add(album.id);
        else draft.plazaAlbumIds.delete(album.id);
        paint();
      });
      list.append(
        h(
          "label.flexline",
          {
            style: {
              alignItems: "center",
              gap: "9px",
              padding: "7px 9px",
              border: "1px solid var(--border)",
              borderRadius: "9px",
              cursor: "pointer",
            },
          },
          box,
          h(
            "span",
            { style: { flex: "1", minWidth: "0", display: "flex", flexDirection: "column", gap: "1px" } },
            h("b", { text: album.name }),
            h("span", {
              style: { color: "var(--muted)", fontSize: "11.5px" },
              text: displayUser({email:album.owner_email,nickname:album.owner_nickname}),
            }),
          ),
          h("span.tag", { text: `${album.image_count} 张` }),
        ),
      );
    }
  }

  const summary = h("div.tip");
  const paint = (): void => {
    summary.textContent =
      draft.plazaAlbumIds.size === 0
        ? "当前不限制：全部公开图片都会进入广场。"
        : `当前只展示选中的 ${draft.plazaAlbumIds.size} 个公开相册。`;
  };
  paint();
  const clear = h("button.btn.sm", {
    type: "button",
    text: "清空选择（展示全部）",
    on: {
      click: () => {
        draft.plazaAlbumIds.clear();
        for (const box of list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')) {
          box.checked = false;
        }
        paint();
      },
    },
  });

  const node = cardNode(
    cardHead("首页展示相册"),
    h("div.tip", {
      text: "只从「公开相册」里挑。选中的相册里，图片自身也必须是公开的才会出现在广场；相册后来改回私有会自动失效。",
    }),
    list,
    h("div.flexline", { style: { marginTop: "8px", alignItems: "center" } }, summary, h("span.spacer"), clear),
    h("div.fld", { style: { marginTop: "14px" } },
      h("label.f", { text: "命名集合（随机图 API 用）" }),
      plazaCollectionsEditor(draft, albums),
      h("div.tip", {
        text: "每个集合勾选若干公开相册；随机图请求 /api/v1/random?collection=集合名 时只从这些相册里挑。",
      }),
    ),
  );
  // 外观卡片里的「去新建合集」按这个 id 找过来
  node.id = "plaza-collections";
  return node;
}

/** 命名集合编辑器：每个集合从公开相册里勾选，不再手写 JSON。 */
function plazaCollectionsEditor(
  draft: SettingsDraft,
  albums: NonNullable<AdminSettings["plaza_albums"]>,
): HTMLElement {
  const box = h("div.plaza-collection-list");
  const knownIds = new Set(albums.map((album) => album.id));
  let focusIndex: number | null = null;

  const nextName = (): string => {
    const names = new Set(draft.plazaCollections.map((item) => item.name.trim()));
    let n = 1;
    while (names.has(`集合 ${n}`)) n += 1;
    return `集合 ${n}`;
  };

  const add = h("button.btn.sm", { type: "button", text: "新增集合" });
  add.addEventListener("click", () => {
    if (draft.plazaCollections.length >= 50) {
      toastError("命名集合最多 50 个");
      return;
    }
    draft.plazaCollections.push({ name: nextName(), albumIds: new Set() });
    focusIndex = draft.plazaCollections.length - 1;
    paint();
  });

  function paint(): void {
    mount(
      box,
      ...draft.plazaCollections.map((collection, index) => collectionBlock(collection, index)),
      draft.plazaCollections.length === 0
        ? h("div.tip", {
            text: "还没有命名集合。新增一个并勾选相册，随机图就能按集合取图。",
          })
        : null,
      add,
    );
    add.disabled = draft.plazaCollections.length >= 50;
    add.title = add.disabled ? "最多 50 个命名集合" : "";
    if (focusIndex !== null) {
      const input = box.querySelectorAll<HTMLInputElement>(".plaza-collection-name")[focusIndex];
      focusIndex = null;
      input?.focus();
      input?.select();
    }
  }

  function collectionBlock(collection: PlazaCollectionDraft, index: number): HTMLElement {
    const count = h("span.plaza-collection-count");
    const updateCount = (): void => {
      count.textContent = `已选 ${collection.albumIds.size} 个`;
    };
    updateCount();

    const name = textInput({ value: collection.name, placeholder: "例如：壁纸" });
    name.classList.add("plaza-collection-name");
    name.setAttribute("aria-label", `第 ${index + 1} 个命名集合的名称`);
    name.maxLength = 64;
    name.addEventListener("input", () => {
      collection.name = name.value;
    });
    name.addEventListener("blur", () => {
      collection.name = name.value.trim();
      name.value = collection.name;
    });

    const grid = h("div.plaza-collection-grid");
    if (albums.length === 0) {
      grid.append(h("div.tip", { text: "目前没有公开相册；设为公开后再回来勾选。" }));
    } else {
      for (const album of albums) {
        const check = h("input", {
          type: "checkbox",
          checked: collection.albumIds.has(album.id),
          "aria-label": `在集合中勾选相册 ${album.name}`,
        });
        check.addEventListener("change", () => {
          if (check.checked) collection.albumIds.add(album.id);
          else collection.albumIds.delete(album.id);
          updateCount();
        });
        grid.append(
          h(
            "label.plaza-collection-album",
            null,
            check,
            h(
              "span",
              null,
              h("b", { text: album.name, title: album.name }),
              h("small", {
                text: `${album.owner_email} · ${album.image_count} 张`,
                title: displayUser({email:album.owner_email,nickname:album.owner_nickname}),
              }),
            ),
          ),
        );
      }
    }

    // 集合里可能还留着后来改成私有或已删除的相册 id。界面不把它们画成
    // 勾选项，但保存时保留：相册重新公开后又能取到；也可以在这里清掉。
    const stale = [...collection.albumIds].filter((id) => !knownIds.has(id));
    let staleNote: HTMLElement | null = null;
    if (stale.length > 0) {
      const clearStale = h("button.btn.sm.gho", {
        type: "button",
        text: "清除失效引用",
      });
      clearStale.addEventListener("click", () => {
        for (const id of stale) collection.albumIds.delete(id);
        staleNote?.remove();
        staleNote = null;
        updateCount();
      });
      staleNote = h(
        "div.tip.plaza-collection-stale",
        null,
        h("span", {
          text: `另有 ${stale.length} 个相册已不在公开列表里；保存时会保留这些引用。`,
        }),
        clearStale,
      );
    }

    const remove = h("button.btn.sm.dgr", { type: "button", text: "删除集合" });
    remove.addEventListener("click", async () => {
      const label = collection.name.trim() || `集合 ${index + 1}`;
      if (collection.albumIds.size > 0) {
        const ok = await confirmDialog({
          title: "删除命名集合",
          message: `删除「${label}」？点「保存设置」后生效。`,
          confirmText: "删除",
          danger: true,
        });
        if (!ok) return;
      }
      draft.plazaCollections.splice(index, 1);
      paint();
    });

    return h(
      "div.plaza-collection",
      null,
      h(
        "div.plaza-collection-head",
        null,
        h("span.plaza-collection-label", { text: "集合名称" }),
        name,
        count,
        remove,
      ),
      h("div.tip", { text: "勾选这个集合包含的公开相册：" }),
      grid,
      staleNote,
    );
  }

  paint();
  return box;
}

/** 背景音乐：优先 Meting API，也可以扫描服务器本地目录。 */
function musicCard(draft: SettingsDraft): HTMLElement {
  const apiRows = h("div.music-api-list");
  let focusRow: number | null = null;
  const paintApiRows = (): void => {
    if (draft.musicApiUrls.length === 0) draft.musicApiUrls.push("");
    const urls = draft.musicApiUrls;
    const rows = urls.map((url, index) => {
      const input = textInput({
        value: url,
        mono: true,
        placeholder:
          index === 0
            ? "主 API，例如 https://music.example.com/api"
            : "备用 API，按顺序尝试",
      });
      input.setAttribute(
        "aria-label",
        index === 0 ? "主 Meting API 地址" : `备用 Meting API 地址 ${index}`,
      );
      input.addEventListener("input", () => {
        draft.musicApiUrls[index] = input.value;
      });
      const remove = h("button.btn.sm.gho.music-api-del", {
        type: "button",
        text: "删除",
        title: index === 0 ? "删除后下一条成为主 API" : "删除这条备用 API",
      });
      remove.disabled = urls.length <= 1;
      remove.addEventListener("click", () => {
        if (draft.musicApiUrls.length <= 1) return;
        draft.musicApiUrls.splice(index, 1);
        paintApiRows();
      });
      return h(
        "div.music-api-row",
        null,
        h("span.music-api-role", { text: index === 0 ? "主 API" : `备用 ${index}` }),
        input,
        remove,
      );
    });
    apiRows.replaceChildren(...rows);
    if (focusRow !== null) {
      apiRows.querySelectorAll<HTMLInputElement>("input")[focusRow]?.focus();
      focusRow = null;
    }
  };
  paintApiRows();

  const addApi = h("button.btn.sm", { type: "button", text: "添加备用 API" });
  addApi.addEventListener("click", () => {
    if (draft.musicApiUrls.length >= 10) {
      toastError(new Error("音乐 API 最多 10 个"));
      return;
    }
    draft.musicApiUrls.push("");
    focusRow = draft.musicApiUrls.length - 1;
    paintApiRows();
  });
  const addCommon = h("button.btn.sm.gho", { type: "button", text: "填入常用备用源" });
  addCommon.addEventListener("click", () => {
    for (const url of COMMON_MUSIC_BACKUPS) {
      if (draft.musicApiUrls.some((item) => item.trim() === url)) continue;
      if (draft.musicApiUrls.length >= 10) {
        toastError(new Error("音乐 API 最多 10 个"));
        break;
      }
      draft.musicApiUrls.push(url);
    }
    paintApiRows();
  });

  const apiBox = h(
    "div",
    null,
    h("label.f", { text: "Meting API 列表（第一个是主 API）" }),
    apiRows,
    h("div.music-api-actions", null, addApi, addCommon),
    h("div.tip", {
      text: "主 API 失败或返回空歌单时，会按顺序尝试后面的备用 API。地址可带 :server / :type / :id / :auth / :r 占位符，服务端会替换。",
    }),
    field("音乐平台", draft.musicPlatform),
    field("歌单 ID", draft.musicPlaylistId, "填歌单页地址里的 ID；不同平台的 ID 不通用。"),
  );

  const localEnv = draft.musicLocalDirEnv;
  if (localEnv) draft.musicLocalDir.disabled = true;
  const localBox = h(
    "div",
    null,
    field(
      "本地音乐目录",
      draft.musicLocalDir,
      localEnv
        ? `已由环境变量 PIXORA_MUSIC_DIR 指定为 ${localEnv}，这里的输入会被忽略；Docker 里这个值应是容器内挂载点。`
        : "服务器上的绝对路径。支持 mp3 / m4a / aac / flac / ogg / opus / wav / webm；同名 .lrc 与 cover 图会一起读取。",
    ),
    h("div.tip", {
      text: localEnv
        ? "修改容器内路径需要调整 PIXORA_MUSIC_DIR 并重建容器；界面上改目录不会生效。"
        : "Docker 部署推荐设置 PIXORA_MUSIC_DIR=/music，并把宿主机音乐目录挂载到 /music；设置后本输入框会被忽略。",
    }),
  );
  const paint = (): void => {
    const local = draft.musicSource.value === "local";
    apiBox.style.display = local ? "none" : "";
    localBox.style.display = local ? "" : "none";
  };
  draft.musicSource.addEventListener("change", paint);
  paint();

  const defaultVolumeValue = h("b.music-default-volume-value", {
    text: `${Math.round(Number(draft.musicDefaultVolume.value) * 100)}%`,
  });
  draft.musicDefaultVolume.addEventListener("input", () => {
    defaultVolumeValue.textContent = `${Math.round(Number(draft.musicDefaultVolume.value) * 100)}%`;
  });
  const defaultVolumeBox = h(
    "div.fld",
    null,
    h(
      "div.flexline",
      null,
      h("label.f", { for: "music-default-volume", text: "默认音量" }),
      h("span.spacer"),
      defaultVolumeValue,
    ),
    draft.musicDefaultVolume,
    h("div.tip", {
      text: "新访客第一次播放时使用；用户拖过音量后以浏览器本地记忆为准。0 表示默认静音。",
    }),
  );

  const result = h("div", { style: { marginTop: "8px" } });
  const test = h("button.btn.sm", {
    type: "button",
    text: "测试已保存的歌单",
  });
  test.addEventListener("click", async () => {
    test.disabled = true;
    test.textContent = "读取中…";
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 15000);
    try {
      const data = await request<MusicPlaylist>("/music/playlist", {
        signal: controller.signal,
      });
      result.replaceChildren(
        data.tracks.length > 0
          ? qtip("ok", `歌单可用：${data.tracks.length} 首`, data.tracks.slice(0, 3).map((track) => track.title).join(" · "))
          : qtip("warn", "歌单为空", data.message ?? "还没有可以播放的曲目。"),
      );
    } catch (err) {
      const message = controller.signal.aborted
        ? "读取超时（15 秒）：音乐 API 或备用源不可达，检查地址与网络后再试。"
        : err instanceof ApiError
          ? err.message
          : String(err);
      result.replaceChildren(qtip("err", "读取失败", message));
    } finally {
      window.clearTimeout(timer);
      test.disabled = false;
      test.textContent = "测试已保存的歌单";
    }
  });

  return cardNode(
    cardHead("背景音乐"),
    h("div.tip", {
      text: "启用后，广场顶栏会出现播放按钮，圆形主图会随着音乐转动；点主图也能播放/暂停。默认优先使用 API 方式。",
    }),
    switchRow("启用背景音乐", "关闭后顶栏按钮与歌单侧栏一起隐藏", draft.musicEnabled, (next) => {
      draft.musicEnabled = next;
    }),
    switchRow(
      "打开首页自动播放",
      "浏览器可能拦截有声自动播放；被拦下后会在第一次点击、触摸、按键、滚轮、滚动或鼠标移动时尝试开始。多数浏览器只认点击/触摸/按键，点播放器按钮则按按钮自己的动作处理。",
      draft.musicAutoplay,
      (next) => {
        draft.musicAutoplay = next;
      },
    ),
    field("音乐来源", draft.musicSource),
    apiBox,
    localBox,
    defaultVolumeBox,
    h("div.flexline", { style: { marginTop: "6px" } }, test),
    result,
  );
}

/** 站点：基础 URL、名称与三个开关。 */
function siteCard(draft: SettingsDraft, data: AdminSettings): HTMLElement {
  return cardNode(
    cardHead("站点"),
    field("基础 URL", draft.baseUrl, "直链与邮件里的链接都以它为前缀，末尾不要带斜杠"),
    field("站点名称", draft.siteName),
    field("站点模式",draft.siteMode,"仅调整首页与上传面板。公开浏览、注册和图片权限由各自开关控制。"),
    switchRow("广场开放浏览", "未登录用户可以看到公开图片", draft.plazaPublic, (next) => {
      draft.plazaPublic = next;
    }),
    field(
      "广场每行列数",
      draft.plazaColumns,
      "决定广场预览图的大小：列数越少，单张图越大。窄屏（手机）会自动少放几列，不受这里影响。",
    ),
    field(
      "广场自动刷新间隔",
      unitInput(draft.plazaAutoRefresh, "秒"),
      "随机排序下每隔 5 到 3600 秒换图，填 0 关闭。滚动时照常换图，打开大图或离开标签页时暂缓，返回后补上到期的一轮。",
    ),
    switchRow(
      "首页公告",
      "打开广场后自动弹出，用户点击「我知道了」才关闭",
      draft.announcementEnabled,
      (next) => {
        draft.announcementEnabled = next;
      },
    ),
    field("公告标题", draft.announcementTitle, "不填时显示「站点公告」"),
    field("公告正文", draft.announcementBody, "支持换行。改了正文后，已经确认过旧公告的用户会重新看到一次。"),
    h(
      "div.row",
      null,
      field("开始展示", draft.announcementStarts, "留空 = 立即开始；按服务器时区写入"),
      field("结束展示", draft.announcementEnds, "留空 = 不自动下线"),
    ),
    h(
      "div.flexline",
      { style: { marginTop: "6px" } },
      h("button.btn.sm", {
        type: "button",
        text: "预览公告",
        on: {
          click: () => {
            let handle: ReturnType<typeof openAnnouncementModal> | null = null;
            handle = openAnnouncementModal({
              title: draft.announcementTitle.value,
              body: draft.announcementBody.value || "（公告正文为空）",
              dismissable: true,
              footer: [
                h("button.btn.pri", {
                  type: "button",
                  text: "关闭预览",
                  on: { click: () => handle?.close() },
                }),
              ],
            });
          },
        },
      }),
      h("span.tip", {
        style: { margin: "0" },
        text: data.site.announcement
          ? `当前版本已读 ${data.site.announcement.reads} / ${data.site.announcement.user_total} 个账号${data.site.announcement.active ? "" : "（当前不在展示窗口）"}`
          : "",
      }),
    ),
    field(
      "回收站保留天数",
      draft.recycleRetention,
      "删除的图片与相册先留在回收站，这个天数内可恢复；到期由后台彻底删除。填 0 关闭回收站。",
    ),
    switchRow(
      "维护模式",
      "开启后全站只读：非管理员不能上传、删除或改配置，只能浏览公开图片；公告会向所有用户公示维护状态",
      draft.maintenanceEnabled,
      (next) => {
        draft.maintenanceEnabled = next;
      },
    ),
    field(
      "维护公告文案",
      draft.maintenanceMessage,
      "开启维护模式后，通过公告向全体用户展示；留空用默认文案。公告会附加「只读，不可修改」说明。",
    ),
    h("div.tip", { text: "上传需要登录或使用具有上传权限的 API 令牌。公开图床仅供读取。" }),
    switchRow(
      "允许用户注册",
      data.site.register_auto_closed
        ? "关闭后只能由管理员创建账号（当前由容量阈值自动关闭）"
        : "关闭后只能由管理员创建账号",
      draft.registerEnabled,
      (next) => {
        draft.registerEnabled = next;
      },
    ),
    // 开关被自动关闭替管理员翻过时，把原因写在旁边：
    // 不解释一句，管理员只会看到「开关自己关了」而不知道怎么恢复
    data.site.register_auto_closed
      ? qtip(
          "warn",
          "注册已被容量自动关闭",
          (data.site.register_closed_reason ?? "占用率超过了触发阈值") +
            "。把上面的开关重新打开即可恢复注册——你的手开会优先，容量恢复到恢复阈值以下之前不会再被自动关闭。",
        )
      : data.site.register_auto_close_override
        ? qtip(
            "warn",
            "容量自动关闭暂时不生效（你手动开启的）",
            (() => {
              const policy = data.site.register_auto_close;
              const head =
                policy && policy.percent != null
                  ? `占用已达 ${policy.percent.toFixed(1)}%（触发阈值 ${policy.on}%）：`
                  : "占用率已经在触发阈值之上：";
              return (
                head +
                "注册是你手动打开的，这一层不会把它按回去。" +
                (policy
                  ? `占用降到 ${policy.off}% 以下、之后再涨过 ${policy.on}% 时，才会重新触发自动关闭。`
                  : "")
              );
            })(),
          )
        : null,
    field(
      "注册邮箱白名单",
      draft.emailDomains,
      "仅允许列出的域名，子域须单独添加。用逗号或空格分隔，最多 100 个。留空关闭自助注册和自助换绑邮箱，已有账号仍可登录或找回密码。",
    ),
    h("div.tip", { text: "注册相关的默认配额和容量阈值在「配额与容量」里配。" }),
  );
}

/**
 * 会话有效期。
 *
 * 三个口径：闲置多久掉线（云控制台那种超时重登）、普通会话最长活多久、
 * 「记住我」活多久。填 0 表示那一项不限——自建服务里确实有人不想要超时。
 */
function sessionCard(draft: SettingsDraft): HTMLElement {
  return cardNode(
    cardHead("会话与登录"),
    h(
      "div.row",
      null,
      field(
        "闲置超时",
        unitInput(draft.sessionIdle, "分钟"),
        "多久没操作就要求重新登录；0 表示不按闲置算",
      ),
      field(
        "会话最长有效期",
        unitInput(draft.sessionAbsolute, "天"),
        "普通会话从建立起最长活这么久；0 表示不限",
      ),
    ),
    h(
      "div.row",
      null,
      field(
        "「记住我」有效期",
        unitInput(draft.sessionRemember, "天"),
        "登录时勾了「记住我」的会话活这么久，期间不看闲置时间",
      ),
      field(
        "登录历史保留",
        unitInput(draft.sessionHistoryDays, "天"),
        "已下线/已过期的会话记录保留多久；0 表示永久保留，需要手动清理",
      ),
    ),
    h("div.tip", {
      text: "超时后再访问会被送回登录页；「活跃会话」列表里也不会再出现已经掉线的那几台设备。",
    }),
  );
}

/** 防盗链：直链只允许来自白名单的来源站。 */
function securityCard(draft: SettingsDraft): HTMLElement {
  return cardNode(
    cardHead("防盗链"),
    switchRow(
      "启用防盗链",
      "直链只允许来自本站与白名单来源；别人站里引用你的图会拿到 403",
      draft.hotlinkEnabled,
      (next) => {
        draft.hotlinkEnabled = next;
      },
    ),
    switchRow(
      "允许空来源",
      "直接在地址栏打开、PicGo 这类客户端不带 Referer；关掉会连它们一起拒",
      draft.hotlinkAllowEmpty,
      (next) => {
        draft.hotlinkAllowEmpty = next;
      },
    ),
    field(
      "允许的来源",
      draft.hotlinkDomains,
      "逗号分隔，例如 blog.example.com, cdn.example.com；子域自动算命中。留空只放本站",
    ),
    h("div.tip", {
      text: "只影响直链与缩略图；站内页面的图片不受影响。开启前先确认没有第三方站正在引用你的图。",
    }),
  );
}

/** 内容审核：阿里云 / 腾讯云 / 百度 / 自建 NSFWJS。 */
function moderationCard(draft: SettingsDraft): HTMLElement {
  const providerTips = h("div.tip", { text: "" });
  const providerFields = h("div");

  /** 按服务商重建凭据字段：名字、说明都跟着换。 */
  const paintProviderFields = (): void => {
    const provider = draft.moderationProvider.value;
    const rows: Node[] = [];

    if (provider === "nsfwjs") {
      providerTips.textContent =
        "自建服务：向下面的接口 POST 一段 JSON，体为 { image: base64, mime }。" +
        "响应认 {nsfw: 0.9} 这类分数，也认 nsfwjs 原样的 predictions 数组。";
      rows.push(
        field("接口地址", draft.moderationEndpoint, "例如 https://nsfw.example.com/check"),
        h(
          "div.row",
          null,
          field("分数字段名", draft.moderationScoreField, "响应里哪个键是分数；默认 nsfw"),
          field("Bearer Token", draft.moderationToken, "需要鉴权时填；加密存储，留空表示不修改"),
        ),
      );
    } else if (provider === "baidu") {
      providerTips.textContent =
        "百度图像审核：在百度智能云创建应用后拿到 API Key 与 Secret Key 两项，填在下面。";
      rows.push(
        h(
          "div.row",
          null,
          field("API Key", draft.moderationAccessKey, "加密存储，留空表示不修改"),
          field("Secret Key", draft.moderationSecretKey, "加密存储，留空表示不修改"),
        ),
      );
    } else if (provider === "tencent") {
      providerTips.textContent =
        "腾讯云图片内容安全：填 SecretId 与 SecretKey；Region 留空默认 ap-guangzhou。";
      rows.push(
        h(
          "div.row",
          null,
          field("SecretId", draft.moderationAccessKey, "加密存储，留空表示不修改"),
          field("SecretKey", draft.moderationSecretKey, "加密存储，留空表示不修改"),
        ),
        h(
          "div.row",
          null,
          field("Region", draft.moderationRegion, "留空取 ap-guangzhou"),
          field("BizType", draft.moderationAppId, "控制台里配的策略组标识；留空用默认策略"),
        ),
      );
    } else {
      providerTips.textContent =
        "阿里云内容安全：填 AccessKeyId 与 AccessKeySecret；Region 留空默认 cn-shanghai。";
      rows.push(
        h(
          "div.row",
          null,
          field("AccessKeyId", draft.moderationAccessKey, "加密存储，留空表示不修改"),
          field("AccessKeySecret", draft.moderationSecretKey, "加密存储，留空表示不修改"),
        ),
        field("Region", draft.moderationRegion, "留空取 cn-shanghai"),
      );
    }

    // 已经配过的那几项在界面上永远是空的（不回显明文），给一句状态提示
    const configured: string[] = [];
    if (draft.moderationAccessKey.placeholder.includes("已配置")) configured.push("AccessKey / SecretId / API Key");
    if (draft.moderationSecretKey.placeholder.includes("已配置")) configured.push("Secret");
    if (draft.moderationToken.placeholder.includes("已配置")) configured.push("Token");
    if (configured.length > 0) {
      rows.push(h("div.tip", { text: `已配置：${configured.join("、")}。留空提交表示不改动。` }));
    }

    mount(providerFields, ...rows);
  };

  paintProviderFields();
  draft.moderationProvider.addEventListener("change", paintProviderFields);

  return cardNode(
    cardHead("内容审核", badge("上传前拦截", "info")),
    switchRow(
      "启用内容审核",
      "上传的图片先送审核服务，达到阈值直接拒绝并记一次违规",
      draft.moderationEnabled,
      (next) => {
        draft.moderationEnabled = next;
      },
    ),
    field("服务商", draft.moderationProvider),
    providerTips,
    // 各家的凭据项不一样，只摆当前这家要填的那几个：
    // 满屏都是别的服务商的输入框，谁也说不清该填哪个
    providerFields,
    h(
      "div.row",
      null,
      field("违规阈值", unitInput(draft.moderationThreshold, "分"), "0-100；达到或超过就拦。各家云厂商的「疑似」档在 70 附近"),
      field("累计几次自动暂停", unitInput(draft.moderationBanAfter, "次"), "24 小时内累计；0 表示不自动暂停"),
    ),
    h(
      "div.row",
      null,
      field("暂停时长", unitInput(draft.moderationBanMinutes, "分钟"), "到期自动恢复；默认 1440 分钟（一天）"),
    ),
    switchRow("普通用户过审", "不勾则普通用户的上传不送审", draft.moderationUserEnabled, (next) => {
      draft.moderationUserEnabled = next;
    }),
    switchRow("管理员也要过审", "默认不过：管理员改配置时不该被自己的图挡住", draft.moderationAdminEnabled, (next) => {
      draft.moderationAdminEnabled = next;
    }),
    switchRow("违规时邮件通知管理员", "第一例与触发自动暂停时各发一封，避免每张都发把通知刷成噪音", draft.moderationNotify, (next) => {
      draft.moderationNotify = next;
    }),
    switchRow(
      "审核服务不可用时放行",
      "推荐开启：第三方接口抖动不该让整站传不了图；关掉则宁可拒绝也不漏检",
      draft.moderationFailOpen,
      (next) => {
        draft.moderationFailOpen = next;
      },
    ),
    h("div.tip", {
      text: "密钥加密存储，界面只显示「已配置」。拦截与自动暂停都写审计日志（moderation_block / moderation_ban）。",
    }),
  );
}

/** 缩略图策略：客户端生成 + 服务端兜底。 */
function thumbCard(draft: SettingsDraft): HTMLElement {
  // 「把老缩略图按新尺寸重算一遍」在「存储管理」那一页（带进度），这里只管开关
  const state = h("div", { style: { marginTop: "10px" } });
  const refresh = (): void => {
    mount(
      state,
      draft.thumbFallback
        ? qtip(
            "warn",
            "服务端兜底已开启",
            "只有 API 上传这类没有缩略图的图片会在后台异步补生成。这会占用 CPU 与内存，请确认服务器扛得住再开。",
          )
        : qtip(
            "ok",
            null,
            "当前服务端不承担任何图像缩放，CPU 与内存压力接近零。缺缩略图的图片会回落到原图显示。",
          ),
    );
  };
  refresh();

  return cardNode(
    cardHead("缩略图策略"),
    switchRow(
      "客户端生成缩略图",
      "浏览器用 OffscreenCanvas 生成，随原图一起上传",
      draft.thumbClient,
      (next) => {
        draft.thumbClient = next;
      },
    ),
    switchRow(
      "服务端兜底生成",
      "仅对 API 上传等没有缩略图的场景，异步补生成",
      draft.thumbFallback,
      (next) => {
        draft.thumbFallback = next;
        refresh();
      },
    ),
    state,
  );
}

/** 邮件与注册验证：SMTP + 反临时邮箱三项 + 测试发信。 */
function mailCard(draft: SettingsDraft): HTMLElement {
  const result = h("div", { style: { marginTop: "8px" } });
  const testBtn = h("button.btn.sm", { type: "button", text: "测试发信" });
  const templateBtn = h("button.btn.sm", {
    type: "button",
    text: "管理邮件模板",
    on: { click: () => openMailTemplates() },
  });

  testBtn.addEventListener("click", async () => {
    const fallback = draft.fromEmail.value.trim() || currentUser()?.email || "";
    const to = await promptDialog({
      title: "测试发信",
      label: "收件地址",
      value: fallback,
      placeholder: "admin@example.com",
      confirmText: "发送",
      hint: "用的是已保存的 SMTP 配置：刚改过服务器或密码的话，先点「保存设置」再测。",
    });
    if (!to) return;
    testBtn.disabled = true;
    testBtn.textContent = "发送中…";
    try {
      const payload = await request<{ ok: boolean; message: string }>("/admin/settings/mail/test", {
        json: { to },
      });
      // 服务端返回的那句话原样展示
      mount(result, payload.ok ? qtip("ok", "发送成功", payload.message) : qtip("err", "发送失败", payload.message));
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      mount(result, qtip("err", "测试发信失败", message));
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = "测试发信";
    }
  });

  return cardNode(
    cardHead("邮件与注册验证"),
    h("div.row", null, field("SMTP 服务器", draft.smtpHost), field("端口", draft.smtpPort)),
    h("div.row", null, field("安全方式", draft.smtpSecurity), field("发信账号", draft.smtpUser)),
    h("div.row", null, field("密码", draft.smtpPassword, "加密存储，留空表示不修改"), field("发信人名称", draft.fromName)),
    h("div.row", null, field("发信邮箱", draft.fromEmail), field("申诉联系邮箱", draft.appealEmail, "账号暂停通知里让用户联系的地址")),
    switchRow("反临时邮箱 · 内置域名清单", "随镜像打包，可在线更新", draft.disposableCheck, (next) => {
      draft.disposableCheck = next;
    }),
    switchRow(
      "反临时邮箱 · 收件域名校验",
      "查 MX 记录（没有 MX 回落到 A/AAAA）：注册、改邮箱、找回密码发信前都过一遍，" +
        "收不到的域名直接拒——退信最后都堆在发信邮箱里。内网邮件服务解析不出外网记录时关掉它",
      draft.mxCheck,
      (next) => {
        draft.mxCheck = next;
      },
    ),
    switchRow("反临时邮箱 · 第三方校验 API", "需在服务端配置密钥，命中即拒", draft.thirdPartyCheck, (next) => {
      draft.thirdPartyCheck = next;
    }),
    h("div.flexline", { style: { marginTop: "10px" } }, testBtn, templateBtn),
    result,
    h("div.tip", {
      text: "只有改动过才会提交，没配邮件也不影响其他设置。要让验证邮件真的发得出去，下面四项都要填对。",
    }),
  );
}

/** Avatar settings only submit avatar keys, never unrelated appearance/music drafts. */
function pageArtCard(){
  const grid=h("div.art-slots");
  for(const [slot,title] of [["auth","登录、注册与找回密码"],["overview","站点概览"],["team","团队图库"],["plaza","公开广场"],["other","其他页面横幅"]]){
    let current=currentArt(slot);
    const preview=h("img",{src:current||"/firefly.webp",alt:title});
    const file=h("input",{type:"file",accept:"image/jpeg,image/png,image/webp,image/gif",hidden:true});
    const upload=h("button.btn.sm",{type:"button",text:"上传替换"});
    const clear=h("button.btn.sm",{type:"button",text:"恢复默认",disabled:!current});
    const status=h("small.tip",{role:"status"});
    const sync=()=>{upload.disabled=false;clear.disabled=!current;status.textContent=current?"自定义":"默认"};
    sync();
    async function update(image?:File){
      upload.disabled=clear.disabled=true;status.textContent="正在保存…";
      try{
        let url:string|null=null;
        if(image){
          if(image.size>20*1024*1024)throw Error("图片不能超过 20 MiB");
          const form=new FormData();form.append("file",image);
          const r=await request<{urls:string[]}>("/admin/settings/backgrounds",{method:"POST",form});
          if(!r.urls.length)throw Error("上传失败，请重新选择图片");
          url=r.urls[0];
        }
        await request("/admin/settings/art",{json:{slot,url}});
        current=url||"";preview.src=current||"/firefly.webp";
        await reloadSiteIdentity();
        toastOk(title+"已更新");
      }catch(e){toastError(e)}finally{sync();file.value=""}
    }
    upload.onclick=()=>file.click();
    file.onchange=()=>{if(file.files?.length)void update(file.files[0])};
    clear.onclick=()=>void update();
    grid.append(h("div.art-slot",null,preview,h("b",{text:title}),file,h("div.flexline",null,upload,clear,status)));
  }
  return card("页面配图",h("p.tip",{text:"每个位置独立保存。上传后立即公开显示，支持 JPG、PNG、WebP、GIF，单张最多 20 MiB。全屏壁纸在下方「外观」中设置。"}),grid);
}

function unusedAssets(hasDraft:()=>boolean){
  type Upload={id:string;bytes:number;updated_at:string};
  const path="/admin/settings/unused-assets";
  const inspect=h("button.btn.sm",{text:"扫描未引用素材",type:"button"});
  const clean=h("button.btn.sm.dgr",{text:"清理所选",type:"button",hidden:true});
  const list=h("div.asset-review");
  const status=h("div.tip",{role:"status"});
  const total=(items:Upload[])=>items.length+" 张 · "+formatBytes(items.reduce((acc,x)=>acc+x.bytes,0));
  let candidates:Upload[]=[],more=false,busy=false;
  const chosen=()=>candidates.filter((_,i)=>list.querySelectorAll<HTMLInputElement>("input")[i]?.checked);
  function sync(){
    const selected=chosen();
    clean.hidden=!candidates.length;
    clean.disabled=busy||!selected.length;
    inspect.disabled=busy;
    if(candidates.length)status.textContent="可清理 "+total(candidates)+"，已选 "+total(selected)+(more?"。本次仅列出前 50 张，清理后可再次扫描。":"");
  }
  function draft(){
    if(!hasDraft())return false;
    toastError("请先保存或撤销头像合集的更改");
    return true;
  }
  inspect.onclick=async()=>{
    if(busy||draft())return;
    candidates=[];list.replaceChildren();busy=true;sync();
    status.textContent="正在检查头像、壁纸及站点配置…";
    try{
      const result=await request<{items:Upload[];more:boolean}>(path);
      candidates=result.items;more=result.more;
      status.textContent="没有符合清理条件的素材。";
      for(const item of candidates){
        const pick=h("input",{type:"checkbox","aria-label":"选择素材 "+item.id});
        pick.onchange=sync;
        const img=h("img",{src:absUrl("/api/v1/site/background/"+item.id),loading:"lazy",alt:"素材预览"});
        img.onerror=()=>{img.onerror=null;img.replaceWith(h("small",{text:"预览失败"}))};
        list.append(h("label",{title:item.id},img,pick,h("span",null,formatBytes(item.bytes),h("small",{text:new Date(item.updated_at).toLocaleDateString("zh-CN")}))));
      }
    }catch(e){status.textContent="扫描失败，请重试。";toastError(e)}
    finally{busy=false;sync()}
  };
  clean.onclick=async()=>{
    const selected=chosen();
    if(busy||!selected.length||draft())return;
    const approved=await confirmDialog({title:"永久清理 "+total(selected),danger:true,confirmText:"确认清理",
      message:"只清理选中的站点素材。系统会跳过已更新或重新使用的文件。清理后无法恢复，站外引用这些地址的图片也将失效。"});
    if(!approved||draft())return;
    busy=true;sync();list.inert=true;
    try{
      const r=await request<{removed:number;skipped:number}>(path,{json:selected});
      list.replaceChildren();candidates=[];
      status.textContent="已清理 "+r.removed+" 张"+(r.skipped?"，跳过 "+r.skipped+" 张已变更的素材":"")+"。可重新扫描检查剩余素材。";
    }catch(e){toastError(e)}
    finally{busy=false;list.inert=false;sync()}
  };
  return card("清理未引用素材",h("p.tip",{text:"从头像合集或壁纸中移除、或上传后未保存的素材会保留至少 7 天。扫描只显示候选图片，不涉及用户图库。"}),
    h("div.flexline",null,inspect,clean,status),list);
}

function avatarSettings(data:AdminSettings,reload:()=>void):Node[]{
  const appearance=data.appearance;
  const initial=appearance.default_avatars??[];
  const originalAlbum=appearance.default_avatar_album||0;
  type Entry={url:string;pending?:Blob};
  const entries:Entry[]=initial.map(url=>({url}));
  const source=select([{value:"0",label:"使用上传的头像合集"},...(data.plaza_albums??[]).map(a=>({
    value:String(a.id),label:a.name+" · "+displayUser({nickname:a.owner_nickname,email:a.owner_email})
  }))],String(originalAlbum));
  const pool=h("div.avatar-pool");
  const pick=h("input",{type:"file",accept:"image/png,image/jpeg,image/webp,image/gif",multiple:true,hidden:true});
  const upload=h("button.btn.sm",{type:"button",text:"添加头像"});
  const save=h("button.btn.pri",{type:"button",text:"保存合集"});
  const reset=h("button.btn",{type:"button",text:"撤销更改"});
  const counter=h("small.tip");
  const notice=h("span.settings-bar-sub",{role:"status"});
  const preview=h("div.avatar-effective",{"aria-live":"polite"});
  let albumUrls:string[]=[];
  let loading=false,working=false,failed=false;
  let serial=0;
  function thumb(url:string,alt:string){
    const img=h("img",{src:absUrl(url),alt,loading:"lazy",referrerPolicy:"no-referrer"});
    img.onerror=()=>{img.onerror=null;img.title="加载失败，请检查图片";img.src=BUILTIN_AVATAR;img.classList.add("bad-avatar")};
    return img;
  }
  function sync(){
    const changed=Number(source.value)!==originalAlbum||entries.length!==initial.length||entries.some((v,i)=>v.url!==initial[i]);
    const invalid=source.value!=="0"&&!albumUrls.length;
    save.disabled=working||loading||invalid||!changed;
    reset.disabled=working;reset.hidden=!changed;
    source.disabled=working;upload.disabled=working||entries.length>=60;
    counter.textContent=entries.length+" / 60 张";
    notice.textContent=working?"正在处理图片…":changed?"有未保存的更改":"已同步站点设置";
    pool.replaceChildren(...entries.map(({url},i)=>{
      const remove=h("button.avatar-pool-x",{type:"button",text:"×","aria-label":"移除第 "+(i+1)+" 张头像",disabled:working});
      remove.onclick=()=>{entries.splice(i,1);sync()};
      return h("div.avatar-pool-item",null,thumb(url,"头像 "+(i+1)),remove);
    }));
    if(!entries.length)pool.append(h("div.tip",{text:"尚未添加头像。未使用相册时，默认显示站点图标。"}));
    const urls=albumUrls.length?albumUrls:entries.map(v=>v.url);
    const label=albumUrls.length?"公开相册":entries.length?"上传的合集":"站点图标";
    const status=loading?"正在读取公开图片…":failed?"相册读取失败，请重试。":
      invalid?"相册中没有可用的公开图片，请更换相册或选择上传的合集。":
      label+" · "+(urls.length||1)+" 张";
    preview.replaceChildren(h("b",{text:status}),h("div.avatar-samples",null,
      ...(urls.length?urls:[BUILTIN_AVATAR]).slice(0,8).map((url,i)=>thumb(url,"预览 "+(i+1)))),
      failed?h("button.btn.sm",{text:"重试",on:{click:loadAlbum}}):h("div.tip",{text:loading?"":invalid?"回退预览 · "+label:changed?"保存后生效":"当前生效"}));
  }
  async function loadAlbum(){
    const id=++serial;
    failed=false;albumUrls=[];loading=source.value!=="0";sync();
    if(!loading)return;
    try{
      const urls=await request<string[]>("/admin/settings/avatars/"+source.value);
      if(serial===id)albumUrls=urls;
    }catch(e){if(serial===id){failed=true;toastError(e)}}
    finally{if(serial===id){loading=false;sync()}}
  }
  source.onchange=loadAlbum;
  reset.onclick=reload;
  upload.onclick=()=>pick.click();
  pick.onchange=async()=>{
    const files=Array.from(pick.files??[]);
    pick.value="";
    if(!files.length)return;
    if(files.length+entries.length>60)return toastError("合集还可添加 "+(60-entries.length)+" 张图片");
    working=true;sync();
    let skipped=0;
    for(const file of files){
      if(file.size>20*1024*1024||!/^image\/(png|jpeg|webp|gif)$/.test(file.type)){skipped++;continue}
      try{
        const blob=await downscaleImage(file,512,true);
        const url=await new Promise<string>((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(String(reader.result));
          reader.onerror=()=>reject(reader.error);
          reader.readAsDataURL(blob);
        });
        if(entries.some(v=>v.url===url))skipped++;
        else entries.push({url,pending:blob});
      }catch{skipped++}
    }
    working=false;sync();
    if(skipped)toastError("已跳过 "+skipped+" 张重复、超限或无法读取的图片");
  };
  save.onclick=async()=>{
    working=true;save.textContent="保存中…";sync();
    try{
      const pending=entries.filter(v=>v.pending);
      for(let i=0;i<pending.length;i+=12){
        const batch=pending.slice(i,i+12);
        const form=new FormData();
        for(const v of batch)form.append("file",v.pending!,"avatar.webp");
        const {urls}=await request<{urls:string[]}>("/admin/settings/backgrounds",{method:"POST",form});
        if(urls.length!==batch.length)throw new Error("上传数量不一致，请重试");
        batch.forEach((v,j)=>{v.url=urls[j];delete v.pending});
      }
      const urls=entries.map(v=>v.url);
      const clearLegacy=appearance.default_avatar&&initial.includes(appearance.default_avatar)&&!urls.includes(appearance.default_avatar);
      await request("/admin/settings",{method:"PUT",json:{appearance:{
        default_avatars:urls,default_avatar_album:Number(source.value),...(clearLegacy?{default_avatar:null}:{})
      }}});
      toastOk("默认头像合集已保存");
      void reloadSiteIdentity().catch(()=>toastError("已保存，请刷新页面查看新头像"));
      reload();
    }catch(e){toastError(e)}
    finally{working=false;save.textContent="保存合集";sync()}
  };
  void loadAlbum();
  return [pageHead("默认头像合集","为没有个人头像或可用邮箱头像的账号设置默认图片。"),
    h("div.settings-bar.avatar-bar",null,notice,h("span.spacer"),h("div.settings-bar-actions",null,reset,save)),
    h("div.avatar-layout",null,
      cardNode(cardHead("上传的头像",counter),h("div.tip",{text:"支持 JPG、PNG、WebP 和 GIF，单张上限 20 MiB。保存时转成最长边 512 像素的静态图片。"}),
        pool,pick,h("div.flexline",null,upload,h("small.tip",{text:"支持多选，保存后图片可公开访问。"}))),
      card("头像来源",field("优先使用",source,"可选公开相册最近 40 张公开图片。相册不可用时，自动回退到上传的合集。"),
        preview,h("p.tip",{text:"个人头像优先，其次是数字 QQ 邮箱对应的 QQ 头像。更改合集不会覆盖个人头像。"}))),
    unusedAssets(()=>working||!reset.hidden)];
}

/** 从接口数据拼一组的随机图草稿。四组各存各的，取不到就是没设置。 */
function randomDraft(data: AdminSettings, mobile: boolean, dark: boolean): RandomSourceDraft {
  const a = data.appearance;
  const group = mobile
    ? dark
      ? {
          source: a.background_random_source_mobile_dark,
          collection: a.background_random_collection_mobile_dark,
          albums: a.background_random_albums_mobile_dark,
          api: a.background_random_api_mobile_dark,
        }
      : {
          source: a.background_random_source_mobile,
          collection: a.background_random_collection_mobile,
          albums: a.background_random_albums_mobile,
          api: a.background_random_api_mobile,
        }
    : dark
      ? {
          source: a.background_random_source_dark,
          collection: a.background_random_collection_dark,
          albums: a.background_random_albums_dark,
          api: a.background_random_api_dark,
        }
      : {
          source: a.background_random_source,
          collection: a.background_random_collection,
          albums: a.background_random_albums,
          api: a.background_random_api,
        };

  const options = [
    { value: "", label: "不设置（纯色背景）", hint: "这一组不出随机图" },
    { value: "plaza", label: "本站广场随机图", hint: "取公开图片，无需额外配置" },
    { value: "collection", label: "公开相册合集", hint: "只在选定的公开相册里取" },
    { value: "custom", label: "自定义 API 地址", hint: "服务端代取，地址不外泄" },
  ];
  const albums = group.albums ?? [];
  return {
    source: animSelect(options, group.source ?? ""),
    collection: select(
      Object.keys(data.site.plaza_collections ?? {}).map((name) => ({ value: name, label: name })),
      group.collection ?? "",
    ),
    // 手选相册优先，存过就默认停在「手动选相册」
    albumMode: albums.length > 0 ? "albums" : "collection",
    albums: new Set(albums),
    api: textInput({
      value: group.api ?? "",
      mono: true,
      placeholder: "https://api.example.com/random.php?format=json",
    }),
  };
}

/** 一组随机图配置的草稿。 */
interface RandomSourceDraft {
  source: AnimSelect;
  collection: HTMLSelectElement;
  /** 合集来源下：按命名集合还是手选相册 */
  albumMode: "collection" | "albums";
  albums: Set<number>;
  api: HTMLInputElement;
}

/**
 * 一组的随机图配置。
 *
 * 来源默认是空的，等于「这一组不出随机图」，前台停在纯色背景上。
 * 亮/暗、桌面/移动四组互不沿袭，各配各的。
 */
function randomSourceEditor(draft: RandomSourceDraft, data: AdminSettings): { node: HTMLElement } {
  const collectionNames = Object.keys(data.site.plaza_collections ?? {});
  const albums = data.plaza_albums ?? [];

  // 一个合集都没建的时候，空下拉框只会让人以为界面坏了
  const collectionEmpty = h(
    "div.bg-collection-empty",
    null,
    h("b", { text: "还没有命名集合" }),
    h("span", {
      text: "合集在「首页展示相册」那张卡里建：勾几个公开相册，起个名字，再回来这里选。",
    }),
    h("button.btn.sm", {
      type: "button",
      text: "去新建合集",
      on: {
        click: () => {
          const target = document.getElementById("plaza-collections");
          if (!target) return;
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          target.classList.add("is-flash");
          window.setTimeout(() => target.classList.remove("is-flash"), 1600);
        },
      },
    }),
  );

  const collectionField = field(
    "命名集合",
    collectionNames.length > 0 ? draft.collection : collectionEmpty,
    collectionNames.length > 0
      ? "在「首页展示相册」里命名的集合中选；只取其中的公开相册"
      : undefined,
  );
  const albumField = field(
    "公开相册",
    albumPicker(draft.albums, albums),
    "勾几个公开相册，随机图只从这些相册里取；相册转私有后自动跳过",
  );
  const apiField = field(
    "API 地址",
    draft.api,
    "服务端去取。直接返回图片、字符串数组、或者带 url 字段的对象都能认",
  );

  // 合集来源下两种挑法：按命名集合，或者自己勾几个公开相册
  const pickMode = h(
    "div.bg-pick-mode",
    null,
    h("button.chip", { type: "button", text: "按命名集合" }),
    h("button.chip", { type: "button", text: "手动选相册" }),
  );
  const pickChips = [...pickMode.querySelectorAll<HTMLButtonElement>("button.chip")];
  const syncPick = (): void => {
    const manual = draft.albumMode === "albums";
    pickChips[0]?.classList.toggle("on", !manual);
    pickChips[1]?.classList.toggle("on", manual);
    collectionField.hidden = manual;
    albumField.hidden = !manual;
  };
  pickChips[0]?.addEventListener("click", () => {
    draft.albumMode = "collection";
    syncPick();
  });
  pickChips[1]?.addEventListener("click", () => {
    draft.albumMode = "albums";
    syncPick();
  });

  const idleHint = h("div.tip", {
    text: "这一组没设随机图来源，前台在随机模式下会停在纯色背景上。",
  });
  const collectionPanel = h("div.bg-collection-panel", null, pickMode, collectionField, albumField);
  const node = h(
    "div.bg-random-device",
    null,
    field("随机图来源", draft.source.root, "随机模式下每次换图从哪儿取"),
    idleHint,
    collectionPanel,
    apiField,
  );

  const sync = (): void => {
    const source = draft.source.value;
    idleHint.hidden = source !== "";
    collectionPanel.hidden = source !== "collection";
    apiField.hidden = source !== "custom";
    if (source === "collection") syncPick();
  };
  draft.source.root.addEventListener("click", () => window.setTimeout(sync, 0));
  syncPick();
  sync();

  return { node };
}

/**
 * 外观：桌面端和移动端各一组背景图，编辑方式一样。
 *
 * 移动端可以留空，留空就是跟桌面端共用。随机图的来源也在这里选，
 * 第三方 API 的地址由服务端去取，不会写进 `/site` 的响应里。
 */
function appearanceCard(_reload: () => void, draft: SettingsDraft, _data: AdminSettings): HTMLElement {
  const albums = _data.plaza_albums ?? [];

  // 亮色 / 暗色各一套壁纸。这里只切「正在编辑哪一套」，不动站点当前主题
  const themeChips = h(
    "div.bg-pick-mode",
    null,
    h("button.chip", { type: "button", text: "亮色主题" }),
    h("button.chip", { type: "button", text: "暗色主题" }),
  );
  const themeButtons = [...themeChips.querySelectorAll<HTMLButtonElement>("button.chip")];
  let editing: "light" | "dark" = "light";

  const lightDesktop = backgroundGroup(draft.backgrounds, {
    title: "桌面端背景",
    note: "上传后按列表顺序使用；单图模式只用第一张。",
    which: "desktop",
    dark: false,
  }, albums);
  const lightMobile = backgroundGroup(draft.backgroundsMobile, {
    title: "移动端背景",
    note: "手机和平板（1023px 以下）用这一组；没配就是没有壁纸。",
    which: "mobile",
    dark: false,
  }, albums);
  const darkDesktop = backgroundGroup(draft.backgroundsDark, {
    title: "桌面端背景（暗色）",
    note: "只在暗色主题下用；不配的话，暗色主题就没有壁纸。",
    which: "desktop",
    dark: true,
  }, albums);
  const darkMobile = backgroundGroup(draft.backgroundsMobileDark, {
    title: "移动端背景（暗色）",
    note: "暗色主题下的手机壁纸；不配的话，暗色手机上没有壁纸。",
    which: "mobile",
    dark: true,
  }, albums);

  const groups = h(
    "div.bg-groups",
    null,
    lightDesktop.node,
    lightMobile.node,
    darkDesktop.node,
    darkMobile.node,
  );
  const syncTheme = (): void => {
    const dark = editing === "dark";
    themeButtons[0]?.classList.toggle("on", !dark);
    themeButtons[1]?.classList.toggle("on", dark);
    lightDesktop.node.hidden = dark;
    lightMobile.node.hidden = dark;
    darkDesktop.node.hidden = !dark;
    darkMobile.node.hidden = !dark;
  };
  // 顶部的亮/暗按钮同时管背景组和随机图来源，随机面板不再单独摆一排
  let syncRandom: () => void = () => {};
  themeButtons[0]?.addEventListener("click", () => {
    editing = "light";
    syncTheme();
    syncRandom();
  });
  themeButtons[1]?.addEventListener("click", () => {
    editing = "dark";
    syncTheme();
    syncRandom();
  });
  syncTheme();

  const intervalField = field(
    "切换间隔（秒）",
    draft.backgroundInterval,
    "轮播/随机图每次换图间隔，3–3600 秒",
  );

  // 随机图也是四组：亮/暗 × 桌面/移动，各自选来源
  const randomEditors = {
    light: randomSourceEditor(draft.randomLight, _data),
    lightMobile: randomSourceEditor(draft.randomLightMobile, _data),
    dark: randomSourceEditor(draft.randomDark, _data),
    darkMobile: randomSourceEditor(draft.randomDarkMobile, _data),
  };

  const deviceChips = h(
    "div.bg-pick-mode",
    null,
    h("button.chip", { type: "button", text: "桌面端" }),
    h("button.chip", { type: "button", text: "移动端" }),
  );
  const deviceButtons = [...deviceChips.querySelectorAll<HTMLButtonElement>("button.chip")];
  let randomDevice: "desktop" | "mobile" = "desktop";
  const syncDevice = (): void => {
    const mobile = randomDevice === "mobile";
    // 亮/暗用顶部那一排 chip 的状态，这里不再有自己的开关
    const dark = editing === "dark";
    deviceButtons[0]?.classList.toggle("on", !mobile);
    deviceButtons[1]?.classList.toggle("on", mobile);
    randomEditors.light.node.hidden = mobile || dark;
    randomEditors.lightMobile.node.hidden = !mobile || dark;
    randomEditors.dark.node.hidden = mobile || !dark;
    randomEditors.darkMobile.node.hidden = !mobile || !dark;
  };
  syncRandom = syncDevice;
  deviceButtons[0]?.addEventListener("click", () => {
    randomDevice = "desktop";
    syncDevice();
  });
  deviceButtons[1]?.addEventListener("click", () => {
    randomDevice = "mobile";
    syncDevice();
  });
  const randomPanel = h(
    "div.bg-random-panel",
    null,
    deviceChips,
    randomEditors.light.node,
    randomEditors.lightMobile.node,
    randomEditors.dark.node,
    randomEditors.darkMobile.node,
  );
  syncDevice();

  const syncMode = (): void => {
    const mode = draft.backgroundMode.value;
    intervalField.hidden = mode === "single";
    randomPanel.hidden = mode !== "random";
  };
  draft.backgroundMode.root.addEventListener("click", () => window.setTimeout(syncMode, 0));
  syncMode();

  // 三个滑块都直接写到 :root 上，拖动就能看到效果，不用先保存
  const root = document.documentElement;
  const opacityLabel = h("label.f", { text: `透明度 ${draft.backgroundOpacity.value}%` });
  draft.backgroundOpacity.addEventListener("input", () => {
    opacityLabel.textContent = `透明度 ${draft.backgroundOpacity.value}%`;
    root.style.setProperty(
      "--site-bg-opacity",
      String(Number(draft.backgroundOpacity.value) / 100),
    );
  });

  const cardLabel = h("label.f", { text: `卡片不透明度 ${draft.cardOpacity.value}%` });
  draft.cardOpacity.addEventListener("input", () => {
    cardLabel.textContent = `卡片不透明度 ${draft.cardOpacity.value}%`;
    root.style.setProperty("--card-alpha", `${draft.cardOpacity.value}%`);
  });

  const blurInput = draft.backgroundBlur;
  blurInput.addEventListener("input", () => {
    const value = Math.min(40, Math.max(0, Number(blurInput.value) || 0));
    root.style.setProperty("--site-bg-blur", `${value}px`);
  });

  return cardNode(
    cardHead("外观"),
    h("div.tip", {
      text:
        "背景图铺满全屏，固定在内容下面。单图只用第一张，多图轮播按顺序换，" +
        "随机图每次取一批，取不到就用已上传的。亮色/暗色、桌面/移动四组各配各的，" +
        "哪组没配就用纯色背景。",
    }),
    themeChips,
    groups,
    // 自适应栅格：窄卡片里每个字段都还有能读的宽度，不会被压成一列小方块
    h(
      "div.fldgrid",
      { style: { marginTop: "12px" } },
      field("展示方式", draft.backgroundMode.root),
      intervalField,
      h(
        "div.fld",
        null,
        opacityLabel,
        draft.backgroundOpacity,
        h("div.tip", { text: "0% 完全透明，100% 原图" }),
      ),
      h(
        "div.fld",
        null,
        cardLabel,
        draft.cardOpacity,
        h("div.tip", { text: "配了壁纸时生效；0% 全透明，字会看不清" }),
      ),
      field("模糊度（px）", draft.backgroundBlur, "0–40；模糊会同时放大一点避免边缘"),
    ),
    randomPanel,
  );
}

/** 相册选图弹窗一页放几张。48 张在弹窗里排得下，也不至于一次拉太多。 */
const ALBUM_PICK_PAGE_SIZE = 48;

/**
 * 从相册里挑背景图。
 *
 * 背景图只能上传的话，已经在相册里的图就得再传一遍。这里按相册翻缩略图，
 * 点几张直接加进那一组；地址用同源的相对路径，换域名不会失效。
 * 相册里可能有几百张，分页翻，选中状态跨页保留。
 */
function openAlbumPicker(
  albums: NonNullable<AdminSettings["plaza_albums"]>,
  onPick: (urls: string[]) => void,
): void {
  if (albums.length === 0) {
    toastError("站里还没有公开相册，先去「相册」建一个");
    return;
  }

  const albumSelect = select(
    albums.map((album) => ({
      value: String(album.id),
      label: `${album.name}（${album.image_count} 张）`,
    })),
    String(albums[0]?.id ?? ""),
  );
  const grid = h("div.bg-pick-grid");
  const pager = h("div.bg-pick-pager");
  const selected = new Set<string>();
  const counter = h("span.bg-pick-count", { text: "已选 0 张" });
  const confirm = h("button.btn.pri", { type: "button", text: "加入背景" });
  confirm.disabled = true;

  let page = 1;
  let totalPages = 1;
  let busy = false;

  // 站内图片用相对路径存，换域名之后壁纸不会跟着挂掉
  const localUrl = (raw: string): string => {
    try {
      const parsed = new URL(raw, location.origin);
      return parsed.origin === location.origin ? `${parsed.pathname}${parsed.search}` : raw;
    } catch {
      return raw;
    }
  };

  const repaint = (): void => {
    counter.textContent = `已选 ${selected.size} 张`;
    confirm.disabled = selected.size === 0;
    confirm.textContent = selected.size > 0 ? `加入背景（${selected.size}）` : "加入背景";
  };

  const paintPager = (total: number): void => {
    if (totalPages <= 1) {
      mount(pager, h("span.bg-pick-count", { text: `共 ${total} 张` }));
      return;
    }
    const prev = h("button.btn.sm.gho", { type: "button", text: "上一页" });
    prev.disabled = page <= 1;
    prev.addEventListener("click", () => void loadImages(page - 1));
    const next = h("button.btn.sm.gho", { type: "button", text: "下一页" });
    next.disabled = page >= totalPages;
    next.addEventListener("click", () => void loadImages(page + 1));
    mount(
      pager,
      prev,
      h("span.bg-pick-count", { text: `第 ${page} / ${totalPages} 页 · 共 ${total} 张` }),
      next,
    );
  };

  async function loadImages(target: number): Promise<void> {
    if (busy) return;
    busy = true;
    mount(grid, h("div.bg-pick-loading", null, spinner(), "正在读取相册…"));
    try {
      const result = await requestPage<ImageItem>("/images", {
        query: {
          album_id: Number(albumSelect.value),
          page: Math.max(1, target),
          per_page: ALBUM_PICK_PAGE_SIZE,
        },
      });
      page = Math.max(1, target);
      totalPages = Math.max(1, result.meta.total_pages);
      if (result.items.length === 0) {
        mount(grid, h("div.tip", { text: "这个相册里还没有图片。" }));
        paintPager(result.meta.total);
        return;
      }
      mount(
        grid,
        ...result.items.map((item) => {
          const url = localUrl(item.url);
          const tile = h("button.bg-pick-item", {
            type: "button",
            title: item.title ?? item.original_name ?? "",
          });
          tile.append(
            h("img", { src: absUrl(item.thumb_url ?? item.url), alt: "", loading: "lazy" }),
          );
          if (selected.has(url)) tile.classList.add("on");
          tile.addEventListener("click", () => {
            if (selected.has(url)) {
              selected.delete(url);
              tile.classList.remove("on");
            } else {
              selected.add(url);
              tile.classList.add("on");
            }
            repaint();
          });
          return tile;
        }),
      );
      paintPager(result.meta.total);
    } catch (err) {
      mount(grid, qtip("err", "加载失败", String(err)));
    } finally {
      busy = false;
    }
  }

  albumSelect.addEventListener("change", () => void loadImages(1));
  confirm.addEventListener("click", () => {
    if (selected.size === 0) return;
    onPick([...selected]);
    handle.close();
  });

  const handle = openModal({
    title: "从相册选择背景图",
    wide: true,
    body: [
      field("相册", albumSelect, "只列公开相册；私有的图不该出现在站点背景上"),
      grid,
      h("div.flexline", null, counter),
      pager,
    ],
    footer: [
      h("button.btn", { type: "button", text: "取消", on: { click: () => handle.close() } }),
      confirm,
    ],
  });
  void loadImages(1);
}

/**
 * 随机图手选相册：公开相册的勾选清单。
 *
 * 只列公开相册——私有的图不该出现在站点背景上，列表里也不该出现。
 * 勾选状态直接写进草稿的 Set，保存时一起提交。
 */
function albumPicker(
  picked: Set<number>,
  albums: NonNullable<AdminSettings["plaza_albums"]>,
): HTMLElement {
  const wrap = h("div.bg-album-picker");
  if (albums.length === 0) {
    wrap.append(
      h("div.tip", {
        text: "站里还没有公开相册。先去「相册」建一个，把可见性设成公开，再回来勾。",
      }),
    );
    return wrap;
  }

  const summary = h("div.bg-album-summary");
  const paint = (): void => {
    summary.textContent =
      picked.size > 0 ? `已选 ${picked.size} 个相册` : "还没勾相册";
  };

  for (const album of albums) {
    const box = h("input", { type: "checkbox", checked: picked.has(album.id) });
    box.addEventListener("change", () => {
      if (box.checked) picked.add(album.id);
      else picked.delete(album.id);
      paint();
    });
    wrap.append(
      h(
        "label.bg-album-row",
        null,
        box,
        h(
          "span",
          null,
          h("b", { text: album.name }),
          h("small", { text: `${album.owner_email} · ${album.image_count} 张` }),
        ),
      ),
    );
  }
  wrap.append(summary);
  paint();
  return wrap;
}

/**
 * 一组背景图的编辑区，大预览加一条缩略图，末尾是上传入口。
 *
 * 地址输入框已经去掉了，壁纸只能上传（选文件或者拖进来），或者从相册里挑
 * 已经传过的。传完直接进预览，删就在缩略图上点叉。
 */
function backgroundGroup(
  urls: string[],
  options: { title: string; note: string; which: "desktop" | "mobile"; dark: boolean },
  albums: NonNullable<AdminSettings["plaza_albums"]>,
): { node: HTMLElement } {
  const { title, note, which, dark } = options;

  const preview = h("div.ph.bg-preview", { class: which === "mobile" ? "is-mobile" : "" });
  const strip = h("div.bg-strip");
  const fileInput = h("input", {
    type: "file",
    accept: "image/*",
    multiple: true,
    style: { display: "none" },
    "aria-hidden": "true",
  });

  const uploadBtn = h("button.bg-add", { type: "button" });
  uploadBtn.append(
    h("span.bg-add-plus", { text: "＋" }),
    h("span.bg-add-label", { text: "上传图片" }),
  );
  uploadBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    if (files.length === 0) return;
    void uploadBackgrounds(files, uploadBtn as unknown as HTMLButtonElement, (added) => {
      urls.push(...added);
      sync();
    });
  });

  // 已经在相册里的图不必再传一遍
  const albumBtn = h("button.bg-add", { type: "button" });
  albumBtn.append(
    h("span.bg-add-plus", { text: "▤" }),
    h("span.bg-add-label", { text: "从相册选" }),
  );
  albumBtn.addEventListener("click", () => {
    openAlbumPicker(albums, (picked) => {
      for (const url of picked) {
        if (!urls.includes(url)) urls.push(url);
      }
      sync();
      toastOk(`已加入 ${picked.length} 张，保存设置后生效`);
    });
  });

  const clearBtn = h("button.btn.sm.gho", {
    type: "button",
    text: "清空这一组",
    on: {
      click: async () => {
        if (urls.length === 0) return;
        const ok = await confirmDialog({
          title: `清空${title}`,
          message: "保存后会删除这些背景图引用；上传进库的图会一起清理。",
          confirmText: "清空",
          danger: true,
        });
        if (!ok) return;
        urls.length = 0;
        sync();
      },
    },
  });

  const emptyText = (): { head: string; body: string } => {
    if (dark) {
      return {
        head: "暗色主题没有背景",
        body: which === "mobile"
          ? "这一组不配，暗色主题的手机上就没有壁纸。"
          : "这一组不配，暗色主题下就没有壁纸。",
      };
    }
    return which === "mobile"
      ? {
          head: "移动端没有背景",
          body: "这一组留空，手机上就不显示壁纸，也不会拿桌面端的图顶上。",
        }
      : { head: "还没有背景图", body: "点右侧「上传图片」，或把图片拖进这一块。" };
  };

  const sync = (): void => {
    if (urls.length > 0) {
      mount(preview, h("img", { src: absUrl(urls[0]), alt: `${title}预览` }));
    } else {
      const text = emptyText();
      mount(
        preview,
        h("div.bg-empty", null, h("b", { text: text.head }), h("span", { text: text.body })),
      );
    }

    strip.replaceChildren(
      ...urls.map((url, index) =>
        h(
          "div.bg-thumb",
          { title: `第 ${index + 1} 张` },
          h("img", { src: absUrl(url), alt: `背景图 ${index + 1}` }),
          h("button.bg-thumb-x", {
            type: "button",
            text: "×",
            "aria-label": `移除第 ${index + 1} 张`,
            on: {
              click: () => {
                urls.splice(index, 1);
                sync();
              },
            },
          }),
        ),
      ),
      uploadBtn,
      albumBtn,
    );
    if (count) count.textContent = urls.length > 0 ? `${urls.length} 张` : "未设置";
  };

  const node = h(
    "div.bg-group",
    { class: dark ? "is-dark" : "" },
    // 标题与操作一行，说明另起一行：说明太长时挤在同一行会把按钮顶下去
    h(
      "div.bg-group-head",
      null,
      h("b", { text: title }),
      h("span.spacer"),
      h("span.bg-count", { text: "" }),
      clearBtn,
    ),
    h("div.bg-group-note", { text: note }),
    h("div.bg-group-body", null, preview, strip),
    fileInput,
  );
  const count = node.querySelector<HTMLElement>(".bg-count");
  sync();

  // 拖拽上传：整块都能接，拖进来时给一圈高亮
  node.addEventListener("dragover", (event) => {
    event.preventDefault();
    node.classList.add("is-dragover");
  });
  node.addEventListener("dragleave", () => node.classList.remove("is-dragover"));
  node.addEventListener("drop", (event) => {
    event.preventDefault();
    node.classList.remove("is-dragover");
    const files = Array.from(event.dataTransfer?.files ?? []).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length === 0) return;
    void uploadBackgrounds(files, uploadBtn as unknown as HTMLButtonElement, (added) => {
      urls.push(...added);
      sync();
    });
  });

  return { node };
}

/** 一次上传多张背景图；返回公开地址，由调用方放进草稿。 */
async function uploadBackgrounds(
  files: File[],
  button: HTMLButtonElement,
  onUrls: (urls: string[]) => void,
): Promise<void> {
  // 上传按钮有两种形态：普通按钮（改文案）与缩略图条里的虚线方块（只加忙碌态，
  // 文案换掉会把里面的「＋」一起冲掉）
  const isTile = button.classList.contains("bg-add");
  const label = isTile ? "" : button.textContent;
  button.disabled = true;
  button.classList.add("is-busy");
  if (!isTile) button.textContent = "上传中…";
  try {
    const form = new FormData();
    let count = 0;
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) {
        toastError(`${file.name} 超过 20 MiB，已跳过`);
        continue;
      }
      const blob = await downscaleImage(file, 1920);
      form.append("file", blob, "background.jpg");
      count += 1;
    }
    if (count === 0) return;
    const payload = await request<{ urls: string[] }>("/admin/settings/backgrounds", {
      method: "POST",
      form,
    });
    onUrls(payload.urls);
    toastOk(`已上传 ${payload.urls.length} 张背景图，保存设置后生效`);
  } catch (err) {
    toastError(err);
  } finally {
    button.disabled = false;
    button.classList.remove("is-busy");
    if (!isTile) button.textContent = label ?? "上传图片";
  }
}

/** 选好的文件 → 压到 1920px → 上传进库。 */
/**
 * 本机缩放。
 *
 * 用 canvas 重画一遍再导出 JPEG：原图动辄几千像素宽、好几 MB，
 * 而背景图铺满屏幕用不了那么多像素，压完通常只有几百 KB——
 * 既省数据库空间，也省每次打开页面时的流量。
 * 没有 createImageBitmap 的环境（老 Safari）退回 <img> 加载。
 */
async function downscaleImage(file: File, maxWidth: number, avatar=false): Promise<Blob> {
  const bitmap: ImageBitmap | HTMLImageElement =
    typeof createImageBitmap === "function"
      ? await createImageBitmap(file)
      : await new Promise<HTMLImageElement>((resolve, reject) => {
          const image = new Image();
          const url = URL.createObjectURL(file);
          image.onload = () => {URL.revokeObjectURL(url);resolve(image)};
          image.onerror = () => {URL.revokeObjectURL(url);reject(new Error("无法读取图片，请检查文件格式"))};
          image.src = url;
        });

  const width = bitmap instanceof HTMLImageElement ? bitmap.naturalWidth : bitmap.width;
  const height = bitmap instanceof HTMLImageElement ? bitmap.naturalHeight : bitmap.height;
  if (width <= 0 || height <= 0) throw new Error("这张图读不出来，换一张试试");

  const scale = Math.min(1, maxWidth / (avatar?Math.max(width,height):width));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("浏览器不支持本地压缩，请改用外链地址");
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if ("close" in bitmap) bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, avatar?"image/webp":"image/jpeg", 0.85),
  );
  if (!blob) throw new Error("压缩失败，请改用外链地址");
  return blob;
}

/** 重新拉站点信息并刷新顶栏：站名与背景图改完要立刻看得到。 */
async function reloadSiteIdentity(): Promise<void> {
  await loadSite();
  refreshNav();
}

/**
 * 站点信息与「我的生效策略」一起重拉。
 *
 * 上传页那句「支持 JPG · PNG …；单张最大 …」读的是生效的上传策略
 * （`/me` 里那组 limits），白名单与单文件上限改完之后不重拉 `me`，
 * 那句话就还停在旧值——用户会以为改配置没生效。
 */
async function refreshIdentity(): Promise<void> {
  await reloadSiteIdentity();
  try {
    await loadMe();
  } catch {
    // 未登录或会话失效：站点信息已经刷新过，这里不值得报错
  }
}


/**
 * 音乐「歌单来源」动过没有。
 *
 * 只有这一组变了才需要停掉当前音频重新拉歌单；默认音量、自动播放这类
 * 只影响下次进站，保存时不该把正在放的歌掐掉。停一下再放，体验比听起来更差。
 */
function musicSourceDirty(draft: SettingsDraft, loaded: AdminSettings): boolean {
  const before = loaded.music;
  if (!before) return true;
  if (draft.musicEnabled !== before.enabled || draft.musicSource.value !== before.source) {
    return true;
  }
  // 只比较当前来源真正会用到的字段：用本地目录时改 API 地址、
  // 用 API 时改本地目录，都不会影响正在播放的歌单，不该打断播放。
  if (draft.musicSource.value === "local") {
    // PIXORA_MUSIC_DIR 优先，界面里的 local_dir 根本不生效
    if (draft.musicLocalDirEnv) return false;
    return draft.musicLocalDir.value.trim() !== (before.local_dir ?? "");
  }
  const beforeUrls = (before.api_urls?.length ? before.api_urls : [before.api_url ?? ""])
    .map((url) => url.trim())
    .filter(Boolean);
  const nowUrls = draft.musicApiUrls.map((url) => url.trim()).filter(Boolean);
  return (
    draft.musicPlatform.value !== before.platform ||
    draft.musicPlaylistId.value.trim() !== (before.playlist_id ?? "") ||
    beforeUrls.length !== nowUrls.length ||
    beforeUrls.some((url, index) => url !== nowUrls[index])
  );
}

/// 邮件那一栏动过没有。邮箱/密码这类字段为空是常态（还没配邮件），
/// 不能拿「填没填」当「改没改」——只有和加载时的值不一致才算动过。
function mailDirty(draft: SettingsDraft, loaded: AdminSettings): boolean {
  const mail = loaded.mail;
  return (
    draft.smtpHost.value.trim() !== mail.smtp_host ||
    draft.smtpPort.value.trim() !== String(mail.smtp_port) ||
    draft.smtpSecurity.value !== (mail.smtp_security || "ssl") ||
    draft.smtpUser.value.trim() !== mail.smtp_user ||
    draft.fromName.value.trim() !== mail.from_name ||
    draft.fromEmail.value.trim() !== mail.from_email ||
    draft.appealEmail.value.trim() !== mail.appeal_email ||
    draft.disposableCheck !== mail.disposable_check ||
    draft.mxCheck !== mail.mx_check ||
    draft.thirdPartyCheck !== mail.third_party_check ||
    // 密码框永远是空的；有内容就说明要改密码
    draft.smtpPassword.value.trim() !== ""
  );
}

/** 保存设置：只提交页面上这几个子对象；格式白名单走自己的接口，不在这里提交。 */
async function save(
  reload: () => void,
  draft: SettingsDraft,
  loaded: AdminSettings,
  button: HTMLButtonElement,
  section:string|null,
): Promise<void> {
  const apiUrls = draft.musicApiUrls
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  const defaultVolume = Math.min(
    1,
    Math.max(0, Number(draft.musicDefaultVolume.value) || 0),
  );
  if (section==="appearance" && draft.musicEnabled) {
    if (
      draft.musicSource.value === "local" &&
      !draft.musicLocalDir.value.trim() &&
      !draft.musicLocalDirEnv
    ) {
      toastError("启用本地音乐时，要填写服务器上的音乐目录，或设置 PIXORA_MUSIC_DIR");
      return;
    }
    if (
      draft.musicSource.value === "api" &&
      (apiUrls.length === 0 || !draft.musicPlaylistId.value.trim())
    ) {
      toastError("启用 API 音乐时，至少填一个 API 地址和歌单 ID");
      return;
    }
  }
  if (section==="appearance" && apiUrls.length > 10) {
    toastError("音乐 API 最多 10 个");
    return;
  }
  if (section==="appearance" && draft.musicSource.value === "api") {
    for (const url of apiUrls) {
      if (!/^https?:\/\//i.test(url)) {
        toastError(`音乐 API 地址要以 http:// 或 https:// 开头：${url}`);
        return;
      }
    }
  }
  const plazaCollections = new Map<string, number[]>();
  if(section!=="login"&&section!=="images"&&section!=="mail")for (const [index, collection] of draft.plazaCollections.entries()) {
    const name = collection.name.trim();
    if (!name) {
      toastError(`第 ${index + 1} 个命名集合还没有填名称`);
      return;
    }
    if ([...name].length > 64) {
      toastError(`命名集合的名称最长 64 个字符：${name}`);
      return;
    }
    if (plazaCollections.has(name)) {
      toastError(`命名集合重名了：${name}`);
      return;
    }
    const ids = [...collection.albumIds]
      .filter((id) => Number.isInteger(id) && id > 0)
      .sort((a, b) => a - b);
    if (ids.length === 0) {
      toastError(`集合「${name}」还没有勾选相册`);
      return;
    }
    if (ids.length > 200) {
      toastError(`集合「${name}」最多包含 200 个相册`);
      return;
    }
    plazaCollections.set(name, ids);
  }
  if (plazaCollections.size > 50) {
    toastError("命名集合最多 50 个");
    return;
  }

  // 随机图来源是合集时，两种挑法都得有东西可挑，否则存下去壁纸一直是空的
  if (section==="appearance" && draft.backgroundMode.value === "random") {
    const sides: Array<[string, RandomSourceDraft]> = [
      ["桌面端亮色", draft.randomLight],
      ["移动端亮色", draft.randomLightMobile],
      ["桌面端暗色", draft.randomDark],
      ["移动端暗色", draft.randomDarkMobile],
    ];
    for (const [label, side] of sides) {
      if (side.source.value !== "collection") continue;
      if (side.albumMode === "albums") {
        if (side.albums.size === 0) {
          toastError(`${label}选了「相册合集」，但一个相册都没勾。勾几个公开相册，或者切成「按命名集合」。`);
          return;
        }
        continue;
      }
      const picked = side.collection.value.trim();
      if (!picked) {
        toastError(`${label}选了「相册合集」，但还没选合集。先在下面选一个，或者去「首页展示相册」里新建。`);
        return;
      }
      if (!plazaCollections.has(picked)) {
        toastError(`${label}的合集「${picked}」已经不在了，重新选一个`);
        return;
      }
    }
  }

  // 邮件段单独判断：只有真的动过才提交。
  // 以前是无条件校验「SMTP 服务器与发信邮箱都要填」，结果是邮件没配好的站
  // 连广场列数、上传上限这类无关设置都保存不了——报错还指向邮件字段，莫名其妙。
  const mailChanged = section==="mail" && mailDirty(draft, loaded);
  if (mailChanged && (!draft.fromEmail.value.trim() || !draft.smtpHost.value.trim())) {
    toastError("要启用邮件功能，SMTP 服务器与发信邮箱都要填。只想改其他设置的话，别动邮件这一栏。");
    return;
  }
  // 只改站名、上传上限之类的设置时，正在播放的背景音乐不该被打断。
  const musicChanged = section==="appearance" && musicSourceDirty(draft, loaded);

  const body: {
    site: Record<string, unknown>;
    session: Record<string, unknown>;
    security: Record<string, unknown>;
    moderation: Record<string, unknown>;
    thumb: Record<string, unknown>;
    appearance: Record<string, unknown>;
    music: Record<string, unknown>;
    mail?: Record<string, unknown>;
  } = {
    site: {
      name: draft.siteName.value.trim(),
      base_url: draft.baseUrl.value.trim().replace(/\/+$/, ""),
      site_mode: draft.siteMode.value,
      plaza_public: draft.plazaPublic,
      plaza_grid_columns: Number(draft.plazaColumns.value) || 3,
      plaza_auto_refresh_seconds: autoRefreshSeconds(draft.plazaAutoRefresh),
      announcement: {
        enabled: draft.announcementEnabled,
        title: draft.announcementTitle.value.trim(),
        body: draft.announcementBody.value.trim(),
        starts_at: fromLocalDateTime(draft.announcementStarts.value),
        ends_at: fromLocalDateTime(draft.announcementEnds.value),
      },
      plaza_album_ids: [...draft.plazaAlbumIds],
      plaza_collections: Object.fromEntries(plazaCollections),
      recycle_retention_days: Math.min(365, Math.max(0, intOf(draft.recycleRetention))),
      register_enabled: draft.registerEnabled,
      email_domains: draft.emailDomains.value.trim(),
      maintenance_enabled: draft.maintenanceEnabled,
      maintenance_message: draft.maintenanceMessage.value.trim(),
    },
    session: {
      idle_minutes: Math.min(525600, intOf(draft.sessionIdle)),
      absolute_days: Math.min(365, intOf(draft.sessionAbsolute)),
      remember_days: Math.min(365, Math.max(1, intOf(draft.sessionRemember))),
      history_retention_days: Math.min(365, Math.max(0, intOf(draft.sessionHistoryDays))),
    },
    security: {
      hotlink_enabled: draft.hotlinkEnabled,
      hotlink_allow_empty: draft.hotlinkAllowEmpty,
      hotlink_domains: draft.hotlinkDomains.value.trim(),
    },
    moderation: {
      enabled: draft.moderationEnabled,
      provider: draft.moderationProvider.value,
      threshold: Math.min(100, Math.max(1, intOf(draft.moderationThreshold))),
      score_field: draft.moderationScoreField.value.trim() || "nsfw",
      endpoint: draft.moderationEndpoint.value.trim(),
      region: draft.moderationRegion.value.trim(),
      app_id: draft.moderationAppId.value.trim(),
      user_enabled: draft.moderationUserEnabled,
      admin_enabled: draft.moderationAdminEnabled,
      ban_after: intOf(draft.moderationBanAfter),
      ban_minutes: intOf(draft.moderationBanMinutes),
      notify_admin: draft.moderationNotify,
      fail_open: draft.moderationFailOpen,
    },
    thumb: { client: draft.thumbClient, server_fallback: draft.thumbFallback },
    appearance: {
      backgrounds: draft.backgrounds,
      backgrounds_mobile: draft.backgroundsMobile,
      backgrounds_dark: draft.backgroundsDark,
      backgrounds_mobile_dark: draft.backgroundsMobileDark,
      background_opacity: Math.min(1, Math.max(0, Number(draft.backgroundOpacity.value) / 100)),
      card_opacity: Math.min(100, Math.max(0, Number(draft.cardOpacity.value))),
      background_blur: Math.min(40, Math.max(0, intOf(draft.backgroundBlur))),
      background_mode: draft.backgroundMode.value,
      background_interval: Math.min(3600, Math.max(3, intOf(draft.backgroundInterval))),
      background_random_source: draft.randomLight.source.value,
      background_random_collection: draft.randomLight.collection.value,
      background_random_albums: [...draft.randomLight.albums],
      background_random_api: draft.randomLight.api.value.trim(),
      background_random_source_mobile: draft.randomLightMobile.source.value,
      background_random_collection_mobile: draft.randomLightMobile.collection.value,
      background_random_albums_mobile: [...draft.randomLightMobile.albums],
      background_random_api_mobile: draft.randomLightMobile.api.value.trim(),
      background_random_source_dark: draft.randomDark.source.value,
      background_random_collection_dark: draft.randomDark.collection.value,
      background_random_albums_dark: [...draft.randomDark.albums],
      background_random_api_dark: draft.randomDark.api.value.trim(),
      background_random_source_mobile_dark: draft.randomDarkMobile.source.value,
      background_random_collection_mobile_dark: draft.randomDarkMobile.collection.value,
      background_random_albums_mobile_dark: [...draft.randomDarkMobile.albums],
      background_random_api_mobile_dark: draft.randomDarkMobile.api.value.trim(),
    },
    music: {
      enabled: draft.musicEnabled,
      autoplay: draft.musicAutoplay,
      default_volume: defaultVolume,
      source: draft.musicSource.value,
      api_urls: apiUrls,
      api_url: apiUrls[0] ?? "",
      platform: draft.musicPlatform.value,
      playlist_id: draft.musicPlaylistId.value.trim(),
      local_dir: draft.musicLocalDir.value.trim(),
    },
  };

  // 密钥：留空＝不修改，所以只在填了的时候带上（服务端同样按「给了才写」处理）
  const moderationSecrets: Record<string, string> = {};
  if (draft.moderationAccessKey.value.trim()) {
    moderationSecrets.access_key = draft.moderationAccessKey.value.trim();
  }
  if (draft.moderationSecretKey.value.trim()) {
    moderationSecrets.secret_key = draft.moderationSecretKey.value.trim();
  }
  if (draft.moderationToken.value.trim()) {
    moderationSecrets.token = draft.moderationToken.value.trim();
  }
  if (Object.keys(moderationSecrets).length > 0) {
    Object.assign(body.moderation, moderationSecrets);
  }
  if (mailChanged) {
    body.mail = {
      smtp_host: draft.smtpHost.value.trim(),
      smtp_port: intOf(draft.smtpPort),
      smtp_security: draft.smtpSecurity.value,
      smtp_user: draft.smtpUser.value.trim(),
      from_name: draft.fromName.value.trim(),
      from_email: draft.fromEmail.value.trim(),
      appeal_email: draft.appealEmail.value.trim(),
      disposable_check: draft.disposableCheck,
      mx_check: draft.mxCheck,
      third_party_check: draft.thirdPartyCheck,
    };
    // 密码留空＝不修改：带上空字符串会把已存的密文覆盖掉
    const password = draft.smtpPassword.value.trim();
    if (password) body.mail.password = password;
  }

  button.disabled = true;
  button.textContent = "保存中…";
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 20000);
  try {
    const patch=section==="mail"?{mail:body.mail}
      :section==="login"?{session:body.session}
      :section==="images"?{thumb:body.thumb,security:body.security,moderation:body.moderation}
      :section==="appearance"?{appearance:body.appearance,music:body.music}
      :{site:body.site};
    if(section==="mail"&&!mailChanged){toastOk("邮件配置没有变化");return}
    await request("/admin/settings", { method: "PUT", json: patch, signal: controller.signal });
    toastOk("设置已保存");
    // 站点身份与歌单都在后台刷新，不让保存按钮等第三方音乐接口。
    // 站名、背景图来自 /site，单文件上限与格式来自 /me。
    // 只有歌单/API 配置真的改了才重载播放器；其余设置保存时音乐继续放。
    void refreshIdentity()
      .catch(() => undefined)
      .then(() => {
        if (musicChanged) void reloadMusic();
        else syncMusicDefaults();
      });
    reload();
  } catch (err) {
    if (controller.signal.aborted) {
      toastError(new Error("保存超时（20 秒），请检查网络后再试"));
    } else {
      toastError(err);
    }
  } finally {
    window.clearTimeout(timer);
    button.disabled = false;
    button.textContent = "保存设置";
  }
}
