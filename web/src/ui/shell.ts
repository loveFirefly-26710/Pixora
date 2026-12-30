import {openModal as indexModal} from "../core/modal";
import {shareAlert,startShareAlerts} from "./share-alerts";
import {aboutSite} from "./preferences";
import {accountLabel} from "../core/state";
import {navIcon} from "./nav-icon";
import { h, mount } from "../core/dom";
import { currentPath, navigate } from "../core/router";
import { getState, impersonator, isAdmin, setUser, subscribe } from "../core/state";
import { request } from "../core/api";
import { absUrl } from "../core/config";
import { toast, toastError } from "../core/toast";
import { currentTheme, toggleTheme } from "../core/theme";
import { preloadMusic } from "../core/music";
import { BUILTIN_AVATAR, brandLockup, MOON_ICON, SUN_ICON } from "./brand";
import { mountMusicPanel, musicControl } from "./music-player";
import {type NavItem, sections, currentEntry, tabs, canUpload, openDirectory, workspace, albums, account, plaza} from "./navigation";
let refs: {
  shell: HTMLElement;
  navbar: HTMLElement;
  sidebar: HTMLElement | null;
  tabbar: HTMLElement;
  outlet: HTMLElement;
  /** 页面内容上方的提示条槽位（目前放免登录切换的提示） */
  banner: HTMLElement;
} | null = null;

/**
 * 顶栏高度的观察器。
 *
 * `resize` 事件在移动端旋转、分屏或窄屏换行时不一定按最终布局触发；
 * 直接盯顶栏自己的尺寸更稳，粘性侧栏与歌单抽屉都靠这个变量对齐。
 */
