/**
 * 网格的瀑布流排布。
 *
 * 图片按各自比例出高度之后，同一行里短的那几张下面会空出一块——行高由最高的
 * 那张决定。把行切成 1px 的小格、让每张图按自己的高度跨若干行，下一行就能
 * 紧接着最短的那张排，不再有空洞。
 *
 * 只做这一件事：算出每张图跨几行写进 `grid-row-end`，行高与列数仍由 CSS 管。
 * 列宽变了（窗口缩放、列数设置变了）要重算，所以挂一个 ResizeObserver，
 * 宽度没变就不动 DOM。
 *
 * 高度一律量渲染结果（`.ph` 的 offsetHeight），不按宽高比推算：接口没给尺寸的
 * 图在 CSS 里走 4:3 兜底，按比例算出来的高度和实际画出来的能差出几百像素，
 * 卡片下面就会挂一大块空白。
 */

/** 行高。和 CSS 里 `.igrid { grid-auto-rows }` 保持一致。 */
const ROW_UNIT = 1;

/** 每个网格一份观察器：宽度变了才重算，免得自己动高度又触发观察形成循环。 */
const observers = new WeakMap<HTMLElement, ResizeObserver>();
const lastWidth = new WeakMap<HTMLElement, number>();

function measure(grid: HTMLElement, changed?: HTMLElement[]): void {
  if (grid.classList.contains("library-list")) return;
  const tiles = changed ?? Array.from(grid.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement,
  );
  if (tiles.length === 0) return;

  const styles = getComputedStyle(grid);
  // 行距由「格子比卡片高出的那一截」充当，所以拿列间距当行距用
  const gap = Math.round(Number.parseFloat(styles.columnGap || styles.gap || "0")) || 0;

  // Finish all layout reads before changing row spans.
  const spans = tiles.map(tile => {
    const thumb = tile.querySelector<HTMLElement>(".ph");
    const meta = tile.querySelector<HTMLElement>(".meta");
    const contentHeight = tile.matches(".tile-cell,.px-tile") ? tile.offsetHeight : (thumb?.offsetHeight ?? 0) + (meta?.offsetHeight ?? 0);
    const span = Math.max(
      1,
      Math.ceil(contentHeight / ROW_UNIT) + Math.round(gap / ROW_UNIT),
    );
    return "span " + span;
  });
  tiles.forEach((tile,i)=>{
    const next=spans[i]!;
    if(tile.style.gridRowEnd!==next)tile.style.gridRowEnd=next;
  });
}

/** 排一次，并盯着宽度变化。重复调用是安全的。 */
export function applyMasonry(grid: HTMLElement, changed?: HTMLElement[]): void {
  const width = grid.getBoundingClientRect().width;
  const resized = Math.abs(width - (lastWidth.get(grid) ?? 0)) >= 0.5;
  lastWidth.set(grid, width);
  measure(grid, resized ? undefined : changed);

  if (observers.has(grid) || typeof ResizeObserver !== "function") return;
  const observer = new ResizeObserver(() => {
    const current = grid.getBoundingClientRect().width;
    if (Math.abs(current - (lastWidth.get(grid) ?? 0)) < 0.5) return;
    lastWidth.set(grid, current);
    measure(grid);
  });
  observer.observe(grid);
  observers.set(grid, observer);
}

const scheduled = new WeakSet<HTMLElement>();
export function scheduleMasonry(grid: HTMLElement):void {
  if(scheduled.has(grid))return;
  scheduled.add(grid);
  requestAnimationFrame(()=>{
    scheduled.delete(grid);
    if(grid.isConnected)applyMasonry(grid);
  });
}
