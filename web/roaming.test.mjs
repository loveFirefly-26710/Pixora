import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";

const result = await build({
  entryPoints: ["src/core/roaming.ts"],
  write: false, bundle: true, format: "iife", globalName: "roam",
});

function fixture() {
  const document = new EventTarget();
  const window = new EventTarget();
  let now = 0;
  let seq = 0;
  const timers = new Map();
  window.setTimeout = (fn, interval) => {
    timers.set(++seq, { fn, due: now + interval });
    return seq;
  };
  window.clearTimeout = id => timers.delete(id);
  const api = runInNewContext(result.outputFiles[0].text + "\nroam", {
    window, document, AbortController, performance: { now: () => now },
  });
  // 模拟主线程忙碌后只收到一次回调，不人为补齐每个秒数。
  async function advance(ms) {
    now += ms;
    const due = [...timers.entries()].filter(([, t]) => t.due <= now);
    for (const [id, timer] of due) {
      if (timers.delete(id)) timer.fn();
    }
    await setImmediate();
  }
  const paints = [];
  const calls = [];
  const start = (settings = {}) => api.startRoaming({
    seconds: 5, blocked: () => false,
    paint: (sec, phase) => paints.push([sec, phase]),
    refresh: async signal => { calls.push(signal); return true; },
    ...settings,
  });
  return { ...api, document, window, advance, timers, paints, calls, start };
}

test("滚动与刚停止滚动不会跳过截止时间，主线程延迟也只补一轮", async () => {
  const t = fixture();
  const stop = t.start();
  await t.advance(4110);
  assert.deepEqual(t.paints.at(-1), [1, "countdown"]);
  for (const kind of ["wheel", "scroll", "touchmove"]) t.window.dispatchEvent(new Event(kind));
  await t.advance(890);
  assert.equal(t.calls.length, 1);
  assert.deepEqual(t.paints.at(-1), [5, "countdown"]);
  await t.advance(21800);
  assert.equal(t.calls.length, 2);
  assert.equal(t.timers.size, 1);
  stop();
  assert.equal(t.timers.size, 0);
});

test("翻页、弹窗和后台均保留到期任务，解除后不重新等一整轮", async () => {
  const t = fixture();
  let blocked = true;
  const stop = t.start({ blocked: () => blocked });
  await t.advance(5000);
  assert.deepEqual(t.paints.at(-1), [0, "pending"]);
  assert.equal(t.calls.length, 0);
  blocked = false;
  await t.advance(250);
  assert.equal(t.calls.length, 1);
  t.document.hidden = true;
  t.document.dispatchEvent(new Event("visibilitychange"));
  await t.advance(15000);
  assert.equal(t.calls.length, 1);
  assert.equal(t.timers.size, 0);
  t.document.hidden = false;
  t.document.dispatchEvent(new Event("visibilitychange"));
  await t.advance(0);
  assert.equal(t.calls.length, 2);
  stop();
  t.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(t.timers.size, 0);
});

test("慢请求期间不并发刷新，暂停后不能被晚到的请求重启", async () => {
  const t = fixture();
  let release;
  const stop = t.start({ refresh: signal => {
    t.calls.push(signal);
    return new Promise(resolve => { release = resolve; });
  } });
  await t.advance(5000);
  await t.advance(30000);
  t.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(t.calls.length, 1);
  assert.equal(t.paints.at(-1)[1], "refreshing");
  stop();
  assert.ok(t.calls[0].aborted);
  release(true);
  await t.advance(30000);
  assert.equal(t.calls.length, 1);
  assert.equal(t.timers.size, 0);
});

test("自动刷新失败尊重 Retry-After，成功后恢复配置间隔", async () => {
  const t = fixture();
  let attempts = 0;
  const stop = t.start({ refresh: async () => {
    if (++attempts === 1) throw { retryAfter: 13 };
    return true;
  } });
  await t.advance(5000);
  assert.deepEqual(t.paints.at(-1), [13, "retry"]);
  await t.advance(12000);
  assert.equal(attempts, 1);
  await t.advance(1000);
  assert.equal(attempts, 2);
  assert.deepEqual(t.paints.at(-1), [5, "countdown"]);
  stop();
});

test("关闭漫游不调度任务", async () => {
  const t = fixture();
  for (const seconds of [0, NaN, -2]) t.start({ seconds });
  await t.advance(60000);
  assert.equal(t.timers.size + t.calls.length + t.paints.length, 0);
});

test("种子重复或多条记录共用同一原图时，首图优先变化并保持分页集合", () => {
  const { orderRoamPage } = fixture();
  for (const urls of [[], ["a"], ["a","b"], ["a","a","c"], ["a","b","c","d"]]) {
    const page = urls.map((url, id) => ({id, url}));
    const next = orderRoamPage(page, page, "a");
    assert.deepEqual([...next].map(i => i.id).sort(), page.map(i => i.id).sort());
    if (new Set(urls).size > 1) assert.notEqual(next[0].url, "a");
    if (page.length > 1 && new Set(urls).size === urls.length) {
      assert.ok(next.every((item, i) => item.id !== i));
    }
    assert.deepEqual(page.map(i => i.url), urls);
  }
});
