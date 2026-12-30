/** 限制短提示的堆叠，避免遮挡移动端操作区。 */

import { ApiError } from "./api";
import { h } from "./dom";

let host: HTMLElement | null = null;
/** 全局去重：同一个提示在 1.2 秒内只出现一次（切页后旧面板可能还在订阅队列）。 */
let lastPush = { key: "", at: 0 };

function ensureHost(): HTMLElement {
  if (!host) {
    host = h("div.toast-host", { id: "toast-host" });
    document.body.appendChild(host);
  }
  return host;
}

export interface ToastOptions {
  /** 毫秒；0 表示不自动消失 */
  duration?: number;
  /** 需要额外强调的错误 */
  danger?: boolean;
  /** 允许点击复制的文本（例如直链） */
  copy?: string;
}

function push(content: Node | string, options: ToastOptions): void {
  const key = (typeof content === "string" ? content : content.textContent ?? "").trim();
  const now = Date.now();
  // 只合并错误提示：同一故障可能被多个仍存活的面板各弹一次；成功/复制类提示不拦。
  if (options.danger && key && key === lastPush.key && now - lastPush.at < 1200) return;
  if (options.danger) lastPush = { key, at: now };
  const node = h("div.toast", { class: options.danger ? "err" : "ok" });
  node.append(content);
  const container = ensureHost();
  const duration = options.duration ?? 2600;
  node.setAttribute("role", options.danger ? "alert" : "status");
  if (duration > 0 && !options.copy && (typeof content === 'string' || content.nodeType === Node.TEXT_NODE)) {
    node.dataset.brief = "true";
    const brief = Array.from(container.querySelectorAll<HTMLElement>("[data-brief]"));
    for (const old of brief) {
      if (old.textContent === key || (!options.danger && old.classList.contains("ok"))) old.remove();
    }
    const remaining = brief.filter(old => old.isConnected);
    if (remaining.length >= 2) {
      const old = remaining.find(el => el.classList.contains("ok"));
      if (!old && !options.danger) return;
      (old ?? remaining[0]).remove();
    }
  }
  container.appendChild(node);
  if (duration > 0) {
    window.setTimeout(() => {
      node.style.opacity = "0";
      node.style.transition = "opacity .2s";
      window.setTimeout(() => node.remove(), 220);
    }, duration);
  }
}

export function toast(message: string, options: ToastOptions = {}): void {
  push(document.createTextNode(message), options);
}

/** 带可复制片段的通知，例如「✓ 已复制直链 <code>…</code>」。 */
export function toastWithCode(prefix: string, code: string): void {
  const node = h("span", null, prefix, " ", h("code", { text: code }));
  push(node, { duration: 3200 });
}

export function toastError(err: unknown): void {
  if (err instanceof ApiError && (err.code === "RATE_LIMITED" || err.code === "QUEUE_FULL") && err.retryAfter) {
    toastRateLimited(err);
    return;
  }
  const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
  push(document.createTextNode(message), { danger: true, duration: 3600 });
}

export function toastOk(message: string): void {
  push(document.createTextNode(`✓ ${message}`), {});
}

/** 限流与队列满的错误要提示得更具体：告诉用户多久后重试。 */
export function toastRateLimited(err: ApiError): void {
  const seconds = err.retryAfter ?? 5;
  push(
    document.createTextNode(
      `${err.message || "请求过于频繁"}${seconds > 0 ? ` · ${seconds} 秒后可重试` : ""}`,
    ),
    { danger: true, duration: 4200 },
  );
}
