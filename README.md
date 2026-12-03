# DockSSH · 栈桥 SSH

一个中文优先、数据保存在本机的桌面 SSH / SFTP 工作台。连接有序，操作从容。

## 功能

- 会话分组、搜索、收藏、复制、快速连接；密码、私钥、SSH Agent 认证。
- 多标签真实终端、可拖动比例的双会话分屏、终端右键菜单（复制、粘贴、全选、查找、滚动到底部、清屏）、终端搜索与字号调整；应用界面支持深浅色主题。
- Linux 服务器状态面板：CPU、内存、磁盘容量与网卡收发速率；进程列表展示 CPU 与内存占用，支持点击列头升降序排序、名称／PID 筛选、右键确认结束进程，以及暂停、收起和分区／网卡选择。
- 主机指纹确认、指纹变化阻止连接、交互式认证、连接超时与保活。
- 单层跳板机、HTTP CONNECT / SOCKS5 代理；本地、远程、动态 SOCKS5 隧道。
- SFTP 文件浏览、通过系统文件选择器上传下载文件、目录创建、重命名、权限修改、非递归删除；文件、目录和空白区域提供对应右键菜单，支持复制名称／路径、查看属性／大小及准备终端目录切换命令。
- 传输队列、进度、取消、重试和覆盖确认；临时文件完成后替换目标。
- 支持 `{{变量名}}` 的命令片段、参数预览、指定目标广播、可选会话日志和工作区连接列表／分屏方向保存。
- SQLite 配置存储、系统加密凭据、无凭据配置导入导出、OpenSSH 配置导入。

程序启动时没有虚构连接或演示数据，需要自行添加服务器。远程系统需要启用 SSH 服务；文件管理还需要服务端支持 SFTP。当前版本为 0.8.0，新增 macOS Ventura 13 及以上的 Apple Silicon / Intel 构建与平台适配，发布验收状态见[验证记录](docs/verification.md)。完整方案中的会话拖放排序、文件拖放上传、连接批量编辑和配置继承等仍在后续范围，详见 [架构与版本范围](docs/architecture.md)。

下图来自本机临时 SSH 服务的端到端测试，监控指标使用固定测试样本：

![DockSSH 深色工作区](docs/screenshots/workspace-dark.png)

![DockSSH 浅色工作区](docs/screenshots/workspace-light.png)

关闭确认也跟随应用主题：[深色效果](docs/screenshots/close-dialog-dark.png) · [浅色效果](docs/screenshots/close-dialog-light.png)。

## 开发和运行

建议使用 Node.js 24 LTS、npm 11。Windows 10/11 x64 和 macOS Ventura 13+（Apple Silicon / Intel）均可构建；Linux 暂未提供安装包和发布验收。

```powershell
npm ci
# Electron 45 使用显式安装命令下载桌面运行时
npm run install:runtime
npm run dev
```

如果包管理器阻止依赖的安装脚本，需要允许 Electron / esbuild 所需的安装操作。不要通过关闭 TLS 校验解决下载问题；可以选择可信镜像或配置受信任的证书。

```powershell
npm run typecheck
npm test
npm run build
npm start
```

开发模式的 React 界面支持热更新；修改 Electron 主进程或 SSH 服务后需要重启 `npm run dev`。

macOS 使用相同的 npm 命令。`npm run dev` 默认使用宿主平台运行时；首次运行若缺少 Electron 二进制，先执行 `npm run install:runtime`。

## 安装包

### Windows

```powershell
npm run dist
```

输出位于 `release/DockSSH-<version>-x64-Setup.exe`。`npm run pack:win` 只生成免安装目录。当前没有配置发布者代码签名，分发前可自行配置签名证书。

### macOS

```bash
npm run pack:mac       # 生成 .app，输出到 release/mac-<arch>/
npm run dist:mac       # 生成 DMG 和 ZIP
npm run test:packaged  # 对打包程序运行端到端验证
npm run verify:mac     # 类型检查、测试、打包及打包后验证
```

产物位于 `release/`。`npm run pack` / `npm run dist` 按当前宿主平台构建；也可用 `--arm64` / `--x64` 指定架构。当前默认生成独立架构包，不生成 universal 包。

未签名或临时签名的应用首次打开时，可在 Finder 中右键选择“打开”，或在系统“隐私与安全性”中允许运行。不要为消除提示而关闭系统全局安全检查。正式分发应配置 Developer ID 签名和 Apple 公证：

```bash
export CSC_LINK=/path/to/DeveloperIDApplication.p12
export CSC_KEY_PASSWORD='...'
export APPLE_ID='...'
export APPLE_APP_SPECIFIC_PASSWORD='...'
export APPLE_TEAM_ID='...'
npm run dist:mac
REQUIRE_NOTARIZED=1 ./scripts/verify-mac-signing.sh release/mac-arm64/DockSSH.app
```

签名证书和 Apple ID 凭据应保存在 CI 密钥或本机安全存储中，不要提交到仓库。签名权限位于 `build/entitlements.mac*.plist`；未配置证书时 electron-builder 可能仅做临时签名，不能等同于可公开分发的签名包。