let navResizeObserver: ResizeObserver | null = null;
function navLink(item:NavItem){
  const active=currentEntry()===item;
  return h("a",{href:"#"+item.path,class:active?"on":"","aria-current":active?"page":null,"data-nav":item.path},
    navIcon(item.icon),h("span",{text:item.label}));
}
export function renderNavbar(): HTMLElement {
  const user = getState().user;
  // 顶栏照常留着：它是回广场的入口（登录页上的品牌不是链接），也带着账号菜单
  const navbar = h("div.navbar");

  // 品牌文字跟着站点名走：`data-brand` 是给 state.applySiteIdentity 改文字用的。
  // 站名还是默认的 Pixora 时保留双色写法——那是 Logo，不是文字。
  const name = (getState().site?.name ?? "").trim() || "Pixora";
  const logo = h("a.logo", {
    href: "/",
    "aria-label": "回到广场首页",
    // 点品牌回广场：就地收敛地址栏为 `/`，不整页刷新（href 保留 `/`，
    // 中键、新标签页打开时同样落到广场）
    on: {
      click: (event: Event) => {
        // 带修饰键的点击放行：那是「在新标签页打开」，别被就地跳转抢走
        const click = event as MouseEvent;
        if (click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return;
        event.preventDefault();
        navigate("/");
      },
    },
  });
  logo.append(brandLockup(name));

  // 维护期间非管理员没有上传入口，避免点进去只收到 503。
  const path=currentPath();
  const manage=path.startsWith("/admin/")&&isAdmin();
  const inside=user&&!isStandalone(path);
  navbar.append(logo);
  if(inside){
    navbar.classList.add("px-nav");
    navbar.append(h("span.px-crumb",{text:currentEntry()?.label??(path==="/upload"?"上传图片":"")}),
      h("span.spacer"),
      h("button.px-find",{type:"button","aria-label":"功能索引与搜索","aria-keyshortcuts":"Control+k Meta+k",on:{click:openDirectory}},
        h("span",{text:"☰"}),h("span",{text:isAdmin()?"搜索功能、图片或用户":"搜索功能或图片"}),h("kbd",{text:"Ctrl K"})));
  }else{
    navbar.append(h("span.spacer"));
    if(!isStandalone(path))navbar.append(h("a.btn.gho",{href:"#/plaza",text:"公开广场"}));
  }
  const dark = currentTheme() === "dark";
  const actionLabel = dark ? "切换到萤昼主题" : "切换到夜航主题";
  const themeButton = h("button.theme-toggle", {
    type: "button",
    "data-act": "theme",
    "aria-label": actionLabel,
    "aria-pressed": String(!dark),
    title: actionLabel,
  });
  themeButton.innerHTML = `${SUN_ICON}${MOON_ICON}`;

  const navActions = h("div.nav-actions", null);
  if (getState().site?.music?.enabled) navActions.append(musicControl());
  navActions.append(h("button.btn.sm.site-directory",{type:"button",title:"按类别查找页面","aria-haspopup":"dialog",text:"页面索引",on:{click:showPageIndex}}));
  navActions.append(h("button.btn.sm.px-about",{type:"button","aria-label":"关于站点","aria-haspopup":"dialog",title:"站点介绍与反馈",text:"关于站点",on:{click:aboutSite}}),themeButton);
  if(inside)navActions.append(shareAlert());
  if(user?.invitations)navActions.append(h("a.btn.sm.invite-badge",{href:"#/teams","aria-label":"待处理团队邀请 "+user.invitations},h("span",{text:"邀请 "}),user.invitations));
  if(user){
    if(inside&&manage)navActions.append(h("a.btn",{href:"#/plaza",text:"查看前台"}));
    else if(inside&&canUpload()&&path!=="/upload")navActions.append(h("a.btn.pri",{href:"#/upload",text:"上传图片"}));
    navActions.append(userMenu(user));
  }else{
    navActions.append(h("a.btn.gho.sm",{href:"#/docs/api",text:"接入文档"}),h("a.btn.pri",{href:"#/login",text:"登录"}));
  }
  navbar.append(navActions);
  return navbar;
}
function userMenu(user: NonNullable<ReturnType<typeof getState>["user"]>): HTMLElement {
  const menu = h(
    "div.menu",
    null,
    h("div.who", null, avatarNode("sm"), h("span", { text: accountLabel(user) })),
    h("a",{href:"#/account",text:"个人设置"}),
    h("button.mobile-directory",{type:"button",text:"页面索引",on:{click:showPageIndex}}),
    isAdmin()?h("a",{href:currentPath().startsWith("/admin/")?"#/workspace":"#/admin/operations",text:currentPath().startsWith("/admin/")?"个人图库":"管理后台"}):null,
    h("button", { type: "button", "data-act": "logout", text: "退出登录" }),
  );
  return h(
    "div.usermenu",
    null,
    h(
      "a.avatar",
      {
        href: "#/account",
        class: user.role === "admin" ? "admin" : "",
        title:accountLabel(user),"aria-label": "个人设置",
      },
      avatarNode("md"),
    ),
    menu,
  );
}

/**
 * 头像内容：自己设过就用那张，没设过用站点默认头像，都没配就用内置翼标。
 *
 * 上传的图是站内相对路径（或本站资产的带版本地址），外链是完整地址，
 * 两种情况 `src` 都能直接用。
 */
/**
 * 头像图挂了以后提过一次的地址。顶栏每次导航都会重画，不记着就会一直弹。
 */
const warnedAvatars = new Set<string>();

/** 账号固定选用一张，避免刷新或更换浏览器时变成另一张头像。 */
function siteDefaultAvatar(): string {
  const site = getState().site;
  const pool = (site?.default_avatars ?? [])
    .map((item) => absUrl(item).trim())
    .filter(Boolean);
  if (pool.length === 1) return pool[0];
  if (pool.length > 1) {
    // Select consistently per account, including after switching devices.
    let seed=0;
    for(const ch of getState().user?.uid??"")seed=(Math.imul(seed,31)+ch.charCodeAt(0))>>>0;
    return pool[seed%pool.length];
  }
  return absUrl(site?.default_avatar).trim();
}

/** 站点没配默认头像、或配的地址加载失败时，落回这张随包发布的图。 */
function builtinAvatarNode(size: "md" | "sm"): HTMLElement {
  return h("img.avatar-img", { class: size === "sm" ? "sm" : "", src: BUILTIN_AVATAR, alt: "" });
}

/**
 * 头像加载失败时的落点：**默认头像**。
 *
 * 顺序是「站点默认 → 内置翼标」。内置那张是随前端打包的 data URI，不会再失败，
 * 所以这里不需要再退到邮箱首字母。
 */
function avatarFallbackNode(size: "md" | "sm"): HTMLElement {
  // 站点默认头像可能是后端上传的那张（站内相对路径），同源直接用
  const site = siteDefaultAvatar();
  if (!site) return builtinAvatarNode(size);
  return h("img.avatar-img", {
    class: size === "sm" ? "sm" : "",
    src: site,
    alt: "",
    on: {
      // 站点把默认头像也配成了坏地址：改用内置翼标
      error: (event: Event) => {
        (event.target as HTMLImageElement).replaceWith(builtinAvatarNode(size));
      },
    },
  });
}

export function avatarNode(size: "md" | "sm"): HTMLElement {
  const user = getState().user;
  const url = avatarUrl(user);
  // 图挂了（外链失效、路径过期、对方不允许外链）时别留一个破图标：
  // 换成默认头像，并提示一次「是哪儿出了问题」。用 `on: {}` 挂监听——
  // 写成普通属性会被 setAttribute 成一段字符串
  return h("img.avatar-img", {
    class: size === "sm" ? "sm" : "",
    src: url,referrerPolicy:"no-referrer",
    alt: "",
    on: {
      error: (event: Event) => {
        const img = event.target as HTMLImageElement;
        // 换成默认头像；站点默认那张也挂的话，它自己的监听会再换成内置翼标
        img.replaceWith(avatarFallbackNode(size));
        if (!warnedAvatars.has(url)) {
          warnedAvatars.add(url);
          toast("头像加载失败，已改用默认头像");
        }
      },
    },
  });
}

/**
 * 一个账号最终显示的头像地址：自己的 → 站点默认（后端下发）→ 内置的那张。
 *
 * 站点默认头像放在 `/site` 里下发而不是注册时写进用户行：管理员换一张，
 * 所有没设头像的账号立刻跟着换。三级都空不了，所以调用方拿到的永远是一张图。
 */
export function avatarUrl(user: { email?:string;avatar?: string | null } | null): string {
  const siteDefault = siteDefaultAvatar();
  if (!user) return siteDefault || BUILTIN_AVATAR;
  // 自己的头像有两种形态：外链原样用；传进图库的那种存的是站内相对路径
  // （`/images/xxx.png`），同源部署直接用。
  const qq=user.email?.match(/^([1-9]\d{4,11})@qq\.com$/i);
  return absUrl(user.avatar).trim() || (qq&&"https://q1.qlogo.cn/g?b=qq&nk="+qq[1]+"&s=100") || siteDefault || BUILTIN_AVATAR;
}

export function renderTabbar(): HTMLElement {
  const tabbar = h("nav.tabbar", { "aria-label": "主导航" });
  if (isStandalone(currentPath())) return tabbar;
  const user = getState().user;
  if(!user)return tabbar;
  const items=currentPath().startsWith("/admin/")&&isAdmin()
    ? [sections(true)[0]![1][0]!,sections(true)[1]![1][0]!,workspace,account]
    : [workspace,albums,plaza,account];
  for (const item of items) {
    const isActive = currentEntry()===item;
    tabbar.append(
      h(
        "a.it",
        { href: "#"+item.path, class: isActive ? "on" : "", "aria-current": isActive ? "page" : null },
        navIcon(item.icon),
        h("span", { text: item.label }),
      ),
    );
  }
  return tabbar;
}

const STANDALONE_PATHS = ["/login", "/register", "/reset-password", "/suspended", "/install", "/password-required", "/complete-signup"];

function isStandalone(path: string): boolean {
  return STANDALONE_PATHS.includes(path);
}

function renderSidebar(): HTMLElement | null {
  const user = getState().user;
  if (!user) return null;
  const path = currentPath();
  if(isStandalone(path))return null;
  const sidebar=h("nav.sidebar.px-side",{"aria-label":"侧边导航"});
  const admin=path.startsWith("/admin/")&&isAdmin();
  if(isAdmin())sidebar.append(h("div.px-switch",null,
    h("a",{href:"#/workspace",text:"个人图库",class:admin?"":"active"}),
    h("a",{href:"#/admin/operations",text:"管理后台",class:admin?"active":""})));
  const groups=sections();
  for (const [title, items] of groups) {
    if (items.length === 0) continue;
    sidebar.append(h("div.grp", { text: title }));
    for (const item of items) sidebar.append(navLink(item));
  }
  // 退出登录不在这儿：它是账号级动作，归顶栏那个头像下拉
  return sidebar;
}

let signingOut = false;
export async function logoutNow(): Promise<void> {
  if (signingOut) return;
  signingOut = true;
  try {
    await request("/auth/logout", { method: "POST" });
    setUser(null);
    // 清除内存中的上传队列、弹窗和代管资料。
    location.replace("/#/login");
    location.reload();
  } catch {
    signingOut = false;
    toast("未能确认退出。请检查网络后重试，公用设备请勿直接离开。", { danger: true, duration: 6000 });
  }
}

/** 顶栏与头像下拉里的退出按钮走事件委托，避免每处各绑一次。 */
document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest('[data-act="logout"]')) void logoutNow();
});

