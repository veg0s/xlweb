# xlweb

**xlweb** 把迅雷 Linux 客户端（`com.xunlei.download` 1.0.0.5）自带的下载内核跑成 **无图形界面（headless）常驻服务**，并对外提供 **qBittorrent Web API v2 兼容接口**，让 Sonarr / Radarr / qBittorrent WebUI 等现成工具可以直接把 BT / 磁力 / eD2K 任务交给迅雷内核下载。仓库名是 `xlweb`，源码内部沿用了 `xl-qb` 的历史命名。

[![docker](https://github.com/veg0s/xlweb/actions/workflows/docker.yml/badge.svg)](https://github.com/veg0s/xlweb/actions/workflows/docker.yml)
[![ghcr](https://img.shields.io/badge/ghcr.io-veg0s%2Fxlweb-blue)](https://github.com/veg0s/xlweb/pkgs/container/xlweb)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)

> 本项目是协议适配层，不包含迅雷源码，也不重新分发迅雷的任何二进制文件。使用前请确认你拥有该 deb 的合法使用授权，并遵守迅雷的服务条款。默认只监听 `127.0.0.1`。

## 已验证环境

| 项目 | 值 |
| --- | --- |
| 系统 | Ubuntu 24.04.5 LTS，x86_64，8 核 / 7.7GB |
| 内核运行时 | deb 自带 `thunder`（Electron 1.8.6，`ELECTRON_RUN_AS_NODE=1` 时是 Node 8.2.1 / V8 5.9） |
| 迅雷内核 | `resources/bin/ThunderKernel.node`，SDK 版本 `6.0821.160.5` |
| 图形环境 | 不需要 X11 / Xvfb / Wayland |
| 实测 | Ubuntu 26.04.1 种子（6,482,409,472 字节）BT 直下、磁力元数据、暂停/恢复、删除、重启续传全部通过；Windows 7 eD2K 链接可开始下载（首包约 45 秒），暂停/恢复/重启续传通过 |

## 架构

```
                 qBittorrent Web API v2 (HTTP)
 Sonarr/Radarr/qB WebUI ───────────────┐
                                       ▼
                             ┌───────────────────┐
                             │  src/server.js    │  HTTP + 路由
                             │  src/qb-api.js    │  鉴权 / 参数 / JSON
                             └─────────┬─────────┘
                                       │
                             ┌─────────▼─────────┐
                             │ src/task-manager  │  hash 映射、状态机、
                             │ src/kernel.js     │  持久化、重启重建
                             └─────────┬─────────┘
                                       │ Node ABI 57
                             ┌─────────▼─────────┐
                             │ ThunderKernel.node│  迅雷 P2SP/BT 内核
                             │ libxl_thunder_sdk │  （官方 deb 自带）
                             └───────────────────┘
```

单进程运行：内核的异步回调绑定在创建它的 V8 isolate 上，跨进程调用会崩，因此 HTTP 层与内核必须同进程（见 `docs/EVALUATION.md`）。

## 快速开始（不安装，直接跑）

```bash
# 1. 解包 deb（不用安装到系统）
dpkg-deb -x com.xunlei.download_1.0.0.5_amd64.deb /opt/xunlei

# 2. 准备配置
cp config.example.json config.json
# 修改 kernelHome、dataDir、downloadDir、用户名密码

# 3. 启动（run-server.sh 会设置 ELECTRON_RUN_AS_NODE 与 LD_LIBRARY_PATH）
XL_QB_KERNEL_HOME=/opt/xunlei/opt/apps/com.xunlei.download/files \
  bash deploy/run-server.sh
```

或者用安装脚本（默认装到 `~/xl-qb`，不需要 root）：

```bash
./deploy/install.sh --deb ./com.xunlei.download_1.0.0.5_amd64.deb \
  --download /data/downloads --port 8080 --password 'change-me'
bash ~/xl-qb/start.sh      # 或 systemctl --user start xl-qb
```

> 如果代码是从 Windows 拷贝/解压过来的，可执行位可能丢失；统一用 `bash deploy/install.sh …`、`bash deploy/run-server.sh` 调用即可。`start.sh` 内部已用 `bash` 语义调用 `run-server.sh`，并写入了 `XL_QB_KERNEL_HOME`。

## Docker

镜像只包含 xlweb 适配层、WebUI 和运行时依赖，**不包含、也不重新分发迅雷的 deb / 内核二进制**。把合法的 deb 原包以 volume 挂到 `/thunder.deb`（或把存放 deb 的目录挂到 `/thunder`），容器启动时会以 root 自动解包到 `/opt/xunlei`，随后按 `PUID:PGID` 降权运行服务，不需要手动解包。

`PUID` / `PGID` 默认是 `1000` / `1000`，可设成与本机其他下载器或共享该目录的软件相同的数值（例如 `1000:100`）。首次启动会把 `/data`、`/downloads` 与解包后的内核目录的属主改为 `PUID:PGID`；已有大文件库不希望递归 chown 时可设 `SKIP_CHOWN=1`，此时需要自己保证目录对该 UID/GID 可写。

```bash
docker run -d --name xlweb \
  -p 8080:8080 \
  -v /path/com.xunlei.download_1.0.0.5_amd64.deb:/thunder.deb:ro \
  -v xlweb-data:/data \
  -v /path/downloads:/downloads \
  -e PUID=1000 \
  -e PGID=100 \
  -e QB_USERNAME=admin \
  -e QB_PASSWORD='change-me' \
  ghcr.io/veg0s/xlweb:latest
```

```bash
# 也可以挂载 deb 所在目录；容器会自动寻找其中的 *.deb
docker run -d --name xlweb \
  -p 8080:8080 \
  -v /path/to/debs:/thunder:ro \
  -v xlweb-data:/data \
  -v /path/downloads:/downloads \
  -e PUID=1000 -e PGID=100 \
  ghcr.io/veg0s/xlweb:latest
```

不需要先手动解包。若想缓存解包结果以减少每次启动的解包时间，可再挂一个命名卷 `-v xlweb-kernel:/opt/xunlei`；升级 deb 前删除该卷即可强制重新解包。也可继续挂载已解包的 `files` 目录（`-v /path/to/extracted/files:/opt/xunlei/files:ro -e XL_QB_KERNEL_HOME=/opt/xunlei/files`）。

> 不要同时使用 `docker run --user`：入口脚本需要 root 解包 deb、修正属主，再切换到 `PUID:PGID`。若容器以非 root 启动，入口会忽略 PUID/PGID 且无法解包 `.deb`，只能使用已经解包的只读内核目录。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PUID` / `PGID` | `1000` / `1000` | 运行服务的数值 UID/GID；需与共享下载目录的其他软件一致 |
| `SKIP_CHOWN` | `0` | 设为 `1` 跳过对 `/data`、`/downloads`、内核目录的递归 chown |
| `THUNDER_DEB` | `/thunder.deb` | deb 文件或包含 deb 的目录；默认还会自动扫描 `/thunder/*.deb` |
| `XL_QB_KERNEL_HOME` | `/opt/xunlei/files` | 已解包的 `files` 目录 |
| `DATA_DIR` | `/data` | SQLite、`state.json`、API Key |
| `DOWNLOAD_DIR` | `/downloads` | 默认下载目录 |
| `SAVE_PATH_ROOTS` | `DOWNLOAD_DIR` | 允许的保存根，冒号分隔 |
| `HOST` / `PORT` | `0.0.0.0` / `8080` | 监听地址 |
| `QB_USERNAME` / `QB_PASSWORD` | `admin` / `adminadmin` | qBittorrent 账号 |
| `XLWEB_API_KEY` | 自动生成 | 固定 qB 5.2 API Key；留空则首次启动生成到 `/data/api-key` |

```bash
# 验证镜像入口与运行时
docker run --rm ghcr.io/veg0s/xlweb:latest --check

# 验证入口能按指定 UID/GID 降权（用假内核快速检查，不会下载）
mkdir -p /tmp/fake-kernel && printf '#!/bin/sh\nid -u; id -g; echo "$HOME"\n' >/tmp/fake-kernel/thunder && chmod +x /tmp/fake-kernel/thunder
docker run --rm -v /tmp/fake-kernel:/opt/xunlei/files:ro \
  -e XL_QB_KERNEL_HOME=/opt/xunlei/files -e PUID=1000 -e PGID=100 -e SKIP_CHOWN=1 \
  ghcr.io/veg0s/xlweb:latest

# 查看日志（首次启动会打印自动生成的 API Key）
docker logs -f xlweb
```

### Docker Compose 示例

仓库根目录提供 [compose.yml](compose.yml) 和 [.env.example](.env.example)：

```bash
cp .env.example .env
# 编辑 .env：至少设置 QB_PASSWORD、PUID/PGID，并让 THUNDER_DEB_PATH 指向 deb 原包
docker compose up -d
docker compose logs -f xlweb
```

`compose.yml` 直接读取 `.env`：`PUID`/`PGID` 默认 `1000:1000`，`THUNDER_DEB_PATH` 支持相对 compose.yml 的路径或绝对路径，默认数据目录和下载目录是 `./data`、`./downloads`。`.env` 已加入 `.gitignore`，不要提交真实密码或 API Key。未设置 `QB_PASSWORD` 时 compose 会直接报错，不会用默认密码启动。

### host 网络模式

默认的 [compose.yml](compose.yml) 使用 bridge 网络，只有 WebUI/API 的 8080 被发布；一般下载场景已可使用。如果希望 BT 入站连接使用宿主机端口、或避免端口映射，可改用 [compose.host.yml](compose.host.yml)：

```bash
# 先停掉桥接模式，再启动 host 模式
docker compose down
docker compose -f compose.host.yml up -d
docker compose -f compose.host.yml logs -f xlweb
```

- host 模式使用 `network_mode: host`，`ports` 被忽略；服务直接监听 `.env` 里的 `PORT`（默认 8080），WebUI 就是 `http://宿主机IP:8080/`。桥接模式仍使用 `WEB_PORT` 作为宿主机入口端口；两个端口变量互不影响。
- 只运行其中一种模式。两个文件的服务名和容器名都是 `xlweb`，同时启动会冲突；切换前先 `docker compose down`（host 文件同样可 `-f compose.host.yml down`）。
- host 模式只有 Linux 支持；Docker Desktop（macOS/Windows）请继续使用默认 bridge 模式。

镜像由 GitHub Actions 在 push 到 `main`、打 `v*` tag 或手动触发时构建并推送到 GHCR；PR 只构建不推送。首次推送后，GHCR package 默认是 private，需要在 GitHub 的 package 设置里改为 public 才能匿名拉取。

## WebUI（MVP）

启动后直接打开 `http://HOST:PORT/`，用 `config.json` 里的用户名/密码登录。WebUI 与 API 同端口，零构建依赖（原生 JS/CSS），布局与交互参考 [qb-web](https://github.com/CzBiX/qb-web) 裁剪：

- 任务列表：状态筛选、名称搜索、进度/速度/剩余时间，每 2 秒自动刷新；进度条下方显示真实“已下载 / 总大小”；
- 批量操作：行内复选框 + 全选，支持批量暂停、批量恢复、批量删除（可选同时删除文件）；
- 布局：主内容全宽铺满浏览器；表格固定列宽比例（名称自适应、大小 9%、进度 18%、状态 10%、速度 9%、剩余 8%、操作 150px），操作列两个按钮固定一行；过长任务名以省略号截断，窄屏表格横向滚动而不是挤压列；
- 添加：磁力/eD2K/HTTP/.torrent URL，或上传 `.torrent` 文件，可指定保存路径（**目录选择器**，支持新建文件夹）、添加后暂停；
- 操作：暂停/继续、删除（可选同时删除文件）；
- 详情：文件列表、保存路径、大小、分享率、添加时间；内核未提供分文件进度，详情里不再展示伪进度；
- 设置：全局限速、API Key 展示/复制/轮换/删除（Key 持久化在 `dataDir/api-key`，关闭再打开仍显示）、账号信息。

静态资源（`/`、`/app.js`、`/style.css`）不需要鉴权，`/api/v2/*` 仍然需要 SID / Bearer / Basic。WebUI 源码在 `webui/`，安装脚本会一并复制到 `PREFIX/webui`。

![任务列表](docs/screenshots/webui-downloads.png)

![设置与 API Key](docs/screenshots/webui-settings-apikey.png)

> **同一保存目录的并发任务**：迅雷内核拒绝两个任务使用同一个路径字符串（`XL_CreateBTTask` 返回 `9128`），表现为第二个任务一直“等待中”。xl-qb 把每个任务的未完成数据放在 `<保存路径>/.incomplet/<hash>/` 隐藏暂存目录：内核可任意使用唯一子目录，用户目录里始终干净。任务真正完成后（内核状态 7 且下载字节达到总大小），用同一文件系统内的 `rename(2)` 把每个文件原子地移动到 `<保存路径>/<文件名>`，再清掉 `.incomplet/<hash>/` 中的内核边车与空目录（若没有别的任务在暂存则连 `.incomplet` 一起删除）；不复制数据，也不向用户目录暴露半成品。移动后内核任务会被释放，不继续做种。旧版本留下的硬链接暂存文件会在启动时识别同 inode 并清理暂存。旧任务和旧版本的子目录仍走等价路径别名（`/dir`、`/dir/.`……）兼容，启动时会把旧版本创建的子目录任务平铺回所选目录。目录选择器受 `savePathRoots` 白名单限制。

```bash
# VM 上验证 WebUI 与 API
python3 tests/webui_test.py    # 默认 http://127.0.0.1:18080
```

默认只监听 `127.0.0.1`。从开发机访问 VM 上的 WebUI：

```bash
ssh -N -L 18080:127.0.0.1:18080 user@your-vm
# 浏览器打开 http://127.0.0.1:18080/
```

要让局域网直接访问，把 `config.json` 的 `host` 改为 `0.0.0.0`（并换掉默认密码、最好放在反向代理后面）。

安装脚本会：

1. `dpkg-deb -x` 解包内核到 `PREFIX/kernel`；
2. 复制本仓库源码到 `PREFIX`；
3. 生成 `PREFIX/config.json`；
4. 写 `start.sh` / `stop.sh`；
5. 若当前 shell 有 systemd user bus，则安装并启动 `xl-qb.service`（`Restart=always`）。

## 配置

`config.json`（环境变量优先级更高）：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 监听地址；对公网开放请放在反向代理后并启用 TLS |
| `port` | `8080` | qB API 端口 |
| `username` / `password` | `admin` / `adminadmin` | qB4 风格登录凭据，部署后务必修改 |
| `apiKey` | 空 | 可选的 qB 5.2 `qbt_` API key 初始值；留空则首次启动自动生成，之后以 `dataDir/api-key` 为准 |
| `dataDir` | `/var/lib/xl-qb` | 状态、SQLite、torrent 元数据、peerId |
| `downloadDir` | `/data/downloads` | 默认下载目录 |
| `savePathRoots` | `[downloadDir]` | 允许的保存路径白名单，防止路径穿越 |
| `kernelHome` | `/opt/xunlei/files` | 解包后的 deb `files` 目录（含 `thunder`、`libxl_*.so`） |
| `webuiDir` | 空（自动） | WebUI 静态目录；留空则用仓库/安装目录下的 `webui/` |
| `pollIntervalMs` | `1000` | 查询内核任务状态的间隔 |
| `magnetTimeoutMs` | `120000` | 磁力元数据超时 |
| `allowUnauthenticated` | `false` | 仅供本机调试；生产保持 `false` |

环境变量：`XL_QB_CONFIG`、`XL_QB_HOST`、`XL_QB_PORT`、`XL_QB_DATA_DIR`、`XL_QB_DOWNLOAD_DIR`、`XL_QB_KERNEL_HOME`、`XL_QB_API_KEY`。

## 认证：qB4 账号密码 + qB5.2 API Key

qBittorrent 5.2（WebAPI 2.14.1）引入了 `qbt_` 前缀的 API key，Sonarr v4 的 commit `4c66cc2c33`（2026-01）已支持：在下载客户端设置里填写 API Key 后，它发送 `Authorization: Bearer <key>`，**不再调用 `auth/login`**。本项目同时支持两代鉴权，接 Sonarr/Radarr 时二选一即可：

| 模式 | 用法 | 适用 |
| --- | --- | --- |
| qB4 账号密码 | `POST /api/v2/auth/login` 取 `SID` Cookie，后续带 Cookie | 老版 Sonarr/Radarr、qB WebUI、浏览器 |
| qB5.2 API Key | 请求头 `Authorization: Bearer qbt_...` | 新版 Sonarr/Radarr；不经过 `auth/login` |
| Basic（qB 2.15 起） | 请求头 `Authorization: Basic base64(user:pass)` | 支持 Basic 的通用客户端 |

API Key 规则与 qB 5.2 一致：32 字符（`qbt_` + 28 位字母数字）、单 key、可轮换、轮换后旧 key 立即失效。可用接口：

- `POST /api/v2/app/rotateAPIKey`：生成/轮换，返回 `{"apiKey":"qbt_..."}`；
- `POST /api/v2/app/deleteAPIKey`：删除当前 key；
- `GET /api/v2/app/preferences`：返回 `web_ui_api_key`，供 WebUI 设置页展示；
- `GET /api/v2/app/webapiVersion` 返回 `2.14.1`，`app/version` 返回 `v5.2.0`。

首次启动若未配置 key，会在 `dataDir/api-key`（权限 0600）生成一个，并写入一次日志：

```bash
grep 'WebUI API key' ~/xl-qb/xl-qb.log 2>/dev/null || cat ~/xl-qb/data/api-key
# 也可以登录后用 Cookie 读取
curl -s -c /tmp/qb.cookie -d 'username=admin&password=adminadmin' \
  http://127.0.0.1:8080/api/v2/auth/login
curl -s -b /tmp/qb.cookie http://127.0.0.1:8080/api/v2/app/preferences | \
  python3 -c 'import json,sys; print(json.load(sys.stdin)["web_ui_api_key"])'
```

> 注意：API Key 只用于 `/api/v2/` 接口，不能访问 WebUI 静态页面，也不能代替 `auth/login`；这与 qB 5.2 的行为一致。Sonarr 中使用 API Key 时，用户名/密码留空。

## qBittorrent API 兼容范围

已实现并通过集成测试：

| 类别 | 端点 |
| --- | --- |
| 认证 | `POST /api/v2/auth/login`、`POST /api/v2/auth/logout`；`POST /api/v2/app/rotateAPIKey`、`deleteAPIKey`；`Authorization: Bearer qbt_...` / `Basic ...` |
| 应用 | `GET /api/v2/app/version`、`webapiVersion`、`buildInfo`、`preferences`、`defaultSavePath` |
| 传输 | `GET /api/v2/transfer/info`、`speedLimitsMode`；`POST transfer/setDownloadLimit`、`setUploadLimit`、`toggleSpeedLimitsMode` |
| 种子 | `GET /api/v2/torrents/info`、`files`、`properties`、`trackers`、`categories` |
| 操作 | `POST /api/v2/torrents/add`（multipart 上传 `.torrent` 或 `urls=` 磁力/HTTP）、`delete`、`pause`、`resume`、`toggle`、`recheck` |
| 分类 | `POST /api/v2/torrents/createCategory`、`editCategory`、`removeCategories`、`setCategory` |
| 同步 | `GET /api/v2/sync/maindata` |
| 兼容占位 | `torrents/setForceStart`、`torrents/filePrio`、`app/setPreferences`（接受请求，返回 `Ok.`） |

登录成功后返回 `SID` Cookie；除 `auth/login` 外的接口都要求带 Cookie 或上表两种 Authorization 之一。

### 状态映射

| 迅雷 `taskStatus` | qB `state` |
| --- | --- |
| 3 | `downloading` / `stalledDL`（按最近一次测速） |
| 5 或服务层暂停 | `pausedDL` / `pausedUP` |
| 7 或 progress ≥ 1 | `uploading` |
| 磁力元数据阶段 | `metaDL` |
| 其他 | `queuedDL` |
| 任务错误 | `error` |

### 暂停 / 恢复语义

迅雷内核的 `stopTask` 之后 `startTask` 返回 `XL_StartTask 9105`，任务无法从 stopped 恢复。因此：

- **暂停** = `stopTask`（保留文件）；
- **恢复 / recheck / 重启** = `deleteTask` + 用原 torrent、savePath、文件索引 `createBtTask` + `startTask`，复用磁盘上已有分片续传。

这是实测行为，不是本项目的取舍。

## 测试

```bash
# 服务已在 127.0.0.1:8080 运行
python3 tests/integration.py --base http://127.0.0.1:8080 \
  --user admin --password adminadmin --timeout 120
```

测试覆盖：登录、版本、`transfer/info`、HTTP 种子添加、进度增长、暂停、恢复、文件列表、属性、`sync/maindata`、删除、磁力元数据→下载、磁力删除。默认用 Ubuntu 26.04.1 种子，可用 `--torrent-url/--magnet` 替换。

WebUI 静态页、批量工具条与窄屏滚动检查：

```bash
XL_QB_URL=http://127.0.0.1:8080 python3 tests/webui_test.py
```

API Key 专项测试（含轮换、旧 key 失效、Basic、`preferences` 暴露 key）：

```bash
python3 tests/apikey_test.py --base http://127.0.0.1:8080 \
  --username admin --password adminadmin
```

并发与目录选择器（`.incomplet` 暂存、完成后原子移动与清理、路径别名兼容、目录白名单）：

```bash
python3 tests/concurrency_test.py --base http://127.0.0.1:8080 \
  --username admin --password adminadmin
```

## 已知限制

1. **分文件进度不可用**：内核只给整体 `downloadSize`，未暴露分文件已下载字节；WebUI 只展示任务总进度与真实“已下载 / 总大小”，详情页不再展示按全局比例伪造的分文件进度。
2. **上传/做种统计缺失，完成后不继续做种**：`uploaded`、`ratio`、`upspeed` 恒为 0；不支持强制做种/单任务限速。为把文件从隐藏暂存区移出并清理暂存，任务完成后会释放内核任务（不再做种）；WebUI/API 仍按 qBittorrent 语义显示为“做种中/uploading”，这是兼容状态而非真实上传。
3. **不支持账号登录**：匿名运行；迅雷账号的离线/加速/会员通道未接入，速度受匿名策略影响。
4. **重启后暂停任务进度显示 0**：暂停任务重建时内核不返回已下载量，恢复后进度会回到实际值。
5. **Node 8 EOL**：运行时来自 Electron 1.8.6，仅用于加载官方内核；不要在公网暴露，建议反向代理 + 认证。
6. **专有组件**：`ThunderKernel.node` 与 `libxl_thunder_sdk.so` 为迅雷所有；本项目不分发它们，仅调用本机已安装的 deb 内容。
7. **同目录任务使用隐藏暂存目录**：内核不允许两个任务使用同一路径字符串（`9128`）。新任务的数据先写到 `<保存路径>/.incomplet/<hash>/`，完成后用 `rename(2)` 逐个把文件原子移到 `<保存路径>/<文件名>`（同一文件系统内不复制数据），随即清理暂存目录与内核边车；移动后内核任务被释放，不继续做种。下载中用户目录里看不到临时文件，完成后 `.incomplet` 不会残留（除非还有其他下载中的任务）。删除任务会同时清理最终文件与暂存目录。旧任务/旧版本子目录仍使用 `/dir/.` 等价别名，并在启动时自动平铺回所选目录。
8. **WebAPI 版本口径**：`webapiVersion` 报 `2.14.1`（qB 5.2 的 key 能力起点），未实现 2.15.x 的 `processInfo`/`pieceAvailability` 等新端点；客户端若依赖这些端点会拿到 404。
9. **WebUI 是 MVP**：已内置全宽任务列表、真实总进度、多选批量暂停/恢复/删除、添加（含目录选择器）、详情、设置与 API Key 管理；RSS、PT 搜索、单任务限速、做种策略未实现。
10. **eD2K 支持范围**：已支持 `ed2k://|file|文件名|大小|MD4|/` 文件链接（API `urls=` 或 WebUI 添加），走内核 `createEmuleTask`。内核按官方 Linux 客户端的格式初始化：16 字符 peerId、`Ubuntu xx.xx-x86_64` 形式的系统标识，并在初始化后调用 `setUserInfo` / `setGlobalExtInfo`；缺少这些初始化时云查询返回空包、任务报 `114101` 并 Fail（xlweb 已自动处理）。首次获取源约需 45–90 秒，期间显示 `stalledDL` 属正常；仅支持 eD2K 文件链接，不支持 eD2K 服务器/搜索/part 文件；eD2K 任务同样使用 `.incomplet` 暂存并在完成后移动到保存目录。完整下载后的 finalize 路径与 BT 共用同一代码，但未用 3GB 链接等到下载完成再验证。

## License

xlweb 的源代码采用 [MIT License](LICENSE)，Copyright (c) 2026 veg0s。

MIT 仅覆盖本仓库中的适配层、WebUI、测试与脚本；**不覆盖**迅雷的 deb、`ThunderKernel.node`、`libxl_thunder_sdk.so` 或任何迅雷商标/服务。仓库与镜像均不包含这些专有组件，使用者需自行取得合法授权。qBittorrent 仅作为互操作目标，其代码不包含在本仓库中。详见 [NOTICE.md](NOTICE.md)。

## 目录

```
xlweb/
├── src/                  qBittorrent 兼容层与内核适配
├── webui/                零依赖 WebUI
├── deploy/
│   ├── run-server.sh     设置运行时环境并启动
│   ├── install.sh        解包 + 安装 + systemd --user
│   └── xl-qb.service     systemd 单元模板
├── docker/entrypoint.sh  容器入口：解包 deb、生成配置、启动
├── Dockerfile            Ubuntu 22.04 + Electron 运行库
├── .github/workflows/docker.yml  构建并推送 GHCR
├── tests/integration.py  端到端测试
├── tests/apikey_test.py  API Key / Basic / SID 鉴权测试
├── tests/webui_test.py   WebUI 静态页与登录流程测试
├── tests/concurrency_test.py 并发下载与目录选择器测试
└── docs/EVALUATION.md    可行性评估与实测记录
```
