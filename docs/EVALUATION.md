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

### 2.1 deb 结构与本轮更正

- 包 `com.xunlei.download` 1.0.0.5，`files/` 含 `thunder`（73MB）、`libnode.so`、`libxl_thunder_sdk.so`、`libxl_stat.so`、`resources/bin/ThunderKernel.node`（1.37MB），并且 `resources/app/out/main.js` 是完整的。
- **此前“1.0.0.5 缺前端、GUI 起不来”的结论是误读**：2026-12-18 在 VM 上 `dpkg -i` 安装并启动，GUI 在 Xvfb 中正常运行；`/tmp/xl1001` 与 `/tmp/xlroot` 两个解包目录都含 `out/main.js`，`thunder` 二进制大小也相同。
- 迭代路线仍选择直接驱动内核：headless 方式无需 X11，比维护 Electron GUI 进程更适合做服务。

### 2.2 无头运行与 ABI

- `ELECTRON_RUN_AS_NODE=1 ./thunder script.js` → Node 8.2.1，V8 5.9.211.38，modules 57。
- 用 stock Node v8.2.1（V8 5.8）加载同一 `.node`：同步调用正常，但异步回调在 `v8::Integer::New` 处 SIGABRT。**必须用 deb 自带 `thunder` 二进制**，这正好也是部署机上已有的东西。
- 初始化成功日志：`InitDownloadSdk enter/leave`、`XL_Init nResult:0`、`kernel ready version 6.0821.160.5`。

### 2.3 内核 API（逆向 + 实测）

```
initDataBase(dbPath, callback)
initDownloadSdk(appName, appKey, version, peerId16, dataDir, systemInfo, callback)
createBtTask(torrentPath, savePath, realIndexes[]) -> virtualId
createMagnetTask(magnet, torrentFilePath) -> virtualId
startTask(id) / stopTask(id) / deleteTask(id)
parserBtFileInfo(path, cb(err, {title, infoId, fileLists:[...], trackerUrls}))
queryTaskInfo(id, cb) / queryBtTaskInfo(id, cb)
```

- 磁力：`createMagnetTask` 之后**不会自动开始**，必须 `startTask`；元数据完成后任务 status=7，但不会自动转成 BT 任务，需要 `parserBtFileInfo` + `createBtTask`。
- `stopTask` 后 `startTask` 无效（`XL_StartTask ... 9105`，status 停在 5）。
- 重启后 SDK 不自动加载旧任务；用原参数 `createBtTask` 可直接复用磁盘文件续传。
- eD2K：`createEmuleTask(ed2kLink, savePath, fileName)`，参数与官方 Linux 客户端一致。使用 16 字符 `peerId`（如 `B2DD0788F620007V`）、`<发行版名>-<arch>` 的 `systemInfo`（如 `Ubuntu 24.04.5 LTS-x86_64`），并在初始化后调用 `setUserInfo('', '')` 与 `setGlobalExtInfo('isvip=0,viptype=,viplevel=0,userchannel=', false)`；实测缺少这些初始化时，内核向 `dlcontrol.chub.sandai.net:8080/query` 查询 eD2K 文件信息收到空包，任务以 `114101` 失败。xlweb 已按此初始化。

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

### 2.5 eD2K 逆向与端到端验证（2026-12-18）

