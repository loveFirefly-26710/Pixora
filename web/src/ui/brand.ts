/**
 * 品牌标记与主题图标。
 *
 * 银白发饰、薄荷色缎带与四角星扣。
 */

import { h } from "../core/dom";

/** 四片薄翼的路径。顶栏图标与默认头像共用这一份，避免两个地方各画一遍再慢慢走样。 */


export const FIREFLY_MARK = '<img width="32" height="32" alt="" src="/favicon.svg?wing=2">';
export const BUILTIN_AVATAR = "/favicon.svg?wing=2";

export const SUN_ICON = `<svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true" focusable="false">
  <circle cx="12" cy="12" r="4"/>
  <path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42"/>
</svg>`;

export const MOON_ICON = `<svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
  <path d="M20 14.5A8 8 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z"/>
</svg>`;

/**
 * 品牌锁定组合：翼标 + 站名 + 一行很小的英文副标。
 *
 * 站名走 `[data-brand]`，state.applySiteIdentity 改了名字之后这个节点
 * 会跟着更新；默认的 Pixora 保留双色写法。
 */
export function brandLockup(name: string, sub = "FIREFLY ARCHIVE"): HTMLElement {
  const label =
    name === "Pixora"
      ? h("span.logo-name", { html: "Pi<em>x</em>ora" })
      : h("span.logo-name", null, h("span", { "data-brand": "1", text: name }));

  return h(
    "span.logo-lockup",
    null,
    h("span.logo-mark", { html: FIREFLY_MARK }),
    h("span.logo-text", null, label, h("span.logo-sub", { text: sub })),
  );
}
