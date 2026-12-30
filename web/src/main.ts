import "./styles/workspace.css";
/**
 * 应用入口。
 *
 * 启动顺序：站点信息 → 会话 → 外壳 → 路由。
 * 未安装的实例把任何路由都导向安装向导；已登录但未同意条款的用户
 * 会被强制弹一次通告，两条都在这里统一处理，页面不用各自判断。
 */

import "./styles/tokens.css";
import "./styles/components.css";
import "./styles/theme.css";
import "./styles/firefly.css";
import "./styles/layout.css";
import "./styles/profile-sharing.css";
import "./styles/share-manager.css";
import "./styles/controls.css";
import "./styles/refinements.css";
import "./styles/library.css";
import "./styles/plaza.css";

import {
  currentPath,
  navigate,
  route,
  setNavigateHook,
  setOutlet,
  startRouter,
} from "./core/router";
import { initTheme } from "./core/theme";
import { backgroundReady } from "./core/background";
import { bootstrap, getState, setViewingUid, setUser, subscribe, loadSite } from "./core/state";
import { logoutNow, mountShell, refreshNav } from "./ui/shell";
import { closeAllModals, openModal } from "./core/modal";
import { h } from "./core/dom";
import { onSessionExpired, request } from "./core/api";
import { toast, toastError } from "./core/toast";

import type { PageHandler } from "./core/router";
import type { TermsPayload } from "./core/types";

function lazy(load: () => Promise<PageHandler>): PageHandler {
  return async ctx => {
    const handler = await load();
    if (!ctx.signal.aborted) await handler(ctx);
  };
}

const hooks = lazy(() => import("./pages/admin-hooks").then(m => m.hooks));
const teamsPage = lazy(() => import("./pages/teams").then(m => m.teamsPage));
const teamAdmin = lazy(() => import("./pages/teams").then(m => m.teamAdmin));
const reports = lazy(() => import("./pages/reports").then(m => m.reports));
const operations = lazy(() => import("./pages/operations").then(m => m.operations));
const workspace = lazy(() => import("./pages/workspace").then(m => m.workspace));
const shared = lazy(() => import("./pages/sharing").then(m => m.shared));
const shares = lazy(() => import("./pages/sharing").then(m => m.shares));
const toolsPage = lazy(() => import("./pages/tools").then(m => m.toolsPage));
const plazaPage = lazy(() => import("./pages/plaza").then(m => m.render));
const loginPage = lazy(() => import("./pages/login").then(m => m.render));
const registerPage = lazy(() => import("./pages/register").then(m => m.render));
const completeSignupPage = lazy(() => import("./pages/complete-signup").then(m => m.render));
const resetPage = lazy(() => import("./pages/reset-password").then(m => m.render));
const suspendedPage = lazy(() => import("./pages/suspended").then(m => m.render));
const albumsPage = lazy(() => import("./pages/albums").then(m => m.render));
const albumsManagePage = lazy(() => import("./pages/albums-manage").then(m => m.render));
const uploadPage = lazy(() => import("./pages/upload").then(m => m.render));
const docsPage = lazy(() => import("./pages/docs").then(m => m.render));
const accountInfoPage = lazy(() => import("./pages/account-info").then(m => m.render));
const accountSecurityPage = lazy(() => import("./pages/account-security").then(m => m.render));
const accountApiPage = lazy(() => import("./pages/account-api").then(m => m.render));
const accountTermsPage = lazy(() => import("./pages/account-terms").then(m => m.render));
const recyclePage = lazy(() => import("./pages/recycle").then(m => m.render));
const adminUsersPage = lazy(() => import("./pages/admin-users").then(m => m.render));
const adminUserDetailPage = lazy(() => import("./pages/admin-user-detail").then(m => m.render));
const adminStoragePage = lazy(() => import("./pages/admin-storage").then(m => m.render));
const adminStoragePolicyPage = lazy(() => import("./pages/admin-storage-policy").then(m => m.render));
const adminQuotaPage = lazy(() => import("./pages/admin-quota").then(m => m.render));
const adminIpPage = lazy(() => import("./pages/admin-ip").then(m => m.render));
const adminLogsPage = lazy(() => import("./pages/admin-logs").then(m => m.render));
const adminSessionsPage = lazy(() => import("./pages/admin-sessions").then(m => m.render));
const adminSettingsPage = lazy(() => import("./pages/admin-settings").then(m => m.render));
const passwordRequiredPage = lazy(() => import("./pages/password-required").then(m => m.render));
const adminTermsPage = lazy(() => import("./pages/admin-terms").then(m => m.render));
const installPage = lazy(() => import("./pages/install").then(m => m.installPage));

