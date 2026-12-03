import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell, Menu, nativeTheme, type MenuItemConstructorOptions } from 'electron';
import { join, basename, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { StateStore } from './store';
import { WorkerClient } from './worker-client';
import { mergeCredentials } from './credentials';
import { parseOpenSSHConfig } from './openssh-import';
import { validateCommand, profileDraftSchema, snippetSchema } from '../shared/validation';
import { COMMANDS, type AppEvent, type CommandName, type Credentials, type ProfileDraft, type SessionStatus, type Transfer, type WorkerConnect } from '../shared/types';

let window: BrowserWindow | undefined;
let store: StateStore;
let worker: WorkerClient;
const isMac = process.platform === 'darwin';
let quitting = false;
let shutdownFinished = false;
let rendererUnresponsive = false;
let fallbackClosePending = false;
let closeDecisionPending = false;
let windowPromise: Promise<BrowserWindow> | undefined;
const approvedWindowCloses = new WeakSet<BrowserWindow>();
let closeRequest: (Extract<AppEvent, { type: 'app-close-requested' }> & { target: BrowserWindow }) | undefined;
const credentials = new Map<string, Credentials>();
const sessions = new Map<string, { profileId: string; status: SessionStatus }>();
const transfers = new Map<string, Transfer>();
const developmentURL = !app.isPackaged ? process.env.DOCKSSH_DEV_URL : undefined;
if (developmentURL && developmentURL !== 'http://127.0.0.1:5173') throw new Error('开发地址必须为本机受信任地址');
if (process.env.DOCKSSH_USER_DATA) app.setPath('userData', resolve(process.env.DOCKSSH_USER_DATA));
const dataDirectory = app.getPath('userData');
const indexURL = pathToFileURL(join(__dirname, '../dist/index.html')).href;
app.setName('DockSSH');

function notify(event: AppEvent) {
  try {
    if (event.type === 'session-state') {
      const session = sessions.get(event.sessionId);
      if (session) { session.status = event.status; if (event.status === 'connected') store.markConnected(session.profileId); }
    }
    if (event.type === 'hostkey-trusted') store.trustHost(event.host, event.port, event.fingerprint);
  } catch {
    if (window && !window.isDestroyed()) window.webContents.send('dockssh:event', { type: 'notice', message: event.type === 'hostkey-trusted' ? '主机指纹未能写入配置；本次连接仍可使用，下次将重新核对。请检查磁盘权限与空间。' : '连接记录未能保存，请检查本地配置目录权限与磁盘空间。' } satisfies AppEvent);
  }
  if (event.type === 'transfer') transfers.set(event.transfer.id, event.transfer);
  if (event.type === 'session-state' && (event.status === 'disconnected' || event.status === 'error')) sessions.delete(event.sessionId);
  if (window && !window.isDestroyed()) window.webContents.send('dockssh:event', event);
  if (event.type === 'session-state' || event.type === 'transfer') publishCloseRequest();
}

function closeCounts() {
  return {
    activeConnections: [...sessions.values()].filter(s => ['connecting', 'authenticating', 'connected'].includes(s.status)).length,
    pendingTransfers: [...transfers.values()].filter(t => t.status === 'running' || t.status === 'queued').length,
  };
}

function publishCloseRequest(force = false) {
  if (!closeRequest || quitting || !window || window.isDestroyed()) return;
  const counts = closeCounts();
  if (!force && counts.activeConnections === closeRequest.activeConnections && counts.pendingTransfers === closeRequest.pendingTransfers) return;
  closeRequest = { ...closeRequest, ...counts };
  window.webContents.send('dockssh:event', closeRequest);
}

function finishClosing() {
  if (quitting || shutdownFinished) return;
  quitting = true;
  closeRequest = undefined;
  closeDecisionPending = false;
  void (async () => {
    try { await worker.dispose(); }
    finally {
      credentials.clear();
      try { store.close(); }
      catch { dialog.showErrorBox('配置保存失败', '无法写入本地配置，请检查磁盘空间与目录权限。之前成功保存的配置仍保留。'); }
      shutdownFinished = true;
      app.quit();
    }
  })().catch(() => app.exit(1));
}

function finishWindowClose(target: BrowserWindow) {
  if (target.isDestroyed()) return;
  for (const [sessionId, session] of sessions) {
    session.status = 'disconnected';
    sessions.delete(sessionId);
    void worker.execute('session.disconnect', { sessionId }).catch(() => {});
    notify({ type: 'session-state', sessionId, status: 'disconnected' });
    for (const [id, transfer] of transfers) {
      if (transfer.sessionId === sessionId && (transfer.status === 'running' || transfer.status === 'queued')) {
        const cancelled = { ...transfer, status: 'cancelled' as const };
        transfers.set(id, cancelled);
        notify({ type: 'transfer', transfer: cancelled });
      }
    }
  }
  approvedWindowCloses.add(target);
  target.close();
}

// Keep a native confirmation available if a renderer cannot display the themed one.
async function fallbackClose(mode: 'window' | 'app', target?: BrowserWindow) {
  if (fallbackClosePending || quitting) return;
  fallbackClosePending = true;
  try {
    const counts = closeCounts();
    const title = mode === 'app' ? '退出 DockSSH' : '关闭窗口';
    const options = { type: 'question' as const, title, message: `当前有 ${counts.activeConnections} 个活动连接、${counts.pendingTransfers} 个传输任务。`, detail: '界面暂时无法响应。确认将断开连接并取消未完成传输。', buttons: ['继续使用', mode === 'app' ? '退出应用' : '关闭窗口'], defaultId: 0, cancelId: 0 };
    const result = target && !target.isDestroyed() ? await dialog.showMessageBox(target, options) : await dialog.showMessageBox(options);
    if (result.response === 1) mode === 'app' ? finishClosing() : finishWindowClose(target!);
  } finally { fallbackClosePending = false; }
}

function requestClose(mode: 'window' | 'app', target?: BrowserWindow) {
  if (quitting || closeDecisionPending) return;
  const counts = closeCounts();
  if (!counts.activeConnections && !counts.pendingTransfers) {
    if (mode === 'app') finishClosing();
    else if (target) finishWindowClose(target);
    return;
  }
  // App shutdown can start without a surviving window (for example from the Dock).
  if (!target || target.isDestroyed()) {
    if (mode === 'app') {
      closeDecisionPending = true;
      void fallbackClose(mode).finally(() => { closeDecisionPending = false; });
    }
    return;
  }
  closeDecisionPending = true;
  if (target.webContents.isCrashed() || rendererUnresponsive) {
    void fallbackClose(mode, target).finally(() => { closeDecisionPending = false; });
    return;
  }
  closeRequest = { type: 'app-close-requested', requestId: randomUUID(), mode, target, ...counts };
  target.webContents.send('dockssh:event', closeRequest);
}

function cancelCloseRequest() {
  closeRequest = undefined;
  closeDecisionPending = false;
}

function presentWindow(target: BrowserWindow) {
  if (target.isMinimized()) target.restore();
  target.show();
  target.focus();
}

function applicationMenu(): MenuItemConstructorOptions[] {
  const appMenu: MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ],
  };
  const editMenu: MenuItemConstructorOptions = {
    label: '编辑',
    submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      { type: 'separator' },
      { label: '粘贴并匹配样式', role: 'pasteAndMatchStyle' },
      { label: '删除', role: 'delete' },
      { role: 'selectAll' },
    ],
  };
  const viewMenu: MenuItemConstructorOptions = {
    label: '视图',
    submenu: [
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };
  const windowMenu: MenuItemConstructorOptions = {
    label: '窗口', role: 'windowMenu',
    submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }, { role: 'close' }],
  };
  return [appMenu, editMenu, viewMenu, windowMenu];
}

