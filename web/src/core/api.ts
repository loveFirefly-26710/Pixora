/**
 * 后端接口客户端。
 *
 * 三件事：拼信封、带凭据、把错误码翻成人话。
 * 所有响应都长成 `{ data, error, meta? }`，这里拆掉信封只把 `data` 交给调用方，
 * 失败统一抛 `ApiError`（带 code / message / detail / status）。
 */

export type ApiErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "INVALID_CREDENTIALS"
  | "TOKEN_REVOKED"
  | "CSRF_FAILED"
  | "ACCOUNT_PENDING"
  | "ACCOUNT_SUSPENDED"
  | "ACCOUNT_BANNED"
  | "ACCOUNT_LOCKED"
  | "IP_BLOCKED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "QUOTA_EXCEEDED"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FORMAT"
  | "INVALID_IMAGE"
  | "CONTENT_REJECTED"
  | "RATE_LIMITED"
  | "QUEUE_FULL"
  | "MAINTENANCE"
  | "TERMS_REQUIRED"
  | "TOTP_REQUIRED"
  | "INTERNAL"
  | "STORAGE_UNAVAILABLE"
  | "NETWORK";

export interface ApiErrorBody {
  code: ApiErrorCode;
  message: string;
  detail?: string | null;
  [key: string]: unknown;
}

export interface ApiMeta {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
}

export interface Page<T> {
  items: T[];
  meta: ApiMeta;
}

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly detail?: string | null;
  readonly status: number;
  readonly body: ApiErrorBody;
  /** 带 Retry-After 的限流错误，客户端据此退避 */
  readonly retryAfter?: number;

  constructor(status: number, body: ApiErrorBody, retryAfter?: number) {
    super(body.message || body.code);
    this.name = "ApiError";
    this.code = body.code;
    this.detail = body.detail ?? null;
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }

  /** 是否需要把用户整页引导到「账号暂停」页 */
  get needsAccountNotice(): boolean {
    return (
      this.code === "ACCOUNT_SUSPENDED" ||
      this.code === "ACCOUNT_BANNED" ||
      this.code === "ACCOUNT_PENDING"
    );
  }

  /** 是否值得自动重试（退避后） */
  get isTransient(): boolean {
    return (
      this.code === "NETWORK" ||
      this.code === "RATE_LIMITED" ||
      this.code === "QUEUE_FULL" ||
      this.code === "STORAGE_UNAVAILABLE" ||
      this.status >= 500
    );
  }
}

const PREFIX = "/api/v1";

/** 同源部署，Cookie 只发给本站。 */
const CREDENTIALS: RequestCredentials = "same-origin";

/** 接口前缀；同源直接用相对路径。 */
const API_ROOT = PREFIX;

/** CSRF 令牌存在内存里，并用一个非 HttpOnly Cookie 备份，刷新后能还原。 */
let csrfToken: string | null = null;

function readCookie(name: string): string | null {
  const match = document.cookie.match(
    new RegExp("(?:^|; )" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]*)"),
  );
  if (!match) return null;
  try { return decodeURIComponent(match[1]); } catch { return null; }
}

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function currentCsrfToken(): string | null {
  return readCookie("pixora_csrf") ?? csrfToken;
}

// 只在确定当前身份时更新。另一标签页重新登录后，旧页面不能借用新 Cookie 写入。
let sessionToken: string | null = null;
export function bindSession(token: string | null): void {
  sessionToken = token;
  setCsrfToken(token);
}

/** 会话续期：任何响应体里带了 csrf_token 就地更新 */
function absorbCsrf(data: unknown): void {
  if (data && typeof data === "object") {
    const token = (data as { csrf_token?: unknown }).csrf_token;
    if (typeof token === "string" && token.length > 0) csrfToken = token;
  }
}

