/**
 * 账号信息
 *
 * 编辑昵称、头像，查看账号状态、用量与限制。
 *
 * 每次进入都重新拉一次 `/me`，而不是复用启动时缓存的那一份——
 * 管理员刚调完配额或处置状态，用户刷新页面就要看到新值；
 * 页面拿的是「此刻生效的值」，不是「登录那一刻的快照」。
 */

import { ApiError, request } from "../core/api";
import { h, mount, nodes, copyText } from "../core/dom";
import {
  formatBytes,
  formatDate,
  formatDateTime,
  formatNumber,
  percent,
} from "../core/format";
import { openModal,confirmDialog } from "../core/modal";
import type { PageContext } from "../core/router";
import { nicknameControl } from "../ui/nickname";
import { BUILTIN_AVATAR } from "../ui/brand";
import { isAdmin, loadMe, updateUser } from "../core/state";
import { avatarUrl, refreshNav } from "../ui/shell";
import { openAvatarCrop } from "../ui/avatar-crop";
import { toastError, toastOk } from "../core/toast";
import type { UserLimits, UserProfile } from "../core/types";
import {
  badge,
  card,
  field,
  pageHead,
  progressBar,
  qtip,
  roleBadge,
  statusBadge,
  textInput,
} from "../ui/widgets";

export async function render(ctx: PageContext): Promise<void> {
  const pad = h("div.pad.profile-page");
  ctx.outlet.append(pad);
  pad.append(
    pageHead("基本资料", "管理昵称和头像，查看账号信息、存储用量与上传限制。"),
  );

  const body = h("div");
  pad.append(body);

  async function load(): Promise<void> {
    body.replaceChildren(skeletonBlock(2));
    try {
      const payload = await request<{ user: UserProfile }>("/me");
      // 顺手同步全局状态：外壳上的头像与「管理后台」入口都读这份数据
      updateUser(payload.user);
      // 原生 replaceChildren（它会把 null 当成字符串插进去）
      body.replaceChildren(
        ...nodes(
          h(
            "div.row",
            { style: { marginBottom: "14px" } },
            identityCard(payload.user),
            avatarCard(payload.user, () => void load()),
          ),
          h(
            "div.row",
            { style: { marginBottom: "14px" } },
            usageCard(payload.user),
            limitsCard(payload.user.limits,payload.user.role==="admin"),
          ),

        ),
      );
    } catch (err) {
      body.replaceChildren(errorBlock(err, () => void load()));
    }
  }

  await load();
}

/**
 * 头像卡：上传一张，或填一个图片地址。
 *
 * 上传走的是普通上传接口（落进默认相册、打上 `avatar` 标签），所以头像也是
 * 图库里的正经一张图：能在相册里看到、占配额、走内容审核。带 `reuse_existing`
 * 的意思是「这份内容我图库里已经有就复用它」——同一张图反复设头像时，相册里
 * 不会并排多出两张一模一样的。
 */
