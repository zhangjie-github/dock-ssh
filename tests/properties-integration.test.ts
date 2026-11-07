import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SSHEngine } from '../electron/ssh-engine';
import type { AppEvent, RemoteFileProperties } from '../shared/types';
import { createSSHFixture, fixtureFingerprint, type SSHFixtureOptions } from './helpers/ssh-fixture';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!test()) { if (Date.now() > deadline) throw new Error('Timed out waiting for properties fixture'); await delay(10); }
}

describe('remote properties over the browsing SFTP channel', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  async function setup(options: SSHFixtureOptions = {}) {
    const fixture = await createSSHFixture(options);
    const events: AppEvent[] = [];
    const engine = new SSHEngine(event => events.push(event));
    cleanups.push(async () => { await engine.dispose(); await fixture.close(); });
    await engine.execute('connect', { sessionId: 'properties-session', profile: fixture.profile, credentials: { password: 'fixture-password' }, knownHosts: [{ host: fixture.profile.host, port: fixture.port, fingerprint: fixtureFingerprint, addedAt: '' }] });
    await until(() => events.some(event => event.type === 'session-state' && event.status === 'connected'));
    const properties = (remotePath: string) => engine.execute('files.properties', { sessionId: 'properties-session', path: remotePath }) as Promise<RemoteFileProperties>;
    return { fixture, engine, properties };
  }

  it('reads fresh metadata, preserves unusual names, and reuses the browsing channel without shell input', async () => {
    const { fixture, engine, properties } = await setup();
    const name = "资料 ' $(echo bad);.txt", file = path.join(fixture.directory, name);
    await fs.writeFile(file, '12345');
    await fs.utimes(file, 1700000000, 1700000100);
    await engine.execute('files.list', { sessionId: 'properties-session', path: '/' });
    const sessions = fixture.sessionRequests;
    const result = await properties('/' + name);
    expect(result).toMatchObject({ path: '/' + name, kind: 'file', size: 5, accessed: 1700000000000, modified: 1700000100000, uid: 1000, gid: 1000 });
    expect(result.mode).toBe(Number((await fs.lstat(file)).mode));
    await fs.writeFile(file, 'changed bytes');
    expect((await properties('/' + name)).size).toBe(13);
    expect(fixture.activeSftpChannels).toBe(1);
    expect(fixture.sessionRequests).toBe(sessions);
    expect(fixture.execCommands).toEqual([]);
    expect(fixture.terminalInputs).toEqual([]);
  });

  it('reads only the selected directory metadata even when its children cannot be accessed', async () => {
    const { fixture, properties } = await setup({ sftpDenyPaths: ['/tree/private'] });
    await fs.mkdir(path.join(fixture.directory, 'tree', 'private'), { recursive: true });
    await fs.writeFile(path.join(fixture.directory, 'tree', 'private', 'data'), 'hidden');
    const stat = await fs.lstat(path.join(fixture.directory, 'tree'));
    expect(await properties('/tree')).toMatchObject({ kind: 'directory', size: Number(stat.size) });
  });

  it('does not follow selected symlinks, including trailing slash paths, and returns the link target', async () => {
    const { fixture, properties } = await setup();
    await fs.mkdir(path.join(fixture.directory, 'target'));
    const link = path.join(fixture.directory, 'link');
    await fs.symlink(path.join(fixture.directory, 'target'), link, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await properties('/link/')).toMatchObject({ path: '/link/', kind: 'symlink', size: Number((await fs.lstat(link)).size), linkTarget: '/target' });
  });

  it('retains link attributes when readlink is denied', async () => {
    const { fixture, properties } = await setup({ sftpReadlinkDenyPaths: ['/link'] });
    await fs.mkdir(path.join(fixture.directory, 'target'));
    await fs.symlink(path.join(fixture.directory, 'target'), path.join(fixture.directory, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = await properties('/link');
    expect(result.kind).toBe('symlink');
    expect(result.mode).not.toBeNull();
    expect(result).not.toHaveProperty('linkTarget');
  });

  it('reports missing attributes as unknown and rejects unsafe size values', async () => {
    const { fixture, properties } = await setup({ sftpAttributes: {
      '/unknown': {},
      '/huge': { mode: 0o100644, size: Number.MAX_SAFE_INTEGER + 1 },
      '/empty': { mode: 0o100600, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 },
    } });
    for (const name of ['unknown', 'huge', 'empty']) await fs.writeFile(path.join(fixture.directory, name), '');
    expect(await properties('/unknown')).toEqual({ path: '/unknown', kind: 'other', size: null, accessed: null, modified: null, mode: null, uid: null, gid: null });
    expect(await properties('/huge')).toMatchObject({ kind: 'file', size: null });
    expect(await properties('/empty')).toEqual({ path: '/empty', kind: 'file', size: 0, accessed: 0, modified: 0, mode: 0o100600, uid: 0, gid: 0 });
  });

  it('rejects missing and denied files instead of manufacturing zero-byte properties', async () => {
    const { fixture, properties } = await setup({ sftpDenyPaths: ['/private'] });
    await fs.writeFile(path.join(fixture.directory, 'private'), 'secret');
    await expect(properties('/missing')).rejects.toThrow('不存在');
    await expect(properties('/private')).rejects.toThrow('权限不足');
    await expect(properties('/bad\0path')).rejects.toThrow('路径无效');
  });
});
