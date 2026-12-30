import {isAdmin as adminAccount} from "../core/state";
import {uploadTemplates} from "../core/integrations";
import {saveFile} from "../core/links";
/**
 * API Token
 *
 * 管理用于 API 上传的令牌，以及给 PicGo / PicList 用的配置片段。
 *
 * Token 明文只在创建响应里出现一次（服务端只存哈希），所以创建成功后
 * 立刻弹窗让用户复制走，并把明文留在内存里供「一键复制配置」使用——
 * 只放内存，不落 localStorage：XSS 时至少不能从持久层直接读走。
 */

import { ApiError, request } from "../core/api";
import { copyText, h } from "../core/dom";
import { formatDate, relativeTime } from "../core/format";
import { confirmDialog, openModal, promptDialog } from "../core/modal";
import type { PageContext } from "../core/router";
import { addons, getState } from "../core/state";
import { toast, toastError, toastOk } from "../core/toast";
import type { ApiTokenRow } from "../core/types";
import {
  badge,
  card,
  emptyState,
  pageHead,
  qtip,
  responsiveTable,
  select,
  textInput,
} from "../ui/widgets";


/** Token 过期天数的上限：十年。再长不如直接留空用永不过期。 */
const MAX_TOKEN_DAYS = 3650;

/**
 * 过期时间的挡位。
 *
 * 改成下拉而不是手输天数：常见需求就是这四个档，手输还得先想「一年是 365 还是
 * 366」，填错了服务端才拦。真需要别的天数时用 API 建（接口照旧收任意 1-3650）。
 */
const EXPIRY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "30", label: "30 天" },
  { value: "90", label: "90 天" },
  { value: "180", label: "180 天" },
  { value: "365", label: "一年（365 天）" },
  { value: "", label: "永不过期" },
];

const SCOPE_OPTIONS: Array<{ key: string; label: string; hint: string }> = [
  { key: "v2:upload", label: "私有上传", hint: "仅上传到自己的图库" },
  { key: "v2:admin",label:"全站图库管理",hint:"允许指定目标用户，仍需对应操作权限" },
  { key: "v2:read", label: "读取图库", hint: "读取本人图片、相册和回收站" },
  { key: "v2:images:write", label: "编辑图片", hint: "修改标题、标签或移动图片" },
  { key: "v2:albums:write", label: "管理相册", hint: "新建、改名和删除空相册" },
  { key: "v2:publish", label: "切换公开状态", hint: "公开或隐藏图片" },
  { key: "v2:trash", label: "移入回收站", hint: "移除自己的图片" },
  { key: "v2:restore", label: "恢复图片", hint: "从回收站恢复图片" },
];

export async function render(ctx: PageContext): Promise<void> {
  const pad = h("div.pad");
  ctx.outlet.append(pad);
  pad.append(
    pageHead("API 密钥", "公开接口只读。上传和管理自己的图片、相册时，使用具有相应权限的密钥。"),
  );

  const listSlot = h("div", { style: { marginBottom: "14px" } });
  const nameInput = textInput({ placeholder: "例如：家里的笔记本" });

  pad.append(
    listSlot,
    h("div.row", null, newTokenCard(nameInput, () => void loadTokens()), picgoCard()),
  );

  async function loadTokens(): Promise<void> {
    listSlot.replaceChildren(skeletonBlock(1));
    try {
      const tokens = await request<ApiTokenRow[]>("/me/tokens");
      listSlot.replaceChildren(tokensCard(tokens, () => void loadTokens(), nameInput));
    } catch (err) {
      listSlot.replaceChildren(errorBlock(err, () => void loadTokens()));
    }
  }

  await loadTokens();
}

/* ------------------------------------------------------------------ */
/* 已有 Token 列表                                                     */
/* ------------------------------------------------------------------ */

