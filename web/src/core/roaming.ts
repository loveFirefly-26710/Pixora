import type { ImageItem } from "./types";

export type RoamPhase = "countdown" | "pending" | "refreshing" | "retry";

interface RoamOptions {
  seconds: number;
  blocked: () => boolean;
  paint: (seconds: number, phase: RoamPhase) => void;
  /** 返回 false 表示请求期间打开了预览，待关闭后补上这一轮。 */
  refresh: (signal: AbortSignal) => Promise<boolean>;
}

/**
 * 按实际截止时间计时。到期只保留一次待刷新任务，滚动不改变截止时间。
 * 请求结束后再开始下一轮，暂停、排序切换和路由离开都可以取消在途请求。
 */
export function startRoaming({ seconds, blocked, paint, refresh }: RoamOptions): () => void {
  if (!Number.isFinite(seconds) || seconds <= 0) return () => {};
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  let due = performance.now() + seconds * 1000;
  let timer = 0;
  let running = false;
  let retry = false;

  function schedule(delay: number) {
    window.clearTimeout(timer);
    timer = window.setTimeout(tick, delay);
  }

  function tick() {
    if (signal.aborted || running) return;
    window.clearTimeout(timer);
    // 后台不轮询，返回前台时用同一截止时间判断是否需要马上换图。
    if (document.hidden) return;
    const left = due - performance.now();
    if (left > 0) {
      const count = Math.ceil(left / 1000);
      paint(count, retry ? "retry" : "countdown");
      schedule(Math.max(1, Math.ceil(left - (count - 1) * 1000)));
    } else if (blocked()) {
      paint(0, "pending");
      schedule(250);
    } else {
      void run();
    }
  }

  async function run() {
    running = true;
    paint(0, "refreshing");
    try {
      if (await refresh(signal)) {
        retry = false;
        due = performance.now() + seconds * 1000;
      }
    } catch (error) {
      // 失败时保留画面，服务端要求的等待时间优先，避免无限快速重试。
      const after = Number((error as { retryAfter?: number } | null)?.retryAfter);
      retry = true;
      due = performance.now() + Math.max(seconds, Number.isFinite(after) ? after : 0) * 1000;
    } finally {
      running = false;
      if (!signal.aborted) tick();
    }
  }

  document.addEventListener("visibilitychange", tick);
  tick();
  return () => {
    lifecycle.abort();
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}

/**
 * 同一张图片可有多个上传记录。优先让首图和当前预览不同，再减少原位重复。
 * 只在返回的这一页内旋转，不改变下一页的种子或偏移量。
 */
export function orderRoamPage(
  page: ImageItem[],
  previous: readonly ImageItem[],
  featuredUrl: string | undefined,
): ImageItem[] {
  if (page.length < 2) return page;
  let best = 0;
  let bestCost = Infinity;
  // 广场每页 24 张。通常偏移 0 就满足要求，重复的响应无需再请求一次。
  const current = previous[0];
  const first = current ? page.findIndex(item => item.id === current.id) : -1;
  // 深度浏览时种子固定，依次从上次首图的下一项开始，避免只在两张图间反复切换。
  const start = page.length === previous.length &&
    page.every((item, i) => item.id === previous[(i - first + page.length) % page.length]?.id)
      ? (first + 1) % page.length : 0;
  for (let attempt = 0; attempt < page.length; attempt++) {
    const offset = (start + attempt) % page.length;
    let cost = page[offset].url === featuredUrl ? page.length + 1 : 0;
    for (let i = 0; i < page.length; i++) {
      if (page[(offset + i) % page.length].url === previous[i]?.url) cost++;
    }
    if (cost < bestCost) {
      best = offset;
      bestCost = cost;
    }
    if (cost === 0) break;
  }
  return best === 0 ? page : [...page.slice(best), ...page.slice(0, best)];
}
