# Pixora 调试与部署

以下命令都从当前源码根目录运行。开发和生产使用独立的 SQLite 数据目录。若已有生产实例，先阅读最后一节，保留原配置、挂载路径和主密钥。

## Windows 本地调试

本机验证环境为 PowerShell 7、Node.js 24、Rust 1.98 和 MSVC 构建工具。新机器需安装这些工具和 Windows SDK，首次构建需要联网下载依赖。

```powershell
Set-Location E:\Develop\items\Pixora
pwsh -NoProfile -File .\scripts\dev.ps1
```

脚本按需安装前端依赖，编译前后端并监听本机回环地址。保持窗口运行，在另一个 PowerShell 窗口执行以下命令。

```powershell
Set-Location E:\Develop\items\Pixora
Invoke-RestMethod http://127.0.0.1:8080/healthz
Get-Content .\tmp\dev-8080\install.token
```

首次打开 [安装向导](http://127.0.0.1:8080/#/install)，填入令牌，测试当前数据库，创建管理员，站点地址填 `http://127.0.0.1:8080`。完成后从[首页](http://127.0.0.1:8080/)登录。已安装的实例无需再读取令牌。令牌和主密钥都应保密。服务日志只记录安装口令的来源。未配置 SMTP 时可使用管理员密码登录，验证码注册、登录或找回密码需要正常发信。新环境先安装依赖，只有 npm 和 Cargo 的本地缓存都完整时才能直接用 `-Offline`。

- 前端改动可在第二个窗口运行 `npm.cmd --prefix web run dev`，等待重建后刷新浏览器。F12 的 Console 查看脚本错误，Network 查看接口状态码和响应。
- 后端日志在第一个窗口。修改 Rust 后按 Ctrl+C 停服并重跑脚本。
- 端口被占用时给启动命令追加 `-Port 8181`，同步调整访问地址和令牌路径。每个端口对应独立的 `tmp/dev-端口号`，换端口后会看到另一套数据。
- 缓存齐全时可加 `-Offline`。仅检查启动可加 `-Check`，检查结束自动停服。脚本会临时清除继承的 PIXORA_* 配置，避免连接生产库。

### 回归检查

先停止开发服务器和前端监听，避免 Windows 锁住可执行文件或同时写入构建目录。

```powershell
npm.cmd --prefix web ci
npm.cmd --prefix web run typecheck
npm.cmd --prefix web test
npm.cmd --prefix web run build:report
$env:PIXORA_TEST_DB_DSN = "sqlite://temporary.db"
cargo test --workspace --locked
cargo build --locked -p pixora-server
pwsh -NoProfile -File .\scripts\smoke.ps1 -Backup -Port 29764
```

浏览器脚本使用 `web/package-lock.json` 中的 `playwright-core` 和本机 Chrome，脚本会自行启动回环服务、安装临时站点、生成样本并在退出时清理临时数据库。截图保存到 `tmp/ui-check`。`test:plaza-load` 和 `--share-load` 使用 Node 24 的内置 SQLite 模块。第一次安装或锁文件变化时重新执行 `npm ci`。

```powershell
npm.cmd --prefix web run test:plaza
npm.cmd --prefix web run test:ui -- --share-load
npm.cmd --prefix web run test:plaza-load
```

需要复测长时间滚动时，执行 `npm.cmd --prefix web run test:plaza -- --cycles`。它会在基础场景之间追加 12 次倒计时，交替测试持续滚动和滚动后暂停，另验证按键、偏好和旧预览清理。

若本机没有 Chrome，可以在 `web` 目录执行 `.\node_modules\.bin\playwright-core.cmd install chromium --only-shell`，然后在同一终端设置 `$env:PIXORA_TEST_BROWSER = "chromium"` 并回到仓库根目录重跑。指定测试二进制时，用 `PIXORA_TEST_BIN` 指向完整路径。按模块选择回归和排障参见[技术交接](agent-handoff.md#验证与排障)。

构建 Windows 单文件版本时，先执行前端生产构建，再执行 `cargo build --locked --release -p pixora-server`，默认输出为 `target\release\pixora.exe`。独立启动该文件时，开发脚本设置的临时环境变量不会生效。

要验证单文件已内嵌最新前端，在仓库根目录用新的 PowerShell 窗口执行以下命令。`PIXORA_TEST_EMBEDDED` 让测试服务绕过开发用的 `web/dist`。只指定二进制路径时仍会加载磁盘上的前端。

```powershell
$env:PIXORA_TEST_BIN = (Resolve-Path -LiteralPath .\target\release\pixora.exe).ProviderPath
$env:PIXORA_TEST_EMBEDDED = "1"
npm.cmd --prefix web run test:plaza
npm.cmd --prefix web run test:ui -- --share-load
npm.cmd --prefix web run test:plaza-load
```

[广场负载脚本](../scripts/plaza-load.mjs) 上传 24 张合成图，扩充至 5 万条图片记录，含私有记录。每组预热 3 次，再记录 20 次请求。`p50Ms` 和 `p95Ms` 从发起请求算到返回数据解析完毕，不含缩略图传输与页面渲染。固定种子检查分页是否稳定，计时阶段改变种子。对照前后版本时使用相同脚本、相同机器，依次运行并暂停其他构建和测试。脚本只操作自己创建的临时库。

## Linux 全新部署

此方案使用 Compose v2、本地 SQLite 和 Caddy。将当前完整源码传至服务器，包含新增文件、两个锁文件和迁移目录，排除本机数据、密钥、tmp、target、node_modules 和备份。直接拉取已发布镜像无法包含本地改动。服务器需要 Docker、Compose v2、OpenSSL 和可访问的镜像及依赖源。将域名解析至服务器，确保 80 和 443 TCP 端口可用。

在 Bash 中将示例域名改为真实域名，仅填主机名。以下初始化命令只用于没有历史数据的新站，遇到已有文件会停止初始化。

```bash
(
  set -euC
  umask 077
  test ! -e deploy/source-data
  test ! -e deploy/pixora-master.key
  test ! -e deploy/.env.production
  openssl rand -hex 32 > deploy/pixora-master.key
  printf 'PIXORA_DOMAIN=img.example.com\nPIXORA_TAG=local-001\n' > deploy/.env.production
)
```

确认初始化成功后执行下列命令。新开终端时需重新定义函数。

```bash
pixora_compose() {
  docker compose --env-file deploy/.env.production -f deploy/compose.source.yml "$@"
}
pixora_compose config -q &&
pixora_compose build pixora &&
pixora_compose up -d --no-build
pixora_compose ps
pixora_compose logs --tail=60 pixora caddy
sudo cat deploy/source-data/install.token
```

等应用健康、Caddy 启动后访问 `https://img.example.com/#/install`，完成向导，站点地址填真实 HTTPS 地址。用 `curl -fsS https://img.example.com/healthz` 检查域名到应用的链路。再登录上传一张测试图，确认匿名浏览器只能读取公开资源，私有管理操作需要鉴权。若证书申请失败，检查域名的 A 和 AAAA 记录、防火墙及 Caddy 日志。

应用仅在容器网络内监听 8080。数据保存在 `deploy/source-data`，主密钥在 `deploy/pixora-master.key`。将密钥和配置单独加密备份，勿贴出令牌、完整日志或密钥。

## 升级与回退

1. 先确认已保存原镜像、配置和主密钥。停写后，在「后台任务 → 备份与快照」生成全站备份，完成校验并导出 .pxb 文件。首次从旧版升级时应先停机，离线备份原数据库和数据目录，保留原镜像用于读取旧格式。
2. 将部署配置中的 PIXORA_TAG 更新为新标签。构建并启动服务。

~~~bash
pixora_compose build pixora
pixora_compose up -d --no-build
~~~

3. 登录并验证原图、缩略图、分享与团队图库。到站点设置填写注册邮箱白名单。在「后台任务 → 定时计划」分别保存所需时间、保留数量和冗余目标。内置调度器无需额外服务。
4. 如需恢复，请使用原版本和主密钥，在同类型数据库的隔离实例先验收。通过「导入与恢复」选择 .pxb 或取回远端版本，校验后安排恢复，执行以下命令。

~~~bash
pixora_compose restart pixora
pixora_compose logs --tail=80 pixora
~~~

5. 检查「维护与记录」中的恢复结果，重新登录验证。主密钥和部署环境配置单独保存。恢复到较早版本后，后续新增的数据需另行处理。SFTP 使用容器内服务账号的 SSH 密钥及已核验的 known_hosts，请只读挂载专用凭据。