function avatarCard(user: UserProfile, reload: () => void): HTMLElement {
  const preview = h("div.avatar-preview");
  const qq=/^[1-9]\d{4,11}@qq\.com$/i.test(user.email);
  const fallback=qq?"QQ 头像":"站点默认头像";
  // 地址挂了（失效、对方不允许外链、路径过期）时说清是哪一种情况：
  // 「头像没变」和「地址坏了」在界面上长得一样，不点明用户只能反复试
  const brokenNotice = h("div.tip", { style: { display: "none", color: "var(--danger)" } });
  const paint = (url: string):void => {
    const img=h("img",{src:url,alt:"当前头像",referrerPolicy:"no-referrer"});
    img.onerror=()=>{
      img.onerror=null;
      const backup=avatarUrl(null);
      if(backup!==url)img.onerror=()=>{img.onerror=null;img.src=BUILTIN_AVATAR};
      img.src=backup===url?BUILTIN_AVATAR:backup;
      brokenNotice.textContent="头像暂时无法加载，已使用默认头像。";
      brokenNotice.style.display="block";
    };
    mount(preview,img);
  };
  paint(avatarUrl(user));

  const urlInput = textInput({
    value: user.avatar && /^https?:/.test(user.avatar) ? user.avatar : "",
    mono: true,
    placeholder: "https://example.com/me.png",
  });

  const fileInput = h("input", { type: "file", accept: "image/*", style: { display: "none" }, "aria-hidden": "true" });
  const uploadBtn = h("button.btn.sm.pri", { type: "button", text: "上传图片" });
  uploadBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void uploadAvatar(file, uploadBtn, reload);
  });

  const saveUrl = h("button.btn.sm", { type: "button", text: "应用地址" });
  const urlField = field("图片地址", urlInput);
  urlField.append(brokenNotice);
  saveUrl.addEventListener("click", async () => {
    const value = urlInput.value.trim();
    if (!value) {
      toastError(new Error("请填写图片地址，或上传一张图片"));
      urlInput.focus();
      return;
    }
    await saveAvatar(saveUrl, value, reload);
    brokenNotice.style.display = "none";
  });

  const remove = h("button.btn.sm.dgr", { type: "button", text: "移除头像" });
  remove.hidden=!user.avatar;
  remove.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "移除头像",
      message:
        "移除后将恢复"+fallback+"。系统会清理原先上传的专用头像图片。",
      confirmText: "移除",
      danger: true,
    });
    if (!ok) return;
    await saveAvatar(remove, "", reload);
    brokenNotice.style.display = "none";
  });

  return card(
    "头像",
    h(
      "div.flexline",
      { style: { alignItems: "center", gap: "14px", flexWrap: "wrap" } },
      preview,
      h(
        "div",
        { style: { flex: "1 1 220px", minWidth: "200px" } },
        h("div", { text:user.avatar?"已使用个人头像":qq?"优先读取 QQ 头像，加载失败时使用站点默认头像。":"正在使用站点默认头像" }),
        isAdmin()?h("a.profile-shortcut",{href:"#/admin/avatars",text:"管理默认头像合集 →"}):null,
        h("div.tip", { style: { marginTop: "6px" }, text: "上传后可裁剪，图片保存在「默认相册」。" }),
      ),
      h("div", { style: { flex: "0 0 auto", display: "flex", gap: "8px", flexWrap: "wrap" } }, uploadBtn, remove),
      fileInput,
    ),
    h(
      "div.row",
      { style: { marginTop: "10px", alignItems: "flex-end" } },
      h("div", { style: { flex: "1 1 260px" } }, urlField),
      h("div", { style: { flex: "0 0 auto", paddingBottom: "13px" } }, saveUrl),
    ),
  );
}