/**
 * 主题切换也走事件委托：顶栏会随路由重建，逐次绑监听会重复。
 * 按钮的图标由 CSS 根据 html[data-theme] 切换，标签由 theme.ts 统一更新。
 */
document.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.closest('[data-act="theme"]')) {
    event.preventDefault();
    toggleTheme();
  }
});

/**
 * 指向站点根的站内链接（品牌图标、导航里的广场、底栏）也走客户端路由。
 *
 * 不拦的话浏览器会整页重新加载一遍——回广场是最常用的动作之一，不值得
 * 一次白屏。只认本站的 `/`；外链与带修饰键的点击（新标签页打开）一律放行。
 */
document.addEventListener("click", (event) => {
  if (event.defaultPrevented) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (event.button !== 0) return;
  const link = (event.target as HTMLElement | null)?.closest("a");
  if (link?.getAttribute("href") !== "/") return;
  event.preventDefault();
  navigate("/");
});

/**
 * 把顶栏的真实高度写进 `--nav-h`。
 *
 * 粘性元素（侧边栏、相册页的工具栏与相册栏）都按它对齐。写死一个数字不行：
 * 顶栏在窄屏 49px、宽屏 59px，里面放头像还是「登录」按钮、有没有搜索框
 * 都会让它变——量出来的才是对的。
 */