macOS 上 Cmd+W 关闭窗口并断开会话，但应用保留在 Dock；点击 Dock 图标可重新打开。Cmd+Q 退出应用，有活动连接或传输时会要求确认。快捷键可在界面中查看，Windows 上继续使用 Ctrl。

## 使用

1. 点击“新建连接”，填写主机、用户名和认证方式。SSH 端口默认 22。
2. 首次连接核对主机指纹。未知主机可选择仅本次信任或保存；已保存指纹变化时连接会被阻止。
3. 打开多个连接后可选择分屏。文件面板对应当前活动连接，双击目录进入。
4. 上传、下载使用系统文件选择器。有活动连接或未完成传输时，关闭窗口会显示与当前深浅主题一致的确认面板，默认选择“继续使用”；确认关闭后断开连接并取消未完成的传输。
5. 使用高级设置配置单层跳板机或上游代理；隧道面板管理端口转发。
6. 开启广播前明确选择目标会话。工作区恢复不会静默登录，需要主动发起恢复。
7. 连接 Linux 服务器后，终端上方显示服务器状态。CPU 与网络速率需要两次采样，首次会显示“采样中”；可选择磁盘挂载点和网卡，也可暂停或收起面板。分屏时面板对应当前活动会话。
8. 在远程文件列表中右键文件或文件夹，选择“查看大小”。目录递归累计常规文件的内容字节数，包含隐藏文件，不展开符号链接；统计期间可以取消，无法完整读取时会明确提示。这里的内容大小与文件系统实际分配的磁盘空间不同，详见[大小统计说明](docs/remote-file-size.md)。
9. 右键菜单还提供上传／下载、重命名、权限、属性及复制操作；在空白处右键可新建文件夹和刷新。“在终端进入此目录”将命令填入命令区，确认终端处于 shell 提示符后点击发送，仅作用于当前会话。详见[远程文件右键菜单](docs/remote-file-menu.md)。
10. 点击内存卡片的“查看进程”或监控面板底部的“进程内存”，查看进程名、PID、UID、CPU 占用率、驻留内存（RSS）及占比。点击 CPU／驻留内存列头切换升降序，支持名称／PID 筛选；CPU 首次采样显示 —，按单核 100% 计，多线程可超过 100%。列表跟随当前会话采样，默认收起。右键进程选择“结束进程”，核对服务器、进程名和 PID 后发送正常退出请求。

监控通过独立 SSH 执行通道只读采集，不向终端输入命令，也无需安装远端代理或使用 sudo。每次采样完成后等待 5 秒再刷新；切换会话、暂停、收起或窗口隐藏会停止原面板的后续采样。磁盘显示容量占用，网络显示接收／发送字节速率（不是互联网带宽百分比）。系统不支持或权限不足时会提示，不以零值代替未知数据。更多指标口径见 [服务器监控说明](docs/server-monitoring.md)。

## 数据与安全边界

- 配置位于 Electron 的用户数据目录，Windows 通常为 `%APPDATA%/DockSSH`，macOS 为 `~/Library/Application Support/DockSSH`。可从设置打开实际目录。
- `dockssh.sqlite` 保存会话配置及加密凭据。密码和私钥口令使用 Electron `safeStorage` 加密；Windows 下由 DPAPI、macOS 下由 Keychain 提供保护。私钥文件内容不会写入配置库。
- 未勾选保存的凭据仅在当前应用进程中使用；退出后需要重新输入。
- 普通配置导出包含连接、分组和命令片段，不包含密码、私钥口令、私钥内容、已信任的主机指纹、外观设置或工作区状态。私钥路径属于配置，可能包含本机用户名。
- 会话日志默认关闭。启用后记录远端终端输出，输出可能包含业务敏感信息，需要自行保管。
- 重连会创建新的 SSH 会话，不会重放历史命令，也不保证原远端进程继续运行。
- 关闭文件面板不会关闭连接。连接断开会取消关联传输和隧道。
- 文件删除为非递归操作；非空目录需逐项处理。可一次选择多个本地文件上传，目录递归上传下载和文件拖放上传尚未实现；失败重试从头开始传输。
- 终端输出只作为终端内容渲染，不启用自动打开链接或远程 OSC52 写剪贴板。

更多说明见 [安全设计](docs/security.md) 和 [架构与版本范围](docs/architecture.md)。

## OpenSSH 配置导入

支持具体 `Host` 条目、`HostName`、`User`、`Port`、`IdentityFile`、`IdentityAgent` 和单层 `ProxyJump`，按 OpenSSH 的“首次赋值优先”应用默认项。涉及 `Match`、`Include`、多跳或不支持的认证/代理语义时会明确报告，避免错误直连。不会执行 `ProxyCommand`、`LocalCommand` 或其他配置中的命令。

## 验证

自动化测试在本机启动临时 SSH 服务，不需要真实服务器密码。测试使用独立临时目录，不读写用户 SSH 配置。`npm run test:smoke` 启动隔离数据目录中的实际 Electron 应用并验证核心 UI / IPC 流程；生成安装包后，`npm run test:packaged` 对打包后的程序执行相同的端到端验证。测试截图位于 `test-results/`。

已实现的功能和仍待验证的场景以本次提交中的测试与 `docs/architecture.md` 为准。
