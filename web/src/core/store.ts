/** 本地仅保存当前账号的上传选项。不沿用无法确认归属的旧版全局设置。 */
const LS_SETTINGS_KEY = "pixora.upload.settings";
const LS_VIEW_KEY = "pixora.albums.view";
const LS_PLAZA_COLUMNS = "pixora.plaza.columns";
const LS_PLAZA_AUTO = "pixora.plaza.auto";
const LS_ANNOUNCEMENT_ACK = "pixora.announcement.acked";
/** 本次浏览器会话里已经弹过的公告版本；存 sessionStorage，关标签页即清。 */
const SS_ANNOUNCEMENT_SHOWN = "pixora.announcement.shown";

export interface StoredUploadSettings {
  albumId: number | null;
  tags: string;
  visibility: "public" | "private";
  concurrency: number;
}

function normalizeSettings(input: unknown): StoredUploadSettings | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Partial<StoredUploadSettings>;
  const visibility = raw.visibility === "public" ? "public" : "private";
  const concurrency = Number.isSafeInteger(raw.concurrency) && Number(raw.concurrency) > 0 ? Number(raw.concurrency) : 1;
  return {
    albumId: typeof raw.albumId === "number" ? raw.albumId : null,
    tags: typeof raw.tags === "string" ? raw.tags : "",
    visibility,
    concurrency,
  };
}

/** 同步读取本人设置，首屏就能显示正确的可见性和并发数。 */
export function loadLocalUploadSettings(uid: string): StoredUploadSettings | null {
  try {
    const text = localStorage.getItem(LS_SETTINGS_KEY + "." + uid);
    if (!text) return null;
    return normalizeSettings(JSON.parse(text));
  } catch {
    return null;
  }
}

export function saveLocalUploadSettings(uid: string, settings: StoredUploadSettings): void {
  try {
    localStorage.setItem(LS_SETTINGS_KEY + "." + uid, JSON.stringify(settings));
  } catch {
    /* 存储写满或被禁用：保留本次选择，下次使用默认值 */
  }
}

// ---------- 视图偏好 ----------

/** 网格和列表共用一个本地视图偏好。 */
export function loadViewPreference(): "grid" | "list" {
  try {
    return localStorage.getItem(LS_VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

export function saveViewPreference(view: "grid" | "list"): void {
  try {
    localStorage.setItem(LS_VIEW_KEY, view);
  } catch {
    /* 同上，偏好丢了大不了回到默认值 */
  }
}

// ---------- 广场列数 ----------

/** 广场列数偏好。没设过时用管理员配置的默认值。 */
export function loadPlazaColumns(fallback: number): number {
  try {
    const raw = Number(localStorage.getItem(LS_PLAZA_COLUMNS));
    if (Number.isInteger(raw) && raw >= 2 && raw <= 6) return raw;
  } catch {
    /* 隐私模式下读不到就用默认值 */
  }
  return Math.min(6, Math.max(2, Math.round(fallback) || 3));
}

export function savePlazaColumns(columns: number): void {
  try {
    localStorage.setItem(LS_PLAZA_COLUMNS, String(columns));
  } catch {
    /* 偏好丢了大不了下一刷新回到后台默认值 */
  }
}

/** 自动漫游开关偏好；null 表示用户还没选过。 */
export function loadPlazaAuto(): boolean | null {
  try {
    const raw = localStorage.getItem(LS_PLAZA_AUTO);
    if (raw === "0") return false;
    if (raw === "1") return true;
  } catch {
    /* 读不到就按默认开启 */
  }
  return null;
}

export function savePlazaAuto(enabled: boolean): void {
  try {
    localStorage.setItem(LS_PLAZA_AUTO, enabled ? "1" : "0");
  } catch {
    /* 偏好丢了大不了下次回到默认开启 */
  }
}

// ---------- 首页公告 ----------

/** 用户确认过的公告版本。内容变了版本就变，会重新弹一次。 */
export function announcementAcknowledged(version: string): boolean {
  try {
    return localStorage.getItem(LS_ANNOUNCEMENT_ACK) === version;
  } catch {
    return false;
  }
}

export function acknowledgeAnnouncement(version: string): void {
  try {
    localStorage.setItem(LS_ANNOUNCEMENT_ACK, version);
  } catch {
    /* 存不进去也不影响看公告，只是下次还会弹 */
  }
}

/**
 * 本次会话是否已经弹过这个版本的公告。
 *
 * 用户会话期间只在第一次进首页时弹；关掉标签页（或换新会话）后，
 * 同一个版本会再提示一次，除非上次勾了「不再提示」。
 */
export function announcementShownThisSession(version: string): boolean {
  try {
    return sessionStorage.getItem(SS_ANNOUNCEMENT_SHOWN) === version;
  } catch {
    return false;
  }
}

export function markAnnouncementShown(version: string): void {
  try {
    sessionStorage.setItem(SS_ANNOUNCEMENT_SHOWN, version);
  } catch {
    /* sessionStorage 被禁用时退化为每次进入都提示，不影响阅读 */
  }
}
