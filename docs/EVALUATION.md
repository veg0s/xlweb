# 迅雷 Linux deb → Headless 服务 + qBittorrent API：可行性评估与实测记录

日期：2026-12-04
对象：`com.xunlei.download_1.0.0.5_amd64.deb`（迅雷 Linux 客户端，Electron 1.8.6）
目标环境：Ubuntu 24.04.5 x86_64，无 X11，普通用户（无 root）
结论：**可行**，且不需要 Xvfb、不需要 root、不需要修改系统库。已实现可运行的原型并完成端到端测试。

## 1. 结论先行

| 问题 | 答案 |
| --- | --- |
| deb 里的下载内核能否脱离 GUI 运行？ | 能。`ELECTRON_RUN_AS_NODE=1 ./thunder` 把 Electron 当 Node 8.2.1 用，内核原生插件正常加载、初始化、下载。 |
| 是否需要 X11/Xvfb？ | 不需要。下载路径完全不碰 GTK/Chromium 渲染。 |
| 能否提供 qBittorrent API？ | 能。qB Web API v2 是普通 HTTP+JSON，已实现常用子集并通过脚本测试。 |
| 能否暂停/恢复/重启续传？ | 暂停可以；**恢复必须删除任务后按原参数重建**（内核 stopped 状态不可 start）；重启同理，重建后复用文件续传。 |
| 磁力能否用？ | 能，但必须显式 `startTask`，且元数据下载完成后要解析 `.torrent` 再建 BT 任务。 |
| 主要风险 | 专有 SDK 的许可/条款；匿名速度受限；Node 8 EOL；内核 API 无官方文档、版本升级可能变形。 |

## 2. 关键证据

### 2.1 deb 结构与“缺前端”的发现

- 包 `com.xunlei.download` 1.0.0.5，`files/` 含 `thunder`（73MB）、`libnode.so`、`libxl_thunder_sdk.so`、`libxl_stat.so`、`resources/bin/ThunderKernel.node`（1.37MB）。
- `resources/app/package.json` 指向 `./out/main.js`，但 **`resources/app/out/` 整个目录不存在**；`thunder` 二进制与 `snapshot_blob.bin` 中也搜不到 `InitDownloadSdk|CreateBtTask|ThunderKernel`。
- 对照完整包 1.0.0.1（`archive.kylinos.cn`，46,226,604 字节）含 746KB 的 `out/main.js`，可确认 1.0.0.5 这个包**前端入口缺失**，GUI 按现状起不来；但下载内核完整。

因此，“改造 GUI 客户端”不是可行路线；正确路线是直接驱动它自带的内核。

### 2.2 无头运行与 ABI

- `ELECTRON_RUN_AS_NODE=1 ./thunder script.js` → Node 8.2.1，V8 5.9.211.38，modules 57。
- 用 stock Node v8.2.1（V8 5.8）加载同一 `.node`：同步调用正常，但异步回调在 `v8::Integer::New` 处 SIGABRT。**必须用 deb 自带 `thunder` 二进制**，这正好也是部署机上已有的东西。
- 初始化成功日志：`InitDownloadSdk enter/leave`、`XL_Init nResult:0`、`kernel ready version 6.0821.160.5`。

### 2.3 内核 API（逆向 + 实测）

```
initDataBase(dbPath, callback)
initDownloadSdk(appName, appKey, version, peerId40hex, dataDir, systemInfo, callback)
createBtTask(torrentPath, savePath, realIndexes[]) -> virtualId
createMagnetTask(magnet, torrentFilePath) -> virtualId
startTask(id) / stopTask(id) / deleteTask(id)
parserBtFileInfo(path, cb(err, {title, infoId, fileLists:[...], trackerUrls}))
queryTaskInfo(id, cb) / queryBtTaskInfo(id, cb)
```

