# xlweb 项目总结

> 记录日期：2026-12-18。本文是项目当前状态的快照，面向后续维护与交接；不包含任何私有地址、凭据或专有二进制。

## 1. 项目定位

**xlweb** 把迅雷 Linux 客户端 `com.xunlei.download` 1.0.0.5 自带的下载内核跑成无图形界面的常驻服务，并对外提供 **qBittorrent Web API v2** 兼容接口与内置 WebUI。Sonarr、Radarr、qBittorrent 系 WebUI 等现成客户端可以直接连接。

- 仓库：<https://github.com/veg0s/xlweb>（公开，默认分支 `main`）
- 许可证：MIT（`Copyright (c) 2026 veg0s`）；`NOTICE.md` 明确不覆盖迅雷专有组件
- 容器镜像：`ghcr.io/veg0s/xlweb`（公开，`latest` / `main` / `sha-*`，`linux/amd64`）
- 当前提交：`c0a047f`（`chore: adopt MIT license`）

## 2. 关键运行约束

- 内核只在 deb 自带 Electron 1.8.6 的 V8 5.9（Node 8.2.1）下 ABI 兼容；独立 Node 8 加载 `ThunderKernel.node` 会在异步回调时崩溃。
- 通过 `ELECTRON_RUN_AS_NODE=1 ./thunder <script>` 使用该二进制当运行时，不需要 X11/Xvfb/Wayland。
- 1.0.0.5 包内 `resources/app/out/main.js` 缺失，原 GUI 不可用；对项目无影响，只调用 `resources/bin/ThunderKernel.node`。
- 镜像不包含、不再分发迅雷 deb/SDK；运行时挂载合法取得的 deb（`/thunder.deb`）或已解包目录。

## 3. 架构与目录

```
xlweb/
├── src/
│   ├── server.js         HTTP 入口、鉴权路由、静态资源
│   ├── qb-api.js         qBittorrent Web API v2 端点与字段映射
│   ├── task-manager.js   任务状态机、持久化、暂存/落盘、恢复
│   ├── kernel.js         内核 ABI 封装、任务/元数据轮询
│   ├── webui.js          WebUI 静态白名单服务
│   ├── multipart.js      torrent 上传解析
│   ├── config.js / util.js / logger.js
├── webui/                零依赖原生 WebUI（HTML/CSS/JS）
├── deploy/               install.sh、run-server.sh、systemd 单元
├── docker/entrypoint.sh  解包 deb、生成配置、启动
├── tests/                integration / apikey / webui / concurrency
├── docs/                 EVALUATION.md、本总结、截图
├── Dockerfile
└── .github/workflows/docker.yml
```

## 4. 已实现行为

### 内核适配

- `initDataBase(dbPath, cb)` → `initDownloadSdk(appName, appKey, sdkVersion, peerId, dataDir, systemInfo, cb)`；peerId 是 16 字符，`systemInfo` 形如 `Ubuntu 24.04.5 LTS-x86_64`，初始化后还要 `setUserInfo('', '')` 与 `setGlobalExtInfo('isvip=0,viptype=,viplevel=0,userchannel=', false)`（缺少这些初始化时 eD2K 任务报 `114101`）。
- BT 种子：`parserBtFileInfo(path, cb)` 后用 `createBtTask(torrentPath, savePath, indexes)`，再 `startTask`。
- 磁力：`createMagnetTask(magnet, metaPath)` → 轮询 `queryBtTaskInfo` 直到拿到元数据 → 解析生成的 `.torrent` → `createBtTask`（内核不会自动为磁力任务建 BT 任务）。
- eD2K：`createEmuleTask(link, stagingDir, fileName)` + `startTask`；只支持 `ed2k://|file|name|size|md4|/`，元数据/文件名先由本项目解析并生成 qB hash（`sha1('ed2k:' + link)`）。fresh dataDir 下约 45 秒开始下载，暂停/恢复/重启续传通过；与 BT 共用 `.incomplet` 暂存和完成后移动逻辑。
- 暂停用 `stopTask`；恢复/重启时内核拒绝直接续用已暂停的任务，因此采用 `deleteTask + createBtTask` 重建，保留已下载分片续传。
- 状态映射：0 无、2 等待、3 下载、5 暂停、7 完成；终态/错误按任务状态映射到 qB 语义。

### 同目录多任务