/** 保存头像地址。空串表示移除。 */
async function saveAvatar(button: HTMLButtonElement, value: string, reload: () => void): Promise<void> {
  button.disabled = true;
  const label = button.textContent ?? "";
  button.textContent = "保存中…";
  try {
    const payload = await request<{ avatar: string | null }>("/me", {
      method: "PATCH",
      json: { avatar: value },
    });
    updateUser({ avatar: payload.avatar });
    // 顶栏的头像跟着换：`updateUser` 会通知订阅者，但页面自己那块预览要重画才动
    refreshNav();
    toastOk(payload.avatar ? "头像已更新" : "头像已移除");
    reload();
  } catch (err) {
    toastError(err);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/**
 * 上传头像：先在本机压到 256px 再传，然后拿回来的直链设为头像。
 *
 * 走的是普通上传接口，所以头像和相册里任何一张图是同一类东西：同一个默认
 * 相册、配额一起算、内容审核一样过。相同内容再传一次不会重复占盘。
 */
async function uploadAvatar(file: File, button: HTMLButtonElement, reload: () => void): Promise<void> {
  if (file.size > 20 * 1024 * 1024) {
    toastError(new Error("头像图片不得超过 20 MiB，请压缩后重试"));
    return;
  }
  button.disabled = true;
  button.textContent = "处理中…";
  try {
    const blob = await openAvatarCrop(file, 512);
    if (!blob) return;
    const form = new FormData();
    form.append("file", blob, "avatar.jpg");
    // 不指定相册 = 落到用户的默认相册；标签固定成 avatar
    form.append("tags", "avatar");
    form.append("visibility", "private");
    form.append("original_name", "avatar.jpg");
    // 同一张图设过头像就不必在图库里再留第二份：服务端直接引用已有的那张
    form.append("reuse_existing", "1");
    const uploaded = await request<{ url: string; dedup: boolean; reused: boolean }>("/upload", {
      method: "POST",
      form,
    });
    await request("/me", { method: "PATCH", json: { avatar: uploaded.url } });
    await loadMe();
    toastOk(
      uploaded.reused
        ? "这张图已经在你的图库里，已直接引用为头像"
        : uploaded.dedup
          ? "图库里已有相同文件，已引用为头像"
          : "头像已上传并应用",
    );
    reload();
  } catch (err) {
    toastError(err);
  } finally {
    button.disabled = false;
    button.textContent = "上传图片";
  }
}

/** 身份卡：邮箱 / UID / 角色 / 状态 / 注册与最近登录时间。 */
function identityCard(user: UserProfile): HTMLElement {
  let saved=user.nickname||"";
  const nick=nicknameControl(saved);
  const save=h("button.btn.pri.sm",{text:"保存昵称",type:"submit"});
  const reset=h("button.btn.sm",{text:"撤销",type:"button"});
  const form=h("form.nick-editor",null,nick.node,h("div.nick-actions",null,reset,save));
  function sync(){
    const changed=nick.input.value!==saved;
    reset.hidden=!changed;
    save.disabled=!changed||!nick.validate(changed)||nick.input.value.trim()===saved;
  }
  reset.onclick=()=>{nick.input.value=saved;nick.validate(false);sync();nick.input.focus()};
  nick.input.addEventListener("input",event=>{if(!(event as InputEvent).isComposing)sync()});
  nick.input.addEventListener("keydown",e=>{if(e.key==="Escape"&&!e.isComposing)reset.click()});
  form.onsubmit=async event=>{
    event.preventDefault();
    if(save.disabled||!nick.validate())return;
    save.disabled=reset.disabled=nick.input.disabled=true;
    save.textContent="保存中…";
    try{
      const result=await request<{nickname:string}>("/me",{method:"PATCH",json:{nickname:nick.input.value.trim()}});
      saved=nick.input.value=result.nickname;
      nick.validate(false);
      updateUser({nickname:saved});
      refreshNav();
      toastOk("昵称已更新");
    }catch(e){toastError(e)}
    finally{save.textContent="保存昵称";reset.disabled=nick.input.disabled=false;sync()}
  };
  sync();
  return card(
    "账号信息",
    form,
    h("dl.profile-details",null,
      h("dt",{text:"注册邮箱"}),h("dd",null,user.email," ",badge(user.email_verified?"已验证":"未验证",user.email_verified?"ok":"warn")),
      h("dt",{text:"用户 UID"}),h("dd",null,h("span.mono",{text:user.uid}),h("button.copy-uid",{type:"button",text:"复制","aria-label":"复制 UID",on:{click:async()=>{
        if(await copyText(user.uid))toastOk("UID 已复制");else toastError("复制失败，请手动选择 UID")
      }}})),
      h("dt",{text:"账号状态"}),h("dd",null,roleBadge(user.role)," ",statusBadge(user.status)),
      h("dt",{text:"注册日期"}),h("dd",{text:formatDate(user.created_at)}),
      h("dt",{text:"上次登录"}),h("dd",{text:formatDateTime(user.last_login_at)+(user.last_login_ip?" · "+user.last_login_ip:"")}),
    ),
    // 被处置过的账号会带原因，登录后第一时间就该知道为什么被限制
    user.status !== "active" && user.status_reason
      ? h(
          "div",
          { style: { marginTop: "10px" } },
          qtip(
            "warn",
            "账号当前受限",
            `${user.status_reason}（${formatDateTime(user.status_changed_at)}）`,
          ),
        )
      : null,
    user.role==="user"?h("button.btn.dgr.sm",{text:"注销账号",on:{click:()=>closeAccount(user)}}):null,
  );
}

/** 用量卡：进度条 + 统计明细。 */
function usageCard(user: UserProfile): HTMLElement {
  const ratio = user.quota_bytes > 0 ? user.used_bytes / user.quota_bytes : 0;
  // 占用到 70% 就该提醒，到 90% 基本马上传不动了
  const remaining=formatBytes(Math.max(0,user.quota_bytes-user.used_bytes));
  const tone=ratio>=1?"已达到配额上限，请清理空间或联系管理员。":
    ratio>=0.9?"剩余空间紧张，请及时清理。":"";
  const used=ratio>0&&ratio<0.01?"不足 1%":percent(user.used_bytes,user.quota_bytes)+"%";
  return card(
    "个人存储",
    h(
      "div",
      { style: { fontSize: "13px", marginBottom: "8px" } },
      "已用 ",
      h("b", { text: formatBytes(user.used_bytes) }),
      " / 配额 ",
      h("b", { text: formatBytes(user.quota_bytes) }),
    ),
    progressBar(user.used_bytes, user.quota_bytes),
    ...(user.group ? [h("div.tip", {text: "用户组 · " + user.group.name + "　" +
      [user.group.allow_upload ? "可上传" : "上传已关闭", user.group.allow_share ? "可新建分享" : "新建分享已关闭",
       user.group.allow_token ? "可使用 API 令牌" : "API 令牌已关闭"].join(" / ")})] : []),
    h("div.tip",{text:"已用比例 "+used+" · 剩余 "+remaining+"。团队图库单独计算容量。"}),
    tone?h("p",null,tone," ",h("a.profile-shortcut",{href:"#/recycle",text:"查看回收站 →"})):null,
    h("div", {
      style: {
        marginTop: "12px",
        paddingTop: "12px",
        borderTop: "1px solid var(--border)",
        fontSize: "12.5px",
        color: "var(--muted)",
      },
      text:
        `相册 ${formatNumber(user.stats.album_count)} · 图片 ${formatNumber(user.stats.image_count)}` +
        ` · 其中公开 ${formatNumber(user.stats.public_count)} · 标签 ${formatNumber(user.stats.tag_count)}`,
    }),
  );
}

/** File constraints remain in force even for accounts exempt from rate limits. */
function limitsCard(limits:UserLimits,admin:boolean):HTMLElement {
  const rate=(v:number|undefined,suffix:string)=>v===undefined?"未提供":v>0?formatNumber(v)+suffix:"不限";
  const bytes=(v:number)=>v>0?formatBytes(v):"不限";
  const line=(label:string,value:string)=>h("div",null,h("dt",{text:label}),h("dd",{text:value}));
  return card("上传与接口限制",
    h("dl.profile-limits",null,
      line("单文件大小",bytes(limits.max_file_size)),
      line("单批上传",rate(limits.max_batch_size," 张")),
      line("上传并发",rate(limits.max_concurrent_uploads," 个")),
      line("队列容量",rate(limits.queue_depth," 张"))),
    h("p.tip",{text:"支持格式 · "+limits.formats.map(v=>v.toUpperCase()).join("、")}),
    limits.unlimited||admin
      ?h("div.tip",{text:"当前账号免个人频率限制，上传文件仍需符合上述要求。"})
      :h("dl.profile-limits",null,
        line("每分钟上传",rate(limits.upload_per_minute," 张")),
        line("每小时上传",rate(limits.upload_per_hour," 张")),
        line("每日上传",rate(limits.upload_per_day," 张")),
        line("每日上传流量",bytes(limits.upload_bytes_per_day)),
        line("API 读取",rate(limits.api_read_per_minute," 次/分钟")),
        line("API 写入",rate(limits.api_per_minute," 次/分钟"))),
    admin?h("a.profile-shortcut",{href:"#/admin/storage-policy",text:"管理上传限制 →"}):null,
  );
}

/** 加载态：两块高度接近真实卡片的骨架，避免数据到达前是一片空白。 */
function skeletonBlock(count: number): HTMLElement {
  return h(
    "div",
    null,
    ...Array.from({ length: count }, () =>
      h("div.skel", { style: { height: "110px", marginBottom: "14px" } }),
    ),
  );
}

/** 错误态：给出原因和重试入口，不要只丢一句「加载失败」。 */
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
    qtip("err", "账号信息加载失败", message),
    h(
      "div",
      { style: { marginTop: "10px" } },
      h("button.btn", { type: "button", text: "重试", on: { click: retry } }),
    ),
  );
}

function closeAccount(user:UserProfile){
  const email=h("input.f",{type:"email",autocomplete:"off"}),password=h("input.f",{type:"password",autocomplete:"current-password"});
  const code=h("input.f",{autocomplete:"one-time-code"});
  const submit=h("button.btn.dgr",{text:"确认注销并删除数据",disabled:true});
  const warning=h("p",{text:"注销后个人图片、相册和令牌会永久删除，名下团队全部解散并通知成员。此操作不可撤销。"});
  const body=[warning,field("手动输入注册邮箱",email),field("当前密码",password)];
  if(user.totp_enabled)body.push(field("验证器动态码",code));
  const modal=openModal({title:"永久注销账号",body,footer:[submit]});
  const check=()=>submit.disabled=email.value.trim().toLowerCase()!==user.email.toLowerCase()||!password.value||(user.totp_enabled&&!code.value);
  email.oninput=password.oninput=code.oninput=check;
  submit.onclick=async()=>{
    submit.disabled=true;
    try{await request("/account/close",{json:{email:email.value,password:password.value,code:code.value}});modal.close();location.replace(location.pathname+"#/login");location.reload()}
    catch(e){toastError(e);check()}
  };
}