- 磁力：`createMagnetTask` 之后**不会自动开始**，必须 `startTask`；元数据完成后任务 status=7，但不会自动转成 BT 任务，需要 `parserBtFileInfo` + `createBtTask`。
- `stopTask` 后 `startTask` 无效（`XL_StartTask ... 9105`，status 停在 5）。
- 重启后 SDK 不自动加载旧任务；用原参数 `createBtTask` 可直接复用磁盘文件续传。

### 2.4 实测数据（Ubuntu 26.04.1 desktop amd64）

种子：`ubuntu-26.04.1-desktop-amd64.iso.torrent`，infohash `5b1e0d988fc7a0c9e99bd852071681a59974b39f`，6,482,409,472 字节，单文件。

| 场景 | 结果 |
| --- | --- |
| BT 直下（内核探针） | 10s 0.3MB → 20s 10.9MB → 30s 33MB → 40s 58.8MB → 50s 99.9MB |
| 磁力（带 tracker + startTask） | 2s 内元数据 494,717 字节；解析建 BT 后 30s 下载 8.2MB |
| API 端到端（本项目） | 添加 4.2s 返回 `Ok.`；3s 后 progress 0.0001；15s 约 5.5MB；速度 1–3MB/s |
| 暂停 | `stopTask` 后状态 `pausedDL` |
| 恢复 | 删除重建，进度从 1.11% 继续增长 |
| 重启 | 新进程重建任务，9s 后进度从 1.141% 涨到 1.147% |
| 暂停后重启 | 任务保持 `pausedDL`；resume 后进度恢复到 1.219% 并继续 |
| multipart 上传 `.torrent` | 返回 `Ok.`，任务进入下载 |

## 3. 方案对比

| 方案 | 可行性 | 代价 |
| --- | --- | --- |
| **A. Node 8.2.1 直接加载内核（采用）** | 已验证 | 需要 deb 自带 `thunder` 作运行时；内核崩溃会带走 HTTP 进程，用 systemd 拉起 + 状态持久化兜底 |
| B. Electron 1.8.6 + 自定义 main.js + Xvfb | 理论可行 | 需要 Xvfb 或 root 启动 X；多一层 GUI 运行时；ABI 反而最稳 |
| C. 补回官方 `out/main.js` 跑 GUI，再用 CDP 控制 | 不可行 | 1.0.0.5 缺前端；即使补 1.0.0.1 的 JS，仍需 X11，且是逆向私有 IPC |
| D. 放弃迅雷内核，用 aria2/transmission 顶替 | 可行但偏离目标 | 失去迅雷 P2SP/离线通道，等于换产品 |

选 A 的核心理由：下载路径与 GUI 完全解耦，部署最轻；内核与 HTTP 同进程，避免跨 isolate 回调崩溃。

## 4. 已交付原型

- `src/kernel.js`：内核加载、初始化、任务查询封装，15s 回调超时，崩溃回调 `process.exit(70)` 交给 supervisor。
- `src/task-manager.js`：hash→任务映射、状态机、磁力两阶段、暂停/恢复/重启重建、`state.json` 原子持久化、保存路径白名单、删除文件保护。
- `src/qb-api.js`：qB v2 路由、SID 会话、qB 5.2 `qbt_` API Key（Bearer）与 Basic 鉴权、multipart 解析、参数与 JSON 映射；`webapiVersion` 2.14.1。
- `src/server.js`：HTTP 服务、LD_LIBRARY_PATH 自愈（必要时 re-exec）、优雅退出。
- `webui/` + `src/webui.js`：零构建依赖的 WebUI MVP（登录、全宽任务列表/筛选/搜索、真实总进度、多选批量暂停/继续/删除、磁力/URL/.torrent 添加、目录选择器、文件与属性、全局限速、API Key 管理），静态资源白名单托管，API 仍走鉴权。
- `deploy/`：安装、启动、systemd user 单元。
- `tests/integration.py`：上述端到端用例，全部通过（0 failure）。
- `tests/apikey_test.py`：API Key 轮换/失效、Basic、SID 与 `preferences.web_ui_api_key` 共 18 项检查，全部通过（0 failure）。
- `tests/webui_test.py`：登录页、静态资源、未鉴权拦截、登录后 preferences/version，全部通过（0 failure）。
- `tests/concurrency_test.py`：同一保存目录下的三个任务通过 `.incomplet` 暂存目录被内核接受、`save_path` 保持一致，目录选择器/新建目录/白名单，全部通过（0 failure）。
- 真实浏览器验收（ego-browser）：登录、任务列表、设置弹卡（API Key 展示、轮换后关闭重开仍显示）、添加弹卡目录选择器均通过；页面刷新后也能用 SID 自动恢复登录；轮换 Key 后 Sonarr 需同步更新。
- 最终回归（干净实例，2026-12-05）：`integration.py` 0 failure（BT/磁力/暂停/恢复/删除）、`apikey_test.py` 0 failure（18 项）、`webui_test.py` 全部通过、`concurrency_test.py` 0 failure（10 项）。

