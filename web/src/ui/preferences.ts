import { getState, loadSite } from "../core/state";
import { h } from "../core/dom";
import { request } from "../core/api";
import { openModal } from "../core/modal";
import { toastError, toastOk } from "../core/toast";
import { field } from "./widgets";
import { navIcon } from "./nav-icon";

const examples = new Map([
  ["功能建议", "希望在哪个页面增加什么功能？它能帮你解决什么问题？"],
  ["问题反馈", "请描述操作步骤、实际结果和预期结果，方便我们复现问题。"],
  ["其他", "请描述你想告诉我们或需要帮助的事情。"],
]);

export function aboutSite() {
  const { user, site } = getState();
  const body = h("div.about-content", null,
    h("div.about-intro", null, navIcon("◎"),
      h("div", null, h("strong", { text: site?.name || "Pixora" }),
        h("p", { text: site?.about || "图片托管与相册分享" }))));
  if (!user || !site?.feedback_enabled) {
    const login = h("a.btn.pri", { href: "#/login", text: "登录后提交意见" });
    if (!site?.feedback_enabled) body.append(h("p.tip", { text: "意见箱暂未开放" }));
    const modal = openModal({ title: "关于站点", body, footer: site?.feedback_enabled ? [login] : null });
    login.onclick = () => modal.close();
    return;
  }
  const kind = h("select.ipt", null, ...Array.from(examples.keys(), text => h("option", { text, value: text })));
  const msg = h("textarea.ipt", { rows: 5, required: true, placeholder: examples.get(kind.value) });
  kind.onchange = () => { msg.placeholder = examples.get(kind.value) || ""; };
  const count = h("span.feedback-count");
  const send = h("button.btn.pri", { type: "button", text: "提交反馈", disabled: true });
  const cancel = h("button.btn", { type: "button", text: "取消" });
  const form = h("div.feedback-form", null,
    h("div.feedback-head", null, h("h3", { text: "意见箱" }), h("span.tip", { text: "每 2 分钟可提交一次" })),
    field("反馈类型", kind),
    field("反馈内容", msg, "反馈将附带你的昵称和注册邮箱。请勿填写密码、提取码或密钥。"),
    count);
  body.append(form);
  const modal = openModal({ title: "关于站点", body, footer: [cancel, send] });
  cancel.onclick = () => modal.close();
  function update() {
    const size = Array.from(msg.value.trim()).length;
    count.textContent = size < 5 ? "至少 5 个字，还需 " + (5-size) + " 个字" : size + " / 3000";
    count.classList.toggle("over", size > 3000);
    send.disabled = size < 5 || size > 3000 || msg.disabled;
  }
  msg.oninput = update;
  msg.onkeydown = event => {
    if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      send.click();
    }
  };
  update();
  send.onclick = async () => {
    send.disabled = msg.disabled = kind.disabled = cancel.disabled = true;
    send.textContent = "正在提交…";
    try {
      const result = await request<{ delivered: boolean }>("/feedback", { json: { kind: kind.value, message: msg.value.trim() } });
      modal.close();
      toastOk(result.delivered ? "反馈已发送，感谢你的建议" : "反馈已提交，等待投递");
    } catch (error) {
      toastError(error);
    } finally {
      msg.disabled = kind.disabled = cancel.disabled = false;
      send.textContent = "提交反馈";
      update();
    }
  };
}

export function preferenceCard() {
  const about = h("textarea.ipt", { rows: 4, disabled: true, placeholder: "介绍站点用途、联系渠道或使用须知" });
  const recipient = h("input.ipt", { type: "email", disabled: true, placeholder: "例如 feedback@example.com" });
  const save = h("button.btn.pri", { type: "button", text: "保存站点偏好", disabled: true });
  const status = h("span.tip", { role: "status" });
  function update() {
    const length = Array.from(about.value.trim()).length;
    status.textContent = length > 1500 ? "简介超出 " + (length - 1500) + " 个字"
      : !recipient.validity.valid ? "请填写完整的邮箱地址"
      : recipient.value.trim() ? "保存后，注册用户可在「关于站点」提交反馈" : "收件邮箱留空将关闭意见箱";
    save.disabled = length > 1500 || !recipient.validity.valid || about.disabled;
  }
  about.oninput = recipient.oninput = update;
  request<{ about: string; recipient: string }>("/admin/preferences").then(p => {
    about.value = p.about;
    recipient.value = p.recipient;
    about.disabled = recipient.disabled = false;
    update();
  }).catch(toastError);
  save.onclick = async () => {
    save.disabled = true;
    save.textContent = "正在保存…";
    try {
      await request("/admin/preferences", { json: { about: about.value.trim(), recipient: recipient.value.trim() } });
      await loadSite();
      toastOk("站点偏好已保存");
    } catch (error) {
      toastError(error);
    } finally {
      save.textContent = "保存站点偏好";
      update();
    }
  };
  return h("section.card.px-form.site-preferences", null, h("h3", { text: "站点偏好" }),
    field("关于站点", about, "公开显示，最多 1500 个字。"), field("意见箱收件邮箱", recipient),
    h("div.preference-actions", null, status, save));
}