function registerRoutes(): void {
  route("/", ctx => {
    const state=getState();
    if (state.site?.site_mode==="personal" && !ctx.query.toString()) {
      navigate(state.user?"/workspace":"/login",{replace:true});
      return;
    }
    return plazaPage(ctx);
  });
  route("/workspace",workspace,{auth:true});
  route("/tools",toolsPage,{auth:true});
  route("/favorites",workspace,{auth:true});
  route("/admin/teams",teamAdmin,{auth:true,admin:true});
  route("/teams",teamsPage,{auth:true});
  route("/shares",shares,{auth:true});
  route("/s/:secret",shared);
  route("/plaza", plazaPage);
  route("/login", loginPage);
  route("/register", registerPage);
  route("/reset-password", resetPage);
  route("/suspended", suspendedPage);
  // 第三方登录回来时缺邮箱：补一个再建号（凭据背在 ?ticket= 上）
  route("/complete-signup", completeSignupPage);
  route("/install", installPage);

  route("/albums", albumsPage, { auth: true });
  // 管理页要排在动态段之前，否则 /albums/manage 会被 :albumId 吃掉
  route("/albums/manage", albumsManagePage, { auth: true });
  route("/albums/:albumId", albumsPage, { auth: true });
  route("/upload", uploadPage, { auth: true });
  route("/docs/api", docsPage);

  route("/account", accountInfoPage, { auth: true });
  route("/account/security", accountSecurityPage, { auth: true });
  route("/account/api", accountApiPage, { auth: true });
  route("/account/terms", accountTermsPage, { auth: true });
  route("/recycle", recyclePage, { auth: true });
  // 管理员直接设过密码的账号会被送到这里，改完才放行其它页面
  route("/password-required", passwordRequiredPage, { auth: true });

  route("/reports",reports,{auth:true});
  route("/admin/reports",reports,{auth:true,admin:true});
  route("/admin/hooks",hooks,{auth:true,admin:true});
  route("/admin/operations",operations,{auth:true,admin:true});
  route("/admin/users", adminUsersPage, { auth: true, admin: true });
  route("/admin/users/:id", adminUserDetailPage, { auth: true, admin: true });
  route("/admin/storage", adminStoragePage, { auth: true, admin: true });
  route("/admin/storage-policy", adminStoragePolicyPage, { auth: true, admin: true });
  route("/admin/quota", adminQuotaPage, { auth: true, admin: true });
  route("/admin/ratelimit", adminStoragePolicyPage, {auth:true,admin:true});
  route("/admin/groups",adminUsersPage,{auth:true,admin:true});
  route("/admin/images",adminUsersPage,{auth:true,admin:true});
  route("/admin/mail",adminSettingsPage,{auth:true,admin:true});
  route("/admin/jobs",operations,{auth:true,admin:true});
  route("/admin/ip", adminIpPage, { auth: true, admin: true });
  route("/admin/logs", adminLogsPage, { auth: true, admin: true });
  route("/admin/sessions", adminSessionsPage, { auth: true, admin: true });
  route("/admin/avatars", adminSettingsPage, { auth: true, admin: true });
  route("/admin/settings", adminSettingsPage, { auth: true, admin: true });
  route("/admin/terms", adminTermsPage, { auth: true, admin: true });

  setNavigateHook(() => {
    // Do not carry an administrator's delegated gallery into personal navigation.
    if(getState().viewingUid&&!/^\/(albums|upload|recycle)(\/|$)/.test(currentPath()))setViewingUid(null);
    refreshNav();
    window.scrollTo({ top: 0 });
  });
}

