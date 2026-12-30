// 首绘前定主题：保存过用手动选择，否则跟随系统；避免深色用户先看到一帧白屏。
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem("pixora-theme");
  } catch {
    /* 存储不可用时按系统走 */
  }
  const theme =
    saved === "light" || saved === "dark"
      ? saved
      : window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
})();