async function connect(profileId: string, override?: Credentials) {
  const profile = store.profile(profileId);
  const sessionId = randomUUID();
  const connection: WorkerConnect = { sessionId, profile, credentials: mergeCredentials(store.credentials(profileId), credentials.get(profileId), override), knownHosts: store.knownHosts() };
  if (profile.jumpProfileId) {
    const jump = store.profile(profile.jumpProfileId);
    if (jump.jumpProfileId || jump.id === profile.id) throw new Error('不支持嵌套或循环跳板配置');
    connection.jump = { profile: jump, credentials: mergeCredentials(store.credentials(jump.id), credentials.get(jump.id)) };
  }
  sessions.set(sessionId, { profileId, status: 'connecting' });
  try { await worker.execute('connect', connection); return { sessionId }; }
  catch (error) { sessions.delete(sessionId); throw error; }
}

function sanitizedDraft(input: Record<string, unknown>, id: string, idMap: Map<string, string>): ProfileDraft {
  return profileDraftSchema.parse({ ...input, id, jumpProfileId: typeof input.jumpProfileId === 'string' ? idMap.get(input.jumpProfileId) : undefined, password: undefined, passphrase: undefined, rememberPassword: false, rememberPassphrase: false, clearCredentials: true });
}

async function importConfiguration(openSSH: boolean) {
  const selection = await dialog.showOpenDialog(window!, { title: openSSH ? '导入 OpenSSH 配置' : '导入 DockSSH 配置', properties: ['openFile'], filters: openSSH ? [{ name: 'SSH 配置', extensions: ['*'] }] : [{ name: 'DockSSH 配置', extensions: ['json'] }] });
  if (selection.canceled) return null;
  const file = selection.filePaths[0];
  if (statSync(file).size > 5 * 1024 * 1024) throw new Error('配置文件超过 5 MB 限制');
  const text = readFileSync(file, 'utf8');
  let rawProfiles: Record<string, unknown>[];
  let rawSnippets: unknown[] = [];
  const warnings: string[] = [];
  if (openSSH) { const parsed = parseOpenSSHConfig(text); rawProfiles = parsed.profiles as unknown as Record<string, unknown>[]; warnings.push(...parsed.warnings); }
  else {
    const parsed = JSON.parse(text);
    if (parsed?.format !== 'dockssh' || parsed.version !== 1 || !Array.isArray(parsed.profiles)) throw new Error('不是受支持的 DockSSH 配置文件');
    rawProfiles = parsed.profiles;
    rawSnippets = Array.isArray(parsed.snippets) ? parsed.snippets : [];
  }
  if (rawProfiles.length > 1000 || rawSnippets.length > 1000) throw new Error('单次最多导入 1000 个连接和命令片段');
  const idMap = new Map<string, string>();
  rawProfiles.forEach((p, i) => { if (!p || typeof p !== 'object') throw new Error('连接配置格式不正确'); const key = String(p.id ?? i); if (idMap.has(key)) throw new Error('配置包含重复连接编号'); idMap.set(key, randomUUID()); });
  const drafts = rawProfiles.map((p, i) => {
    if (p.jumpProfileId && !idMap.has(String(p.jumpProfileId))) throw new Error('配置中的跳板机引用不存在');
    return sanitizedDraft(p, idMap.get(String(p.id ?? i))!, idMap);
  });
  for (const draft of drafts) if (draft.jumpProfileId && drafts.find(p => p.id === draft.jumpProfileId)?.jumpProfileId) throw new Error('导入配置包含嵌套或循环跳板机');
  const snippets = rawSnippets.map(raw => snippetSchema.parse({ ...(raw as object), id: randomUUID() }));
  const imported = store.importConfiguration([...drafts.filter(p => !p.jumpProfileId), ...drafts.filter(p => p.jumpProfileId)], snippets);
  if (imported) warnings.push('认证信息未导入；请为新连接配置密码、私钥口令或 Agent。');
  return { imported, warnings };
}