function tokensCard(
  tokens: ApiTokenRow[],
  reload: () => void,
  nameInput: HTMLInputElement,
): HTMLElement {
  if (tokens.length === 0 && getState().user?.group?.allow_token === false) return card("已有 Token", h("p.tip",{text:"暂无令牌"}));
  if (tokens.length === 0) {
    return card(
      "已有 Token",
      emptyState(
        "🔑",
        "还没有 API 密钥。为每个应用单独创建密钥，便于按需撤销。",
        h("button.btn.pri.sm", {
          type: "button",
          text: "去创建",
          on: { click: () => nameInput.focus() },
        }),
      ),
    );
  }

  const rows = tokens.map((token) => [
    h(
      "span",
      { style: { display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" } },
      h("b", { text: token.name }),
      token.revoked_at ? tokenStatusBadge(token) : null,
    ),
    h(
      "span",
      null,
      ...(token.scopes.length
        ? token.scopes.map((scope) => h("span.tag", { text: scope }))
        : [h("span", { style: { color: "var(--faint)" }, text: "—" })]),
    ),
    h("span", { text: token.last_used_at ? relativeTime(token.last_used_at) : "从未使用" }),
    h("span", { text: token.expires_at ? formatDate(token.expires_at) : "永不过期" }),
    h(
      "div.act",
      null,
      renameButton(token, reload),
      // 已撤销 / 已过期的令牌只剩「改名 / 删除」：撤销按钮在它们身上没有意义
      token.revoked_at || isExpired(token) ? null : revokeButton(token, reload),
      deleteButton(token, reload),
    ),
  ]);

  return card(
    "已有 Token",
    responsiveTable(["名称", "权限", "最后使用", "过期时间", "操作"], rows),
    h("div.tip", {
      text: "Token 只在生成时完整显示一次，之后库里只存哈希，服务端也拿不到明文。",
    }),
  );
}

/** 过期与撤销都只是「不可用」，用不同徽章区分，别让用户以为撤销后还能用。 */
function tokenStatusBadge(token: ApiTokenRow): HTMLElement | null {
  if (token.revoked_at) return badge("已撤销", "mute");
  return isExpired(token) ? badge("已过期", "warn") : null;
}

function isExpired(token: ApiTokenRow): boolean {
  return token.expires_at ? new Date(token.expires_at).getTime() < Date.now() : false;
}

/**
 * 改名。
 *
 * 名字只是给人看的标签：客户端认的是令牌本身，改名不影响任何已经配好的
 * 脚本与客户端，所以这里不用重新签发令牌。
 */
function renameButton(token: ApiTokenRow, reload: () => void): HTMLElement {
  const button = h("button.btn.sm", { type: "button", text: "改名" });
  button.addEventListener("click", async () => {
    const next = await promptDialog({
      title: "给令牌改个名字",
      label: "名称",
      value: token.name,
      placeholder: "例如：家里的笔记本",
      confirmText: "保存",
      hint: "名字只用于区分是哪台设备在用，改名不会让令牌失效，也不用重新配置客户端。",
    });
    if (next === null) return;
    const name = next.trim();
    if (!name) {
      toastError(new Error("名字不能为空"));
      return;
    }
    if (name === token.name) return;
    button.disabled = true;
    try {
      await request(`/me/tokens/${token.id}`, { method: "PATCH", json: { name } });
      toastOk("名字已更新");
      reload();
    } catch (err) {
      toastError(err);
      button.disabled = false;
    }
  });
  return button;
}

/**
 * 删除：物理删掉这一行。
 *
 * 与「撤销」的区别是留不留痕：撤销写 `revoked_at`，行为上已经不可用，
 * 但记录还在，便于事后追查是哪台设备在什么时候用过。删除则是
 * 「这张表里不想再看到它」——比如清理一堆过期令牌。
 * 两种都不影响已经上传的内容。
 */
function deleteButton(token: ApiTokenRow, reload: () => void): HTMLElement {
  const button = h("button.btn.sm.dgr.gho", { type: "button", text: "删除" });
  button.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "删除 Token",
      message:
        `「${token.name}」的记录会被永久删除，使用它的脚本、客户端会在下一次请求时被拒绝。` +
        "<br>删除后这条令牌的记录就查不到了；只想作废但保留记录，用「撤销」。",
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    button.disabled = true;
    try {
      await request(`/me/tokens/${token.id}`, { method: "DELETE", query: { hard: "true" } });
      toastOk("Token 已删除");
      reload();
    } catch (err) {
      toastError(err);
      button.disabled = false;
    }
  });
  return button;
}

function revokeButton(token: ApiTokenRow, reload: () => void): HTMLElement {
  const button = h("button.btn.sm.dgr", { type: "button", text: "撤销" });
  button.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "撤销 Token",
      message:
        `「${token.name}」撤销后立即失效，使用它的脚本、客户端会在下一次请求时被拒绝。` +
        "<br>已经上传的内容不受影响。",
      confirmText: "撤销",
      danger: true,
    });
    if (!ok) return;
    button.disabled = true;
    try {
      await request(`/me/tokens/${token.id}`, { method: "DELETE" });
      toastOk("Token 已撤销");
      reload();
    } catch (err) {
      toastError(err);
      button.disabled = false;
    }
  });
  return button;
}

