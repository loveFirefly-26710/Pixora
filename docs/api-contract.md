# Pixora 图库 API

## 站内 V1 广场与图库

网页前缀为 `/api/v1`。V1 列表的 `data` 为数组，`meta` 提供 `page`、`per_page`、`total` 和 `total_pages`。普通用户登录后 `/images` 默认查本人，`/plaza` 始终按公开视角输出。网页写入使用会话和 CSRF，携带 API 令牌时还要满足接口范围。

| 请求 | 契约与可见范围 |
|---|---|
| `GET /plaza` | `q` 最长 120 个字符，匹配标题与标签。`tags` 用逗号分隔，最多 40 个不同标签，每个最多 32 个字符。`tag_mode=any` 或 `all`。默认每页 24 张，最多 100 张。随机排序翻页复用 `seed` |
| `GET /tags?scope=plaza` | 聚合允许展示的公开图片标签。展示相册必须仍公开且未删除 |
| `GET /images` | 匿名按广场范围查询，登录用户可在本人图库用原始文件名搜索。`ids` 单次最多 500 个，分页上限仍为 100 |
| `GET /images/{id}`、`POST /images/{id}/view` | 限可见且未删除的图片。公开图的详情和显式计数各自累计一次，页面仅需计数时只调用后者 |
| `GET /random` | 默认 `scope=public` 从公开图片中选取。`scope=plaza` 同时检查展示相册，传入 `album_id` 取交集。公开查询不匹配原始文件名。可用 `format=json` 代替直链跳转 |

关闭广场后，匿名调用上述发现接口返回 403。登录用户仍按各自权限访问。公开列表不返回上传者 ID，原始文件名和相册归属为空。无权管理图片时，详情不返回存储驱动和私有相册信息。已知直链、单独授权的分享和团队访问另行验证。请在需要撤回内容时一并核对所有有效引用。

## 安装、验证码与故障反馈

- 首次安装使用请求头 `X-Install-Token`。口令来自部署环境的 `PIXORA_INSTALL_TOKEN` 或数据目录中的 `install.token`，服务日志只说明来源。安装完成后安装接口不再开放。
- `POST /api/v1/auth/register/code`、`POST /api/v1/auth/password/code` 需要可用的 SMTP 服务。成功响应保留 `sent`、`expires_in`、`resend_after` 和兼容字段 `debug_code`，后者恒为 `null`。客户端应按返回值控制重发时间。
- 通过统一 JSON 错误处理返回的 5xx 响应包含 `error.reference`。提供编号和发生时间有助于管理员关联日志。编号仅用于排查，不能代替凭据。自动化客户端继续按 HTTP 状态及 `error.code` 分支处理，无需解析中文提示。上传批次的单文件失败和重定向提示也会隐藏驱动错误原文，但没有独立编号。

## 对外 V2 图库

公开路径 `/api/v2/public` 只允许读取广场可见内容。GET /images 可传 page、limit（1–50，默认 24）、tag。GET /images/{id} 查看详情，GET /random 可按 tag 随机读取，GET /tags 列出公开标签。隐藏内容返回 404。

私有路径 `/api/v2/me` 使用 `Authorization: Bearer <token>`。权限名须加 `v2:` 前缀。默认操作令牌持有人的图库。管理员跨账号操作还需 `v2:admin` 和请求头 `X-Pixora-Owner: u_1000`，目标填实际 UID。每个请求仍按对应动作检查授权。上传使用 multipart，其余写入使用 JSON。

**上传前置条件** 令牌对应账号需处于可用状态，已完成强制改密，并已按站点策略确认条款。收到 HTTP 451 和 TERMS_REQUIRED 时，请由账号本人登录网页，阅读并确认生效版本，然后重新提交。跨账号上传时检查令牌持有人的条款状态，目标账号须正常且不能是历史访客账号。新版本未要求重新确认且已有同意记录时可以继续上传。

**直链与缓存** 浏览器展示公开图片时可以带 ETag 做条件请求，每次复用前都会重新检查访问权限。私有图片和下载响应不允许缓存。下载文件名只从请求者自己的有效图片记录读取。

| 方法 | 路径 | 用途 | 权限 |
|---|---|---|---|
| GET | /images | 分页、标签筛选 | read |
| GET | /images/{id} | 本人图片详情 | read |
| POST | /images | 单张私有上传，multipart 字段 file | upload |
| PATCH | /images/{id} | 修改 name、tags、album_id | images:write |
| PATCH | /images/batch | 批量移动 ids 到 album_id | images:write |
| PATCH | /images/{id}/visibility | 设置 visibility 为 public 或 private | publish |
| DELETE | /images/{id} | 移入回收站 | trash |
| GET | /images/recycling | 查看定时回收计划 | read |
| PATCH | /images/recycling | ids 与 hours（1–8760 小时，0 取消） | trash |
| GET | /albums | 本人相册，含 parent_id | read |
| PATCH | /albums/{id}/parent | 移动到 parent_id，0 回到顶层 | albums:write |
| POST | /albums | 创建私有相册，传入 name 和可选 parent_id | albums:write |
| PATCH | /albums/{id} | 重命名，传入 name | albums:write |
| DELETE | /albums/{id} | 仅非默认空相册 | albums:write |
| GET | /trash | 回收站列表 | read |
| POST | /trash/restore | 通过 ids 恢复图片 | restore |

批量最多 100 个不同 ID。401 请检查令牌，403 请检查权限和防盗链，404 表示资源不可见，409 表示冲突，429 请降低频率。请在服务端保存密钥。网页会话接口不作为外部接入协议。
