import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SSHEngine } from '../electron/ssh-engine';
import type { AppEvent, RemoteSizeResult } from '../shared/types';
import { createSSHFixture, fixtureFingerprint, type SSHFixtureOptions } from './helpers/ssh-fixture';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!test()) { if (Date.now() > deadline) throw new Error('Timed out waiting for size fixture'); await delay(10); }
}

describe('remote sizes over private SFTP channels', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  async function setup(options: SSHFixtureOptions = {}) {
    const fixture = await createSSHFixture(options);
    const events: AppEvent[] = [];
    const engine = new SSHEngine(event => events.push(event));
    cleanups.push(async () => { await engine.dispose(); await fixture.close(); });
    const connect = async (sessionId = 'size-session') => {
      await engine.execute('connect', { sessionId, profile: fixture.profile, credentials: { password: 'fixture-password' }, knownHosts: [{ host: fixture.profile.host, port: fixture.port, fingerprint: fixtureFingerprint, addedAt: '' }] });
      await until(() => events.some(event => event.type === 'session-state' && event.sessionId === sessionId && event.status === 'connected'));
    };
    await connect();
    let next = 0;
    const size = (remotePath: string, requestId = `size-${++next}`, sessionId = 'size-session') => engine.execute('files.size', { sessionId, requestId, path: remotePath }) as Promise<RemoteSizeResult>;
    const output = () => Buffer.concat(events.filter(e => e.type === 'terminal-data').map(e => Buffer.from(e.data, 'base64'))).toString();
    return { fixture, engine, events, connect, size, output };
  }

  it('streams nested directory batches and treats shell punctuation as path data', async () => {
    const { fixture, size } = await setup({ sftpPageSize: 1 });
    const name = "资料 ' $(echo bad);";
    const directory = path.join(fixture.directory, name);
    await fs.mkdir(path.join(directory, 'nested'), { recursive: true });
    await fs.mkdir(path.join(directory, 'empty'));
    await fs.writeFile(path.join(directory, 'one.txt'), '1234');
    await fs.writeFile(path.join(directory, 'nested', '中文.txt'), '中文');
    await fs.writeFile(path.join(directory, '.hidden'), '12');
    const result = await size('/' + name);
    expect(result).toMatchObject({ kind: 'directory', bytes: 12, fileCount: 3, directoryCount: 2, symlinkCount: 0, skippedCount: 0, complete: true, issues: [] });
    await until(() => fixture.activeSftpChannels === 0);
    expect(fixture.execCommands).toEqual([]);
    expect(fixture.terminalInputs).toEqual([]);
  });

  it('reads current single-file metadata and does not report a missing file as zero', async () => {
    const { fixture, size } = await setup();
    await fs.writeFile(path.join(fixture.directory, 'data.txt'), 'new data');
    expect(await size('/data.txt')).toMatchObject({ kind: 'file', bytes: 8, fileCount: 1, directoryCount: 0, complete: true });
    await until(() => fixture.activeSftpChannels === 0);
    await expect(size('/missing')).rejects.toThrow('不存在');
  });

  it('does not recurse into junction/symlink loops or dereference a selected link with a trailing slash', async () => {
    const { fixture, size } = await setup();
    await fs.mkdir(path.join(fixture.directory, 'tree'));
    await fs.writeFile(path.join(fixture.directory, 'tree', 'data'), 'abc');
    await fs.symlink(path.join(fixture.directory, 'tree'), path.join(fixture.directory, 'tree', 'loop'), process.platform === 'win32' ? 'junction' : 'dir');
    const tree = await size('/tree');
    expect(tree).toMatchObject({ kind: 'directory', bytes: 3, fileCount: 1, directoryCount: 0, symlinkCount: 1, complete: true });
    await until(() => fixture.activeSftpChannels === 0);
    const link = await size('/tree/loop/');
    expect(link).toMatchObject({ path: '/tree/loop/', kind: 'symlink', fileCount: 0, directoryCount: 0, symlinkCount: 1, complete: true });
  });

  it('returns explicit partial totals when a child directory is unreadable', async () => {
    const { fixture, size } = await setup({ sftpDenyPaths: ['/tree/private'] });
    await fs.mkdir(path.join(fixture.directory, 'tree', 'private'), { recursive: true });
    await fs.writeFile(path.join(fixture.directory, 'tree', 'visible'), '1234567');
    await fs.writeFile(path.join(fixture.directory, 'tree', 'private', 'hidden'), 'do-not-count');
    const result = await size('/tree');
    expect(result).toMatchObject({ bytes: 7, fileCount: 1, directoryCount: 1, skippedCount: 1, complete: false });
    expect(result.issues.join(' ')).toContain('权限不足');
  });

  it('cancels only the matching scan, releases its channel and keeps browsing and terminal usable', async () => {
    const { fixture, engine, size, output } = await setup({ sftpHangPaths: ['/slow'] });
    await fs.writeFile(path.join(fixture.directory, 'hello'), 'abc');
    await engine.execute('files.list', { sessionId: 'size-session', path: '/' });
    const pending = size('/slow', 'cancel-me');
    const cancelled = expect(pending).rejects.toThrow('取消');
    await until(() => fixture.activeSftpChannels === 2);
    await expect(size('/hello')).rejects.toThrow('已有');
    await engine.execute('files.size.cancel', { sessionId: 'size-session', requestId: 'wrong' });
    expect(fixture.activeSftpChannels).toBe(2);
    await engine.execute('files.size.cancel', { sessionId: 'size-session', requestId: 'cancel-me' });
    await cancelled;
    await until(() => fixture.activeSftpChannels === 1);
    expect((await engine.execute('files.list', { sessionId: 'size-session', path: '/' })).files[0].name).toBe('hello');
    await engine.execute('session.input', { sessionId: 'size-session', data: 'still-interactive\r' });
    await until(() => output().includes('still-interactive'));
    expect(await size('/hello')).toMatchObject({ bytes: 3, complete: true });
    await until(() => fixture.activeSftpChannels === 1);
  });

  it('settles an in-flight scan when disconnecting SSH', async () => {
    const { fixture, engine, size } = await setup({ sftpHangPaths: ['/slow'] });
    const stopped = expect(size('/slow')).rejects.toThrow('断开');
    await until(() => fixture.activeSftpChannels === 1);
    await engine.execute('session.disconnect', { sessionId: 'size-session' });
    await stopped;
    await until(() => fixture.activeSftpChannels === 0);
  });

  it('bounds subsystem rejection retries and restores scans only after reconnecting', async () => {
    const options: SSHFixtureOptions = { rejectSftp: true };
    const { fixture, engine, connect, size, output } = await setup(options);
    const initial = fixture.sessionRequests;
    await expect(size('/')).rejects.toThrow('重新连接');
    options.rejectSftp = false;
    await expect(size('/')).rejects.toThrow('重新连接');
    expect(fixture.sessionRequests).toBe(initial + 1);
    await engine.execute('session.input', { sessionId: 'size-session', data: 'after-sftp-denial\r' });
    await until(() => output().includes('after-sftp-denial'));
    await engine.execute('session.disconnect', { sessionId: 'size-session' });
    await connect('fresh');
    expect(await size('/', 'fresh-size', 'fresh')).toMatchObject({ kind: 'directory', bytes: 0, complete: true });
  });
});