/* ------------------------------------------------------------------ */
/* 新建 Token                                                          */
/* ------------------------------------------------------------------ */

function newTokenCard(nameInput: HTMLInputElement, reload: () => void): HTMLElement {
  if (getState().user?.group?.allow_token === false) return card("API 令牌已暂停", h("p.tip",{text:"所在用户组未开放令牌签发和使用。已有令牌仍可撤销。"}));
  const selected = new Set<string>(["v2:upload"]);
  const chips = h("div.flexline");

  for (const scope of SCOPE_OPTIONS) {
    if(scope.key==="v2:admin"&&!adminAccount())continue;
    const chip = h("button.chip", {
      type: "button",
      class: selected.has(scope.key) ? "on" : "",
      text: scope.label,
      title: scope.hint,
    });
    chip.addEventListener("click", () => {
      if (selected.has(scope.key)) selected.delete(scope.key);
      else selected.add(scope.key);
      chip.classList.toggle("on", selected.has(scope.key));
      chip.setAttribute("aria-pressed", String(selected.has(scope.key)));
    });
    chip.setAttribute("aria-pressed", String(selected.has(scope.key)));
    chips.append(chip);
  }

  const expires = select(EXPIRY_OPTIONS, "90");
  expires.style.maxWidth = "180px";

  const submit = h("button.btn.pri", { type: "button", text: "生成 Token" });
  submit.addEventListener("click", async () => {
    const name = nameInput.value.trim();
    if (!name) {
      toastError(new Error("请先给 Token 起个名字，方便以后辨认是哪台设备在用"));
      nameInput.focus();
      return;
    }
    if (selected.size === 0) {
      toastError(new Error("至少选择一个权限范围"));
      return;
    }
    // 下拉里给的都是合法挡位；仍按接口约束兜一道，免得以后有人加了越界的项
    const daysText = expires.value.trim();
    const days = daysText ? Number(daysText) : null;
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS)) {
      toastError(new Error(`过期天数要在 1 到 ${MAX_TOKEN_DAYS} 之间`));
      return;
    }
    const permissions = SCOPE_OPTIONS.filter(scope => selected.has(scope.key));
    const crossAccount = selected.has("v2:admin");
    if (crossAccount && permissions.length === 1) {
      toastError(new Error("请再选择至少一项操作权限，例如读取图库。"));
      return;
    }
    if (crossAccount || days === null) {
      const accepted = await confirmDialog({
        title: crossAccount ? "允许跨账号访问图库？" : "创建永不过期的密钥？",
        message: h("div", null,
          h("p", {text: name + " · " + (days === null ? "永不过期" : days + " 天有效")}),
          h("p", {text: "已选权限为" + permissions.map(p => "「" + p.label + "」").join("、") + "。"}),
          crossAccount ? h("p", {text: "持有密钥的人可对其他用户的图库执行已选操作。仅访问自己的图库时，请取消全站图库管理。"}) : null,
          days === null ? h("p", {text: "密钥将持续有效，直到你手动撤销。建议为日常使用选择有效期。"}) : null,
        ),
        danger: true, confirmText: "确认生成",
      });
      if (!accepted || !submit.isConnected) return;
    }
    submit.disabled = true;
    submit.textContent = "生成中…";
    try {
      const created = await request<ApiTokenRow>("/me/tokens", {
        method: "POST",
        json: {
          name,
          scopes: permissions.map(scope => scope.key),
          // 空值表示永不过期；有值就换算成天数交给服务端
          expires_in_days: days,
        },
      });
      nameInput.value = "";
      showCreatedToken(created);
      // 列表字段（最后使用、过期时间）由服务端计算，创建后重拉一次才是真值
      reload();
    } catch (err) {
      toastError(err);
    } finally {
      submit.disabled = false;
      submit.textContent = "生成 Token";
    }
  });

  return card(
    "新建 Token",
    h("div.fld", null, h("label.f", { text: "名称" }), nameInput),
    h("div.fld", null, h("label.f", { text: "权限范围" }), chips),
    h(
      "div.fld",
      null,
      h("label.f", { text: "过期时间" }),
      expires,
      h("div.tip", { text: "建议选用有限期限，过期前为应用更换密钥。" }),
    ),
    submit,
    h("div.tip", { text: "图库令牌仅可调用 /api/v2/me。上传默认私有，展示到外部网站需另行公开。" }),
  );
}