function syncNavHeight(navbar: HTMLElement): void {
  const height = Math.round(navbar.getBoundingClientRect().height);
  if (height > 0) {
    document.documentElement.style.setProperty("--nav-h", `${height}px`);
  }
}

/** 建外壳并返回页面内容挂载点。 */
export function mountShell(root: HTMLElement): HTMLElement {
  const navbar = renderNavbar();
  const tabbar = renderTabbar();
  const banner = h("div.banner-slot");
  const outlet = h("main.app-main");
  const sidebar = renderSidebar();

  // 提示条放在 outlet 之外：路由每次切换都会清空 outlet，
  // 放在里面的话「你正在以别人身份登录」这条提示会被一起清掉
  const shell = h("div.shell", null, sidebar, h("div.shell-body", null, banner, outlet,h("footer.px-index-footer",null,h("button.btn.gho.sm",{text:"页面索引",on:{click:showPageIndex}}),h("a",{href:"#/docs/api",text:"API 文档"}))));
  root.replaceChildren(navbar, shell, tabbar);

  refs = { shell, navbar, sidebar, tabbar, outlet, banner };
  refreshBanner();
  syncNavHeight(navbar);
  if (typeof ResizeObserver === "function") {
    navResizeObserver = new ResizeObserver(() => {
      if (refs) syncNavHeight(refs.navbar);
    });
    navResizeObserver.observe(navbar);
  }
  mountMusicPanel();
  void preloadMusic();
  window.addEventListener("resize", () => {
    if (refs) syncNavHeight(refs.navbar);
  });
  document.addEventListener("keydown",e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"&&getState().user&&!isStandalone(currentPath())){
      e.preventDefault();openDirectory();
    }
  });
  subscribe(() => refreshNav());
  startShareAlerts();
  return outlet;
}

