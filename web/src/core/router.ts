/**
 * 哈希路由。
 *
 * 用 hash 而不是 history API：单二进制部署时服务端只需把未知路径回落到 index.html
 * 即可，不需要为每条前端路由配 rewrite，也就少一处出错的地方。
 *
 * 路由表在这里集中声明，权限守卫（需登录 / 需管理员）也在这里判——
 * 页面自己不写权限判断，避免漏一处就露出管理入口。
 */

import { getState, isAdmin, isLoggedIn } from "./state";

export interface PageContext {
  signal: AbortSignal;
  /** 路径参数，如 `/admin/users/:id` 的 `{ id: "4120" }` */
  params: Record<string, string>;
  /** `#/albums?album_id=7` 里的查询参数 */
  query: URLSearchParams;
  /** 页面内容挂载点 */
  outlet: HTMLElement;
  /** 完整路径（不含查询部分） */
  path: string;
}

export type PageHandler = (ctx: PageContext) => Promise<void> | void;

interface Route {
  pattern: string;
  segments: string[];
  handler: PageHandler;
  auth: boolean;
  admin: boolean;
}

const routes: Route[] = [];
let outlet: HTMLElement | null = null;
let onNavigate: (() => void) | null = null;

export function route(
  pattern: string,
  handler: PageHandler,
  options: { auth?: boolean; admin?: boolean } = {},
): void {
  routes.push({
    pattern,
    segments: pattern.split("/").filter(Boolean),
    handler,
    auth: options.auth ?? false,
    admin: options.admin ?? false,
  });
}

export function setOutlet(element: HTMLElement): void {
  outlet = element;
}

/** 每次导航后的回调（用高亮导航项、滚到顶部）。 */
export function setNavigateHook(hook: () => void): void {
  onNavigate = hook;
}

export function currentHash(): string {
  return location.hash.replace(/^#/, "") || "/";
}

export function currentPath(): string {
  return currentHash().split("?")[0] || "/";
}

export function navigate(to: string, options: { replace?: boolean } = {}): void {
  // 首页的规范地址是站点根：`/`，不带 `#/`。带查询串时不剥（广场的搜索条件
  // 就写在 hash 里，剥掉 hash 等于把条件一起丢了）
  if (to === "/") {
    homeUrl();
    void dispatch();
    return;
  }
  const target = to.startsWith("#") ? to : `#${to}`;
  if (options.replace) {
    history.replaceState(null, "", target);
    void dispatch();
    return;
  }
  location.hash = target;
}

/** 把地址栏收敛成首页的规范形态：`http://host/`。 */
function homeUrl(): void {
  if (location.pathname !== "/" || location.search || location.hash) {
    history.replaceState(null, "", "/");
  }
}

/** 就地替换查询参数，不刷新页面。 */
export function updateQuery(patch: Record<string, string | null>): void {
  const hash = currentHash();
  const path = hash.split("?")[0];
  const params = new URLSearchParams(hash.includes("?") ? hash.split("?")[1] : "");
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === "") params.delete(key);
    else params.set(key, value);
  }
  const encoded = params.toString();
  navigate(encoded ? `${path}?${encoded}` : path, { replace: true });
}

function match(segments: string[]): { route: Route; params: Record<string, string> } | null {
  for (const candidate of routes) {
    if (candidate.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let index = 0; index < segments.length; index += 1) {
      const pattern = candidate.segments[index];
      const actual = segments[index];
      if (pattern.startsWith(":")) {
        try {
          params[pattern.slice(1)] = decodeURIComponent(actual);
        } catch {
          // Truncated percent-encoded paths from copied links should not break navigation.
          ok = false;
          break;
        }
      } else if (pattern !== actual) {
        ok = false;
        break;
      }
    }
    if (ok) return { route: candidate, params };
  }
  return null;
}

let navigation: AbortController | undefined;