export interface RequestOptions {
  method?: string;
  /** JSON 体；与 form 二选一 */
  json?: unknown;
  /** multipart 体；与 json 二选一 */
  form?: FormData;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  /** 需要鉴权的请求默认带上 Cookie；公开请求也一样，服务端会忽略 */
  anonymous?: boolean;
  signal?: AbortSignal;
  /** 上传进度回调（仅在有 body 时可用） */
  onProgress?: (loaded: number, total: number) => void;
}

function buildQuery(query: RequestOptions["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

/** 用 XHR 发请求，只为拿到上传进度。其余情况走 fetch。 */
function xhrSend(
  url: string,
  options: RequestOptions,
  onProgress: (loaded: number, total: number) => void,
): Promise<{ status: number; text: string; headers: Headers }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method ?? "POST", url, true);
    xhr.withCredentials = true;
    // CSRF 请求头只能由 request() 统一注入一次。这里以前也设了一遍，
    // 结果是同一个头被设置两次——XHR 的 setRequestHeader 遇到重名会**拼接**
    // 而不是覆盖（「TOKEN, TOKEN」），服务端拿到一个长度翻倍的值，
    // 双提交比对必然失败。上传走的就是这条 XHR 路径，症状是并发上传时一片 403。
    for (const [key, value] of Object.entries(options.headers ?? {})) {
      xhr.setRequestHeader(key, value);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.onload = () => {
      const headers = new Headers();
      for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
        const index = line.indexOf(":");
        if (index > 0) headers.append(line.slice(0, index).trim(), line.slice(index + 1).trim());
      }
      resolve({ status: xhr.status, text: xhr.responseText, headers });
    };
    xhr.onerror = () => reject(networkError(url, xhr));
    xhr.ontimeout = () => reject(
      new ApiError(0, {
        code: "NETWORK",
        message: "请求超时",
        detail: `${options.method ?? "POST"} ${url}：服务端在超时时间内没有响应`,
      }),
    );
    if (options.signal) {
      const signal = options.signal;
      if (signal.aborted) {
        reject(new ApiError(0, { code: "NETWORK", message: "请求已取消" }));
        return;
      }
      const abort = () => xhr.abort();
      signal.addEventListener("abort", abort, { once: true });
      xhr.onloadend = () => signal.removeEventListener("abort", abort);
      xhr.onabort = () => reject(new ApiError(0, { code: "NETWORK", message: "请求已取消" }));
    }
    xhr.send(options.form ?? null);
  });
}

/** 只记录传输状态和本地连接提示。 */
function networkError(url: string, xhr: XMLHttpRequest): ApiError {
  const details: string[] = [`${xhr.status === 0 ? "未收到响应" : `HTTP ${xhr.status}`}`, `readyState=${xhr.readyState}`];
  let hint = "连接被中断：服务端可能已停止或正在重启";

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    hint = "设备当前离线";
  } else if (xhr.status === 0 && xhr.readyState === 0) {
    hint = "请求没有发出去：可能被浏览器扩展、代理或安全软件拦截，也可能服务端已停止";
  }

  return new ApiError(0, {
    code: "NETWORK",
    message: `网络请求失败（${hint}）`,
    detail: `${url} · ${details.join(" · ")}`,
  });
}

async function parseResponse(
  status: number,
  text: string,
  headers: Headers,
  paged = false,
): Promise<unknown> {
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new ApiError(status, {
        code: "INTERNAL",
        message: status === 413 ? "提交的内容过大，请缩小文件或分批提交。" :
          status === 408 ? "服务器处理超时，请检查结果后再试。" : "服务器响应异常，请稍后重试。",
      });
    }
  }

  const retryAfterHeader = headers.get("Retry-After");
  const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;

  if (status >= 200 && status < 300) {
    const data = (payload as { data?: unknown } | null)?.data ?? null;
    absorbCsrf(data);
    if (paged) {
      if (!Array.isArray(data)) throw new ApiError(status, { code: "INTERNAL", message: "列表数据异常，请重新加载。" });
      const meta = (payload as { meta?: ApiMeta }).meta ??
        { page: 1, per_page: 24, total: data.length, total_pages: 1 };
      return { items: data, meta };
    }
    return data;
  }

  const errorBody = (payload as { error?: ApiErrorBody } | null)?.error;
  if (errorBody && typeof errorBody.code === "string") {
    absorbCsrf(errorBody);
    throw new ApiError(status, errorBody, retryAfter);
  }
  throw new ApiError(
    status,
    {
      code: status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : "INTERNAL",
      message: `请求失败（HTTP ${status}）`,
    },
    retryAfter,
  );
}

