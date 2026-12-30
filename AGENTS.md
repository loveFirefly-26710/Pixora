# Pixora 开发入口

[项目交接技术文档](docs/agent-handoff.md)收录业务路径、模块职责、数据约束、权限矩阵、故障定位和发布回退。[验收记录](docs/redevelopment.md)区分已验证项与待现场验收项。

## 第一次打开仓库

- 在仓库根目录执行 `git status --short --branch` 和 `git diff --stat`。用 `git ls-files --others --exclude-standard` 检查是否还有未跟踪的模块、迁移与测试。
- 服务入口在 `crates/pixora-server/src/main.rs`，HTTP 路由在同目录的 `app.rs`。前端从 `web/src/main.ts` 进入，按哈希路由懒加载 `web/src/pages`。项目用 TypeScript、原生 DOM、esbuild 和 Rust 工作区。
- Windows 在仓库根执行 `pwsh -NoProfile -File scripts/dev.ps1 -Port 8181`。该脚本在 `tmp/dev-8181` 使用独立 SQLite，访问 `http://127.0.0.1:8181/#/install`。`-Check` 只做启动检查。已有完整缓存可加 `-Offline`。
- 先构建 `web/dist`，再编译服务端。开发时用 `PIXORA_WEB_DIR` 指向产物，发布包内嵌产物。编辑 `web/src`，重新生成 `dist`。
- 业务数据、令牌、密钥和备份保留在各自的运行环境。调试和故障复现用隔离实例，输出日志时去掉凭证。

## 最常用的定位点

| 想改什么 | 从哪里读起 |
|---|---|
| 广场与自动漫游 | `web/src/pages/plaza.ts`、`core/roaming.ts`、`ui/plaza-hero.ts`、`styles/plaza.css`，服务端 `routes/public.rs` |
| 图库与上传 | `web/src/pages/workspace.ts`、`albums.ts`、`web/src/upload/queue.ts`，服务端 `routes/catalog.rs`、`routes/upload.rs` |
| 会话与权限 | `web/src/core/api.ts`、`crates/pixora-server/src/http.rs`、`routes/mod.rs`、`pixora-core/src/auth.rs` |
| 图片直链、分享、外部 API | `direct.rs`、`routes/sharing.rs`、`routes/share_management.rs`、`routes/v2.rs`，见[接口契约](docs/api-contract.md) |
| SQL 与后台任务 | `crates/pixora-repo/src/db.rs`、`migrations/{sqlite,postgres,mysql}`、`crates/pixora-queue/src`、`routes/vault` |

## 常用验证

```powershell
npm.cmd --prefix web ci
npm.cmd --prefix web run typecheck
npm.cmd --prefix web test
npm.cmd --prefix web run build:report
$env:PIXORA_TEST_DB_DSN = "sqlite://temporary.db"
cargo test --locked --workspace
cargo build --locked -p pixora-server
npm.cmd --prefix web run test:plaza
npm.cmd --prefix web run test:plaza-load
npm.cmd --prefix web run test:ui -- --share-load
```

浏览器脚本默认使用已安装的 Chrome，自建临时服务并清理，截图在 `tmp/ui-check`。最后两项使用 Node 24 的 SQLite 模块。负载测试在临时库生成 5 万条记录，单独运行便于比较延迟。更多选项、备份冒烟和实际部署步骤见[调试与部署](docs/debug-deploy.md)。