/** 填提示条槽位。没有要提示的东西时槽位留空（CSS 里 `:empty` 不占位置）。 */
function refreshBanner(): void {
  if (!refs) return;
  const site = getState().site;
  const nodes: Node[] = [];
  if (site?.maintenance?.enabled) {
    nodes.push(maintenanceBanner(site.maintenance.message || "站点正在维护，暂时只能浏览公开图片。"));
  }
  const info = impersonator();
  if (info) nodes.push(impersonationBanner(info, () => void stopImpersonation()));
  const section=getState().user?tabs():null;
  if(section)nodes.push(section);
  mount(refs.banner, ...nodes);
}

function maintenanceBanner(message: string): HTMLElement {
  return h(
    "div",
    {
      style: {
        background: "var(--warning-soft, rgba(226, 177, 91, .16))",
        border: "1px solid color-mix(in srgb, var(--warning) 38%, transparent)",
        borderRadius: "10px",
        padding: "10px 14px",
        marginBottom: "14px",
        display: "flex",
        gap: "10px",
        alignItems: "center",
        flexWrap: "wrap",
      },
    },
    h(
      "div",
      { style: { flex: "1", minWidth: "200px", fontSize: "13px", color: "var(--warning)" } },
      h("b", { text: "维护模式 · 只读" }),
      h("div", { style: { fontSize: "12px", marginTop: "2px" }, text: message }),
    ),
    isAdmin()
      ? h("a.btn.sm", { href: "#/admin/settings", text: "去关闭维护" })
      : h("span.tip", { style: { margin: "0" }, text: "维护模式期间只能浏览，不能上传、删除或修改" }),
  );
}

export function outlet(): HTMLElement {
  if (!refs) throw new Error("外壳还没挂载");
  return refs.outlet;
}

/**
 * 重建导航，不动页面内容。每次路由变化都会走这里。
 *
 * 侧边栏该不该出现取决于「登录没登录 + 在哪个页面」，所以不能只建一次：
 * 进广场时摘掉、进相册时装回来，SHELL 就是那一个 flex 行，
 * 没有侧边栏时整行给内容，不会空出一列。
 */
export function refreshNav(): void {
  if (!refs) return;
  const navbar = renderNavbar();
  refs.navbar.replaceWith(navbar);
  refs.navbar = navbar;
  // 换页时顶栏内容会变（搜索框、按钮），高度跟着量一次
  syncNavHeight(navbar);
  if (navResizeObserver) {
    navResizeObserver.disconnect();
    navResizeObserver.observe(navbar);
  }

  const tabbar = renderTabbar();
  refs.tabbar.replaceWith(tabbar);
  refs.tabbar = tabbar;

  const scroll=refs.sidebar?.scrollTop??0;
  refs.sidebar?.remove();
  refs.sidebar = renderSidebar();
  if(refs.sidebar){refs.shell.prepend(refs.sidebar);refs.sidebar.scrollTop=scroll;}

  refreshBanner();
}

