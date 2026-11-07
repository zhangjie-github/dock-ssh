# DockSSH · 栈桥 SSH

一个中文优先、数据保存在本机的桌面 SSH / SFTP 工作台。连接有序，操作从容。

## 功能

- 会话分组、搜索、收藏、复制、快速连接；密码、私钥、SSH Agent 认证。
- 多标签真实终端、可拖动比例的双会话分屏、终端搜索与字号调整；应用界面支持深浅色主题。
- 主机指纹确认、指纹变化阻止连接、交互式认证、连接超时与保活。
- 单层跳板机、HTTP CONNECT / SOCKS5 代理；本地、远程、动态 SOCKS5 隧道。
- SFTP 文件浏览、通过系统文件选择器上传下载文件、目录创建、重命名、权限修改、非递归删除。
- 传输队列、进度、取消、重试和覆盖确认；临时文件完成后替换目标。
- 支持 `{{变量名}}` 的命令片段、参数预览、指定目标广播、可选会话日志和工作区连接列表／分屏方向保存。
- SQLite 配置存储、系统加密凭据、无凭据配置导入导出、OpenSSH 配置导入。

程序启动时没有虚构连接或演示数据，需要自行添加服务器。远程系统需要启用 SSH 服务；文件管理还需要服务端支持 SFTP。当前为 0.1.0 首个实用版本，完整方案中的会话拖放排序、文件拖放上传、连接批量编辑和配置继承等仍在后续范围，详见 [架构与版本范围](docs/architecture.md)。

下图来自本机临时 SSH 服务的真实端到端测试：

![DockSSH 深色工作区](docs/screenshots/workspace-dark.png)

![DockSSH 浅色工作区](docs/screenshots/workspace-light.png)

## 开发和运行

建议使用 Node.js 24 LTS、npm 11，以及 Windows 10/11 x64。其他平台尚未完成发布验收。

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

## Windows 安装包

```powershell
npm run dist
```

输出位于 `release/DockSSH-<version>-x64-Setup.exe`。`npm run pack` 只生成免安装目录。当前没有配置发布者代码签名，分发前可自行配置签名证书。

## 使用

1. 点击“新建连接”，填写主机、用户名和认证方式。SSH 端口默认 22。
2. 首次连接核对主机指纹。未知主机可选择仅本次信任或保存；已保存指纹变化时连接会被阻止。
3. 打开多个连接后可选择分屏。文件面板对应当前活动连接，双击目录进入。
4. 上传、下载使用系统文件选择器。传输完成前不应关闭应用；关闭时会提示活动任务。
5. 使用高级设置配置单层跳板机或上游代理；隧道面板管理端口转发。
6. 开启广播前明确选择目标会话。工作区恢复不会静默登录，需要主动发起恢复。

## 数据与安全边界

- 配置位于 Electron 的用户数据目录，Windows 通常为 `%APPDATA%/DockSSH`。可从设置打开实际目录。
- `dockssh.sqlite` 保存会话配置及加密凭据。密码和私钥口令使用 Electron `safeStorage` 加密；Windows 下由 DPAPI 提供保护。私钥文件内容不会写入配置库。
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
