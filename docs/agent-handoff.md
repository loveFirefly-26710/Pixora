# Pixora 项目交接技术文档

更新于 2026-12-30 · 源码版本 `0.1.11` · 本地分支 `master`、`feat/ui-redesign`

Pixora 是自托管图库。个人用户上传和整理图片，生成可撤销的分享链接，或将指定图片设为公开。访客在广场搜索、浏览和预览。团队成员按授权处理共享图片。管理员维护账号、存储、站点规则、内容审核和备份。

**先核对版本。** `dbd9427` 是上一版 `0.1.10`。本地两个分支的 `0.1.11` 归档提交包含本次重构、迁移与回归脚本。接手时用 `git status --short --branch`、`git diff --stat` 和 `git ls-files --others --exclude-standard` 检查后续改动。如从源码压缩包接手，请解压到独立目录，核对 `Cargo.toml` 中的工作区版本后按下方脚本启动。

[五分钟启动](#五分钟启动) · [按任务找代码](#按任务找代码) · [广场自动漫游](#广场自动漫游) · [权限和隐私](#权限和隐私) · [存储和数据](#存储和数据) · [验证与排障](#验证与排障) · [发布交接](#发布交接)

## 五分钟启动

本地验证使用 PowerShell 7、Node.js 24、Rust 稳定工具链、MSVC 和 Chrome。首次安装依赖和编译 Rust 可能耗时较长。从仓库根目录运行。

```powershell
git status --short --branch
npm.cmd --prefix web ci
pwsh -NoProfile -File scripts/dev.ps1 -Port 8181
```

1. [开发脚本](../scripts/dev.ps1)为进程设置独立配置，使用 `127.0.0.1:8181` 与 `tmp/dev-8181/pixora.db`。端口变更后目录也会变化。`-Check` 用于检查能否启动，`-Offline` 适用于本机缓存完整的情况。
2. 另开终端用 `Invoke-RestMethod http://127.0.0.1:8181/healthz` 试探服务。在本机打开 [安装向导](http://127.0.0.1:8181/#/install)，首次安装时从该实例目录的 `install.token` 取口令。测试连接、创建管理员并填写相同的站点地址。已有实例可直接登录。
3. 前端监听用 `npm.cmd --prefix web run dev`，修改后刷新。Rust 变更需重新编译和启动，Windows 上先停占用 `pixora.exe` 的进程。完整验证前停止监听，避免同时写 `web/dist`。
4. 要快速复现漫游问题，可以直接运行下文的浏览器脚本。脚本自己安装站点、创建合成图片并清理临时实例，无需向开发库导入样本。

在 Linux 或 macOS 下将 `npm.cmd` 换为 `npm`。跨平台构建顺序是 `npm --prefix web ci`、`npm --prefix web run build`、`cargo build --locked -p pixora-server`。手动启动前显式指定隔离数据目录、数据库和回环地址。裸启动默认监听 `0.0.0.0:8080`，默认数据目录为 `./data`。

## 系统怎样启动

```mermaid
flowchart TD
    A[浏览器和 Web Worker] --> B[同源 Pixora HTTP 服务]
    B --> C[网页接口 V1]
    B --> D[外部接口 V2]
    B --> E[静态资源和图片直链]
    C --> F[AppState 业务服务]
    D --> F
    E --> F
    F --> G[仓储与 SQLx]
    G --> H[(SQLite / PostgreSQL / MySQL)]
    F --> I[存储注册表和对象驱动]
    J[队列与定时任务] --> F
```

1. [main.rs](../crates/pixora-server/src/main.rs) 读取 [Config](../crates/pixora-core/src/config.rs)。[AppState::bootstrap](../crates/pixora-core/src/lib.rs) 连接数据库并执行迁移，加载站点设置和存储服务。如果发现待恢复任务，启动期会先处理，再重新初始化应用状态。
2. 同一进程运行 HTTP 服务、[队列](../crates/pixora-queue/src/lib.rs)、备份计划与团队过期处理。队列负责缩略图、邮件、清理和对账等。备份调度每 60 秒检查一次，团队过期每 300 秒检查一次。多副本部署前需评估任务重复执行、共享目录和并发恢复。
3. [app.rs](../crates/pixora-server/src/app.rs) 连接 `/healthz`、`/api/v1`、`/api/v2` 及资源回退。认证、CSRF、客户端地址和错误响应看 [http.rs](../crates/pixora-server/src/http.rs)。IP、维护模式和权限检查也在 [routes/mod.rs](../crates/pixora-server/src/routes/mod.rs)。部分后台功能在路由内直接访问仓储。
4. [main.ts](../web/src/main.ts) 注册哈希路由，前端 [state.ts](../web/src/core/state.ts) 并行载入 `/site`、`/me`。[router.ts](../web/src/core/router.ts) 管理页面挂载、进入条件与取消信号。`#/` 在个人站模式下根据登录状态跳转，`#/plaza` 直接进入广场。
5. [build.mjs](../web/build.mjs) 生成 `main.js`、样式、哈希分块和两个 Worker。生产构建按路由拆包，产物由服务端内嵌。`PIXORA_WEB_DIR` 可指定磁盘静态目录。升级时入口、分块、Worker 和二进制应来自同一构建。

## 按任务找代码

表内页面路径相对 [web/src/pages](../web/src/pages)，V1 路由文件相对 [crates/pixora-server/src/routes](../crates/pixora-server/src/routes)。领域逻辑主要在 [pixora-core/src](../crates/pixora-core/src)，持久化在 [pixora-repo/src/repo](../crates/pixora-repo/src/repo)。

| 用户任务 | 页面与关键组件 | 接口及实现 | 优先验证 |
|---|---|---|---|
| 安装、登录、找回账号 | `install.ts`、`login.ts`、`account-security.ts` | `install.rs`、`auth.rs`、`oauth.rs`、`account.rs`，会话及令牌仓储 | 空库安装、登录过期、改密、退出与多标签页 |
| 公开浏览与举报 | `plaza.ts`、`reports.ts`，`ui/lightbox.ts` | `GET /plaza`、`/tags?scope=plaza`、`POST /images/{id}/view`，`public.rs`、`catalog.rs`、`reports.rs` | 匿名/本人/其他账号、相册范围、滚轮、关站与举报 |
| 个人图库、收藏、相册 | `workspace.ts`、`albums.ts`、`albums-manage.ts` | `/images`、`/albums`、`/favorites`，`catalog.rs`、`sharing.rs`，核心 `images.rs`、`albums.rs` | 分页、筛选、批量选择、树形移动及收藏归属 |
| 上传与去重 | `upload.ts`，`upload/panel.ts`、`upload/queue.ts`、`worker/*.ts` | `/blobs/exists`、`/upload`，`upload.rs` → `uploads.rs`、`media.rs` → 图片与对象仓储 | 连续两批、权限变化、重复内容、配额、错误恢复 |
| 分享与撤销 | `share-manager.ts`、`sharing.ts`，`#/s/:secret` | `/shares`、`/shared`、`/shared/{id}`，`share_management.rs`、`sharing.rs` | 提取码、期限、访问次数、撤销、旧票据失效 |
| 回收和定时清理 | `recycle.ts`、`scheduled.ts` | `recycle.rs`、`catalog.rs`、`pixora-queue/src/gc.rs` | 删除后的详情、直链、恢复、同内容多引用 |
| 团队协作 | `teams.ts` | `/teams`，`teams.rs` | 成员、配额、过期与解散 |
| 配置、安全和运营 | `admin-settings.ts`、`admin-users.ts`、`operations.ts`、`admin-logs.ts` | `admin.rs`、`console.rs`、`jobs.rs`，核心 `settings.rs`、`ratelimit.rs`、`ipguard.rs` | 局部保存、权限、日志脱敏、统计口径 |
| 外部 API 和事件 | `account-api.ts`、`docs.ts`、`admin-hooks.ts` | [v2.rs](../crates/pixora-server/src/routes/v2.rs)、核心 `hooks.rs` | 令牌权限、跨账号、条款、出站目标和失败处理 |
| 备份、快照与恢复 | `vault.ts`，`#/admin/jobs` | [routes/vault](../crates/pixora-server/src/routes/vault) 的 `mod.rs`、`archive.rs`、`database.rs`、`remote.rs`、`transfer.rs` | 备份校验、导入、安排恢复、重启、旧会话失效 |

新增页面时还要检查 [导航定义](../web/src/ui/navigation.ts)、[外壳](../web/src/ui/shell.ts)和 [types.ts](../web/src/core/types.ts)。请求统一经 [api.ts](../web/src/core/api.ts)。普通响应用 `data` 与 `error`，V1 分页的数组在 `data`，页码、总数和总页数在 `meta`。`requestPage` 转为 `{items, meta}`。页面退出时由 `ctx.signal` 取消请求并解绑计时器、观察器和订阅。

## 广场自动漫游

[桌面效果](plaza-desktop.png) · [手机暗色效果](plaza-mobile.png) · [滚动验收脚本](../scripts/plaza-check.mjs)

### 如何复现与判定

在管理员的站点设置中开启公开广场并把自动漫游设为 5 秒。准备至少两张**内容不同**的公开图，测试深翻页时准备 49 张以上。访客进入 `#/plaza`，清空搜索和标签，选择随机排序。若显示“继续漫游”，先点击启用。

- **持续滚动**　在剩余 1 秒时连续滚动到下一轮，查看 `GET /api/v1/plaza` 和预览的实际图片地址。原问题是剩余秒数回到 5，浏览器却没有发请求，预览与图卡不变。
- **刚刚停下**　在到期前约半秒滚一下并停下。本轮应换图，无需再等下一周期。只有同一图片的多个副本时，没有其他内容可供切换。
- **深翻页**　滚到第二页，记下滚动位置、已载入数量和图片 ID。当前页换序后，第一页仍保留，位置不跳回顶部，ID 无重复。若慢响应期间跨页，结果应跟随最后查看的页。
- **交互保护**　打开灯箱跨过截止时间，关闭后补一次。手动暂停、切换至非随机排序或离开页面后，原请求和计时器停止。正在播放的音乐能继续播放，封面仍更新。

### 定时与渲染的职责

| 文件或配置 | 关键行为 |
|---|---|
| `pixora-core/src/settings.rs` | 设置键 `plaza.auto_refresh_seconds`，经 `/site` 的 `plaza_auto_refresh_seconds` 下发。0 关闭，正数在 5 至 3600 秒之间，默认 5 秒。个人暂停保存在浏览器 `pixora.plaza.auto` |
| [roaming.ts](../web/src/core/roaming.ts) | `startRoaming` 用 `performance.now()` 计算截止时间。滚轮、触控、滚动事件不改变期限。到期遇到灯箱、弹窗、分页或后台标签页，保留一次待执行任务。刷新结束后再开始新周期 |
| [plaza.ts](../web/src/pages/plaza.ts) | `syncClock` 根据排序与偏好启停。`quietRefresh` 处理在途请求，`batchInView` 在到期时定位视口。一次请求超时 20 秒。跨页时最多追加一次顺序请求。网络错误保留旧图并退避，优先遵守 `Retry-After`，收到权限拒绝时清理页面 |
| [plaza-hero.ts](../web/src/ui/plaza-hero.ts) | `setFeatured` 负责加载新图、失败回退与过渡，`setMusic` 处理播放状态。倒计时、暂停、等待和重试有独立提示 |
| [masonry.ts](../web/src/ui/masonry.ts) | 按现有卡片真实高度计算跨度，先集中读取后写入。正常刷新只处理当前批次，网格宽度改变再重排全网格 |
| [仓储排序](../crates/pixora-repo/src/repo/images.rs) | `ImageSort::Shuffle` 使用绑定参数，乘法前把 ID 和种子分别限制在模数范围内。相同条件与种子可连续分页，数据集发生变化时由前端额外去重 |

在 [images.rs](../crates/pixora-repo/src/repo/images.rs) 改查询时同时检查 `image_where`、`count_matching_images`、`list_images` 和 `random_where`。不需要文件字段时，先对可见范围内的图片编号排序分页，再关联本页的文件、用户和相册。内外排序必须共用一次解析的种子，不能在外层重新随机。按大小或类型排序、按文件属性过滤时，文件关联必须在分页前。新增依赖文件的筛选条件时同步更新 `LibraryFilter::needs_blob` 和随机单图快速路径。公开标签按标签编号查找候选图，个人图库则从本账号的图片查标签。计数和列表使用相同条件，分两次执行，若有并发增删时总数可能短暂变化。

首屏每次漫游换种子。已加载多页时保留原种子，只更新视口所在的 24 张，末页只有一张时选择紧邻上一页。`orderRoamPage` 在本批记录内调整顺序，优先避开与旧预览相同的图片 URL。重用未变化的缩略图节点，避免每轮重建整个页面。手动“换一批”会重置到第一页。

管理员变更开关后，已打开的页面在下一次受保护的列表请求收到拒绝时清理，不提供服务端实时推送。已暂停漫游的标签页可以通过刷新重新读取配置。离线设备上的已下载副本无法由服务端撤回。

## 权限和隐私

| 入口 | 可见范围与限制 |
|---|---|
| V1 `/plaza`、`/tags?scope=plaza` | 查看公开图片。关闭公开广场后匿名请求返回 403，已登录用户仍可浏览。设置了展示相册时，相册须仍然公开且未删除 |
| V1 `/images`、`/images/{id}`、`/images/{id}/view` | 匿名用户受广场开关和相册范围约束。登录列表默认本人，管理员可以指定目标 UID。登录用户读取别人的公开图详情时只返回允许公开的字段。回收站条目从这些入口隐藏 |
| V1 `/random` | 关闭广场时拒绝匿名请求。`scope=plaza` 应用展示相册限制，默认 `scope=public` 面向公开图片。`mine`、`user`、指定相册与私有图按账号权限检查。面向广场的前端用 `/plaza` 分页 |
| V2 | `/api/v2/public` 仅返回可展示字段，关闭公开广场后返回 404。`/api/v2/me` 使用带 `v2:` 范围的 Bearer 令牌。跨账号操作另需管理员权限与目标头。详见[接口契约](api-contract.md) |
| [图片直链](../crates/pixora-server/src/direct.rs) | 原图按存活引用判权，缩略图在原图权限范围内选择。公开内容支持 ETag 再验证，私有图与下载不缓存。隐藏广场入口不会把公开图片改为私有 |
| 分享、团队与站点装饰 | 分享按密钥、提取码、期限、次数和访问票据验证，团队按成员授权。管理员配置的公开头像、独立背景集合和自定义背景源另有展示策略。关闭广场也要单独审查这些来源 |

**内容撤回。** 同一文件可以被多条图片记录引用。撤下一条公开记录后如仍有公开引用，原图仍可能公开。敏感内容处置需核对所有公开引用、有效分享、团队权限及独立展示配置。收藏、展示筛选和删除一个浏览器标签页均不会改变服务端可见性。

**字段控制。** 公开搜索仅按标题和标签匹配，个人图库支持原始文件名。公开排序缺少标题时不使用上传文件名。列表隐藏相册归属和上传者标识，详情中私有相册名、相邻图片和存储驱动不向旁观者开放。公开相册详情可以列出同相册的公开相邻记录。举报与浏览计数通过仓储 `image_access` 读取归属、可见性和当前计数，省去文件表关联与标签查询。

**写入与凭证。** 网页请求同源携带 Cookie，写操作使用 `X-CSRF-Token`。前端保存本次会话的 CSRF 状态，切换身份后旧标签页遇到凭据不一致会要求刷新。后台管理员代管时同时核对真实操作人、目标账号、会话回收和审计。令牌接口还检查各自的动作范围。退出、恢复、用户状态或条款发生变化时，从真实会话重新验证。

**日志。** HTTP 跟踪按路由模板记录。[统一错误处理](../crates/pixora-server/src/http.rs) 对 5xx 给出 `error.reference`，可按同一编号在服务端查错误类别、错误码和状态。业务参数提示保留，避免把数据库或 SMTP 驱动原文发给用户。排障用时间、路由模板、状态码、脱敏后的错误码与可复现步骤。反向代理、监控、工单和截图也可能记录真实 URL、请求头或文件名。安装令牌、会话、主密钥、备份口令、提取码和完整分享链接应留在授权环境。

**安装和邮件。** [配置读取](../crates/pixora-core/src/config.rs)只在文件不存在时创建主密钥和安装口令。空文件先核对挂载或恢复备份，不要在原数据旁随意重建主密钥。自动生成的主密钥若无法写入，配置会标为缺少，依赖主密钥的凭据写入会失败。首次安装必须有可用口令，启动日志仅标明来源。生产主机按服务账号限制文件读取权限。

验证码走 SMTP，`PIXORA_DEV_RETURN_CODES` 已停用。未配置时可以使用已创建的账号和密码。发送失败时查 [auth.rs](../crates/pixora-core/src/auth.rs) 的 `dispatch_mail`、[退避规则](../crates/pixora-core/src/mail.rs) 与 [发件箱任务](../crates/pixora-queue/src/mail.rs)。失败后依次等待 2、4、8、16、32 分钟，总计最多尝试 6 次。明确拒收、地址错误、邮件构建错误或认证失败会停止自动重试。不要直接复制发件箱内容到工单，模板变量可能包含验证码和链接。

## 存储和数据

### 上传与删除链路

1. [上传队列](../web/src/upload/queue.ts) 组织选图、Worker 计算、预检、缩略图和上传。会话内可连续追加批次，刷新后文件需重新选择。上传偏好按账号保存。新账号默认私有。
2. [upload.rs](../crates/pixora-server/src/routes/upload.rs) 解析 multipart。核心 [uploads.rs](../crates/pixora-core/src/uploads.rs) 和 [media.rs](../crates/pixora-core/src/media.rs) 负责策略、格式、尺寸、配额及落库流程。用户声明的扩展名与 MIME 不能代替服务端内容校验。
3. `images` 表的一行代表一条逻辑引用，`blobs` 记录原图、缩略图等物理实体。检查 `images.blob_id`、`thumb_blob_id`、`blobs.ref_count`、`users.used_bytes` 和 `albums.image_count` 是否一起变化。存储实现见 [pixora-storage](../crates/pixora-storage/src)，包含本地、数据库、S3、WebDAV、GitHub 和 Telegram 等驱动。
4. 删除区分进入回收站、恢复、永久删除和物理回收。排查空间没有释放时，先查其他有效引用、回收期限及 [GC](../crates/pixora-queue/src/gc.rs) 执行记录。直接删除对象文件可能影响多条记录。
5. 上传重试要区分可恢复错误和永久拒绝，观察 `Retry-After`。出现网络中断、客户端显示失败而服务端可能已写入的情形，核对上传记录和引用数后再决定补传。

**相册目录。** [目录名处理](../crates/pixora-storage/src/cas.rs) 保留用户展示名，新建目录命中 Windows 设备名时给 `slug` 加 `album_` 前缀。只处理新输入。旧数据从其他平台迁到 Windows 时，先用备份副本检查同名目录和镜像重建，不要手工移动内容寻址文件。

### 数据库与配置

[db.rs](../crates/pixora-repo/src/db.rs) 使用 SQLx，根据驱动应用 [migrations](../migrations) 下的对应目录。三套迁移当前均为 `0001` 至 `0024_share_pin`。`0013` 起涉及分享、图库、回收、流量、举报、用户组、团队、事件与分享管理。`docs/schema.sql` 是历史参考，实际结构以正在运行的数据库和已应用迁移为准。本次广场修复沿用了现有表。

修改数据结构时，三个方言分别添加下一编号迁移，并在空库和旧版备份副本上验证。避免改动已执行脚本的校验和。用 [dialects.rs](../crates/pixora-repo/tests/dialects.rs) 检查绑定参数、分页、排序与时间字段。跨数据库测试使用专用空库，`PIXORA_TEST_DB_DSN` 与运行服务的 `PIXORA_DB_DSN` 用途不同。

| 配置 | 定位重点 |
|---|---|
| `PIXORA_BIND`、`PIXORA_BASE_URL` | 前者是监听地址，后者是对外地址。代理后还要核对后台保存的站点地址与直链前缀 |
| `PIXORA_DATA_DIR`、`PIXORA_DB_DRIVER`、`PIXORA_DB_DSN` | 数据目录与数据库连接。默认 SQLite 在数据目录下的 `pixora.db`。检查是否连接了意外的旧库或空库 |
| `PIXORA_MASTER_KEY`、`PIXORA_MASTER_KEY_FILE` | 环境值优先，未指定文件时默认 `<数据目录>/master.key`。旧库与加密配置依赖原主密钥，换机前要单独验证密钥备份 |
| `PIXORA_INSTALL_TOKEN` | 首次安装凭据，默认文件 `<数据目录>/install.token`。排障时勿将值写入交接记录 |
| `PIXORA_TRUST_PROXY`、`PIXORA_SECURE_COOKIES`、`PIXORA_COOKIE_SAMESITE` | 核查真实客户端 IP、可信代理范围、HTTPS 和登录 Cookie。开发脚本的 HTTP 设置仅用于本地 |
| `PIXORA_WEB_DIR`、`PIXORA_MUSIC_DIR` | 前者决定静态文件来自磁盘还是内嵌资源，后者指定本地音乐目录。页面功能配置主要由 `settings.rs` 从库中读取 |

## 验证与排障

### 按改动选择回归

以下命令均在仓库根目录执行。先安装锁定依赖并生成前端产物。浏览器脚本需要已构建的服务端和 Chrome，使用独立的临时库。`npm run test:ui` 的分享负载选项需要 Node 24。

```powershell
npm.cmd --prefix web ci
npm.cmd --prefix web run typecheck
npm.cmd --prefix web test
npm.cmd --prefix web run build:report
cargo build --locked -p pixora-server
$env:PIXORA_TEST_DB_DSN = "sqlite://temporary.db"
cargo test --locked --workspace --no-fail-fast
```

| 改动 | 追加检查 | 能发现什么 |
|---|---|---|
| 广场 UI、轮播计时、过滤和翻页 | `npm.cmd --prefix web run test:plaza` | 真滚轮、刚停止、灯箱、慢响应跨页、暂停、失败恢复、超时、撤销公开权限、6 种布局 |
| 连续漫游、键盘操作与暂停偏好 | `npm.cmd --prefix web run test:plaza -- --cycles` | 额外 12 轮真实计时，每轮检查请求次数、换图、旧图回收和焦点。暂停后重载仍暂停 |
| 公开列表 SQL、分页与筛选性能 | `npm.cmd --prefix web run test:plaza-load` | 隔离 SQLite 5 万条记录，校验固定种子跨页、可见性和总数。随机首页、第 250 页、最新、标签、四并发各记录 20 次延迟 |
| 广场认证与字段输出 | `cargo test --locked -p pixora-server plaza_` 和 `cargo test --locked -p pixora-server v2_public_and_private_are_isolated` | 匿名开关、展示相册、原名搜索隔离、回收站、参数限制、V2 授权 |
| 登录、上传、分享与管理员界面 | `npm.cmd --prefix web run test:ui -- --share-load` | 真实业务流程、布局、图片加载、账号切换、令牌确认、音乐和图片同步、千条分享对照 |
| 二维码 | `node scripts/qr-selfcheck.mjs` | 编码矩阵与基准是否一致 |
| 存储、备份与恢复 | `pwsh -NoProfile -File scripts/smoke.ps1 -Port 29764 -Backup`，`cargo test --locked -p pixora-server -- --ignored` | Windows 完整流程，另跑负载和本机模拟 FTP 用例 |
| SQL、驱动和迁移 | `cargo test --locked -p pixora-repo --test dialects -- --nocapture` | 核查实际运行的方言。未提供专用外部连接串时相关测试会跳过，单凭退出成功不能认定外部数据库已验证 |

[CI](../.github/workflows/ci.yml) 包含前端检查、Rust 回归、广场浏览器脚本、[Git Bash 冒烟](../scripts/smoke-new.sh)和 Windows 编译检查。Git Bash 脚本向 `127.0.0.1:8099` 发写请求，还会直接操作测试库。按工作流使用专属的一次性实例和匹配的 `PIXORA_SMOKE_DIR`。本机手动测试优先使用自建服务的 PowerShell 脚本。

浏览器用例共享 [browser-fixture.mjs](../scripts/browser-fixture.mjs)。默认读取 `target/debug/pixora[.exe]` 与 `web/dist`，指定其他服务端用 `PIXORA_TEST_BIN`。核验发布包时再加 `PIXORA_TEST_EMBEDDED=1`，避免磁盘上的新前端掩盖包内旧资源。命令见[调试与部署](debug-deploy.md#回归检查)。`test:plaza-load` 和 `--share-load` 使用 Node 24 内置的 SQLite 模块。浏览器截图写入 `tmp/ui-check`，重跑会覆盖同名截图。该目录只用于本地验证。后端测试入口集中于 [routes/mod.rs](../crates/pixora-server/src/routes/mod.rs)、[路由专项测试](../crates/pixora-server/src/routes/tests)和 [仓储集成测试](../crates/pixora-repo/tests)。

### 常见现象

| 现象 | 先查什么 | 下一步 |
|---|---|---|
| 编译期找不到前端文件 | `web/dist/index.html`、`main.js` 与 `chunks` | 在根目录执行前端安装及生产构建，再编译 Rust |
| 浏览器仍显示旧页面或分块 404 | 当前进程、`PIXORA_WEB_DIR`、请求的文件名、代理缓存 | 核对入口与分块是否同批发布，避免只替换单个 JS 文件 |
| 自动漫游按钮消失 | `/site` 下发秒数、URL 中的搜索词、标签、排序 | 回到 `#/plaza`，清空筛选并选择随机，查看 `pixora.plaza.auto` |
| 到点后预览未变化 | 灯箱和弹窗、标签页可见性、列表状态码、请求页码与种子、首图 URL | 比较两轮 `.hero-frame-inner img` 实际地址与 `.tile[data-image-id]` 顺序。单张或相同内容的多次上传可能只有一个图像地址 |
| 403、404 或跳回登录 | 入口版本、凭据、当前账号、站点开关、公开状态、展示相册、软删除 | 用两个独立浏览器上下文复验，检查令牌范围和网页会话是否混用 |
| 409、429、451 | 账号切换、冲突原因、重试时间、条款版本 | 先确认状态，按服务端提示处理。写请求结果不确定时先回读 |
| 直链域名、下载名或缩略图不对 | `base_url`、上传前缀、代理、公开引用与缩略图关联 | 对比匿名和属主请求，检查 ETag、Cache-Control 与下载响应头 |
| 5xx 提示参考编号 | `error.reference`、对应时段的服务日志与健康检查 | 按 `category` 区分数据库、文件存储、邮件、密钥和应用错误。在隔离环境复现并保留编号 |
| 启动后看到空库或无法读取加密设置 | 工作目录、数据挂载、数据库类型和连接目标、主密钥来源 | 先确认连接的实例与备份版本，避免在原数据目录重复初始化 |

## 发布交接

- **版本与范围**　以最终提交、`Cargo.lock`、`web/package-lock.json`、三套迁移、构建产物和变更清单为基线。CI 与[发布工作流](../.github/workflows/release.yml)职责分开。本地验证不会发布版本。
- **自动构建**　推送 `master` 后，工作流通过 `sh scripts/version.sh` 读取版本并构建容器镜像。若 GitHub 尚无该版本的 Release，工作流还会构建 Windows 和 Linux 程序并发布带标签的发行版。验收记录中的 `0.1.10` 本地压缩包及校验值仅适用于当时的构建。
- **上线前**　确认停写窗口、允许的数据损失和恢复时间目标。对数据库、对象、主密钥和部署配置做一致备份。核验目标数据库升级、代理的 HTTPS 与客户端 IP、上传上限和外部存储读写。保持可恢复的上一版程序和前端产物。
- **上线后**　先看 `/healthz`，再用普通账号、管理员和访客分别验证登录、上传、私有图、广场漫游、直链、分享与撤销。持续关注 5xx、403/429 异常变化、请求延迟、队列积压、容量和备份执行记录。探活成功只说明服务有响应。
- **回退**　发现越权、数据不一致、迁移失败或恢复失败时先停止受影响写入，保存脱敏诊断信息。数据库兼容性未确认时在隔离环境恢复对应版本的库、对象和密钥，验证后切流。使用内置恢复时需校验、安排并重启，恢复后重新登录。详细步骤见[调试与部署](debug-deploy.md)。
- **待业务确认**　预算、目标并发、生产代理和存储、真机兼容、隐私留存策略、发布窗口、恢复指标及 UAT 签字仍需项目负责人确认。本地回归的实际结果和角色分工见[改造与验收记录](redevelopment.md)。

接手后的第一份变更记录建议包含复现条件、影响的账号范围、实际修改路径、迁移编号或无迁移说明、测试命令与结果、仍有风险的环境和回退依据。这样下一位维护者可以直接重跑同一条路径。
