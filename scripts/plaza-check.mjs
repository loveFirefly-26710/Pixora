// Real browser regressions for deadline, wheel, focus and multi-page masonry behavior.
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { withTestSite } from "./browser-fixture.mjs";

await withTestSite(async ({ base, browser, context, seedImages, out, problems }) => {
  const { headers } = await seedImages(54, "旅行,街景,夜色");
  const plazaPattern = "**/api/v1/plaza?**";
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  page.setDefaultTimeout(8000);
  page.on("pageerror", err => problems.push(err.message));
  const isPlaza = url => url.startsWith(base + "/api/v1/plaza?");
  const requests = [];
  page.on("request", req => {
    if (isPlaza(req.url())) requests.push(new URL(req.url()).searchParams);
  });
  const auto = page.locator("button.auto-roam");
  const sort = page.getByLabel("排序方式", { exact: true });
  const lastSecond = () => page.locator(".auto-label").filter({ hasText: /· 1 秒$/ }).waitFor();
  const snapshot = () => page.evaluate(() => ({
    hero: document.querySelector(".hero-artwork > img:last-of-type")?.src,
    ids: [...document.querySelectorAll(".igrid .tile")].map(tile => tile.dataset.imageId),
    y: scrollY,
  }));
  const ready = () => page.waitForFunction(() => {
    const picture = document.querySelector(".hero-artwork > img:last-of-type");
    const grid = document.querySelector(".plaza-pad .igrid:not([aria-busy])");
    return picture?.naturalWidth && !picture.classList.contains("hero-img-enter") &&
      grid?.querySelectorAll(".tile[data-image-id]").length >= 24 &&
      picture.dataset.imageId === grid.querySelector(".tile")?.dataset.imageId;
  });
  const changed = async before => {
    await page.waitForFunction(old => {
      const picture = document.querySelector(".hero-artwork > img:last-of-type");
      return picture?.naturalWidth && !picture.classList.contains("hero-img-enter") &&
        picture.src !== old && !!document.querySelector('.igrid .tile[data-image-id="' + picture.dataset.imageId + '"]');
    }, before.hero, { timeout: 2700 });
    const after = await snapshot();
    assert.notDeepEqual(after.ids, before.ids);
    assert.equal(new Set(after.ids).size, after.ids.length, "duplicate tiles");
    return after;
  };
  async function screen(width, theme) {
    await page.setViewportSize({ width, height: width < 700 ? 844 : 900 });
    await page.evaluate(value => {
      localStorage.setItem("pixora-theme", value);
      localStorage.setItem("pixora.plaza.auto", "1");
    }, theme);
    await page.reload({ waitUntil: "networkidle" });
    await ready();
    await page.locator(".plaza-tag-toggle").waitFor();
    await wait(400);
    assert.equal(await auto.getAttribute("aria-pressed"), "true");
    const stats = await page.evaluate(() => {
      const actions = document.querySelector(".plaza-hero-actions");
      const tools = document.querySelector(".plaza-toolbar");
      const buttons = [...actions.children, ...tools.children].filter(el => el.offsetWidth);
      return {
        extra: document.documentElement.scrollWidth - innerWidth,
        clips: buttons.filter(el => el.tagName === "BUTTON" && el.scrollWidth > el.clientWidth + 1)
          .map(el => el.textContent),
        rows: new Set(buttons.filter(el => el.parentNode === tools && !el.matches("form"))
          .map(el => Math.round(el.getBoundingClientRect().top))).size,
        first: document.querySelector(".igrid .tile").getBoundingClientRect().top,
      };
    });
    console.log("plaza", width, theme, stats);
    if (stats.extra > 1 || stats.clips.length || stats.first >= 820 || stats.rows > 1) {
      problems.push("plaza layout " + width + " " + JSON.stringify(stats));
    }
    await page.screenshot({ path: join(out, "plaza-" + width + "-" + theme + ".png") });
  }
  await page.goto(base + "/#/plaza");
  await ready();
  assert.equal(await page.getByText("维护中只读").count(), 0);
  await page.getByRole("button", { name: "登录上传" }).waitFor();
  await page.mouse.move(610, 700);

  for (const behavior of ["wheel", "just stopped"]) {
    await lastSecond();
    const before = await snapshot();
    const count = requests.length;
    if (behavior === "wheel") {
      for (let i = 0; i < 10; i++) {
        await page.mouse.wheel(0, 32);
        await wait(145);
      }
    } else {
      await wait(400);
      await page.mouse.wheel(0, 135);
    }
    const after = await changed(before);
    assert.equal(requests.length, count + 1, behavior + " missed/duplicated request");
    assert.ok(after.y > before.y, behavior + " restored stale scroll position");
    console.log("roam", behavior, "passed", before.y, "->", after.y);
  }

  // 可选长测。在真实的 5 秒周期内交替持续滚动和滚动后停下。
  if (process.argv.includes("--cycles")) {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await auto.focus();
    await page.keyboard.press("Space");
    assert.equal(await auto.getAttribute("aria-pressed"), "false");
    await page.reload();
    await ready();
    assert.equal(await auto.getAttribute("aria-pressed"), "false", "pause lost on reload");
    const pausedAt = requests.length;
    await wait(5400);
    assert.equal(requests.length, pausedAt, "unexpected refresh during pause");

    await auto.focus();
    await page.keyboard.press("Enter");
    assert.equal(await auto.getAttribute("aria-pressed"), "true");
    for (let cycle = 1; cycle <= 12; cycle++) {
      await lastSecond();
      const prior = await snapshot();
      const direction = cycle % 4 < 2 ? 1 : -1;
      for (let j = 0; j < (cycle % 2 ? 10 : 2); j++) {
        await page.mouse.wheel(0, direction * 25);
        await wait(125);
      }
      const current = await changed(prior);
      await wait(850); // 旧预览在过渡结束后应被清除。
      assert.equal(requests.length, pausedAt + cycle, "missed or repeated a deadline");
      assert.equal(current.ids.length, 24, "unexpected first page size");
      assert.equal(await page.locator(".hero-artwork > img").count(), 1);
      assert.ok(await auto.evaluate(button => document.activeElement === button), "keyboard focus lost");
    }
    await page.keyboard.press("Space");
    await wait(5400);
    assert.equal(requests.length, pausedAt + 12, "continued to refresh after keyboard pause");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.keyboard.press("Enter");
    assert.equal(await auto.getAttribute("aria-pressed"), "true");
    console.log("roam 12/12 cycles, preview cleanup, pause on reload and keyboard focus passed");
  }

  await lastSecond();
  const beforeViewer = await snapshot();
  await page.locator(".igrid .tile").first().click();
  await page.locator(".lb").waitFor();
  await wait(1450);
  assert.equal((await snapshot()).hero, beforeViewer.hero, "preview changed behind lightbox");
  await page.keyboard.press("Escape");
  await changed(beforeViewer);
  console.log("roam pending while viewing passed");

  await auto.click();
  assert.equal(await auto.getAttribute("aria-pressed"), "false");
  await sort.selectOption("new");
  await auto.waitFor({ state: "hidden" });
  await sort.selectOption("shuffle");
  await auto.waitFor();
  assert.equal(await auto.getAttribute("aria-pressed"), "false");
  await auto.click();
  await page.locator(".igrid .tile").first().waitFor();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction(() => document.querySelectorAll(".igrid .tile").length >= 48);
  await page.locator(".igrid .tile").nth(34).evaluate(el => el.scrollIntoView({ block: "center" }));
  await wait(450);
  const deep = await snapshot();
  const oldNodes = await page.locator('[data-batch="1"] img').elementHandles();
  const deepAfter = await changedAfterDeadline(deep);
  const reused = await page.evaluate(nodes => nodes.filter(node => node.isConnected).length, oldNodes);
  for (const old of oldNodes) await old.dispose();
  assert.ok(reused >= 20, "recreated " + (oldNodes.length - reused) + " unchanged thumbnails");
  assert.ok(deep.y > 2000);
  assert.ok(Math.abs(deepAfter.y - deep.y) < 4, "jumped while viewing second page");
  assert.equal(deepAfter.ids.length, deep.ids.length);
  assert.deepEqual(deepAfter.ids.slice(0, 24), deep.ids.slice(0, 24));
  assert.equal(requests.at(-1).get("page"), "2");
  assert.equal(requests.at(-1).get("seed"), requests.at(-2).get("seed"));
  console.log("roam deep scroll passed", deepAfter.ids.length, "tiles at", deepAfter.y, "reused", reused);

  // Start fetching page 2, then move to page 1 while the response is held.
  let resume;
  const continueResponse = new Promise(resolve => { resume = resolve; });
  await page.route(plazaPattern, async route => {
    const response = await route.fetch();
    await continueResponse;
    await route.fulfill({ response });
  }, { times: 1 });
  const start = requests.length;
  await auto.filter({ hasText: "正在换图" }).waitFor();
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await wait(150);
  resume();
  const moved = await changed(deepAfter);
  assert.deepEqual(requests.slice(start).map(p => p.get("page")), ["2", "1"]);
  assert.equal(moved.y, 0);
  assert.deepEqual(moved.ids.slice(24), deepAfter.ids.slice(24));
  console.log("roam caught up after scrolling across pages during a slow request");

  async function changedAfterDeadline(before) {
    await lastSecond();
    return changed(before);
  }

  await auto.click();
  const held = await snapshot();
  const heldCount = requests.length;
  await wait(5350);
  assert.equal(requests.length, heldCount);
  assert.equal((await snapshot()).hero, held.hero);
  await auto.click();
  await page.route(plazaPattern, route => route.fulfill({
    status: 503, json: { error: { code: "MAINTENANCE", message: "稍后重试" } },
  }), { times: 1 });
  await auto.filter({ hasText: "重试" }).waitFor();
  assert.deepEqual((await snapshot()).ids, held.ids);
  await changedAfterDeadline(held);
  console.log("roam pause, failed request and recovery passed");

  let release;
  const slow = new Promise(resolve => { release = resolve; });
  await page.route(plazaPattern, async route => {
    const response = await route.fetch();
    await slow;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  await auto.filter({ hasText: "正在换图" }).waitFor();
  await sort.selectOption("new");
  await page.locator(".igrid .tile").first().waitFor();
  const manual = await snapshot();
  release();
  await wait(600);
  assert.deepEqual((await snapshot()).ids, manual.ids, "stale refresh replaced a manual sort");
  await auto.waitFor({ state: "hidden" });
  await sort.selectOption("shuffle");
  await auto.click();
  await page.locator(".igrid .tile").first().waitFor();
  assert.equal(await auto.getAttribute("aria-pressed"), "false");
  console.log("roam manual sort wins over late response passed");

  // The branded placeholder must never count as a photograph, even when served from cache.
  await page.route(plazaPattern, async route => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.data[0], { url: base + "/test-missing.png", thumb_url: null, has_thumb: false });
    await route.fulfill({ response, json });
  }, { times: 1 });
  await page.route("**/test-missing.png*", route => route.fulfill({ status: 404, body: "" }));
  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("预览暂不可用", { exact: true }).waitFor();
  assert.equal(await page.locator(".hero-artwork img").count(), 0);
  assert.equal(await page.locator(".hero-frame").getAttribute("aria-busy"), null);
  await page.getByRole("button", { name: "换一批", exact: true }).click();
  await ready();
  assert.equal(await page.locator(".hero-preview-error").count(), 0);
  console.log("roam missing picture, placeholder and manual recovery passed");

  for (const [width, theme] of [[320,"light"],[360,"light"],[390,"dark"],[768,"light"],[1024,"dark"],[1366,"light"]]) {
    await screen(width, theme);
  }
  await page.getByRole("button", {name:"标签",exact:true}).click();
  await page.getByLabel("查找标签").fill("夜");
  await page.getByRole("button",{name:/夜色 54/}).click();
  await page.getByRole("heading",{name:"搜索结果"}).waitFor();
  assert.equal(await auto.count(), 0);
  await page.getByRole("link",{name:"清除筛选"}).click();
  await auto.waitFor();
  if (await auto.getAttribute("aria-pressed") === "false") await auto.click();
  await lastSecond();
  await page.goto(base + "/#/login");
  await page.getByPlaceholder('name@example.com').first().waitFor();
  const beforeLeave = requests.length;
  await wait(1500);
  assert.equal(requests.length, beforeLeave, "request continued after leaving plaza");
  console.log("roam filters and route cleanup passed");

  await page.goto(base + "/#/plaza");
  await ready();
  const original = await snapshot();
  assert.ok(original.ids.length >= 24 && original.hero && !original.hero.includes("favicon"));
  let resolveHungRequest;
  const hungRequest = new Promise(resolve => { resolveHungRequest = resolve; });
  await page.route(plazaPattern, async route => {
    await hungRequest;
    await route.abort().catch(() => {});
  }, { times: 1 });
  try {
    await auto.filter({ hasText: "重试" }).waitFor({ timeout: 30000 });
    assert.deepEqual((await snapshot()).ids, original.ids);
  } finally {
    resolveHungRequest();
  }
  await changedAfterDeadline(original);
  console.log("roam timeout, retained preview and recovery passed");

  const closePlaza = await context.request.put(base + "/api/v1/admin/settings", {
    headers, data: { site: { plaza_public: false } },
  });
  assert.ok(closePlaza.ok(), "changing plaza access failed");
  await page.getByRole("link", { name: "登录后查看" }).waitFor();
  assert.equal(await page.locator(".igrid .tile, .hero-frame-inner img, .auto-roam").count(), 0);
  const stopped = requests.length;
  await wait(5350);
  assert.equal(requests.length, stopped, "kept requesting after access was revoked");
  console.log("revoked public access cleared the preview and stopped roaming");
  await page.close();
});
