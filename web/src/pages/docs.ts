/**
 * API 文档。
 *
 * 内容与 `docs/api-contract.md` 保持一致。刻意做成静态页面而不是从 OpenAPI
 * 生成：文档里的说明文字（为什么这么做、什么时候不用这么做）比结构本身更值钱，
 * 而生成器只会给你结构。改接口时同步改这里与契约文档，两处一起审。
 *
 * 页面上所有示例都带「复制」按钮——用户来这一页的目的就是复制一段能跑的命令。
 */

import { copyText, h } from "../core/dom";
import { getState } from "../core/state";
import { toastWithCode } from "../core/toast";
import type { PageContext } from "../core/router";
import { pageHead } from "../ui/widgets";

export async function render(ctx: PageContext): Promise<void> {
  const site = getState().site;
  const base = site?.base_url ?? location.origin;
  const root = base.replace(/\/$/, "") + "/api/v2";
  const publicRows = [
    ["/images", "公开图片列表", "?page=1&limit=24，可选 tag"],
    ["/images/{id}", "公开图片详情", "不可见时返回 404"],
    ["/random", "随机公开图片", "可选 tag，返回 JSON"],
    ["/tags", "公开标签", "最多 100 个"],
  ];
  const privateRows = [
    ["GET", "/images", "分页、标签筛选", "read"],
    ["GET", "/images/{id}", "本人图片详情", "read"],
    ["POST", "/images", "单张私有上传，multipart 字段 file", "upload"],
    ["PATCH", "/images/{id}", "修改 name、tags、album_id", "images:write"],
    ["PATCH", "/images/batch", "批量移动 ids 到 album_id", "images:write"],
    ["PATCH", "/images/{id}/visibility", "设置 visibility 为 public 或 private", "publish"],
    ["DELETE", "/images/{id}", "移入回收站", "trash"],
    ["GET", "/images/recycling", "查看定时回收计划", "read"],
    ["PATCH", "/images/recycling", "ids 与 hours（1–8760 小时，0 取消）", "trash"],
    ["GET", "/albums", "本人相册，含 parent_id", "read"],
    ["PATCH", "/albums/{id}/parent", "移动到 parent_id，0 回到顶层", "albums:write"],
    ["POST", "/albums", "创建私有相册，传入 name 和可选 parent_id", "albums:write"],
    ["PATCH", "/albums/{id}", "重命名，传入 name", "albums:write"],
    ["DELETE", "/albums/{id}", "仅非默认空相册", "albums:write"],
    ["GET", "/trash", "回收站列表", "read"],
    ["POST", "/trash/restore", "通过 ids 恢复图片", "restore"],
  ];
  ctx.outlet.append(
    pageHead("API 接入", "公开接口只读。默认管理本人资源。管理员可额外授权管理指定用户的图库。"),
    h("div.card", null,
      h("h4", { text: "公开图床 · GET " + root + "/public" }),
      h("div.tip", { text: "无需登录。遵循广场公开开关和展示相册范围。每页 1–50 张。" }),
      table(["路径", "功能", "参数"], publicRows),
      codeBlock("随机图片", 'curl "' + root + '/public/random"')),
    h("div.card", null,
      h("h4", { text: "个人图库 · " + root + "/me" }),
      h("div.tip", { text: "在账号 → API Token 创建图库令牌。只接受 Authorization: Bearer 请求头。批量请求每次最多 100 个不同的图片 ID。" }),
      h("p.tip",{text:"管理员跨账号操作须同时具备 v2:admin 和对应操作权限，在请求头 X-Pixora-Owner 中填写目标 UID。不指定时只访问本人图库。"}),
      codeBlock("按标签查询", 'curl -G --data-urlencode "tag=风景" "' +root+'/public/images"'),
      table(["方法", "路径", "用途", "权限"], privateRows.map(([method, path, purpose, scope]) =>
        [method, h("span.mono", { text: path }), purpose, "v2:" + scope])),
      codeBlock("上传私有图片", 'curl -H "Authorization: Bearer $PIXORA_TOKEN" -F "file=@photo.png" "' + root + '/me/images"'),
      h("div.tip", { text: "401 需要有效令牌，403 权限不足，404 资源不可见，409 相册不可删除，429 请稍后重试。" })),
    h("section.card",null,
      h("h4",{text:"上传工具与扩展"}),
      h("p.tip",{text:"PicGo、PicList 和 ShareX 使用 v2:upload。向 /me/images 提交 multipart/form-data 的 file 字段，从 data.url 读取结果。私有图片不会自动公开。"}),
      h("a.btn.sm",{href:"#/account/api",text:"生成令牌和客户端模板"}),
      ),
  );
}

type Cell = Node | string;

function table(headers: string[], rows: Cell[][]): HTMLElement {
  const visibleHeaders = headers.filter((header) => header !== "");
  const thead =
    visibleHeaders.length > 0
      ? h("thead", null, h("tr", null, ...visibleHeaders.map((header) => h("th", { text: header }))))
      : null;
  const tbody = h(
    "tbody",
    null,
    ...rows.map((cells) =>
      h(
        "tr",
        null,
        ...cells.map((cell) => h("td", null, typeof cell === "string" ? document.createTextNode(cell) : cell)),
      ),
    ),
  );
  return h("div.table-wrap", null, h("table", null, thead, tbody));
}

function codeBlock(title: string | null, code: string): HTMLElement {
  const block = h("pre.code", { text: code });
  const copy = h("button.btn.sm.gho", {
    type: "button",
    text: "复制",
    style: { position: "absolute", top: "6px", right: "6px" },
    on: {
      click: async () => {
        const ok = await copyText(code);
        if (ok) toastWithCode("✓ 已复制", code.split("\n")[0].slice(0, 48));
      },
    },
  });
  return h(
    "div",
    { style: { flex: "1", minWidth: "260px" } },
    title ? h("div.tip", { style: { margin: "0 0 6px" }, text: title }) : null,
    h("div", { style: { position: "relative" } }, block, copy),
  );
}