export function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return sendRequest<T>(path, options, false);
}

/** 列表与普通请求共用登录失效、限流、取消和网络错误处理。 */
export function requestPage<T>(path: string, options: RequestOptions = {}): Promise<Page<T>> {
  return sendRequest<Page<T>>(path, { ...options, method: "GET" }, true);
}

/**
 * 会话失效的统一处置。
 *
 * 登录/注册这类公开接口不参与：它们本来就允许在未登录状态下调用，
 * 401 在那里是「凭据不对」的另一种说法，跳走会打断正在填的表单。
 */
function handleSessionExpired(path: string): void {
  if (path.startsWith("/auth/") || path.startsWith("/install")) return;
  sessionExpiredHandler?.(path);
}

/**
 * 会话失效的处置钩子。
 *
 * 这里不直接 import state / router / toast：api 是被它们依赖的底层模块，
 * 反向 import 会绕成环。由 main.ts 在启动时注册一次，逻辑写在上层——
 * 那里能同时看到用户状态、路由与提示。
 */
let sessionExpiredHandler: ((path: string) => void) | null = null;

export function onSessionExpired(handler: (path: string) => void): void {
  sessionExpiredHandler = handler;
}

async function sendRequest<T>(path: string, options: RequestOptions, paged: boolean): Promise<T> {
  const url = `${API_ROOT}${path}${buildQuery(options.query)}`;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };

  const method = (options.method ?? (options.json || options.form ? "POST" : "GET")).toUpperCase();
  const isWrite = !["GET", "HEAD", "OPTIONS"].includes(method);

  let body: BodyInit | undefined;
  if (options.form) {
    // multipart 的 Content-Type 必须让浏览器自己带 boundary
    body = options.form;
  } else if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    headers["Content-Type"] = "application/json";
  }

  const csrf = currentCsrfToken();
  if (sessionToken && sessionToken !== csrf && !path.startsWith("/auth/login")) {
    throw new ApiError(409, { code: "CONFLICT", message: "登录状态已改变。请刷新页面，确认当前账号后再操作。" });
  }
  if (isWrite && csrf && !headers["X-CSRF-Token"]) headers["X-CSRF-Token"] = csrf;

  try {
    if (options.form && options.onProgress) {
      // 传输中断后无法确定服务端是否已保存，由上传队列统一决定如何处理。
      const response = await xhrSend(url, { ...options, method, headers }, options.onProgress);
      return await parseResponse(response.status, response.text, response.headers, paged) as T;
    }
    const response = await fetch(url, { method, headers, body, credentials: CREDENTIALS, signal: options.signal });
    return await parseResponse(response.status, await response.text(), response.headers, paged) as T;
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 401 && !options.signal?.aborted) handleSessionExpired(path);
      throw err;
    }
    throw new ApiError(0, {
      code: "NETWORK",
      message: options.signal?.aborted ? "请求已取消" : "网络连接中断，请检查网络后重试。",
    });
  }
}

/** 直链前缀等站点信息由 /site 提供，这里做一次内存缓存。 */
let siteCache: Record<string, unknown> | null = null;

export function cachedSite(): Record<string, unknown> | null {
  return siteCache;
}

export function cacheSite(site: Record<string, unknown>): void {
  siteCache = site;
}