## 5. 风险与合规

1. **许可**：`ThunderKernel.node`、`libxl_thunder_sdk.so`、`thunder` 均为迅雷专有组件，本项目不复制、不分发，只调用用户本机 deb 内的文件；对外提供服务前需确认迅雷用户协议是否允许。
2. **安全**：运行时是 EOL 的 Node 8；默认只监听 `127.0.0.1`，公网部署必须加反向代理、TLS、强口令，并限制 `savePathRoots`。
3. **稳定性**：内核是闭源异步回调，异常参数可能 SIGABRT；已用独立状态文件 + systemd `Restart=always` 兜底，重启后自动重建任务。
4. **能力边界**：匿名下载；无账号离线/加速；上传统计为 0；内核未提供分文件已下载字节，WebUI 只展示真实任务总进度与“已下载 / 总大小”，不展示伪造的分文件进度。内核拒绝两个任务使用同一路径字符串（`XL_CreateBTTask` 返回 `9128`），新任务已改为写入 `<保存路径>/.incomplet/<hash>/` 暂存，完成后用硬链接原子出现在目标目录，因此多个任务可共享同一保存目录且下载中不暴露临时文件；旧任务用等价路径别名兼容。硬链接要求暂存目录与目标目录在同一文件系统（当前均位于 `savePath` 下）；内核在暂存目录留下的 `.js` 元数据边车在删除任务后可能残留，不占实质空间。
5. **版本漂移**：内核 API 无公开文档，升级 deb 后需重跑 `tests/integration.py`；`initDownloadSdk` 的 6 个字符串参数顺序来自 1.0.0.1 前端调用代码，已在本包实测通过。

## 6. 工作量（已完成口径）

| 阶段 | 内容 | 实际 |
| --- | --- | --- |
| 逆向 | 包结构、ABI、API 签名、状态语义 | 约 0.5 天 |
| 内核适配 | 初始化、BT/磁力、暂停/恢复/重启 | 约 0.5 天 |
| API 层 | qB v2 子集、鉴权、multipart、持久化 | 约 0.5 天 |
| 测试 | 端到端脚本、VM 实测、回归 | 约 0.5 天 |
| 部署 | install.sh、systemd、文档 | 约 0.5 天 |

后续若要做成产品，建议追加：账号登录与限速策略、分片级进度、Prometheus 指标、崩溃自动重建的幂等性测试、qB WebUI/Sonarr 真机联调。

## 7. 建议

- 内部使用/自建下载机：按当前原型部署即可，先小范围验证目标 tracker 的连通性与速度。
- 对外提供服务：先过许可与安全门禁；默认关闭公网监听，必须加认证与 TLS。
- 若迅雷升级 deb：先解包比对 `ThunderKernel.node` 导出表与 `initDownloadSdk` 参数，再跑集成测试，不要直接替换生产。