async function handle(method: CommandName, args: any): Promise<unknown> {
  if (quitting) throw new Error('应用正在关闭，请等待连接和传输清理完成。');
  switch (method) {
    case 'bootstrap': return { profiles: store.profiles(), settings: store.settings(), snippets: store.snippets(), workspace: store.workspace(), knownHosts: store.knownHosts(), version: app.getVersion(), secureStorage: safeStorage.isEncryptionAvailable(), platform: process.platform };
    case 'profile.save': {
      const profile = store.saveProfile(args);
      if (args.clearCredentials) credentials.delete(profile.id);
      const memory = credentials.get(profile.id) ?? {};
      if (args.password !== undefined) memory.password = args.password;
      if (args.passphrase !== undefined) memory.passphrase = args.passphrase;
      credentials.set(profile.id, memory);
      return profile;
    }
    case 'profile.delete': store.deleteProfile(args.id); credentials.delete(args.id); return;
    case 'profile.duplicate': {
      const original = store.profile(args.id);
      const copy = profileDraftSchema.parse({ ...original, id: undefined, name: original.name + ' 副本', rememberPassword: false, rememberPassphrase: false });
      return store.saveProfile(copy);
    }
    case 'session.connect': return connect(args.profileId, args.credentials);
    case 'settings.save': { const settings = store.saveSettings(args); nativeTheme.themeSource = settings.theme; return settings; }
    case 'workspace.save': return store.saveWorkspace(args);
    case 'snippet.save': return store.saveSnippet(args);
    case 'snippet.delete': return store.deleteSnippet(args.id);
    case 'hostkey.delete': return store.forgetHost(args.host, args.port);
    case 'dialog.privateKey': {
      const result = await dialog.showOpenDialog(window!, { title: '选择 SSH 私钥', defaultPath: join(app.getPath('home'), '.ssh'), properties: ['openFile', 'showHiddenFiles'] });
      return result.canceled ? null : result.filePaths[0];
    }
    case 'app.openDataFolder': { const error = await shell.openPath(dataDirectory); if (error) throw new Error(error); return; }
    case 'clipboard.readText': {
      const text = await clipboard.readText();
      if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) throw new Error('剪贴板文本超过 1 MiB 限制，请分批粘贴。');
      return text;
    }
    case 'app.confirmClose': {
      if (!closeRequest || args.requestId !== closeRequest.requestId || args.mode !== closeRequest.mode) throw new Error('关闭请求已失效，请重新点击窗口关闭按钮。');
      const { mode, target } = closeRequest;
      cancelCloseRequest();
      if (!args.confirm || target.isDestroyed()) return;
      if (mode === 'app') finishClosing();
      else finishWindowClose(target);
      return;
    }
    case 'config.export': {
      const result = await dialog.showSaveDialog(window!, { title: '导出连接配置（不含密码与私钥内容）', defaultPath: 'dockssh-config.json', filters: [{ name: 'JSON 配置', extensions: ['json'] }] });
      if (result.canceled || !result.filePath) return false;
      const profiles = store.profiles().map(({ hasPassword, hasPassphrase, lastConnected, ...profile }) => profile);
      writeFileSync(result.filePath, JSON.stringify({ format: 'dockssh', version: 1, profiles, snippets: store.snippets() }, null, 2), { encoding: 'utf8', mode: 0o600 });
      return true;
    }
    case 'config.import': return importConfiguration(false);
    case 'config.importOpenSSH': return importConfiguration(true);
    case 'session.logging': {
      const logDirectory = join(dataDirectory, 'logs');
      mkdirSync(logDirectory, { recursive: true });
      const path = join(logDirectory, `${args.sessionId}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
      await worker.execute(method, { ...args, path: args.enabled ? path : undefined });
      return args.enabled ? { path } : {};
    }
    case 'files.upload': {
      const selection = await dialog.showOpenDialog(window!, { title: '选择上传文件', properties: ['openFile', 'multiSelections'] });
      if (selection.canceled) return [];
      const directory = await worker.execute<{ path: string; files: { name: string; isDirectory: boolean }[] }>('files.list', { sessionId: args.sessionId, path: args.remotePath });
      const uploaded: Transfer[] = [];
      for (const localPath of selection.filePaths) {
        const existing = directory.files.find(f => f.name === basename(localPath));
        if (existing?.isDirectory) throw new Error(`远端存在同名目录：${existing.name}`);
        let overwrite = false;
        if (existing) {
          const result = await dialog.showMessageBox(window!, { type: 'question', title: '确认覆盖文件', message: `远端已存在 ${existing.name}`, detail: '上传完成后将替换该文件。', buttons: ['跳过', '覆盖'], defaultId: 0, cancelId: 0 });
          if (result.response !== 1) continue;
          overwrite = true;
        }
        const tasks = await worker.execute<Transfer[]>(method, { sessionId: args.sessionId, remotePath: directory.path, localPaths: [localPath], overwrite });
        uploaded.push(...tasks);
      }
      return uploaded;
    }
    case 'files.download': {
      const filename = basename(args.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'download';
      const selection = await dialog.showSaveDialog(window!, { title: '保存远程文件', defaultPath: join(store.settings().defaultDownloadPath || app.getPath('downloads'), filename), properties: ['showOverwriteConfirmation', 'createDirectory'] });
      if (selection.canceled || !selection.filePath) return null;
      return worker.execute(method, { sessionId: args.sessionId, remotePath: args.remotePath, localPath: selection.filePath, overwrite: true });
    }
    default: return worker.execute(method, args);
  }
}

function createWindow(): Promise<BrowserWindow> {
  if (window && !window.isDestroyed()) return Promise.resolve(window);
  if (windowPromise) return windowPromise;
  windowPromise = (async () => {
    const target = new BrowserWindow({
      width: 1440, height: 940, minWidth: 900, minHeight: 640,
      title: 'DockSSH · 栈桥 SSH', icon: join(__dirname, '../assets/icon.png'),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#10141c' : '#f6f8fc',
      show: !process.env.DOCKSSH_SMOKE,
      ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 18 } } : { autoHideMenuBar: true }),
      webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
    });
    window = target;
    target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    target.webContents.on('will-navigate', (event, url) => { if (url !== (developmentURL ?? indexURL)) event.preventDefault(); });
    target.webContents.session.setPermissionRequestHandler((contents, permission, callback) => callback(contents === target.webContents && permission === 'clipboard-sanitized-write'));
    target.webContents.session.setPermissionCheckHandler((contents, permission) => contents === target.webContents && permission === 'clipboard-sanitized-write');
    target.on('unresponsive', () => { if (window === target) rendererUnresponsive = true; });
    target.on('responsive', () => { if (window === target) rendererUnresponsive = false; });
    target.webContents.on('render-process-gone', () => { if (closeRequest?.target === target) cancelCloseRequest(); });
    target.webContents.on('did-start-loading', () => { if (closeRequest?.target === target) cancelCloseRequest(); });
    target.on('closed', () => {
      if (closeRequest?.target === target) cancelCloseRequest();
      if (window === target) { window = undefined; rendererUnresponsive = false; }
    });
    target.on('close', event => {
      if (shutdownFinished || approvedWindowCloses.has(target)) return;
      event.preventDefault();
      requestClose('window', target);
    });
    await target.loadURL(developmentURL ?? indexURL);
    if (process.env.DOCKSSH_SMOKE) {
      target.showInactive();
      target.webContents.once('did-fail-load', (_e, _code, message) => { console.error(message); app.exit(1); });
    }
    return target;
  })().finally(() => { windowPromise = undefined; });
  return windowPromise;
}

async function boot() {
  await app.whenReady();
  const wasm = app.isPackaged ? join(process.resourcesPath, 'sql-wasm.wasm') : require.resolve('sql.js/dist/sql-wasm.wasm');
  store = await StateStore.open(dataDirectory, {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt(value) { if (!safeStorage.isEncryptionAvailable()) throw new Error('系统安全存储不可用，请取消记住凭据'); return safeStorage.encryptString(value).toString('base64'); },
    decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64'))
  }, wasm);
  nativeTheme.themeSource = store.settings().theme;
  nativeTheme.on('updated', () => {
    if (window && !window.isDestroyed()) window.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#10141c' : '#f6f8fc');
  });
  worker = new WorkerClient(join(__dirname, 'ssh-worker.cjs'), notify, () => {
    if (!quitting) for (const [sessionId, session] of sessions) if (session.status === 'connected' || session.status === 'connecting' || session.status === 'authenticating') notify({ type: 'session-state', sessionId, status: 'error', message: '连接服务意外停止，请重新启动应用' });
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(isMac ? applicationMenu() : []));
  if (isMac && !app.isPackaged && existsSync(join(__dirname, '../assets/icon.png'))) app.dock?.setIcon(join(__dirname, '../assets/icon.png'));
  ipcMain.handle('dockssh:command', async (event, method: unknown, raw: unknown) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('拒绝未授权的调用');
    const expected = developmentURL ? developmentURL + '/' : indexURL;
    if (event.senderFrame.url !== expected && event.senderFrame.url !== developmentURL) throw new Error('拒绝不受信任的页面');
    if (typeof method !== 'string' || !COMMANDS.includes(method as CommandName)) throw new Error('不支持的操作');
    try { return await handle(method as CommandName, validateCommand(method as CommandName, raw)); }
    catch (error) { const message = error instanceof Error ? error.message : '操作失败'; throw new Error(message.slice(0, 1500)); }
  });
  await createWindow();
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window) presentWindow(window); else void createWindow().then(presentWindow).catch(() => {}); });
  app.on('activate', () => { if (!window) void createWindow().catch(() => {}); });
  app.on('before-quit', event => {
    if (shutdownFinished) return;
    event.preventDefault();
    requestClose('app', window);
  });
  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
  void boot().catch(error => { dialog.showErrorBox('DockSSH 启动失败', error instanceof Error ? error.message : String(error)); app.exit(1); });
}
