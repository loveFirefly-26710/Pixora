// 前端构建脚本。
//
// 不引入打包框架：esbuild 一次性把 main.ts 按路由拆分为 ESM 模块，
// 两个 Worker 单独打包（它们要能独立 close，不能混进主包）。
// 产物落在 web/dist，由 pixora-server 用 rust-embed 嵌进二进制——
// 部署时只有一个可执行文件，不需要挂载静态目录。

import { build, context } from "esbuild";
import { cp, mkdir, rm, readdir, stat } from "node:fs/promises";
import { existsSync, watch as watchFiles } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.join(root, "dist");
const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

/** 公共选项：目标浏览器覆盖到 Safari 15（移动端要能跑）。 */
const shared = {
  bundle: true,
  external: ["/firefly.webp"],
  format: "esm",
  target: ["es2022", "safari15", "chrome100", "firefox100"],
  sourcemap: production ? false : "inline",
  minify: production,
  logLevel: "info",
  legalComments: "none",
};

function output(entry) {
  return entry.out === "main"
    ? { outdir, splitting: true, chunkNames: "chunks/[name]-[hash]" }
    : { outfile: path.join(outdir, entry.out + ".js") };
}

const entries = [
  { in: "src/main.ts", out: "main" },
  { in: "src/worker/hash.worker.ts", out: "workers/hash.worker" },
  { in: "src/worker/thumb.worker.ts", out: "workers/thumb.worker" },
];

/**
 * 静态文件：首页、图标与 manifest。
 *
 * 前端只跟后端同源部署，接口走相对路径。
 */
async function copyStatic() {
  await mkdir(outdir, { recursive: true });
  await cp(path.join(root, "src/index.html"), path.join(outdir, "index.html"));
  for (const asset of ["theme-init.js", "favicon.svg", "manifest.webmanifest", "firefly.webp"]) {
    const from = path.join(root, "src", asset);
    if (existsSync(from)) await cp(from, path.join(outdir, asset));
  }
}

/** 计算冷启动进入指定路由的静态依赖并集，避免共享分块重复计入。 */
async function reportRoutes({ outputs }) {
  const entries = new Map(Object.entries(outputs)
    .filter(([file, meta]) => file.endsWith(".js") && meta.entryPoint)
    .map(([file, meta]) => [path.resolve(meta.entryPoint), file]));
  const theme = (await stat(path.join(outdir, "theme-init.js"))).size;
  for (const name of ["login", "plaza", "workspace", "upload", "sharing", "admin-settings"]) {
    const files = new Set();
    function collect(file) {
      if (files.has(file)) return;
      if (!outputs[file]) throw Error("无法定位构建产物 " + file);
      files.add(file);
      for (const imp of outputs[file].imports) {
        if (!imp.external && imp.kind === "import-statement" && imp.path.endsWith(".js")) collect(imp.path);
      }
    }
    for (const source of ["src/main.ts", "src/pages/" + name + ".ts"]) {
      const entry = entries.get(path.join(root, source));
      if (!entry) throw Error("找不到路由脚本入口 " + source);
      collect(entry);
    }
    const bytes = [...files].reduce((sum, file) => sum + outputs[file].bytes, theme);
    console.log("web: " + name + " 首次进入 " + (bytes / 1024).toFixed(1) + " KiB JS，" + (files.size + 1) + " 个脚本");
  }
}

async function run() {
  if (production) await rm(outdir, { recursive: true, force: true });
  await copyStatic();

  if (watch) {
    watchFiles(path.join(root, "src"), (_, name) => {
      if (name && ["index.html","theme-init.js","favicon.svg","manifest.webmanifest","firefly.webp"].includes(name)) {
        copyStatic().catch(error=>console.error("静态资源更新失败",error));
      }
    });
    for (const entry of entries) {
      const ctx = await context({
        ...shared,
        entryPoints: [path.join(root, entry.in)],
        ...output(entry),
      });
      await ctx.watch();
    }
    console.log("web: 监听中（dist/ 为产物目录）");
    return;
  }

  const report = process.argv.includes("--report");
  const [main] = await Promise.all(
    entries.map((entry) =>
      build({
        ...shared,
        metafile: report && entry.out === "main",
        entryPoints: [path.join(root, entry.in)],
        ...output(entry),
      }),
    ),
  );

  if (report) await reportRoutes(main.metafile);
  const produced = await readdir(outdir, { recursive: true });
  const js = produced.filter((file) => file.endsWith(".js"));
  console.log(`web: 构建完成，${js.length} 个脚本文件 → ${outdir}`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