- 内核把“相同保存路径字符串”判为重复（错误 `9128`）；等价路径（`/.`、`//`、`../`、符号链接）可通过。
- 新任务统一使用隐藏暂存：`<savePath>/.incomplet/<hash>/`；内核状态 7 且下载字节达到总大小后，用 `rename(2)` 逐个把文件原子移到 `<savePath>/<文件名>`，再清掉暂存目录、内核边车与空 `.incomplet`。移动后释放内核任务，不再做种（状态仍报 `uploading` 属 qB 兼容语义）。
- 下载中最终目录不暴露半成品；删除任务清理最终文件与暂存目录；旧任务继续用 `/dir/.` 别名兼容；旧版以硬链接落盘的任务在启动时识别同 inode 并清掉暂存。
- 目录 API 隐藏 `.incomplet`，且只允许配置的 `savePathRoots` 范围内浏览。

### 协议与鉴权

- qBittorrent Web API v2：`auth/login`、`app/version`、`app/webapiVersion`、`app/preferences`、`app/rotateAPIKey`、`app/deleteAPIKey`、`torrents/*`、`transfer/*`、`sync/maindata` 等（详见 README 表格）。
- 三套鉴权：qB4 SID Cookie、qB 5.2 API Key（`qbt_` + 28 位，`Authorization: Bearer`）、Basic Auth。
- `webapiVersion` 报 `2.14.1`；API Key 轮换后旧 key 立即失效，key 持久化于数据目录。
- API Key 不能访问认证端点与静态资源；未认证的 API 返回 403，登录页与静态白名单可访问。

### WebUI

- 全宽布局；表格固定列宽：名称自适应、大小 9%、进度 18%、状态 10%、速度 9%、剩余 8%、操作 150px；操作列两按钮同排不换行，长名称省略号，窄屏横向滚动。
- 任务列表、真实总进度（已下载/总大小）、速度/剩余时间、详情（文件与属性）。
- 多选与批量暂停/恢复/删除（删除可选择同时删文件）。
- 添加链接/磁力与种子文件上传；保存目录选择器（根目录限制、隐藏暂存、拒绝穿越）。
- 设置：全局限速、API Key 显示/复制/轮换/删除、账号信息。
- 定时刷新，暂停/删除后立即刷新。

## 5. 部署

### Docker（GHCR）

```bash
docker run -d --name xlweb \
  -p 8080:8080 \
  -v /path/com.xunlei.download_1.0.0.5_amd64.deb:/thunder.deb:ro \
  -v xlweb-data:/data \
  -v /path/downloads:/downloads \
  -e QB_USERNAME=admin \
  -e QB_PASSWORD='change-me' \
  ghcr.io/veg0s/xlweb:latest
```

首次启动查看自动生成的 API Key：`docker logs xlweb | grep 'WebUI API key'`。

### 原生 / systemd 用户服务

`deploy/install.sh --deb <deb> --install-dir <dir> --no-systemd` 可用于无 root 环境；`deploy/run-server.sh` 设置 `LD_LIBRARY_PATH`、内核目录与配置后启动 Node 服务。

## 6. 验证记录

- 虚拟机原生端到端（真实迅雷内核）：BT 直下、磁力元数据解析后建 BT 任务、暂停/恢复、重启续传、删除、同目录多任务全部通过。
- 回归：`integration.py`、`apikey_test.py`、`webui_test.py`、`concurrency_test.py` 均通过（0 failure）。
- 浏览器验收：SID 登录、设置弹窗、API Key 轮换并重开校验、路径选择器、批量暂停/恢复/删除已实测。
- CI：GitHub Actions 构建并推送 GHCR 成功；镜像 `--check` 冒烟通过；匿名拉取 `latest` manifest 返回 200。
- CI 范围限制：未在 CI 容器内挂载专有 deb 跑真实下载；真实下载在 VM 原生环境验证。

## 7. 已知限制

- 分文件进度不可用（内核只给整体 `downloadSize`）；上传/做种统计缺失。
- 未接入迅雷账号登录、离线/会员加速；匿名速度受策略影响。
- 重启后暂停任务进度可能先显示 0，恢复后回到实际值。
- 不支持 RSS、PT 搜索、单任务限速、做种策略；`processInfo`/`pieceAvailability` 等 2.15.x 端点未实现。
- 运行时 Node 8/Electron 1.8.6 已 EOL，不建议直接暴露公网；应由反向代理 + 认证保护。
- 迅雷专有组件不在仓库与镜像内，使用者需自行确认许可与合规。

## 8. 关键经验

- 先做单变量探针确认内核判重规则，再选“等价别名/暂存+完成后原子移动”而非直接改用户目录布局；实测内核不会对最终路径已有文件自动校验续种，因此完成后释放内核任务并在文档中明确不做种。
- 创建/启动返回 0 不等于成功，必须回读任务状态、文件落盘与 inode。
- 浏览器验收注意原生 `confirm` 会阻塞 CDP；本机沙箱下 headless 浏览器受限时，以真实 VM/浏览器工具取证。
- 公开仓库前审计并移除内网地址、凭据与私钥；许可证只覆盖原创代码。
