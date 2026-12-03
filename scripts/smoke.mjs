import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import { build } from 'esbuild';
import { mkdir, writeFile, readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const packaged = process.argv.includes('--packaged');
const packagedCandidates = process.platform === 'darwin'
  ? [
    process.env.DOCKSSH_PACKAGED_EXECUTABLE,
    join(root, `release/mac-${process.arch}/DockSSH.app/Contents/MacOS/DockSSH`),
    join(root, 'release/mac/DockSSH.app/Contents/MacOS/DockSSH'),
  ]
  : [
    process.env.DOCKSSH_PACKAGED_EXECUTABLE,
    join(root, `release/win-${process.arch}/DockSSH.exe`),
    join(root, 'release/win-unpacked/DockSSH.exe'),
  ];
const packagedExecutable = packagedCandidates.find(candidate => candidate && existsSync(candidate));
if (packaged && !packagedExecutable) throw new Error(`找不到打包程序，请先运行对应平台的 pack 命令，或设置 DOCKSSH_PACKAGED_EXECUTABLE。已检查：${packagedCandidates.filter(Boolean).join(', ')}`);
const output = join(root, 'test-results');
await mkdir(output, { recursive: true });
const userData = await mkdtemp(join(output, 'smoke-data-'));
const fixturePath = join(output, 'ssh-fixture.cjs');
await build({ entryPoints: [join(root, 'tests/helpers/ssh-fixture.ts')], outfile: fixturePath, bundle: true, platform: 'node', format: 'cjs', external: ['ssh2'] });
const { createSSHFixture, fixtureProcessRows } = await import(pathToFileURL(fixturePath).href);
const fixtureOptions = { metrics: true };
const fixture = await createSSHFixture(fixtureOptions);
const helloContent = 'DockSSH SFTP smoke test\n中文文件内容\n';
await writeFile(join(fixture.directory, 'hello.txt'), helloContent);
const measuredFiles = [
  ['report.bin', Buffer.alloc(1536, 65)],
  ['nested/说明.txt', Buffer.from('嵌套目录中的中文文件\n')],
  ['.hidden', Buffer.from('hidden file\n')],
];
const measuredDirectoryBytes = measuredFiles.reduce((sum, [, contents]) => sum + contents.length, 0);
await mkdir(join(fixture.directory, 'measure-dir', 'nested'), { recursive: true });
for (const [name, contents] of measuredFiles) await writeFile(join(fixture.directory, 'measure-dir', name), contents);
const terminalDirectory = "menu's space";
await mkdir(join(fixture.directory, terminalDirectory));
const env = { ...process.env, DOCKSSH_USER_DATA: userData, DOCKSSH_SMOKE: '1' };
delete env.ELECTRON_RUN_AS_NODE;
delete env.DOCKSSH_DEV_URL;
let desktop;
const pageErrors = [];
try {
  desktop = await electron.launch({ executablePath: packaged ? packagedExecutable : electronPath, args: packaged ? [] : [root], env, timeout: 45000 });
  let page = await desktop.firstWindow();
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.waitForFunction(() => !!window.dockssh, { timeout: 20000 });
  await page.getByRole('button', { name: '新建 SSH 连接', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const initial = await page.evaluate(() => window.dockssh.invoke('bootstrap', undefined));
  assert.equal(initial.profiles.length, 0);
  assert.equal(initial.platform, process.platform);
  await page.screenshot({ path: join(output, 'welcome.png') });
  if (process.platform === 'darwin') {
    await desktop.evaluate(async ({ BrowserWindow }) => {
      const target = BrowserWindow.getAllWindows()[0];
      const closed = new Promise(resolve => target.once('closed', resolve));
      target.close();
      await closed;
    });
    assert.equal(desktop.windows().length, 0, 'Closing the last macOS window must keep the application alive');
    const reopened = desktop.waitForEvent('window');
    await desktop.evaluate(({ app }) => app.emit('activate'));
    page = await reopened;
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => !!window.dockssh);
    await page.getByRole('button', { name: '新建 SSH 连接', exact: true }).waitFor();
  }
  await page.evaluate(() => { window.__smokeEvents = []; window.dockssh.subscribe(event => window.__smokeEvents.push(event)); });
  if (process.platform === 'darwin') {
    await page.keyboard.press('Meta+k');
    const palette = page.getByRole('dialog', { name: '搜索与操作', exact: true });
    await palette.waitFor();
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'hidden' });
  }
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
  const monitor = page.getByRole('region', { name: '服务器状态', exact: true });
  await monitor.waitFor();
  assert.equal(await monitor.getAttribute('data-session-id'), sessionId);
  await page.waitForFunction(() => document.querySelector('[aria-label="CPU使用率"]')?.getAttribute('aria-valuenow') === '80', undefined, { timeout: 15000 });
  assert.equal(await monitor.getByRole('meter', { name: '内存使用率' }).getAttribute('aria-valuenow'), '37.5');
  assert.equal(await monitor.getByRole('meter', { name: '磁盘使用率' }).getAttribute('aria-valuenow'), '40');
  assert.equal(await monitor.getByLabel('监控网卡').inputValue(), 'eth0');
  assert.equal(await monitor.locator('.metric-network-receive strong').innerText(), '2.0 MiB/s');
  assert.equal(await monitor.locator('.metric-network-transmit strong').innerText(), '500 KiB/s');
  const processPanel = page.getByRole('region', { name: '进程内存', exact: true });
  assert.equal(await processPanel.count(), 0, 'The process list starts collapsed to preserve terminal space');
  await monitor.getByRole('button', { name: '展开进程内存', exact: true }).click();
  await processPanel.waitFor();
  const processRows = processPanel.locator('[data-process-pid]');
  const processFilter = processPanel.getByLabel('筛选进程', { exact: true });
  const processLimit = processPanel.getByLabel('显示进程数量', { exact: true });
  const cpuSort = processPanel.getByRole('button', { name: '按 CPU 占用排序', exact: true });
  const memorySort = processPanel.getByRole('button', { name: '按驻留内存排序', exact: true });
  const cpuHeader = cpuSort.locator('..');
  const memoryHeader = memorySort.locator('..');
  await page.waitForFunction(() => document.querySelectorAll('[data-process-pid]').length === 10);
  assert.equal(await processPanel.getAttribute('data-session-id'), sessionId);
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '101');
  assert.equal(await processRows.first().locator('[data-resident-bytes]').getAttribute('data-resident-bytes'), String(512 * 1024 ** 2));
  assert.equal(await processRows.first().locator('[data-memory-percent]').getAttribute('data-memory-percent'), '6.25');
  assert.match(await processRows.first().innerText(), /postgres/);
  await processLimit.selectOption('all');
  assert.equal(await processRows.count(), 18);
  const processBytes = await processRows.locator('[data-resident-bytes]').evaluateAll(elements => elements.map(element => Number(element.dataset.residentBytes)));
  assert.ok(processBytes.every((value, index) => index === 0 || processBytes[index - 1] >= value), 'Processes must be ranked by resident memory');
  await processFilter.fill('中文');
  assert.equal(await processRows.count(), 1);
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '303');
  await processFilter.fill('202');
  assert.equal(await processRows.count(), 1);
  assert.match(await processRows.first().innerText(), /python worker/);
  await processFilter.fill('no-such-process');
  assert.equal(await processRows.count(), 0);
  await processFilter.fill('');
  assert.equal(await processRows.count(), 18);
  await page.screenshot({ path: join(output, 'process-memory-dark.png') });
  assert.equal(await processPanel.locator('[data-process-pid="500"] [data-cpu-percent]').innerText(), '120.0%');
  assert.equal(await processPanel.locator('[data-process-pid="303"] [data-cpu-percent]').innerText(), '0.0%');
  assert.equal(await processPanel.locator('[data-process-pid="503"] [data-cpu-percent]').count(), 0, 'Unknown CPU must not be presented as zero');
  await processLimit.selectOption('10');
  await cpuSort.click();
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'descending');
  assert.equal(await memoryHeader.getAttribute('aria-sort'), null);
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '500', 'CPU sorting must run before the top-ten limit, including low-memory CPU-heavy processes');
  await processLimit.selectOption('all');
  const descendingPids = await processRows.evaluateAll(rows => rows.map(row => Number(row.dataset.processPid)));
  assert.deepEqual(descendingPids.slice(0, 5), [500, 202, 101, 401, 402]);
  assert.equal(descendingPids.at(-1), 503, 'Unknown CPU belongs at the end of descending order');
  await processFilter.fill('helper');
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '500');
  assert.equal(await processRows.count(), 12, 'Filtering must preserve the selected CPU ordering');
  await processFilter.fill('');
  await cpuSort.focus();
  await page.keyboard.press('Enter');
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'ascending');
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '2');
  assert.equal(await processRows.last().getAttribute('data-process-pid'), '503', 'Unknown CPU belongs at the end of ascending order too');
  await memorySort.click();
  assert.equal(await memoryHeader.getAttribute('aria-sort'), 'descending');
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '101');
  await memorySort.click();
  assert.equal(await memoryHeader.getAttribute('aria-sort'), 'ascending');
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '2');
  await cpuSort.click();
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'descending');
  await page.screenshot({ path: join(output, 'process-cpu-dark.png') });
  await monitor.getByRole('button', { name: '暂停服务器监控', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.server-metrics')?.getAttribute('data-monitor-state') === 'paused');
  const pausedRequests = fixture.metricsRequests;
  const pausedProcessRows = await processRows.allTextContents();
  const pausedProcessSample = await processPanel.getAttribute('data-sampled-at');
  await page.waitForTimeout(5300);
  assert.equal(fixture.metricsRequests, pausedRequests, 'Paused monitoring must not issue more exec requests');
  assert.deepEqual(await processRows.allTextContents(), pausedProcessRows, 'Paused process memory must retain its previous snapshot');
  assert.equal(await processPanel.getAttribute('data-sampled-at'), pausedProcessSample);
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'descending');
  await monitor.getByRole('button', { name: '恢复服务器监控', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.server-metrics')?.getAttribute('data-monitor-state') === 'ready');
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'descending', 'CPU ordering must survive a new metrics sample');
  assert.equal(await processRows.first().getAttribute('data-process-pid'), '500');
  await memorySort.click();
  await processFilter.fill('postgres');
  await monitor.getByRole('button', { name: '收起进程内存', exact: true }).click();
  await processPanel.waitFor({ state: 'hidden' });
  await page.evaluate(id => window.dockssh.invoke('session.input', { sessionId: id, data: 'dockssh-smoke-terminal\r' }), sessionId);
  await page.waitForFunction(() => window.__smokeEvents.filter(e => e.type === 'terminal-data').map(e => atob(e.data)).join('').includes('dockssh-smoke-terminal'));
  assert.ok(fixture.terminalInputs.every(input => !input.includes('__DOCKSSH_METRICS')), 'Monitoring must never type into the interactive shell');
  await page.locator('.file-row').filter({ hasText: 'hello.txt' }).waitFor({ timeout: 10000 });
  await page.getByTitle('新建文件夹', { exact: true }).click();
  await page.getByRole('dialog', { name: '新建远程文件夹' }).getByLabel('名称', { exact: true }).fill('smoke-folder');
  await page.getByRole('dialog', { name: '新建远程文件夹' }).getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('.file-row').filter({ hasText: 'smoke-folder' }).waitFor();

  // File sizes come from the real SFTP fixture, including nested/hidden files.
  const fileMenu = page.getByRole('menu', { name: '远程文件操作', exact: true });
  const fileList = page.getByLabel('远程文件列表', { exact: true });
  const fileRow = name => page.locator('.file-list[aria-busy="false"] .file-row').filter({ has: page.getByText(name, { exact: true }) });
  const openBackgroundMenu = async () => {
    await page.waitForFunction(() => document.querySelector('.file-list')?.getAttribute('aria-busy') === 'false');
    const bounds = await fileList.boundingBox();
    assert.ok(bounds);
    await fileList.click({ button: 'right', position: { x: bounds.width - 8, y: bounds.height - 8 } });
    await fileMenu.waitFor();
  };
  const expectMenuItems = async (present, absent = []) => {
    for (const name of present) assert.equal(await fileMenu.getByRole('menuitem', { name, exact: true }).isVisible(), true, `Missing menu action: ${name}`);
    for (const name of absent) assert.equal(await fileMenu.getByRole('menuitem', { name, exact: true }).count(), 0, `Unexpected menu action: ${name}`);
  };
  const expectMenuInViewport = async () => {
    const bounds = await fileMenu.boundingBox();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0
      && bounds.x + bounds.width <= viewport.width + 1
      && bounds.y + bounds.height <= viewport.height + 1, 'The file context menu must stay inside the viewport');
  };
  const sizeDialog = page.getByRole('dialog', { name: '查看大小', exact: true });
  const expectSize = async (bytes, files, directories) => {
    await page.waitForFunction(expected => {
      const result = document.querySelector('.remote-size-result');
      return result?.getAttribute('data-complete') === 'true'
        && result.getAttribute('data-size-bytes') === String(expected);
    }, bytes, { timeout: 15000 });
    if (files !== undefined) {
      assert.equal(await sizeDialog.locator('[data-size-count="files"]').innerText(), String(files));
      assert.equal(await sizeDialog.locator('[data-size-count="directories"]').innerText(), String(directories));
    }
    const exactSize = await sizeDialog.locator('[data-size-exact]').innerText();
    assert.match(exactSize, /字节/);
    assert.equal(exactSize.replace(/\D/g, ''), String(bytes));
  };
  const helloRow = page.locator('.file-row').filter({ hasText: 'hello.txt' });
  const rowBounds = await helloRow.boundingBox();
  assert.ok(rowBounds);
  await helloRow.click({ button: 'right', position: { x: rowBounds.width - 3, y: rowBounds.height - 3 } });
  await fileMenu.waitFor();
  await expectMenuInViewport();
  await expectMenuItems(['下载', '复制名称', '复制完整路径', '重命名', '查看大小', '属性', '修改权限', '删除'], ['打开目录', '上传到此目录']);
  await page.screenshot({ path: join(output, 'file-size-menu.png') });
  await page.screenshot({ path: join(output, 'file-menu.png') });
  await fileMenu.getByRole('menuitem', { name: '查看大小', exact: true }).click();
  await sizeDialog.waitFor();
  await expectSize(Buffer.byteLength(helloContent));
  assert.equal(await sizeDialog.getByText('hello.txt', { exact: true }).isVisible(), true);
  await sizeDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await sizeDialog.waitFor({ state: 'hidden' });

  const measuredRow = page.locator('.file-row').filter({ hasText: 'measure-dir' });
  await measuredRow.focus();
  await page.keyboard.press('Shift+F10');
  await fileMenu.waitFor();
  await page.keyboard.press('Escape');
  await fileMenu.waitFor({ state: 'hidden' });
  await measuredRow.click({ button: 'right' });
  await expectMenuItems(['打开目录', '上传到此目录', '复制名称', '复制完整路径', '重命名', '查看大小', '属性', '修改权限', '在终端进入此目录', '删除'], ['下载']);
  await expectMenuInViewport();
  await page.screenshot({ path: join(output, 'directory-menu.png') });
  await fileMenu.getByRole('menuitem', { name: '查看大小', exact: true }).click();
  await expectSize(measuredDirectoryBytes, measuredFiles.length, 1);
  assert.equal(await sizeDialog.getByText('measure-dir', { exact: true }).isVisible(), true);
  await page.screenshot({ path: join(output, 'file-size-directory.png') });
  await sizeDialog.screenshot({ path: join(output, 'file-size-directory-dialog.png') });
  await sizeDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await sizeDialog.waitFor({ state: 'hidden' });

  await page.locator('.file-row').filter({ hasText: 'smoke-folder' }).click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '查看大小', exact: true }).click();
  await expectSize(0, 0, 0);
  await sizeDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await sizeDialog.waitFor({ state: 'hidden' });

  // The clipboard boundary is stubbed to preserve the user's multi-format clipboard.
  // Real menu handlers must still supply the exact selected name/path to this API.
  await page.evaluate(() => {
    window.__copiedText = null;
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async text => { window.__copiedText = text; } });
  });
  await helloRow.click({ button: 'right' });
  const menuItems = fileMenu.getByRole('menuitem');
  await page.keyboard.press('End');
  assert.equal(await menuItems.last().evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('ArrowDown');
  assert.equal(await menuItems.first().evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('ArrowUp');
  assert.equal(await menuItems.last().evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Home');
  assert.equal(await menuItems.first().evaluate(element => element === document.activeElement), true);
  const copyNameIndex = (await menuItems.allTextContents()).findIndex(text => text.trim() === '复制名称');
  assert.ok(copyNameIndex >= 0);
  for (let i = 0; i < copyNameIndex; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await fileMenu.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => window.__copiedText), 'hello.txt');
  await helloRow.click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '复制完整路径', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__copiedText), '/hello.txt');
  await helloRow.click({ button: 'right' });
  await page.keyboard.press('Tab');
  await fileMenu.waitFor({ state: 'hidden' });

  // Opening properties must request fresh metadata, even while the list is stale.
  const updatedHello = `${helloContent}Metadata changed after the directory was listed.\n`;
  await writeFile(join(fixture.directory, 'hello.txt'), updatedHello);
  await helloRow.click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '属性', exact: true }).click();
  const propertiesDialog = page.getByRole('dialog', { name: '文件属性', exact: true });
  await propertiesDialog.locator('[data-properties-state="ready"]').waitFor();
  assert.equal(await propertiesDialog.locator('[data-property="path"]').innerText(), '/hello.txt');
  assert.equal(await propertiesDialog.locator('[data-property="size"]').getAttribute('data-size-bytes'), String(Buffer.byteLength(updatedHello)));
  for (const property of ['kind', 'modified', 'accessed', 'mode', 'uid', 'gid']) assert.ok((await propertiesDialog.locator(`[data-property="${property}"]`).innerText()).trim());
  await page.screenshot({ path: join(output, 'file-properties.png') });
  await propertiesDialog.getByRole('button', { name: '关闭', exact: true }).click();
  await measuredRow.click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '属性', exact: true }).click();
  await propertiesDialog.locator('[data-properties-state="ready"]').waitFor();
  assert.match(await propertiesDialog.locator('[data-property="size"]').innerText(), /查看大小/);
  await propertiesDialog.getByRole('button', { name: '关闭', exact: true }).click();

  // A background menu must use the current directory, not the preceding selection.
  await helloRow.click();
  await openBackgroundMenu();
  await expectMenuItems(['上传到此目录', '新建文件夹', '刷新', '复制完整路径', '在终端进入此目录'], ['下载', '打开目录', '复制名称', '重命名', '修改权限', '删除']);
  await expectMenuInViewport();
  await page.screenshot({ path: join(output, 'background-menu.png') });
  await fileMenu.getByRole('menuitem', { name: '复制完整路径', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__copiedText), '/');
  await openBackgroundMenu();
  await fileMenu.getByRole('menuitem', { name: '新建文件夹', exact: true }).click();
  const mkdirDialog = page.getByRole('dialog', { name: '新建远程文件夹', exact: true });
  await mkdirDialog.getByLabel('名称', { exact: true }).fill('background-created');
  await mkdirDialog.getByRole('button', { name: '保存', exact: true }).click();
  await fileRow('background-created').waitFor();
  assert.equal((await stat(join(fixture.directory, 'background-created'))).isDirectory(), true);
  await writeFile(join(fixture.directory, 'refresh-visible.txt'), 'created outside the visible listing\n');
  assert.equal(await fileRow('refresh-visible.txt').count(), 0);
  await openBackgroundMenu();
  await fileMenu.getByRole('menuitem', { name: '刷新', exact: true }).click();
  await fileRow('refresh-visible.txt').waitFor();

  await fileRow('smoke-folder').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '打开目录', exact: true }).click();
  await page.getByText('这个目录是空的', { exact: true }).waitFor();
  await openBackgroundMenu();
  await fileMenu.getByRole('menuitem', { name: '新建文件夹', exact: true }).click();
  await mkdirDialog.getByLabel('名称', { exact: true }).fill('child-created');
  await mkdirDialog.getByRole('button', { name: '保存', exact: true }).click();
  await mkdirDialog.waitFor({ state: 'hidden' });
  assert.equal((await stat(join(fixture.directory, 'smoke-folder', 'child-created'))).isDirectory(), true);
  await assert.rejects(stat(join(fixture.directory, 'child-created')), { code: 'ENOENT' });
  await fileRow('child-created').waitFor();
  await page.getByTitle('上一级', { exact: true }).click();
  await fileRow('smoke-folder').waitFor();

  // Only native file dialogs are stubbed; menu, IPC, worker and SFTP transfers run normally.
  const uploadFile = join(userData, 'upload.txt');
  const downloadFile = join(userData, 'download.txt');
  await writeFile(uploadFile, 'DockSSH end-to-end transfer\n中文\n');
  await desktop.evaluate(({ dialog }, paths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.uploadFile] });
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.downloadFile });
  }, { uploadFile, downloadFile });
  await fileRow('smoke-folder').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '上传到此目录', exact: true }).click();
  await page.waitForFunction(() => window.__smokeEvents.some(e => e.type === 'transfer' && e.transfer.direction === 'upload' && e.transfer.remotePath === '/smoke-folder/upload.txt' && e.transfer.status === 'completed'), undefined, { timeout: 20000 });
  assert.equal(await readFile(join(fixture.directory, 'smoke-folder', 'upload.txt'), 'utf8'), await readFile(uploadFile, 'utf8'));
  await assert.rejects(stat(join(fixture.directory, 'upload.txt')), { code: 'ENOENT' });
  await fileRow('smoke-folder').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '打开目录', exact: true }).click();
  await fileRow('upload.txt').waitFor();
  assert.equal(await page.getByLabel('远程路径', { exact: true }).inputValue(), '/smoke-folder');
  await fileRow('upload.txt').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '下载', exact: true }).click();
  await page.waitForFunction(() => window.__smokeEvents.some(e => e.type === 'transfer' && e.transfer.direction === 'download' && e.transfer.remotePath === '/smoke-folder/upload.txt' && e.transfer.status === 'completed'), undefined, { timeout: 20000 });
  assert.equal(await readFile(downloadFile, 'utf8'), await readFile(uploadFile, 'utf8'));

  await fileRow('upload.txt').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '重命名', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: '重命名', exact: true });
  assert.equal(await renameDialog.getByLabel('名称', { exact: true }).inputValue(), 'upload.txt');
  await renameDialog.getByLabel('名称', { exact: true }).fill('renamed-upload.txt');
  await renameDialog.getByRole('button', { name: '保存', exact: true }).click();
  await fileRow('renamed-upload.txt').waitFor();
  assert.equal(await readFile(join(fixture.directory, 'smoke-folder', 'renamed-upload.txt'), 'utf8'), await readFile(uploadFile, 'utf8'));
  await assert.rejects(stat(join(fixture.directory, 'smoke-folder', 'upload.txt')), { code: 'ENOENT' });
  const chmodDialog = page.getByRole('dialog', { name: '修改文件权限', exact: true });
  for (const mode of ['444', '644']) {
    await fileRow('renamed-upload.txt').click({ button: 'right' });
    await fileMenu.getByRole('menuitem', { name: '修改权限', exact: true }).click();
    await chmodDialog.getByLabel('八进制权限（例如 644、755）', { exact: true }).fill(mode);
    await chmodDialog.getByRole('button', { name: '保存', exact: true }).click();
    await chmodDialog.waitFor({ state: 'hidden' });
    assert.equal(((await stat(join(fixture.directory, 'smoke-folder', 'renamed-upload.txt'))).mode & 0o222) === 0, mode === '444', 'Permissions must reach the SFTP server');
  }
  const deleteDialog = page.getByRole('dialog', { name: '删除远程文件', exact: true });
  await fileRow('renamed-upload.txt').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '删除', exact: true }).click();
  await deleteDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await readFile(join(fixture.directory, 'smoke-folder', 'renamed-upload.txt'), 'utf8'), await readFile(uploadFile, 'utf8'));
  await fileRow('renamed-upload.txt').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '删除', exact: true }).click();
  await deleteDialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await fileRow('renamed-upload.txt').waitFor({ state: 'hidden' });
  await assert.rejects(stat(join(fixture.directory, 'smoke-folder', 'renamed-upload.txt')), { code: 'ENOENT' });
  await fileRow('child-created').click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '删除', exact: true }).click();
  assert.match(await deleteDialog.innerText(), /只删除空目录/);
  await deleteDialog.getByRole('button', { name: '确认删除', exact: true }).click();
  await fileRow('child-created').waitFor({ state: 'hidden' });
  await assert.rejects(stat(join(fixture.directory, 'smoke-folder', 'child-created')), { code: 'ENOENT' });
  await fileList.focus();
  await page.keyboard.press('Shift+F10');
  await fileMenu.waitFor();
  await fileMenu.getByRole('menuitem', { name: '复制完整路径', exact: true }).click();
  assert.equal(await page.evaluate(() => window.__copiedText), '/smoke-folder');
  await page.getByTitle('上一级', { exact: true }).click();
  await fileRow('hello.txt').waitFor();
  await page.locator('.profile-main').first().dblclick();
  if (!initial.secureStorage) {
    const authDialog = page.getByRole('dialog', { name: '输入连接凭据' });
    if (await authDialog.isVisible()) { await authDialog.getByLabel('密码', { exact: true }).fill('fixture-password'); await authDialog.getByRole('button', { name: '连接', exact: true }).click(); }
  }
  await page.waitForFunction(() => new Set(window.__smokeEvents.filter(e => e.type === 'session-state' && e.status === 'connected').map(e => e.sessionId)).size >= 2, { timeout: 20000 });
  const secondSessionId = await page.evaluate(() => window.__smokeEvents.filter(e => e.type === 'session-state' && e.status === 'connected').at(-1).sessionId);
  assert.equal(await monitor.getAttribute('data-session-id'), secondSessionId);
  await page.waitForFunction(() => document.querySelector('[aria-label="CPU使用率"]')?.getAttribute('aria-valuenow') === '80', undefined, { timeout: 15000 });
  assert.equal(await processPanel.count(), 0, 'A new session starts with a collapsed process list');
  await monitor.getByRole('button', { name: '展开进程内存', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-process-pid]').length === 10);
  assert.equal(await processPanel.getAttribute('data-session-id'), secondSessionId);
  assert.equal(await processFilter.inputValue(), '', 'Another session must not inherit a process filter');
  assert.equal(await processLimit.inputValue(), '10');
  assert.equal(await memoryHeader.getAttribute('aria-sort'), 'descending', 'A new session starts with default memory ordering');

  // The SSH fixture only models termination responses; no host OS PID receives a signal.
  const processMenu = page.getByRole('menu', { name: '进程操作', exact: true });
  const terminationDialog = page.getByRole('dialog', { name: '结束进程', exact: true });
  const terminationRow = processPanel.locator('[data-process-pid="202"]');
  await terminationRow.click({ button: 'right' });
  await processMenu.waitFor();
  assert.equal(await processMenu.getByRole('menuitem', { name: '结束进程', exact: true }).isDisabled(), false);
  await page.screenshot({ path: join(output, 'process-terminate-menu.png') });
  await page.keyboard.press('Escape');
  await processMenu.waitFor({ state: 'hidden' });
  assert.equal(await terminationRow.evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Shift+F10');
  await processMenu.getByRole('menuitem', { name: '结束进程', exact: true }).click();
  await terminationDialog.waitFor();
  assert.equal(await terminationDialog.locator('[data-terminate-field="name"]').innerText(), 'python worker');
  assert.equal(await terminationDialog.locator('[data-terminate-field="pid"]').innerText(), '202');
  assert.match(await terminationDialog.locator('[data-terminate-field="server"]').innerText(), /本机集成测试.*127\.0\.0\.1/);
  assert.equal(await terminationDialog.getByRole('button', { name: '取消', exact: true }).evaluate(element => element === document.activeElement), true);
  await terminationDialog.screenshot({ path: join(output, 'process-terminate-dark.png') });
  await terminationDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(fixture.processTerminations.length, 0, 'Cancelling must never send a termination request');

  // Background sampling may rename and reorder rows while a confirmation is open.
  await terminationRow.click({ button: 'right' });
  await processMenu.getByRole('menuitem', { name: '结束进程', exact: true }).click();
  fixtureOptions.processRows = fixtureProcessRows.replace('202 1000 262144 python worker', '202 1000 786432 renamed worker');
  await page.waitForTimeout(1100); // Let the one-second monitoring cache expire.
  await monitor.getByRole('button', { name: '刷新服务器状态', exact: true }).evaluate(button => button.click());
  await page.waitForFunction(() => document.querySelector('[data-process-pid="202"] .process-name')?.textContent === 'renamed worker');
  assert.equal(await terminationDialog.locator('[data-terminate-field="name"]').innerText(), 'python worker');
  assert.equal(await terminationDialog.locator('[data-terminate-field="pid"]').innerText(), '202');
  await terminationDialog.getByRole('button', { name: '取消', exact: true }).click();
  fixtureOptions.processRows = fixtureProcessRows;
  await page.waitForTimeout(1100);
  await monitor.getByRole('button', { name: '刷新服务器状态', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-process-pid="202"] .process-name')?.textContent === 'python worker');
  assert.equal(fixture.processTerminations.length, 0);

  await monitor.getByRole('button', { name: '暂停服务器监控', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.server-metrics')?.getAttribute('data-monitor-state') === 'paused');
  const beforeTerminationMetrics = fixture.metricsRequests;
  const beforeTerminationInput = fixture.terminalInputs.join('');
  fixtureOptions.processTerminationMode = 'denied';
  await terminationRow.click({ button: 'right' });
  await processMenu.getByRole('menuitem', { name: '结束进程', exact: true }).click();
  await terminationDialog.getByRole('button', { name: '结束进程', exact: true }).click();
  await terminationDialog.getByRole('alert').waitFor();
  assert.match(await terminationDialog.getByRole('alert').innerText(), /权限/);
  assert.equal(fixture.processTerminations.length, 1);
  fixtureOptions.processTerminationMode = 'signalled';
  fixtureOptions.processTerminationDelayMs = 250;
  await terminationDialog.getByRole('button', { name: '结束进程', exact: true }).evaluate(button => { button.click(); button.click(); });
  assert.equal(await terminationDialog.getByRole('button', { name: '取消', exact: true }).isDisabled(), true);
  await terminationDialog.waitFor({ state: 'hidden' });
  assert.equal(fixture.processTerminations.length, 2, 'A synchronous double click must send only one explicit retry');
  assert.ok(fixture.processTerminations.every(request => request.connectionId === 2 && request.pid === 202 && request.identity === '100202'), 'Termination must stay on the selected PID and SSH session');
  assert.equal(fixture.terminalInputs.join(''), beforeTerminationInput, 'Termination must not type commands into the interactive shell');
  assert.equal(await monitor.getAttribute('data-monitor-state'), 'paused');
  assert.equal(fixture.metricsRequests, beforeTerminationMetrics, 'Ending a process must not resume paused monitoring');
  assert.match(await processPanel.locator('.process-action-notice').innerText(), /已发送结束请求.*202/);
  assert.equal(await terminationRow.count(), 1, 'A paused panel retains its old snapshot until monitoring resumes');
  fixtureOptions.processTerminationDelayMs = 0;
  await monitor.getByRole('button', { name: '恢复服务器监控', exact: true }).click();
  await terminationRow.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.server-metrics')?.getAttribute('data-monitor-state') === 'ready');
  await processLimit.selectOption('all');
  assert.equal(await processRows.count(), 17);
  await processLimit.selectOption('10');
  await monitor.getByRole('button', { name: '收起进程内存', exact: true }).click();

  // Enter-directory prepares one safely quoted command; it must not type or broadcast it.
  await fileRow(terminalDirectory).waitFor();
  await page.getByRole('button', { name: '命令编辑', exact: true }).click();
  const commandEditor = page.getByLabel('待发送命令', { exact: true });
  await commandEditor.fill('previous command must be replaced');
  const broadcastCheckbox = page.getByLabel('多会话广播', { exact: true });
  await broadcastCheckbox.check();
  const broadcastTargets = page.locator('.broadcast-targets input[type="checkbox"]');
  assert.equal(await broadcastTargets.count(), 2);
  for (const target of await broadcastTargets.all()) await target.check();
  const beforeDirectoryInputs = fixture.terminalInputs.join('');
  await fileRow(terminalDirectory).click({ button: 'right' });
  await fileMenu.getByRole('menuitem', { name: '在终端进入此目录', exact: true }).click();
  const expectedCd = "cd -- '/menu'\\''s space'";
  assert.equal(await commandEditor.inputValue(), expectedCd);
  assert.equal(await broadcastCheckbox.isChecked(), false);
  assert.equal(await broadcastCheckbox.isDisabled(), true, 'A prepared directory command must stay bound to one session');
  assert.equal(fixture.terminalInputs.join(''), beforeDirectoryInputs, 'Preparing a directory command must not type into an interactive shell');
  const terminalEventStart = await page.evaluate(() => window.__smokeEvents.length);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(({ sessionId: id, start, expected }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId === id).map(event => atob(event.data)).join('').includes(expected), { sessionId: secondSessionId, start: terminalEventStart, expected: `${expectedCd}\r` });
  const otherSessionEcho = await page.evaluate(({ sessionId: id, start }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId !== id).map(event => atob(event.data)).join(''), { sessionId: secondSessionId, start: terminalEventStart });
  assert.equal(otherSessionEcho.includes(expectedCd), false, 'The directory command must only reach its selected session');
  assert.equal(fixture.terminalInputs.join('').slice(beforeDirectoryInputs.length), `${expectedCd}\r`, 'The directory action must not emit control characters or extra shell input');
  await page.getByRole('tablist', { name: 'SSH 会话', exact: true }).getByRole('tab').first().click();
  assert.equal(await commandEditor.inputValue(), '', 'Changing session must clear a pending directory command');
  assert.equal(await broadcastCheckbox.isDisabled(), false);
  assert.equal(await page.getByRole('button', { name: '发送', exact: true }).isDisabled(), true);
  await page.getByRole('tablist', { name: 'SSH 会话', exact: true }).getByRole('tab').last().click();
  assert.equal(await commandEditor.inputValue(), '');
  await page.getByRole('button', { name: '命令编辑', exact: true }).click();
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

  // Exercise the real native-window close event, not a renderer-only mock.
  const closeDialog = page.getByRole('dialog', { name: '关闭窗口', exact: true });
  const requestClose = () => desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  await requestClose();
  await closeDialog.waitFor({ timeout: 10000 });
  const firstCloseRequest = await page.evaluate(() => window.__smokeEvents.filter(event => event.type === 'app-close-requested').at(-1));
  assert.equal(firstCloseRequest.activeConnections, 2);
  assert.equal(firstCloseRequest.pendingTransfers, 0);
  assert.match(await closeDialog.locator('[data-close-count="connections"]').innerText(), /^2\s*个连接$/);
  assert.match(await closeDialog.locator('[data-close-count="transfers"]').innerText(), /^0\s*个任务$/);
  assert.equal(await closeDialog.getByRole('button', { name: '继续使用', exact: true }).evaluate(element => element === document.activeElement), true, 'Continuing work must be the default close-dialog action');
  await requestClose();
  await requestClose();
  assert.equal(await closeDialog.count(), 1, 'Repeated window closes must share one confirmation');
  assert.equal(await page.evaluate(() => window.__smokeEvents.filter(event => event.type === 'app-close-requested').at(-1).requestId), firstCloseRequest.requestId);
  await page.screenshot({ path: join(output, 'close-dark.png') });
  await closeDialog.screenshot({ path: join(output, 'close-dialog-dark.png') });
  await closeDialog.getByRole('button', { name: '继续使用', exact: true }).click();
  await closeDialog.waitFor({ state: 'hidden' });
  assert.equal(page.isClosed(), false);
  await assert.rejects(page.evaluate(requestId => window.dockssh.invoke('app.confirmClose', { requestId, mode: 'window', confirm: true }), firstCloseRequest.requestId), 'A cancelled close request must not be reusable');
  await page.evaluate(id => window.dockssh.invoke('session.input', { sessionId: id, data: 'terminal-survives-cancelled-close\r' }), secondSessionId);
  await page.waitForFunction(() => window.__smokeEvents.filter(event => event.type === 'terminal-data').map(event => atob(event.data)).join('').includes('terminal-survives-cancelled-close'));

  await desktop.evaluate(({ app }) => app.quit());
  const quitDialog = page.getByRole('dialog', { name: '退出 DockSSH', exact: true });
  await quitDialog.waitFor();
  assert.equal(await page.evaluate(() => window.__smokeEvents.filter(event => event.type === 'app-close-requested').at(-1).mode), 'app');
  await quitDialog.getByRole('button', { name: '继续使用', exact: true }).click();
  await quitDialog.waitFor({ state: 'hidden' });
  assert.equal(page.isClosed(), false);

  await page.getByRole('button', { name: '设置与数据', exact: true }).click();
  await page.getByRole('button', { name: '浅色', exact: true }).click();
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.screenshot({ path: join(output, 'workspace-light.png') });
  await monitor.getByRole('button', { name: '展开进程内存', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-process-pid]').length === 10);
  await page.screenshot({ path: join(output, 'process-memory-light.png') });
  await cpuSort.click();
  assert.equal(await cpuHeader.getAttribute('aria-sort'), 'descending');
  await page.screenshot({ path: join(output, 'process-cpu-light.png') });
  await memorySort.click();
  await processPanel.locator('[data-process-pid="101"]').click({ button: 'right' });
  await processMenu.getByRole('menuitem', { name: '结束进程', exact: true }).click();
  await terminationDialog.screenshot({ path: join(output, 'process-terminate-light.png') });
  await terminationDialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(fixture.processTerminations.length, 2);
  await monitor.getByRole('button', { name: '收起进程内存', exact: true }).click();
  await requestClose();
  await closeDialog.waitFor();
  await page.screenshot({ path: join(output, 'close-light.png') });
  await closeDialog.screenshot({ path: join(output, 'close-dialog-light.png') });
  await page.keyboard.press('Escape');
  await closeDialog.waitFor({ state: 'hidden' });
  await page.getByTitle('使用帮助', { exact: true }).click();
  const helpDialog = page.getByRole('dialog', { name: '欢迎使用栈桥 SSH', exact: true });
  await helpDialog.waitFor();
  await requestClose();
  await closeDialog.waitFor();
  assert.equal(await closeDialog.evaluate(element => element.contains(document.activeElement)), true, 'The close confirmation must be above an existing modal');
  await page.keyboard.press('Escape');
  await closeDialog.waitFor({ state: 'hidden' });
  assert.equal(await helpDialog.isVisible(), true, 'Cancelling close must preserve the existing dialog');
  await helpDialog.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await helpDialog.waitFor({ state: 'hidden' });

  // Terminal context menu: copy, paste, select-all, find, scroll-to-bottom, clear, and viewport clamping.
  const activeTerminalPane = page.locator('.terminal-pane.active-pane');
  const activeTerminalView = activeTerminalPane.locator('.terminal-view');
  const activeTerminalInput = activeTerminalPane.locator('.xterm-helper-textarea');
  const terminalMenu = page.getByRole('menu', { name: '终端操作', exact: true });
  const viewportSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  await activeTerminalView.dispatchEvent('contextmenu', { clientX: viewportSize.width - 2, clientY: viewportSize.height - 2 });
  await terminalMenu.waitFor();
  const terminalMenuBounds = await terminalMenu.boundingBox();
  assert.ok(terminalMenuBounds && terminalMenuBounds.x >= 0 && terminalMenuBounds.y >= 0
    && terminalMenuBounds.x + terminalMenuBounds.width <= viewportSize.width + 1
    && terminalMenuBounds.y + terminalMenuBounds.height <= viewportSize.height + 1, 'Terminal context menu must stay inside the viewport');
  for (const label of ['复制', '粘贴', '全选', '查找', '滚动到底部', '清屏']) {
    assert.equal(await terminalMenu.getByRole('menuitem', { name: label, exact: true }).isVisible(), true, `Missing terminal menu item: ${label}`);
  }
  assert.equal(await terminalMenu.getByRole('menuitem', { name: '复制', exact: true }).getAttribute('aria-disabled'), 'true');
  assert.equal(await terminalMenu.getByRole('menuitem', { name: '滚动到底部', exact: true }).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Escape');
  await terminalMenu.waitFor({ state: 'hidden' });
  assert.equal(await activeTerminalInput.evaluate(element => element === document.activeElement), true);

  const beforeShiftF10Count = fixture.terminalInputs.length;
  await activeTerminalInput.focus();
  await page.keyboard.press('Shift+F10');
  await terminalMenu.waitFor();
  assert.equal(fixture.terminalInputs.slice(beforeShiftF10Count).join('').includes('\x1b[21;2~'), false, 'Shift+F10 must not send an escape sequence to the remote shell');

  await terminalMenu.getByRole('menuitem', { name: '全选', exact: true }).click();
  await terminalMenu.waitFor({ state: 'hidden' });
  await activeTerminalView.click({ button: 'right' });
  await terminalMenu.waitFor();
  assert.equal(await terminalMenu.getByRole('menuitem', { name: '复制', exact: true }).getAttribute('aria-disabled'), null);
  await page.evaluate(() => { window.__copiedText = null; });
  await terminalMenu.getByRole('menuitem', { name: '复制', exact: true }).click();
  await terminalMenu.waitFor({ state: 'hidden' });
  assert.match(await page.evaluate(() => window.__copiedText ?? ''), /terminal-survives-cancelled-close/);

  // Stub main-process clipboard.readText temporarily so host clipboard is never read or overwritten.
  await desktop.evaluate(({ clipboard }) => {
    globalThis.__docksshOriginalReadText = clipboard.readText.bind(clipboard);
    globalThis.__docksshStubClipboardText = '';
    clipboard.readText = async () => globalThis.__docksshStubClipboardText;
  });
  try {
    await desktop.evaluate(() => { globalThis.__docksshStubClipboardText = 'terminal-menu-paste'; });
    const pasteEventStart = await page.evaluate(() => window.__smokeEvents.length);
    await activeTerminalView.click({ button: 'right' });
    await terminalMenu.getByRole('menuitem', { name: '粘贴', exact: true }).click();
    await terminalMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction(({ id, start }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId === id).map(event => atob(event.data)).join('').includes('terminal-menu-paste'), { id: secondSessionId, start: pasteEventStart });
    const otherPaneEcho = await page.evaluate(({ id, start }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId !== id).map(event => atob(event.data)).join(''), { id: secondSessionId, start: pasteEventStart });
    assert.equal(otherPaneEcho.includes('terminal-menu-paste'), false, 'Context-menu paste must target only the clicked session');

    await desktop.evaluate(() => { globalThis.__docksshStubClipboardText = 'paste-line-1\npaste-line-2'; });
    await page.evaluate(() => {
      window.__originalConfirm = window.confirm;
      window.__lastConfirm = null;
      window.confirm = message => { window.__lastConfirm = String(message); return false; };
    });
    const beforeCancelledMultiline = fixture.terminalInputs.join('');
    await activeTerminalView.click({ button: 'right' });
    await terminalMenu.getByRole('menuitem', { name: '粘贴', exact: true }).click();
    await terminalMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction(() => typeof window.__lastConfirm === 'string' && window.__lastConfirm.includes('paste-line-1'));
    assert.equal(fixture.terminalInputs.join(''), beforeCancelledMultiline, 'Cancelling multiline paste confirmation must not send input');

    await page.evaluate(() => {
      window.__lastConfirm = null;
      window.confirm = message => { window.__lastConfirm = String(message); return true; };
    });
    const multilineEventStart = await page.evaluate(() => window.__smokeEvents.length);
    await activeTerminalView.click({ button: 'right' });
    await terminalMenu.getByRole('menuitem', { name: '粘贴', exact: true }).click();
    await terminalMenu.waitFor({ state: 'hidden' });
    await page.waitForFunction(({ id, start }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId === id).map(event => atob(event.data)).join('').includes('paste-line-2'), { id: secondSessionId, start: multilineEventStart });
  } finally {
    await page.evaluate(() => {
      if (window.__originalConfirm) window.confirm = window.__originalConfirm;
    });
    await desktop.evaluate(({ clipboard }) => {
      if (globalThis.__docksshOriginalReadText) clipboard.readText = globalThis.__docksshOriginalReadText;
      delete globalThis.__docksshOriginalReadText;
      delete globalThis.__docksshStubClipboardText;
    });
  }

  // Incoming terminal output must not dismiss an open terminal context menu.
  await activeTerminalView.click({ button: 'right' });
  await terminalMenu.waitFor();
  const outputEventStart = await page.evaluate(() => window.__smokeEvents.length);
  await page.evaluate(id => window.dockssh.invoke('session.input', { sessionId: id, data: 'output-while-menu-open\r' }), secondSessionId);
  await page.waitForFunction(({ id, start }) => window.__smokeEvents.slice(start).filter(event => event.type === 'terminal-data' && event.sessionId === id).map(event => atob(event.data)).join('').includes('output-while-menu-open'), { id: secondSessionId, start: outputEventStart });
  assert.equal(await terminalMenu.isVisible(), true);
  await page.keyboard.press('Escape');
  await terminalMenu.waitFor({ state: 'hidden' });

  await activeTerminalView.click({ button: 'right' });
  await terminalMenu.getByRole('menuitem', { name: '查找', exact: true }).click();
  await terminalMenu.waitFor({ state: 'hidden' });
  const terminalSearchInput = activeTerminalPane.getByLabel('搜索终端内容', { exact: true });
  await terminalSearchInput.waitFor();
  assert.equal(await terminalSearchInput.evaluate(element => element === document.activeElement), true);
  await page.keyboard.press('Escape');
  await terminalSearchInput.waitFor({ state: 'hidden' });

  const beforeClearInputs = fixture.terminalInputs.length;
  await activeTerminalView.click({ button: 'right' });
  await terminalMenu.getByRole('menuitem', { name: '清屏', exact: true }).click();
  await terminalMenu.waitFor({ state: 'hidden' });
  assert.equal(fixture.terminalInputs.length, beforeClearInputs, 'Clear screen must stay local and send nothing to the shell');
  await page.evaluate(id => window.dockssh.invoke('session.input', { sessionId: id, data: 'after-terminal-clear\r' }), secondSessionId);
  await page.waitForFunction(() => window.__smokeEvents.filter(event => event.type === 'terminal-data').map(event => atob(event.data)).join('').includes('after-terminal-clear'));
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 760));
  await page.waitForTimeout(200);
  assert.equal(await monitor.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true, 'Metrics panel must fit a narrow desktop window');
  await page.screenshot({ path: join(output, 'monitor-narrow.png') });
  await monitor.getByRole('button', { name: '展开进程内存', exact: true }).click();
  await processLimit.selectOption('all');
  assert.equal(await processRows.count(), 17);
  assert.equal(await processPanel.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true, 'Process memory must fit the narrow monitor panel');
  assert.ok((await page.locator('.terminal-deck').boundingBox()).height >= 80, 'Expanding processes must leave room for the terminal');
  await processRows.last().scrollIntoViewIfNeeded();
  assert.equal(await processRows.last().isVisible(), true);
  await page.screenshot({ path: join(output, 'process-memory-narrow.png') });
  await cpuSort.click();
  await processPanel.locator('.process-memory-table-wrap').evaluate(element => { element.scrollTop = 0; });
  assert.equal(await processPanel.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true, 'CPU and memory columns must stay within the narrow scroll container');
  await page.screenshot({ path: join(output, 'process-cpu-narrow.png') });
  await monitor.getByRole('button', { name: '收起进程内存', exact: true }).click();
  const narrowViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  // Position the real context-menu event at the lower viewport edge to exercise clamping.
  await fileRow(terminalDirectory).dispatchEvent('contextmenu', { clientX: narrowViewport.width - 2, clientY: narrowViewport.height - 2 });
  await fileMenu.waitFor();
  await expectMenuInViewport();
  await page.keyboard.press('End');
  assert.equal(await fileMenu.getByRole('menuitem').last().evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const hit = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    return element === document.activeElement && bounds.top >= 0 && bounds.bottom <= innerHeight && element.contains(hit);
  }), true, 'Keyboard navigation must reveal the final action in a long menu');
  await page.screenshot({ path: join(output, 'directory-menu-narrow.png') });
  await page.keyboard.press('Escape');
  await fileMenu.waitFor({ state: 'hidden' });
  assert.equal(await fileRow(terminalDirectory).evaluate(element => element === document.activeElement), true);
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1440, 940));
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

  // A real, newly untrusted connection must not cover an already-open close dialog.
  await page.evaluate(host => window.dockssh.invoke('hostkey.delete', { host: host.host, port: host.port }), after.knownHosts[0]);
  await requestClose();
  await closeDialog.waitFor();
  const pendingConnection = await page.evaluate(profileId => window.dockssh.invoke('session.connect', { profileId, credentials: { password: 'fixture-password' } }), after.profiles[0].id);
  await page.waitForFunction(id => window.__smokeEvents.some(event => event.type === 'hostkey' && event.sessionId === id), pendingConnection.sessionId);
  await page.waitForFunction(() => document.querySelector('[data-close-count="connections"]')?.firstChild?.textContent === '3');
  assert.equal(await page.getByRole('dialog', { name: '验证服务器身份', exact: true }).count(), 0, 'A late host-key challenge must wait behind the close confirmation');
  assert.equal(await closeDialog.evaluate(element => element.contains(document.activeElement)), true);
  await closeDialog.getByRole('button', { name: '继续使用', exact: true }).click();
  await closeDialog.waitFor({ state: 'hidden' });
  const waitingHostDialog = page.getByRole('dialog', { name: '验证服务器身份', exact: true });
  await waitingHostDialog.waitFor();
  await waitingHostDialog.getByLabel('信任并记住此服务器', { exact: true }).uncheck();
  await requestClose();
  await closeDialog.waitFor();
  await closeDialog.getByRole('button', { name: '继续使用', exact: true }).click();
  await closeDialog.waitFor({ state: 'hidden' });
  assert.equal(await waitingHostDialog.getByLabel('信任并记住此服务器', { exact: true }).isChecked(), false, 'Cancelling close must preserve an existing challenge form');
  await waitingHostDialog.getByRole('button', { name: '取消连接', exact: true }).click();
  await waitingHostDialog.waitFor({ state: 'hidden' });
  assert.deepEqual(pageErrors, []);
  await requestClose();
  await closeDialog.waitFor();
  const finalCloseRequestId = await page.evaluate(() => window.__smokeEvents.filter(event => event.type === 'app-close-requested').at(-1).requestId);
  await page.evaluate(id => window.dockssh.invoke('session.disconnect', { sessionId: id }), sessionId);
  await page.waitForFunction(() => document.querySelector('[data-close-count="connections"]')?.firstChild?.textContent === '1');
  assert.equal(await page.evaluate(() => window.__smokeEvents.filter(event => event.type === 'app-close-requested').at(-1).requestId), finalCloseRequestId, 'Count updates must preserve the active close request');
  if (process.platform === 'darwin') {
    const closedWindow = page.waitForEvent('close');
    await closeDialog.getByRole('button', { name: '关闭窗口', exact: true }).click();
    await closedWindow;
    assert.equal(desktop.windows().length, 0, 'Closing a confirmed macOS window must not quit the application');
    const reopened = desktop.waitForEvent('window');
    await desktop.evaluate(({ app }) => app.emit('activate'));
    page = await reopened;
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => !!window.dockssh);
    await Promise.all([desktop.waitForEvent('close', { timeout: 20000 }), desktop.evaluate(({ app }) => app.quit())]);
    assert.deepEqual(pageErrors, []);
  } else {
    await Promise.all([
      desktop.waitForEvent('close', { timeout: 20000 }),
      closeDialog.getByRole('button', { name: '关闭窗口', exact: true }).click(),
    ]);
  }
  desktop = undefined;
  console.log(`${packaged ? 'Packaged' : 'Electron'} smoke passed: isolated renderer, SSH/SFTP, terminal context menu, file/directory/background menus, clipboard boundary stub, fresh properties, recursive sizes, menu transfers/rename/permissions/delete, safe per-session directory command, process memory ranking/filtering/pause/session isolation, confirmed process termination with permission failure/retry/session binding and no real host signals, server metrics and pause, per-session monitoring, narrow layout, resizable split, command parameters, themes, encrypted persistence, themed close confirmation and shutdown.`);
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
