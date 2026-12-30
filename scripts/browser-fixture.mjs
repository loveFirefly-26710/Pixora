// Both browser suites install a fresh instance on loopback. No site credentials are reused.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const web = join(root, "web");
const { chromium } = createRequire(resolve(process.env.PIXORA_PLAYWRIGHT_ROOT || web, "package.json"))("playwright-core");

async function loopbackAddress() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = "127.0.0.1:" + socket.address().port;
  const closed = once(socket, "close");
  socket.close();
  await closed;
  return address;
}

async function waitForServer(child, base) {
  await once(child, "spawn");
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode) throw Error("Test server stopped before startup");
    const res = await fetch(base + "/healthz", { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (res?.ok) return;
    await wait(100);
  }
  throw Error("Test server did not become healthy on loopback");
}

async function install({ page, base, db, token, api }) {
  await page.goto(base + "/#/install");
  // Use the form label so placeholder copy can change independently between releases.
  await page.getByLabel("安装口令", { exact: true }).fill(token, { timeout: 8000 });
  await page.getByRole("button", { name: "继续安装" }).click();
  await page.getByRole("button", { name: "测试连接" }).click({ timeout: 8000 });
  await page.getByText("连接成功", { exact: true }).waitFor({ timeout: 8000 });
  console.log("Install connection check passed");
  await page.goto(base + "/healthz");
  await page.evaluate(() => sessionStorage.clear());
  const user = { email: "ui@example.com", password: randomBytes(16).toString("hex") + "Q4w" };
  const steps = {
    database: { driver: "sqlite", database: db },
    admin: { ...user, site_name: "Pixora" },
    site: { base_url: base, upload_prefix: "images", smtp: null },
    finish: undefined,
  };
  for (const [step, data] of Object.entries(steps)) {
    await api("install/" + step, data, { "X-Install-Token": token });
  }
  return user;
}

function drawSamples(count) {
  const source = document.createElement("canvas");
  const ctx = source.getContext("2d");
  return Array.from({ length: count }, (_, i) => {
    source.width = 420;
    source.height = [320, 520, 240, 410][i % 4];
    const fill = ctx.createLinearGradient(0, 0, 420, source.height);
    fill.addColorStop(0, "hsl(" + (155 + i * 11) + ",60%,80%)");
    fill.addColorStop(1, "hsl(" + (200 + i * 11) + ",55%,44%)");
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, 420, source.height);
    ctx.fillStyle = "#ffffffad";
    ctx.font = "64px sans-serif";
    ctx.fillText("✦ " + (i + 1), 35, 110);
    return source.toDataURL().split(",")[1];
  });
}

export async function withTestSite(check) {
  const bind = await loopbackAddress();
  const base = "http://" + bind;
  const out = join(root, "tmp", "ui-check");
  const bin = process.env.PIXORA_TEST_BIN || join(root, "target", "debug", process.platform === "win32" ? "pixora.exe" : "pixora");
  const embedded = process.env.PIXORA_TEST_EMBEDDED === "1";
  await access(bin);
  if (!embedded) await access(join(web, "dist", "index.html"));
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), "pixora-ui-"));
  const db = join(dir, "pixora.db").replaceAll("\\", "/");
  const token = randomBytes(24).toString("hex");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("PIXORA_")));
  let child;
  let browser;
  try {
    child = spawn(bin, [], {
      cwd: root,
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...env,
        PIXORA_BIND: bind, PIXORA_BASE_URL: base,
        PIXORA_DB_DRIVER: "sqlite", PIXORA_DB_DSN: db, PIXORA_DATA_DIR: dir,
        PIXORA_INSTALL_TOKEN: token, PIXORA_SECURE_COOKIES: "false",
        ...(embedded ? {} : { PIXORA_WEB_DIR: join(web, "dist") }),
      },
    });
    await waitForServer(child, base);
    console.log(embedded ? "Testing embedded assets" : "Testing web/dist");
    const channel = process.env.PIXORA_TEST_BROWSER === "chromium" ? undefined : "chrome";
    browser = await chromium.launch({ channel, headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = [];
    page.on("request", request => {
      if (request.method() === "GET" && request.url() === base + "/api/v1/favorites") {
        problems.push("unbounded favorite read");
      }
    });
    page.on("pageerror", e => problems.push(e.message));
    const api = async (path, data, headers = {}) => {
      const res = await context.request.post(base + "/api/v1/" + path, { data, headers });
      if (!res.ok()) throw Error(path + " returned " + res.status());
      return (await res.json()).data;
    };
    const user = await install({ page, base, db, token, api });

    async function seedImages(count = 12, tags = "") {
      const login = await api("auth/login", user);
      const headers = { "X-CSRF-Token": login.csrf_token };
      const samples = await page.evaluate(drawSamples, count);
      const imageIds = [];
      for (const [i, data] of samples.entries()) {
        const upload = await context.request.post(base + "/api/v1/upload", {
          headers,
          multipart: {
            visibility: "public",
            tags,
            file: { name: "旅途-" + i + ".png", mimeType: "image/png", buffer: Buffer.from(data, "base64") },
          },
        });
        if (!upload.ok()) throw Error("upload " + upload.status());
        imageIds.push((await upload.json()).data.id);
      }
      return { headers, samples, imageIds };
    }

    await check({ base, browser, context, page, db, api, seedImages, out, problems });
    if (problems.length) throw Error(JSON.stringify(problems));
  } finally {
    try {
      await browser?.close();
    } finally {
      if (child?.pid && child.exitCode === null && !child.signalCode) {
        const closed = once(child, "exit");
        child.kill();
        await closed;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