async function dispatch(): Promise<void> {
  if (!outlet) return;
  const hash = currentHash();
  const [path, queryString] = hash.split("?");
  const query = new URLSearchParams(queryString ?? "");
  const segments = (path ?? "/").split("/").filter(Boolean);

  // 认不出来的地址（`/images131231` 这类不带 # 的路径、打错的 hash 段）
  // 一律当首页：地址栏收敛成站点根，页面上就是广场。不做 404 页——
  // 用户多半是从别处跟过来或手抄错了一段，把他扔在错误页上没有任何帮助
  const requested = match(segments);
  const matched = requested ?? match([]);
  const unknown = !requested;
  if (unknown || (segments.length === 0 && !queryString)) {
    homeUrl();
  }
  navigation?.abort();
  navigation = new AbortController();
  const { signal } = navigation;
  outlet.replaceChildren();
  onNavigate?.();

  if (!matched) {
    outlet.textContent = "页面不存在";
    return;
  }

  const { route, params } = matched;

  // 权限守卫：先看未登录，再看管理员。跳转时把来路带上，登录后能回原页。
  if (route.auth && !isLoggedIn()) {
    navigate(`/login?next=${encodeURIComponent(hash)}`, { replace: true });
    return;
  }
  if (route.admin && !isAdmin()) {
    outlet.append(renderForbidden());
    return;
  }
  // 管理员直接设过密码的账号：改掉之前哪儿也去不了，服务端同样只放行
  // /me 与改密码。放在这里而不是各页面自己判——登录成功后那一次跳转
  // 也走 dispatch，所以「登录完先落地再被 403 弹回来」这种事不会发生。
  // 不限于需要登录的路由：带标记的人落在广场也是不能用的状态
  if (path !== "/password-required" && getState().user?.must_change_password) {
    navigate("/password-required", { replace: true });
    return;
  }
  // 会话与站点信息没到位时不渲染页面，避免闪一下空架子
  if (!getState().ready && route.auth) {
    outlet.append(renderLoading());
    return;
  }

  // 每次导航独立挂载。即使上一页的异步调用晚返回，也只能改动已移除的节点。
  const page = document.createElement("div");
  page.className = "route-page";
  outlet.append(page);
  let loading: HTMLElement | undefined;
  const timer = window.setTimeout(() => {
    if (!signal.aborted && !page.hasChildNodes()) {
      loading = renderLoading();
      loading.setAttribute("role", "status");
      loading.setAttribute("aria-label", "正在打开页面");
      page.before(loading);
    }
  }, 180);
  try {
    await route.handler({ params, query, outlet: page, path: path ?? "/", signal });
  } catch {
    if (signal.aborted) return;
    const error = document.createElement("div");
    error.className = "note d";
    error.setAttribute("role", "alert");
    error.textContent = "页面暂时无法打开。请检查网络，或刷新以获取最新版本。 ";
    const retry = document.createElement("button");
    retry.className = "btn";
    retry.textContent = "刷新页面";
    retry.onclick = () => location.reload();
    error.append(retry);
    page.replaceChildren(error);
  } finally {
    clearTimeout(timer);
    loading?.remove();
  }
}

function renderForbidden(): HTMLElement {
  const box = document.createElement("div");
  box.className = "empty";
  box.innerHTML =
    '<div class="big">🔒</div><div>这个页面需要管理员权限。</div>' +
    '<div class="tip" style="margin-top:8px"><a href="#/workspace">返回我的图片</a></div>';
  return box;
}

function renderLoading(): HTMLElement {
  const box = document.createElement("div");
  box.className = "pad";
  box.innerHTML =
    '<div class="grid skelgrid" style="margin-top:8px">' +
    Array.from({ length: 8 }, () => '<div class="skel" style="height:150px"></div>').join("") +
    "</div>";
  return box;
}

export function startRouter(): void {
  window.addEventListener("hashchange", () => void dispatch());
  void dispatch();
}

/** 让页面在数据变化后重新渲染自己。 */
export function refresh(): void {
  void dispatch();
}
