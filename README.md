# Reader

自用的阅读 3.0 服务端：Rust 后端负责书源解析、账号、缓存和定时检查新章节，Vue 前端负责书架、阅读器和本地书籍。

## 使用

### VPS 一键安装

用 [mihomo-next](https://github.com/1432433gg/mihomo-next) 的脚本，选「1. 安装（Mihomo + Reality + Caddy + Reader）」，HTTPS 证书和反向代理一起装好，之后在脚本菜单里更新 Reader。

### Docker

镜像 `ghcr.io/1432433gg/reader-next`，标签 `latest` 和版本号 `x.y.z`，amd64 和 arm64 都有。

```bash
docker run -d \
  --name reader-next \
  --restart unless-stopped \
  -p 18080:18080 \
  -v reader-storage:/app/storage \
  ghcr.io/1432433gg/reader-next:latest
```

也可以在仓库根目录用 Docker Compose。登录、用户数和邀请码等写在 `docker/.env.docker` 里，注意不要把这个文件提交到仓库。

```bash
cp -n docker/env.docker.example docker/.env.docker   # 已有配置时保留原文件
docker compose -f docker/compose.yml up -d
```

升级：`docker compose -f docker/compose.yml pull && docker compose -f docker/compose.yml up -d`。

打开 `http://服务器地址:18080`。默认不用登录；要开登录就设 `SECURE=true`，第一个注册的账号是管理员。

数据库、上传的书和缓存都在容器的 `/app/storage`，一定要挂载 volume 或宿主机目录，不然删容器就丢数据。

<a name="pinned-pair"></a>

## 搭配 WebView 使用

只看本地书或用普通书源，单独装 Reader 就行。有些书源要等网页脚本运行后才显示搜索结果、目录或正文，这时再加一个 [WebView](https://github.com/1432433gg/webview-next)。只更新 Reader 镜像不会自动安装 WebView。

Reader 1.3.0 搭配 WebView 2.0.0 使用，按书源需要选 Lite 或 Full。

- **Lite** 适合只需要加载动态网页的书源。
- **Full** 适合还需要手动验证的书源。遇到支持的验证提示时，可以在 Reader 里打开验证窗口，完成后继续搜索或加载章节。

Reader 的 `latest` 当前指向 `1.3.0`。用 Compose 同时部署两个服务时，可以固定镜像版本。`linux/amd64` 和 `linux/arm64` 用同一组标签。

如果已经用 Compose 安装了 Reader，升级前先备份数据和配置。沿用原来的项目名和数据卷，为 WebView 新建容器。

首次部署用 `openssl rand -hex 32` 生成一个密钥，妥善保存，在运行 Compose 的终端里把它设为环境变量 `WEBVIEW_INTERACTIVE_TOKEN`。Compose 会把同一个密钥传给两个服务。

在 Reader 仓库根目录运行以下命令。

```bash
export READER_IMAGE=ghcr.io/1432433gg/reader-next:1.3.0
export EDITION=lite  # 需要手动验证时改成 full
export WEBVIEW_IMAGE=ghcr.io/1432433gg/webview-next:2.0.0-$EDITION
docker pull "$READER_IMAGE"
docker pull "$WEBVIEW_IMAGE"
docker compose -f docker/compose.yml -f docker/compose.webview.yml config --quiet
docker compose -f docker/compose.yml -f docker/compose.webview.yml up -d --wait
```

启动后，Reader 通过内网访问 WebView，不用开放 WebView 端口。在书源列表里可以选择「跟随书源规则」，也可以只对指定书源开启「强制 WebView」。

需要回退时，恢复原配置，换回 Reader 1.2.7 和 WebView 1.1.2。如需恢复数据，先把兼容的备份恢复到独立的数据卷。起点和 69 书吧的书源只在模拟环境中测试过，尚未验证真实站点的可用性。

分开部署、GBK 表单搜索和书源设置见 [WebView 配置说明](docs/webview-next.md)，本次改动见 [1.3.0 更新说明](releases/v1.3.0.md)。

## 要求

- Docker 部署：只要 Docker（Compose 可选）。
- 本地运行和开发：Rust（stable）、Node.js 20+。

## 功能

- 自定义书源：搜索、详情、目录、正文解析（CSS Selector、JSONPath、XPath、Regex、JavaScript）。
- 服务端书架：书架、分组、最近阅读、阅读进度、章节缓存，跨设备同步。
- 本地书籍：上传 TXT、EPUB、MOBI、PDF，解析章节后加入服务端书架。
- 新章节自动检查：每 24 小时检查书架上的书，有更新的在书名右边显示「新 N 章」，也可以手动检查。
- WebDAV 备份/恢复书架、书源、阅读进度；RSS；系统语音朗读；缓存管理；用户和权限管理。

## 配置

从 `.env` 或环境变量读取，完整示例见 `.env.example`；Docker 部署写在 `docker/.env.docker` 里。

| 配置 | 默认值 | 说明 |
| --- | --- | --- |
| `SERVER_HOST` | `0.0.0.0` | 监听地址 |
| `SERVER_PORT` | `18080` | 端口 |
| `DATABASE_URL` | `sqlite:storage/reader.db?mode=rwc` | SQLite 数据库 |
| `WEB_ROOT` | `frontend/dist` | 前端页面目录 |
| `SECURE` | `false` | 是否需要登录 |
| `SECURE_KEY` | 空 | 管理密钥，不要写进镜像 |
| `INVITE_CODE` | 空 | 注册邀请码 |
| `USER_LIMIT` | `50` | 最多能注册几个账号 |
| `USER_BOOK_LIMIT` | `2000` | 每个账号最多几本书 |
| `LOG_LEVEL` | `info` | 日志级别，`off` 不输出 |
| `REQUEST_TIMEOUT_SECS` | `15` | 请求书源的超时（秒） |
| `REMOTE_WEBVIEW_URL` | 空 | 可选的独立 WebView 渲染服务地址 |
| `WEBVIEW_INTERACTIVE_TOKEN` | 空 | 启用 WebView 时，两个服务要用同一个密钥（至少 32 字节） |
| `CHAPTER_UPDATE_INTERVAL_HOURS` | `24` | 新章节自动检查间隔（小时），`0` 关闭 |
| `CHAPTER_UPDATE_CONCURRENCY` | `3` | 新章节检查同时请求的书源数 |

## 目录

```
src/                  Rust 后端
  api/                HTTP 接口，/reader3/* 路由
  app/                启动、配置加载
  crawler/            HTTP 客户端
  error/              错误类型
  model/              数据模型
  parser/             书源规则解析：CSS / JSONPath / XPath / JavaScript / Regex
  service/            书源、书架、本地书籍、新章节检查等业务逻辑
  storage/            SQLite、文件缓存、上传文件
  util/               工具函数
tests/                后端集成测试，fixtures/ 是测试用的书
frontend/             Vue 3 + Vite + Pinia 前端，构建到 frontend/dist/
docs/                 VitePress 文档站：指南、API、书源开发（含解析器实现规格 spec.md）
docker/               compose.yml（部署）、compose.local.yml（本地常驻容器）、env.docker.example
design/icon/          应用图标源文件
scripts/              release.sh（发版）、run-dev.sh（本地开发）
.github/workflows/    docker-publish.yml（打标签后构建镜像）、docs.yml（手动发布文档站）
Dockerfile            镜像构建
.env.example          配置示例；.env.dev.example 给 run-dev.sh 用
CHANGELOG.md          更新记录
```

## 文件位置

容器里：

| 路径 | 内容 |
| --- | --- |
| `/app/reader-next` | 服务端程序 |
| `/app/web/dist` | 前端页面 |
| `/app/storage` | 数据，要挂载：`reader.db`（SQLite）、`assets/`（上传的书、封面）、章节缓存 |

本地运行时对应 `frontend/dist/` 和 `storage/`（不提交 Git）。用 mihomo-next 装的，数据在 Docker 卷 `reader-next_reader-data`，设置在 `/etc/mihomo-next/reader.env`。

## 开发

先构建前端，再起后端，后端同时提供页面和 `/reader3/*` 接口：

```bash
cd frontend && npm install && npm run build
cd .. && SERVER_PORT=18080 cargo run --release
```

打开 <http://localhost:18080>。只调前端可以 `cd frontend && npm run dev`（`5173`，会把 `/reader3` 代理到后端）。`scripts/run-dev.sh` 按 `.env.dev` 起一个用独立数据目录的开发实例。

```bash
cargo test                      # 后端测试
cargo build --release           # 后端发布构建
cd frontend && npm test         # 前端测试
cd frontend && npm run build    # 前端构建
```

发布新版本时，按 [Reader 和 WebView 配套发布流程](docs/paired-release.md) 操作。发布脚本只校验已审核的版本和发布说明，文档站需要单独发布。

## 致谢

- [Maple0517/reader-next](https://github.com/Maple0517/reader-next)
- [givenge/reader-rust](https://github.com/givenge/reader-rust)
- [hectorqin/reader](https://github.com/hectorqin/reader)