/** 明文只出现这一次，弹窗里做足提醒。 */
function showCreatedToken(created: ApiTokenRow): void {
  const tokenText = created.token ?? "";
  const handle = openModal({
    title: "Token 已生成",
    body: [
      qtip(
        "warn",
        "只显示这一次",
        "关闭本窗口后就查不到明文了，请立刻复制到客户端的配置里。丢失只能重新生成一个。",
      ),
      h(
        "div.fld",
        { style: { marginTop: "12px" } },
        h("label.f", { text: `名称：${created.name}` }),
        h("div.secret-box", null, h("code", { text: tokenText })),
      ),
      h("div.tip", {
        text: created.expires_at ? `过期时间 ${formatDate(created.expires_at)}` : "永不过期",
      }),
    ],
    footer: [
      h("button.btn", {
        type: "button",
        text: "复制 Token",
        on: {
          click: async () => {
            if (await copyText(tokenText)) toastOk("已复制 Token");
            else toastError(new Error("复制失败，请手动选中后复制"));
          },
        },
      }),
      h("button.btn.pri", {
        type: "button",
        text: "我已保存",
        on: { click: () => handle.close() },
      }),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* PicGo / PicList 配置                                                */
/* ------------------------------------------------------------------ */

function picgoCard(): HTMLElement {
  const { baseUrl } = addons();
  const {endpoint,picgo,sharex} = uploadTemplates(baseUrl);
  return card(
    "上传工具",
    responsiveTable(
      ["", ""],
      [
        [h("span", { style: { color: "var(--muted)" }, text: "API 地址" }), h("span.mono", { text: endpoint })],
        [h("span", { style: { color: "var(--muted)" }, text: "文件字段名" }), h("span.mono", { text: "file" })],
        [
          h("span", { style: { color: "var(--muted)" }, text: "请求头" }),
          h("span.mono", { text: "Authorization: Bearer <你的 Token>" }),
        ],
        [h("span", { style: { color: "var(--muted)" }, text: "返回 URL 路径" }), h("span.mono", { text: "data.url" })],
      ],
    ),
    h(
      "div",
      { style: { marginTop: "10px" } },
      h("button.btn.pri.sm", {
        type: "button",
        text: "复制 PicList 参数",
        on: { click: () => void copyConfig(endpoint) },
      }),
    ),
    h("div.flexline",null,
      h("button.btn.sm",{text:"复制 PicGo 配置 JSON",on:{click:async()=>{
        if(await copyText(JSON.stringify(picgo,null,2)))toastOk("已复制配置模板");else toastError(new Error("复制失败"));
      }}}),
      h("button.btn.sm",{text:"下载 ShareX 模板",on:{click:()=>saveFile("Pixora.sxcu",new Blob([JSON.stringify(sharex,null,2)],{type:"application/json"}))}})),
    h("div.tip",{text:"仅需 v2:upload 权限。请在客户端替换 <PIXORA_TOKEN>。模板不包含真实令牌，上传结果为私有图片，链接访问仍受可见性限制。"}),
    h("div.tip", { text: "完整端点与参数说明见「API 文档」。" }),
  );
}

async function copyConfig(endpoint: string): Promise<void> {
  const tokenLine = "<PIXORA_TOKEN>";
  const text = [
    "# Pixora → PicGo / PicList 自定义图床",
    `接口地址：${endpoint}`,
    "请求方式：POST",
    "文件字段名：file",
    `请求头：Authorization: Bearer ${tokenLine}`,
    "返回 URL 字段：data.url",
  ].join("\n");
  if (await copyText(text)) toast("✓ 配置已复制到剪贴板");
  else toastError(new Error("复制失败，请手动选中后复制"));
}

/* ------------------------------------------------------------------ */
/* 状态块                                                              */
/* ------------------------------------------------------------------ */

function skeletonBlock(count: number): HTMLElement {
  return h(
    "div",
    null,
    ...Array.from({ length: count }, () =>
      h("div.skel", { style: { height: "150px", marginBottom: "14px" } }),
    ),
  );
}

function errorBlock(err: unknown, retry: () => void): HTMLElement {
  const message =
    err instanceof ApiError
      ? err.detail
        ? `${err.message}（${err.detail}）`
        : err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return h(
    "div.card",
    null,
    qtip("err", "Token 列表加载失败", message),
    h(
      "div",
      { style: { marginTop: "10px" } },
      h("button.btn", { type: "button", text: "重试", on: { click: retry } }),
    ),
  );
}