/** 判断当前是否在某个路径下（页面内部高亮用）。 */
export function under(prefix: string): boolean {
  return currentPath().startsWith(prefix);
}

/**
 * 管理员「用户视图」提示条。
 *
 * 进入用户视图后管理员自己的相册完全隐藏，界面上只有目标用户的空间——
 * 这条提示是唯一说明当前上下文的东西，所以固定在内容顶部。
 */
export function userViewBanner(
  uid: string,
  email: string,
  onSwitch: () => void,
  onExit: () => void,
): HTMLElement {
  return h(
    "div",
    {
      style: {
        background: "var(--purple-soft)",
        border: "1px solid var(--border)",
        borderRadius: "10px",
        padding: "10px 14px",
        marginBottom: "14px",
        display: "flex",
        gap: "10px",
        alignItems: "center",
        flexWrap: "wrap",
      },
    },
    h(
      "div",
      { style: { flex: "1", minWidth: "200px", fontSize: "13px", color: "var(--purple)" } },
      h("b", { text: `正在查看用户 ${email.includes("@")?accountLabel({email}):uid} 的空间` }),
      h("div", { style: { fontSize: "12px", marginTop: "2px" }, text: "管理员自身相册已隐藏 · 本次访问已记录审计日志" }),
    ),
    h("button.btn.sm", { type: "button", text: "切换用户", on: { click: onSwitch } }),
    h("button.btn.sm", { type: "button", text: "退出用户视图", on: { click: onExit } }),
  );
}

/**
 * 免登录切换用户的提示条。
 *
 * 与「用户视图」那条不同：这一条说明的是**当前登录身份就是别人**，
 * 所以一切都按对方账号走（相册、上传、配额），只是随时能一键切回管理员。
 * 这条提示是页面上唯一说明「你现在是谁」的东西，固定在内容顶部。
 */
export function impersonationBanner(
  info: { uid: string; email: string },
  onStop: () => void,
): HTMLElement {
  return h(
    "div",
    {
      style: {
        background: "var(--warning-soft)",
        border: "1px solid var(--border)",
        borderRadius: "10px",
        padding: "10px 14px",
        marginBottom: "14px",
        display: "flex",
        gap: "10px",
        alignItems: "center",
        flexWrap: "wrap",
      },
    },
    h(
      "div",
      { style: { flex: "1", minWidth: "200px", fontSize: "13px", color: "var(--warning)" } },
      h("b", { text: `你正在以 ${accountLabel(info)} 的身份登录` }),
      h("div", {
        style: { fontSize: "12px", marginTop: "2px" },
        text: "这是管理员免登录切换：当前操作都算在对方名下。刷新页面后仍可切回。",
      }),
    ),
    h("button.btn.sm", { type: "button", text: "切回管理员", on: { click: onStop } }),
  );
}

/** 切回管理员：服务端把会话换回去，前端刷新一次拿到管理员的身份。 */
export async function stopImpersonation(): Promise<void> {
  try {
    await request("/admin/impersonate/stop", { method: "POST" });
    toast("已切回管理员");
    // 身份换了，缓存里的用户信息一律作废：整页重载最省心也最不容易出错
    window.location.reload();
  } catch (err) {
    toastError(err);
  }
}

/** 页面自己决定要不要在顶部挂提示条。 */
export function topBanner(): HTMLElement | null {
  const info = impersonator();
  if (!info) return null;
  return impersonationBanner(info, () => void stopImpersonation());
}

