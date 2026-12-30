import {accountLabel as displayOwner} from "../core/state";
/**
 * 上传页。
 *
 * 页面只做三件事：拉相册列表（目标相册下拉要用）、挂上传面板、显示管理员用户视图的横幅。
 * 上传本身的全部逻辑在 upload/panel.ts + upload/queue.ts 里，广场页用的是同一套，
 * 这里不重复实现任何流程，避免两个页面的行为慢慢跑偏。
 */

import { requestPage } from "../core/api";
import { h, mount } from "../core/dom";
import { navigate, type PageContext } from "../core/router";
import { getState, isAdmin, loadMe, setViewingUid } from "../core/state";
import type { AdminUserRow } from "../core/types";
import { userViewBanner } from "../ui/shell";
import { emptyState, qtip, skeletonGrid, viewHead } from "../ui/widgets";
import { createUploadPanel, loadAlbumOptions, type UploadPanelHandle } from "../upload/panel";

/** 目标相册下拉的候选形状，与面板的 options.albums 对齐。 */
interface AlbumOption {
  id: number;
  name: string;
  slug: string;
}

export async function render(ctx: PageContext): Promise<void> {
  const root = h("div.pad");
  ctx.outlet.append(root);

  const parsedAlbumId = Number(ctx.query.get("album_id") ?? "");
  const initialAlbumId = Number.isFinite(parsedAlbumId) && parsedAlbumId > 0 ? parsedAlbumId : null;

  const headHost = h("div");
  const bodyHost = h("div");
  root.append(headHost, bodyHost);

  const user = getState().user;

  mount(
    headHost,
    viewHead(
      "Upload / Transfer",
      "上传图片",
      "先确认相册和可见性，再开始上传。完成后可批量复制链接。",
    ),
  );

  const viewingUid = (() => {
    const requestedUid = (ctx.query.get("uid") ?? "").trim();
    if (requestedUid && isAdmin()) setViewingUid(requestedUid);
    return getState().viewingUid;
  })();
  if (viewingUid) {
    // 用户视图下上传也归到目标用户：后端按 ?uid= 校验管理员身份，
    // 配额、限流与目标相册归属都算对方的。
    headHost.append(
      buildViewBanner(viewingUid, async () => {
        setViewingUid(null);
        navigate("/albums");
      }, () => {
        setViewingUid(null);
        navigate("/admin/users");
      }),
    );
  }

  mount(bodyHost, h("div", { style: { marginTop: "12px" } }, skeletonGrid(4)));
  let panel: UploadPanelHandle | null = null;

  async function loadAlbums(): Promise<AlbumOption[]> {
    // 用户视图下取目标用户的相册，下拉里才能选到他的目标相册
    const albums = await loadAlbumOptions(viewingUid);
    if (panel) panel.refreshAlbums(albums, initialAlbumId);
    return albums;
  }

  try {
    const albums = await loadAlbums();
    if (ctx.signal.aborted) return;
    if (!user) {
      // 路由本来就把未登录的人拦在门外（/upload 标了 auth）；这里再兜一句，
      // 免得会话中途失效时页面只剩一片空白。游客上传不走这个页面——它归广场
      mount(
        bodyHost,
        h(
          "div",
          { style: { marginTop: "12px" } },
          emptyState(
            "🔒",
            "登录后才能上传图片。",
            h("button.btn.pri", { type: "button", text: "去登录", on: { click: () => navigate("/login") } }),
          ),
        ),
      );
      return;
    }

    if (!viewingUid && user.group?.allow_upload === false) {
      mount(bodyHost, emptyState("🔒", "所在用户组暂未开放上传，已有图片仍可管理。",
        h("button.btn.pri",{text:"返回图库",on:{click:()=>navigate("/albums")}})));
      return;
    }
    panel = createUploadPanel({
      albums,
      albumId: initialAlbumId,
      ownerUid: viewingUid,
      onFinished: stats => {
        if (!viewingUid && stats.success + stats.skipped) void loadMe().catch(() => {});
      },
    });

    ctx.signal.addEventListener("abort", panel.destroy, { once: true });
    mount(
      bodyHost,
      h(
        "div",
        { style: { marginTop: "12px" } },
        panel.root,
        qtip(
          "info",
          null,
          "切换站内页面不影响上传。刷新或关闭页面会中断上传并清空列表，已上传的图片仍保留在目标相册。",
        ),
      ),
    );
  } catch (err) {
    mount(
      bodyHost,
      h(
        "div",
        { style: { marginTop: "12px" } },
        qtip("err", "相册列表加载失败", err instanceof Error ? err.message : "请稍后重试"),
        h(
          "div",
          { style: { marginTop: "12px" } },
          h("button.btn", { type: "button", text: "刷新重试", on: { click: () => void renderAgain() } }),
        ),
      ),
    );
  }

  /** 重试：直接重跑一次页面渲染，逻辑只有一份。 */
  async function renderAgain(): Promise<void> {
    ctx.outlet.replaceChildren();
    await render(ctx);
  }
}

/**
 * 用户视图横幅。这里只拿得到 uid，邮箱要么问后端要，要么就先显示 uid——
 * 横幅是给管理员确认「我现在在别人的空间里」，信息完整度可以次于即时可见性，
 * 所以先渲染再补邮箱，不让一次额外请求拖住整页。
 */
function buildViewBanner(
  uid: string,
  onExit: () => void,
  onSwitchFallback: () => void,
): HTMLElement {
  const banner = userViewBanner(uid, `u_${uid}`, onSwitchFallback, onExit);
  const label = banner.querySelector("b");
  if (!label) return banner;

  void requestPage<AdminUserRow>("/admin/users", { query: { query: uid, per_page: 20 } })
    .then((page) => {
      const row = page.items.find((entry) => entry.uid === uid);
      if (row?.email) label.textContent = `正在查看用户 ${displayOwner(row)}的空间`;
    })
    .catch(() => {
      /* 拿不到邮箱就保留 uid 文案，不影响使用 */
    });
  return banner;
}
