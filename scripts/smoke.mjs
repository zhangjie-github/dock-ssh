import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import { build } from 'esbuild';
import { mkdir, writeFile, readFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const packaged = process.argv.includes('--packaged');
const output = join(root, 'test-results');
await mkdir(output, { recursive: true });
const userData = await mkdtemp(join(output, 'smoke-data-'));
const fixturePath = join(output, 'ssh-fixture.cjs');
await build({ entryPoints: [join(root, 'tests/helpers/ssh-fixture.ts')], outfile: fixturePath, bundle: true, platform: 'node', format: 'cjs', external: ['ssh2'] });
const { createSSHFixture } = await import(pathToFileURL(fixturePath).href);
const fixture = await createSSHFixture();
await writeFile(join(fixture.directory, 'hello.txt'), 'DockSSH SFTP smoke test\n中文文件内容\n');
const env = { ...process.env, DOCKSSH_USER_DATA: userData, DOCKSSH_SMOKE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.DOCKSSH_DEV_URL;
let desktop;
const pageErrors = [];
try {
  desktop = await electron.launch({ executablePath: packaged ? join(root, 'release/win-unpacked/DockSSH.exe') : electronPath, args: packaged ? [] : [root], env, timeout: 45000 });
  const page = await desktop.firstWindow();
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.waitForFunction(() => !!window.dockssh, { timeout: 20000 });
  await page.getByRole('button', { name: '新建 SSH 连接', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const initial = await page.evaluate(() => window.dockssh.invoke('bootstrap', undefined));
  assert.equal(initial.profiles.length, 0);
  await page.screenshot({ path: join(output, 'welcome.png') });
  await page.evaluate(() => { window.__smokeEvents = []; window.dockssh.subscribe(event => window.__smokeEvents.push(event)); });
  await page.getByRole('button', { name: '新建 SSH 连接', exact: true }).click();
  await page.getByLabel('连接名称', { exact: true }).fill('本机集成测试');
  await page.getByLabel('主机地址', { exact: false }).fill('127.0.0.1');
  await page.getByLabel('端口', { exact: true }).fill(String(fixture.port));
  await page.getByLabel('用户名', { exact: false }).fill('tester');
  await page.getByLabel('密码', { exact: true }).fill('fixture-password');
  if (initial.secureStorage) await page.getByLabel('加密保存新输入的密码', { exact: true }).check();
  await page.getByRole('button', { name: '保存并连接', exact: true }).click();
  await page.getByRole('dialog', { name: '验证服务器身份' }).waitFor({ timeout: 20000 });
  await page.screenshot({ path: join(output, 'host-verification.png') });
  await page.getByRole('button', { name: '确认并连接', exact: true }).click();
  await page.waitForFunction(() => window.__smokeEvents.some(e => e.type === 'session-state' && e.status === 'connected'), { timeout: 20000 });
  const sessionId = await page.evaluate(() => window.__smokeEvents.find(e => e.type === 'session-state' && e.status === 'connected').sessionId);
  await page.evaluate(id => window.dockssh.invoke('session.input', { sessionId: id, data: 'dockssh-smoke-terminal\r' }), sessionId);
  await page.waitForFunction(() => window.__smokeEvents.filter(e => e.type === 'terminal-data').map(e => atob(e.data)).join('').includes('dockssh-smoke-terminal'));
  await page.locator('.file-row').filter({ hasText: 'hello.txt' }).waitFor({ timeout: 10000 });
  await page.getByTitle('新建文件夹', { exact: true }).click();
  await page.getByRole('dialog', { name: '新建远程文件夹' }).getByLabel('名称', { exact: true }).fill('smoke-folder');
  await page.getByRole('dialog', { name: '新建远程文件夹' }).getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('.file-row').filter({ hasText: 'smoke-folder' }).waitFor();

  // File dialogs are replaced only in this test process; actual main/worker transfer code runs.
  const uploadFile = join(userData, 'upload.txt');
  const downloadFile = join(userData, 'download.txt');
  await writeFile(uploadFile, 'DockSSH end-to-end transfer\n中文\n');
  await desktop.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.uploadFile] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.downloadFile });
  }, { uploadFile, downloadFile });
  const uploads = await page.evaluate(id => window.dockssh.invoke('files.upload', { sessionId: id, remotePath: '/' }), sessionId);
  await page.waitForFunction(id => window.__smokeEvents.some(e => e.type === 'transfer' && e.transfer.id === id && e.transfer.status === 'completed'), uploads[0].id, { timeout: 20000 });
  const download = await page.evaluate(id => window.dockssh.invoke('files.download', { sessionId: id, remotePath: '/upload.txt', name: 'upload.txt' }), sessionId);
  await page.waitForFunction(id => window.__smokeEvents.some(e => e.type === 'transfer' && e.transfer.id === id && e.transfer.status === 'completed'), download.id, { timeout: 20000 });
  assert.equal(await readFile(downloadFile, 'utf8'), await readFile(uploadFile, 'utf8'));
  await page.locator('.profile-main').first().dblclick();
  if (!initial.secureStorage) {
    const authDialog = page.getByRole('dialog', { name: '输入连接凭据' });
    if (await authDialog.isVisible()) { await authDialog.getByLabel('密码', { exact: true }).fill('fixture-password'); await authDialog.getByRole('button', { name: '连接', exact: true }).click(); }
  }
  await page.waitForFunction(() => new Set(window.__smokeEvents.filter(e => e.type === 'session-state' && e.status === 'connected').map(e => e.sessionId)).size >= 2, { timeout: 20000 });
  await page.getByRole('button', { name: '分屏', exact: true }).click();
  assert.equal(await page.locator('.terminal-pane:visible').count(), 2);
  const divider = page.getByRole('separator', { name: '调整终端分屏比例' });
  await divider.press('ArrowRight');
  assert.equal(await divider.getAttribute('aria-valuenow'), '55');
  await divider.dblclick();
  assert.equal(await divider.getAttribute('aria-valuenow'), '50');
  await divider.evaluate(element => element.blur());
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(output, 'workspace-dark.png') });
  await page.getByRole('button', { name: '设置与数据', exact: true }).click();
  await page.getByRole('button', { name: '浅色', exact: true }).click();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.screenshot({ path: join(output, 'workspace-light.png') });
  await page.getByTitle('管理快捷命令', { exact: true }).click();
  const commands = page.getByRole('dialog', { name: '快捷命令管理' });
  await commands.getByLabel('名称', { exact: true }).fill('测试参数命令');
  await commands.getByLabel('命令内容', { exact: true }).fill('journalctl -u {{服务名}} -n {{行数}}');
  await commands.getByRole('button', { name: '保存命令', exact: true }).click();
  await commands.locator('.snippet-item').filter({ hasText: '测试参数命令' }).waitFor();
  await commands.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await page.getByRole('button', { name: '测试参数命令', exact: true }).click();
  const parameters = page.getByRole('dialog', { name: '填写命令参数 · 测试参数命令' });
  await parameters.getByLabel('服务名', { exact: true }).fill('nginx');
  await parameters.getByLabel('行数', { exact: true }).fill('20');
  await parameters.getByRole('button', { name: '填入命令编辑器', exact: true }).click();
  assert.equal(await page.getByLabel('待发送命令', { exact: true }).inputValue(), 'journalctl -u nginx -n 20');
  const after = await page.evaluate(() => window.dockssh.invoke('bootstrap', undefined));
  assert.equal(after.knownHosts.length, 1);
  assert.equal(after.profiles.length, 1);
  assert.equal(after.settings.theme, 'light');
  if (initial.secureStorage) assert.equal(after.profiles[0].hasPassword, true);
  assert.equal((await readFile(join(userData, 'dockssh.sqlite'))).includes(Buffer.from('fixture-password')), false);
  assert.deepEqual(pageErrors, []);
  await page.evaluate(async () => { for (const id of new Set(window.__smokeEvents.filter(e => e.type === 'session-state').map(e => e.sessionId))) await window.dockssh.invoke('session.disconnect', { sessionId: id }); });
  console.log(`${packaged ? 'Packaged' : 'Electron'} smoke passed: isolated renderer, profile save, host trust, SSH terminal, SFTP directory and file transfer, resizable split, command parameters, themes, encrypted persistence.`);
} catch (error) {
  if (desktop) { const page = await desktop.firstWindow().catch(() => null); if (page) { await page.screenshot({ path: join(output, 'smoke-failure.png') }).catch(() => {}); console.error(await page.locator('body').innerText().catch(() => 'No renderer text')); } }
  await desktop?.evaluate(({ app }) => app.exit(1)).catch(() => {});
  throw error;
} finally {
  await desktop?.close().catch(() => {});
  await fixture.close();
  if (!resolve(userData).startsWith(resolve(output) + sep + 'smoke-data-')) throw new Error('Unsafe cleanup path');
  await rm(userData, { recursive: true, force: true });
}