let termsDialog: ReturnType<typeof openModal> | null = null;
function promptTermsIfNeeded(): void {
  const { user, site } = getState();
  if (!user || user.must_change_password || !site?.terms.required || termsDialog) return;
  const body = h("div", { style: { lineHeight: "1.9", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } });
  const checkbox = h("input", { type: "checkbox", disabled: true });
  const label = h("span", { text: "请先阅读条款" });
  const confirm = h("button.btn.pri", { text: "同意并继续", disabled: true });
  const logout = h("button.btn", { text: "退出登录", on: { click: logoutNow } });
  const dialog = termsDialog = openModal({
    title: "请阅读服务条款", dismissable: false, reading: true, body,
    footer: [h("label.flexline", {style:{marginRight:"auto"}}, checkbox, label), logout, confirm],
    onClose: () => { termsDialog = null; },
  });
  let version: number | null = null;
  async function read() {
    body.textContent = "正在获取当前版本…";
    version = null;
    checkbox.checked = false;
    checkbox.disabled = confirm.disabled = true;
    label.textContent = "请先阅读条款";
    try {
      const { current, required } = await request<TermsPayload>("/terms");
      if (!required) { dialog.close(); return; }
      if (!current?.body.trim()) throw new Error();
      body.textContent = current.body;
      dialog.body.scrollTop = 0;
      version = current.id;
      label.textContent = "我已阅读并同意《" + current.title + "》 " + current.version;
      checkbox.disabled = false;
    } catch {
      body.replaceChildren("暂时无法加载条款。请检查网络后再试。 ", h("button.btn", {text:"重新加载", on:{click:read}}));
    }
  }
  checkbox.onchange = () => { confirm.disabled = !checkbox.checked || version === null; };
  confirm.onclick = async () => {
    if (version === null || !checkbox.checked || confirm.disabled) return;
    confirm.disabled = checkbox.disabled = logout.disabled = true;
    confirm.textContent = "正在提交…";
    try {
      await request("/terms/consent", { json: { version_id: version } });
      dialog.close();
    } catch (err) {
      toastError(err);
      await read();
    } finally {
      confirm.textContent = "同意并继续";
      logout.disabled = false;
    }
  };
  void read();
}

async function waitForBackground(timeoutMs = 180): Promise<void> {
  // 壁纸解码与页面加载并行，弱网不阻塞登录和图库。
  let timer = 0;
  try {
    await Promise.race([
      backgroundReady(),
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    window.clearTimeout(timer);
  }
}

async function main(): Promise<void> {
  const root = document.getElementById("app");
  if (!root) return;

  // 主题与环境光先于任何页面渲染：首绘前 index.html 已经定好 data-theme，
  // 这里补上系统偏好监听、按钮同步和背景萤火。
  initTheme();

  // 会话超时的收尾动作。放在这里而不是 api.ts：那里是被路由与状态依赖的
  // 底层模块，反向 import 会绕成环
  onSessionExpired(() => {
    // 没登录过的访客也会拿到 401（`/me` 就是这么答的），那不是「会话过期」：
    // 把人从广场赶去登录页，还弹一句「登录已过期」，纯属吓唬人
    if (!getState().user) return;
    const here = location.hash.replace(/^#/, "") || "/";
    setUser(null);
    closeAllModals();
    if (here.startsWith("/login")) return;
    toast("登录已过期，请重新登录");
    navigate(`/login?next=${encodeURIComponent(here)}`);
  });

  await bootstrap();
  await waitForBackground();
  const outlet = mountShell(root);
  setOutlet(outlet);
  registerRoutes();

  // 未安装：把用户留在安装向导里，其它路由都跳回去
  const state = getState();
  if (state.site && !state.site.installed && !location.hash.startsWith("#/install")) {
    history.replaceState(null, "", "#/install");
  }

  let lastUid = state.user?.must_change_password ? null : state.user?.uid;
  subscribe(() => {
    const user = getState().user;
    const uid = user?.must_change_password ? null : user?.uid;
    if (uid !== lastUid) {
      lastUid = uid;
      termsDialog?.close();
      if (uid) void loadSite().then(() => {
        if (getState().user?.uid === uid) promptTermsIfNeeded();
      });
    }
    // 用户登出后把管理页踢回首页，避免停留在无权页面
    if (!getState().user && window.location.hash.startsWith("#/admin")) navigate("/", { replace: true });
    // 「必须改密码」的转跳在路由守卫里（core/router.ts）：那里管得住
    // 登录成功后的那一次跳转，订阅回调管不住
  });

  promptTermsIfNeeded();
  startRouter();
}

main().catch((err) => {
  console.error(err);
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML =
      '<div class="pad"><div class="note d">界面启动失败，请刷新重试。如果反复出现，请查看服务端日志。</div></div>';
  }
});