- 错误码 `114101`（`0x1BDB5`）来自 `EmuleTask::OnQueryEmuleInfoSuccess`：解密后的 `QueryEmuleInfoResponse` 中 `resp+0xc == 0` 且索引查询状态 `GetIndexQueryState()==0` 时触发；不是“协议未实现”。内核二进制确实导出 `createEmuleTask`，`thunder` 主程序也含 `ed2k://` 解析与任务类型。
- 修正初始化后，headless 测试在 fresh dataDir 下创建任务：约 45 秒后 `state=downloading`，随后以约 0.13–1.2 MB/s 下载；暂停/继续/重启续传均通过（实测从 25MB→34MB→58MB 继续增长）。下载文件先写入 `<savePath>/.incomplet/<hash>/`，与 BT 共用完成后的 `rename(2)` 移动逻辑。
- 官方 GUI（Xvfb + xdotool 点击添加 Windows 7 eD2K 链接）在同一 VM 上也能下载（约 1 MB/s），用于对照确认内核能力；它不需要登录迅雷账号。
- 限制：只支持 eD2K 文件链接；不支持 eD2K 服务器/搜索/part 文件；首包等待 45–90 秒属正常（期间 `stalledDL`）；匿名 eD2K 速度与可用源取决于内核服务；3.4GB 的测试任务未等到下载完成，finalize 路径与 BT 共用但未单独完成实测。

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
- `tests/concurrency_test.py`：同一保存目录下的三个任务通过 `.incomplet` 暂存目录被内核接受、`save_path` 保持一致，目录选择器/新建目录/白名单，全部通过（0 failure）。完成后的最终验证（Docker，2026-12-18）：Sintel 129,302,391 字节从 `.incomplet/<hash>/` 用 `rename(2)` 移到 `/downloads`，最终文件 `nlink=1`、`.incomplet` 整个消失、日志只有一次 `task finalized`；容器重启后任务仍为 `uploading` / 进度 1 且 `virtualId=0`，不会重建内核任务或重下；完成态任务暂停/恢复分别得到 `pausedUP`/`uploading`，不重新触发内核下载。另用旧版硬链接状态（Sintel 已完成，暂存区与最终目录同 inode）启动，新代码识别同 inode 并清掉暂存，`stagingCleaned=true`、`virtualId=0`。
- Docker 运行验证（2026-12-18，VM）：镜像 `xlweb:test2` 挂载 deb 自动解包；`--check` 通过；`PUID:PGID=1000:100` 与 `23456:34567` 均真实降权（`id -u`/`id -g`/`HOME=/data` 检查通过）；真实容器 `/data`、`/downloads` 属主为 `1000:100`；启动 10 秒后 healthy；Sintel 上传后 200 下载到完成；`compose.host.yml` 在 VM 用 `PORT=18092` 实测可启动、API 登录/version 200，测试后已 down。测试容器随后已清理，当前部署为镜像 `xlweb:latest`、容器 `xlweb`，端口 18091。
- 真实浏览器验收（ego-browser）：登录、任务列表、设置弹卡（API Key 展示、轮换后关闭重开仍显示）、添加弹卡目录选择器均通过；页面刷新后也能用 SID 自动恢复登录；轮换 Key 后 Sonarr 需同步更新。
- 最终回归（干净实例，2026-12-05）：`integration.py` 0 failure（BT/磁力/暂停/恢复/删除）、`apikey_test.py` 0 failure（18 项）、`webui_test.py` 全部通过、`concurrency_test.py` 0 failure（10 项）。

## 5. 风险与合规

1. **许可**：`ThunderKernel.node`、`libxl_thunder_sdk.so`、`thunder` 均为迅雷专有组件，本项目不复制、不分发，只调用用户本机 deb 内的文件；对外提供服务前需确认迅雷用户协议是否允许。
2. **安全**：运行时是 EOL 的 Node 8；默认只监听 `127.0.0.1`，公网部署必须加反向代理、TLS、强口令，并限制 `savePathRoots`。
3. **稳定性**：内核是闭源异步回调，异常参数可能 SIGABRT；已用独立状态文件 + systemd `Restart=always` 兜底，重启后自动重建任务。
4. **能力边界**：匿名下载；无账号离线/加速；上传统计为 0；内核未提供分文件已下载字节，WebUI 只展示真实任务总进度与“已下载 / 总大小”，不展示伪造的分文件进度。内核拒绝两个任务使用同一路径字符串（`XL_CreateBTTask` 返回 `9128`），新任务写入 `<保存路径>/.incomplet/<hash>/` 暂存，完成后用 `rename(2)` 逐个原子移动到目标目录并清理暂存，因此多个任务可共享同一保存目录且下载中不暴露临时文件；移动后释放内核任务，**不再做种**（状态仍显示 `uploading` 仅为 qB 兼容语义）；旧任务用等价路径别名兼容，旧版硬链接暂存启动时清理。`rename` 要求暂存目录与目标目录在同一文件系统（当前均在 `savePath` 下，不跨挂载点）；删除任务会同时清理最终文件和暂存目录。整个 `savePath` 作为白名单根，选择器只隐藏 `.incomplet`。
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
