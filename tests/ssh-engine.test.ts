import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SSHEngine } from '../electron/ssh-engine';
import type { AppEvent, Transfer, Tunnel, WorkerConnect } from '../shared/types';
import { createSSHFixture, fixtureFingerprint } from './helpers/ssh-fixture';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as net from 'node:net';
import { SocksClient } from 'socks';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => T | undefined, timeout = 8000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = read(); if (value !== undefined) return value; await delay(10); }
  throw new Error('Timed out waiting for fixture result');
}

describe('SSH engine with real local SSH/SFTP server', () => {
  let fixture: Awaited<ReturnType<typeof createSSHFixture>>;
  let engine: SSHEngine;
  let events: AppEvent[];
  const extraCleanup: (() => Promise<void>)[] = [];
  beforeEach(async () => {
    fixture = await createSSHFixture(); events = [];
    engine = new SSHEngine(event => events.push(event));
  });
  afterEach(async () => { await engine.dispose(); for (const close of extraCleanup.splice(0)) await close(); await fixture.close(); });
  async function connect(overrides: Partial<WorkerConnect> = {}, known = true) {
    const input: WorkerConnect = { sessionId: 'session-1', profile: fixture.profile, credentials: { password: 'fixture-password' }, knownHosts: known ? [{ host: '127.0.0.1', port: fixture.port, fingerprint: fixtureFingerprint, addedAt: '' }] : [], ...overrides };
    const result = await engine.execute('connect', input);
    return { result, input };
  }
  const connected = () => until(() => events.find(e => e.type === 'session-state' && e.status === 'connected'));
  const completed = (id: string) => until(() => [...events].reverse().find(e => e.type === 'transfer' && e.transfer.id === id && ['completed', 'error', 'cancelled'].includes(e.transfer.status)) as Extract<AppEvent, { type: 'transfer' }> | undefined);

  it('requires explicit first-use host trust before sending credentials', async () => {
    await connect({}, false);
    const event = await until(() => events.find(e => e.type === 'hostkey') as Extract<AppEvent, { type: 'hostkey' }> | undefined);
    expect(event.fingerprint).toBe(fixtureFingerprint); expect(fixture.authenticated).toBe(0);
    await engine.execute('session.trust', { challengeId: event.challengeId, accept: true, remember: true }); await connected();
    expect(events.some(e => e.type === 'hostkey-trusted')).toBe(true); expect(fixture.authenticated).toBe(1);
  });
  it('pauses the connection deadline while the user checks the host fingerprint', async () => {
    await connect({ profile: { ...fixture.profile, readyTimeout: 1000 } }, false);
    const event = await until(() => events.find(e => e.type === 'hostkey') as Extract<AppEvent, { type: 'hostkey' }> | undefined);
    await delay(1100);
    expect(events.some(e => e.type === 'session-state' && e.status === 'error')).toBe(false);
    await engine.execute('session.trust', { challengeId: event.challengeId, accept: true, remember: false }); await connected();
    expect(events.some(e => e.type === 'hostkey-trusted')).toBe(false);
  });
  it('rejects changed host keys without an accept challenge or authentication', async () => {
    await connect({ knownHosts: [{ host: '127.0.0.1', port: fixture.port, fingerprint: 'SHA256:changed', addedAt: '' }] });
    const error = await until(() => events.find(e => e.type === 'session-state' && e.status === 'error') as Extract<AppEvent, { type: 'session-state' }> | undefined);
    expect(error.message).toContain('指纹已变化'); expect(events.some(e => e.type === 'hostkey')).toBe(false); expect(fixture.authenticated).toBe(0);
  });
  it('reports rejected password as an authentication error', async () => {
    await connect({ credentials: { password: 'wrong' } });
    const error = await until(() => events.find(e => e.type === 'session-state' && e.status === 'error') as Extract<AppEvent, { type: 'session-state' }> | undefined);
    expect(error.message).toContain('认证失败'); expect(fixture.authenticated).toBe(0);
  });
  it('carries binary UTF-8 output intact, accepts input, resizes, and disconnects', async () => {
    await connect(); await connected();
    await engine.execute('session.resize', { sessionId: 'session-1', cols: 132, rows: 42 });
    await engine.execute('session.input', { sessionId: 'session-1', data: 'echo 中文\r' });
    const text = await until(() => { const output = Buffer.concat(events.filter(e => e.type === 'terminal-data').map(e => Buffer.from(e.data, 'base64'))).toString(); return output.includes('echo 中文') ? output : undefined; });
    expect(text).toContain('欢迎 DockSSH');
    await engine.execute('session.ack', { sessionId: 'session-1', bytes: Buffer.byteLength(text) });
    await engine.execute('session.disconnect', { sessionId: 'session-1' });
    await expect(engine.execute('session.input', { sessionId: 'session-1', data: 'ignored' })).rejects.toThrow('断开');
    expect(events.at(-1)).toMatchObject({ type: 'session-state', status: 'disconnected' });
  });
  it('lists and changes remote files using SFTP without shell interpolation', async () => {
    await fs.writeFile(path.join(fixture.directory, '你好 ; file.txt'), 'content');
    await connect(); await connected();
    const listing = await engine.execute('files.list', { sessionId: 'session-1', path: '.' });
    expect(listing.path).toBe('/'); expect(listing.files[0].name).toBe('你好 ; file.txt');
    await engine.execute('files.mkdir', { sessionId: 'session-1', path: '/nested' });
    await engine.execute('files.rename', { sessionId: 'session-1', oldPath: '/你好 ; file.txt', newPath: '/nested/renamed.txt' });
    await expect(engine.execute('files.delete', { sessionId: 'session-1', path: '/nested', isDirectory: true })).rejects.toThrow();
    await engine.execute('files.delete', { sessionId: 'session-1', path: '/nested/renamed.txt', isDirectory: false });
    await engine.execute('files.delete', { sessionId: 'session-1', path: '/nested', isDirectory: true });
    expect(await fs.readdir(fixture.directory)).toEqual([]);
    await expect(engine.execute('files.delete', { sessionId: 'session-1', path: '/', isDirectory: true })).rejects.toThrow('根目录');
  });
  it('uploads/downloads exact bytes and refuses unconfirmed overwrite', async () => {
    const source = path.join(fixture.directory, 'source.bin'); const data = Buffer.alloc(400000, 123); await fs.writeFile(source, data);
    await fs.mkdir(path.join(fixture.directory, 'remote')); await connect(); await connected();
    const [upload] = await engine.execute('files.upload', { sessionId: 'session-1', remotePath: '/remote', localPaths: [source] }) as Transfer[];
    expect((await completed(upload.id)).transfer.status).toBe('completed'); expect(await fs.readFile(path.join(fixture.directory, 'remote/source.bin'))).toEqual(data);
    const [conflict] = await engine.execute('files.upload', { sessionId: 'session-1', remotePath: '/remote', localPaths: [source] }) as Transfer[];
    expect((await completed(conflict.id)).transfer.status).toBe('error');
    const destination = path.join(fixture.directory, 'download.bin');
    const download = await engine.execute('files.download', { sessionId: 'session-1', remotePath: '/remote/source.bin', localPath: destination }) as Transfer;
    expect((await completed(download.id)).transfer.status).toBe('completed'); expect(await fs.readFile(destination)).toEqual(data);
    expect((await fs.readdir(path.join(fixture.directory, 'remote'))).some(n => n.endsWith('.part'))).toBe(false);
  });
  it('establishes a jump-host connection with both hosts verified', async () => {
    await connect({ jump: { profile: { ...fixture.profile, id: 'jump' }, credentials: { password: 'fixture-password' } } }); await connected();
    expect(fixture.authenticated).toBe(2);
  });
  it('serves local and dynamic SOCKS forwarding and releases listeners', async () => {
    const echoSockets = new Set<net.Socket>(); const echo = net.createServer(socket => { echoSockets.add(socket); socket.on('error', () => {}); socket.on('data', data => socket.write(data)); socket.on('close', () => echoSockets.delete(socket)); });
    await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve));
    extraCleanup.push(async () => { for (const socket of echoSockets) socket.destroy(); await new Promise<void>(resolve => echo.close(() => resolve())); });
    const echoPort = (echo.address() as net.AddressInfo).port; await connect(); await connected();
    for (const type of ['local', 'dynamic', 'remote']) {
      const tunnel = await engine.execute('tunnel.open', { sessionId: 'session-1', type, bindHost: '127.0.0.1', bindPort: 0, targetHost: '127.0.0.1', targetPort: echoPort }) as Tunnel;
      const socket = type === 'dynamic' ? (await SocksClient.createConnection({ proxy: { host: '127.0.0.1', port: tunnel.bindPort, type: 5 }, command: 'connect', destination: { host: '127.0.0.1', port: echoPort } })).socket : net.createConnection({ host: '127.0.0.1', port: tunnel.bindPort });
      const reply = new Promise<string>((resolve, reject) => { socket.once('data', data => resolve(data.toString())); socket.once('error', reject); });
      socket.write('tunnel-hello'); expect(await reply).toBe('tunnel-hello'); socket.destroy();
      await engine.execute('tunnel.close', { id: tunnel.id });
    }
    expect(await engine.execute('tunnel.list', { sessionId: 'session-1' })).toEqual([]);
  });
  it('finishes keyboard-interactive authentication using user-supplied answers', async () => {
    const keyboard = await createSSHFixture({ keyboardAuth: true }); extraCleanup.push(() => keyboard.close());
    await connect({ profile: keyboard.profile, knownHosts: [{ host: '127.0.0.1', port: keyboard.port, fingerprint: fixtureFingerprint, addedAt: '' }] });
    const challenge = await until(() => events.find(e => e.type === 'auth-prompt') as Extract<AppEvent, { type: 'auth-prompt' }> | undefined);
    expect(challenge.prompts[0].echo).toBe(false);
    await engine.execute('session.auth', { challengeId: challenge.challengeId, answers: ['123456'] }); await connected(); expect(keyboard.authenticated).toBe(1);
  });
  it('authenticates using a private key read only by the backend', async () => {
    const keyFixture = await createSSHFixture({ keyAuth: true }); extraCleanup.push(() => keyFixture.close());
    const keyPath = path.join(keyFixture.directory, 'fixture-key'); await fs.writeFile(keyPath, keyFixture.privateKey, { mode: 0o600 });
    await connect({ profile: { ...keyFixture.profile, authType: 'key', privateKeyPath: keyPath }, credentials: {}, knownHosts: [{ host: '127.0.0.1', port: keyFixture.port, fingerprint: fixtureFingerprint, addedAt: '' }] });
    await connected(); expect(keyFixture.authenticated).toBe(1);
  });
  it('cancels a transfer without replacing an existing destination, then retries', async () => {
    const source = path.join(fixture.directory, 'large.bin'); await fs.writeFile(source, Buffer.alloc(800000, 82));
    const destination = path.join(fixture.directory, 'existing.bin'); await fs.writeFile(destination, 'keep original');
    await connect(); await connected();
    const transfer = await engine.execute('files.download', { sessionId: 'session-1', remotePath: '/large.bin', localPath: destination, overwrite: true }) as Transfer;
    await engine.execute('transfer.cancel', { id: transfer.id });
    expect((await completed(transfer.id)).transfer.status).toBe('cancelled'); expect(await fs.readFile(destination, 'utf8')).toBe('keep original');
    const retry = await engine.execute('transfer.retry', { id: transfer.id }) as Transfer;
    expect((await completed(retry.id)).transfer.status).toBe('completed'); expect((await fs.stat(destination)).size).toBe(800000);
    expect((await fs.readdir(fixture.directory)).some(n => n.endsWith('.part'))).toBe(false);
  });
  it('connects through an HTTP CONNECT proxy', async () => {
    const sockets = new Set<net.Socket>();
    const proxy = net.createServer(socket => {
      sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket));
      socket.once('data', data => {
        expect(data.toString()).toContain(`CONNECT 127.0.0.1:${fixture.port}`);
        const upstream = net.createConnection({ host: '127.0.0.1', port: fixture.port }); sockets.add(upstream); upstream.on('error', () => socket.destroy()); upstream.on('close', () => sockets.delete(upstream));
        upstream.once('connect', () => { socket.write('HTTP/1.1 200 Connection established\r\n\r\n'); socket.pipe(upstream).pipe(socket); });
        socket.once('close', () => upstream.destroy());
      });
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    extraCleanup.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => proxy.close(() => resolve())); });
    await connect({ profile: { ...fixture.profile, proxy: { type: 'http', host: '127.0.0.1', port: (proxy.address() as net.AddressInfo).port } } });
    await connected(); expect(fixture.authenticated).toBe(1);
  });
  it('connects through a SOCKS5 proxy with a separately verified SSH session', async () => {
    await connect(); await connected();
    const tunnel = await engine.execute('tunnel.open', { sessionId: 'session-1', type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0, targetHost: '', targetPort: 0 }) as Tunnel;
    await connect({ sessionId: 'session-2', profile: { ...fixture.profile, proxy: { type: 'socks5', host: '127.0.0.1', port: tunnel.bindPort } } });
    await until(() => events.find(e => e.type === 'session-state' && e.sessionId === 'session-2' && e.status === 'connected')); expect(fixture.authenticated).toBe(2);
  });
  it('bounds terminal output until renderer acknowledgements arrive', async () => {
    await connect(); await connected();
    const input = 'x'.repeat(60000);
    for (let i = 0; i < 10; i++) await engine.execute('session.input', { sessionId: 'session-1', data: input });
    await delay(250);
    const terminalEvents = () => events.filter(e => e.type === 'terminal-data');
    const byteCount = () => terminalEvents().reduce((sum, e) => sum + Buffer.from(e.data, 'base64').length, 0);
    expect(byteCount()).toBeLessThan(400000);
    await until(() => { void engine.execute('session.ack', { sessionId: 'session-1', bytes: 1024 * 1024 }); return byteCount() >= 600000 ? true : undefined; });
    expect(Buffer.concat(terminalEvents().map(e => Buffer.from(e.data, 'base64'))).toString()).toContain(input);
  });
});