function showPageIndex() {
  type Link = { label: string; path: string; icon: string; keywords?: string };
  const { user, site } = getState();
  const groups: { scope: string; title: string; items: Link[] }[] = [];
  function addSections(manage: boolean) {
    const scope = manage ? "管理后台" : "个人图库";
    for (const [title, rows] of sections(manage)) {
      const items: Link[] = [];
      for (const row of rows) {
        if (["/plaza", "/docs/api"].includes(row.path)) continue;
        const same = row.tabs.find(tab => tab.path === row.path);
        items.push({ ...row, keywords: [row.keywords, same?.label, same?.keywords].join(" ") });
        for (const tab of row.tabs) {
          if (tab.path !== row.path) items.push({ ...tab, icon: tab.icon || row.icon });
        }
      }
      if (!manage && rows.includes(workspace)) {
        if (canUpload()) items.push({ label: "上传图片", path: "/upload", icon: "↑", keywords: "上传队列 粘贴" });
        items.push({ label: "图片工具", path: "/tools", icon: "⚙", keywords: "压缩 裁剪" });
      }
      groups.push({ scope, title, items });
    }
  }
  if (user && !user.must_change_password) {
    if (isAdmin() && currentPath().startsWith("/admin/")) addSections(true);
    addSections(false);
    if (isAdmin() && !currentPath().startsWith("/admin/")) addSections(true);
  }
  const publicLinks: Link[] = [plaza, { path: "/docs/api", label: "API 文档", icon: "≡", keywords: "接入文档" }];
  if (!user) {
    publicLinks.push({ path: "/login", label: "登录", icon: "◇" });
    if (site?.registration_open) publicLinks.push({ path: "/register", label: "注册", icon: "♙" });
    publicLinks.push({ path: "/reset-password", label: "找回密码", icon: "♢" });
  }
  groups.push({ scope: "公开页面", title: "公开页面", items: publicLinks });

  const search = h("input.ipt", { type: "search", "aria-label": "搜索页面", placeholder: "搜索页面或功能，如分享、上传", autocomplete: "off" });
  const summary = h("span.map-count", { role: "status" });
  const filters = h("div.map-filters", { role: "group", "aria-label": "按区域筛选" });
  const grid = h("div.map-grid");
  const content = h("div.site-map", null, h("div.map-header", null, search, filters, summary), grid);
  const dialog = indexModal({ title: "页面索引", wide: true, body: content });
  let selected = "全部";
  const scopes = Array.from(new Set(groups.map(g => g.scope)));
  if (scopes.length > 1) {
    for (const name of ["全部", ...scopes]) {
      const button = h("button", { type: "button", text: name });
      button.onclick = () => { selected = name; render(); };
      filters.append(button);
    }
  }
  function render() {
    const terms = search.value.trim().toLowerCase().split(/\s+/);
    for (const button of filters.querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(selected === button.textContent));
    }
    grid.replaceChildren();
    let total = 0;
    const here = location.hash.slice(1) || "/plaza";
    for (const { scope, title, items } of groups) {
      if (selected !== "全部" && selected !== scope) continue;
      const links = h("div.map-links");
      for (const item of items) {
        const keys = [scope, title, item.label, item.keywords].join(" ").toLowerCase();
        if (!terms.every(term => keys.includes(term))) continue;
        const active = item.path === here;
        links.append(h("a", { href: "#" + item.path, "aria-current": active ? "page" : null,
          title: active ? "当前页面" : title + " · " + item.label, on: { click: () => dialog.close() } },
          navIcon(item.icon), h("span", { text: item.label })));
        total++;
      }
      if (links.childElementCount) grid.append(h("section", null, h("h3", null, title,
        title !== scope ? h("small", { text: scope }) : null), links));
    }
    summary.textContent = total + " 个页面";
    if (!total) {
      const reset = h("button.btn.sm", { type: "button", text: "清除筛选" });
      reset.onclick = () => { selected = "全部"; search.value = ""; render(); search.focus(); };
      grid.append(h("div.map-empty", null, "没有匹配的页面，请尝试其他关键词。", reset));
    }
    dialog.body.scrollTop = 0;
  }
  search.oninput = render;
  search.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      grid.querySelector("a")?.click();
    }
  };
  render();
}
