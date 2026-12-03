import { describe, expect, it } from 'vitest';
import { validateCommand, profileDraftSchema, settingsSchema } from '../shared/validation';
import type { CommandName } from '../shared/types';

const minimumProfile = { name: '应用服务器', host: 'example.test', username: 'dev' };

describe('IPC validation', () => {
  it('only permits one identified non-system process and a deduplicated termination request', () => {
    const args = { sessionId: 'session-1', pid: 202, identity: '100202', requestId: 'terminate-1' };
    expect(validateCommand('process.terminate', { ...args, signal: 'KILL', command: 'ignored' })).toEqual(args);
    for (const pid of [-1, 0, 1, 2.5, 0x80000000, '202']) expect(() => validateCommand('process.terminate', { ...args, pid })).toThrow();
    for (const identity of ['', '1;kill 1', '1\n', '1'.repeat(21), null]) expect(() => validateCommand('process.terminate', { ...args, identity })).toThrow();
    expect(() => validateCommand('process.terminate', { ...args, requestId: '' })).toThrow();
  });
  it('limits remote property reads to a session and literal path', () => {
    const request = { sessionId: 'session-1', path: "/tmp/name ' $(test)" };
    expect(validateCommand('files.properties', { ...request, followLinks: true, command: 'ignored' })).toEqual(request);
    expect(() => validateCommand('files.properties', { ...request, path: '/bad\0path' })).toThrow();
  });
  it('validates read-only file-size requests and scopes cancellation to a session and request', () => {
    const request = { sessionId: 'session-1', requestId: 'size-1', path: "/tmp/目录 ' $(test)" };
    expect(validateCommand('files.size', { ...request, command: 'untrusted', followSymlinks: true })).toEqual(request);
    expect(validateCommand('files.size.cancel', { ...request, force: true })).toEqual({ sessionId: request.sessionId, requestId: request.requestId });
    expect(() => validateCommand('files.size', { ...request, path: '/bad\0path' })).toThrow();
    expect(() => validateCommand('files.size.cancel', { ...request, requestId: '' })).toThrow();
  });
  it('requires an explicit boolean decision and a valid close request identifier', () => {
    expect(validateCommand('app.confirmClose', { requestId: 'close-1', confirm: false, force: true })).toEqual({ requestId: 'close-1', mode: 'app', confirm: false });
    expect(validateCommand('app.confirmClose', { requestId: 'close-1', mode: 'window', confirm: true })).toEqual({ requestId: 'close-1', mode: 'window', confirm: true });
    expect(() => validateCommand('app.confirmClose', { requestId: 'close-1', mode: 'force', confirm: true })).toThrow();
    expect(() => validateCommand('app.confirmClose', { requestId: '', confirm: true })).toThrow();
    expect(() => validateCommand('app.confirmClose', { requestId: 'close-1', confirm: 'true' })).toThrow();
  });
  it('only accepts a session identifier for read-only server monitoring', () => {
    expect(validateCommand('metrics.sample', { sessionId: 'session-1', command: 'untrusted', interval: 0 })).toEqual({ sessionId: 'session-1' });
    expect(() => validateCommand('metrics.sample', { sessionId: '' })).toThrow();
  });
  it('normalizes safe profile defaults and removes untrusted persistence fields', () => {
    const profile = profileDraftSchema.parse({ ...minimumProfile, host: ' [2001:db8::1] ', createdAt: 'forged', hasPassword: true, arbitrary: 'ignored' });
    expect(profile).toMatchObject({ host: '2001:db8::1', port: 22, authType: 'password', keepaliveInterval: 15000, readyTimeout: 20000 });
    expect(profile).not.toHaveProperty('createdAt');
    expect(profile).not.toHaveProperty('hasPassword');
    expect(profile).not.toHaveProperty('arbitrary');
  });

  it.each(['hello world', 'host\r\nInjected: value', 'ssh://host', 'user@host', 'host/path', '-oProxyCommand=test'])('rejects malformed hosts: %s', host => {
    expect(() => profileDraftSchema.parse({ ...minimumProfile, host })).toThrow();
  });

  it.each(['example.test', '192.0.2.1', '2001:db8::1', '[::1]', 'fe80::1%eth0'])('accepts hostnames and IPv6: %s', host => {
    expect(() => profileDraftSchema.parse({ ...minimumProfile, host })).not.toThrow();
  });

  it('does not coerce network ports or allow out-of-range ports', () => {
    for (const port of [0, 65536, 22.2, '22', NaN]) {
      expect(() => profileDraftSchema.parse({ ...minimumProfile, port })).toThrow();
    }
  });

  it('enforces terminal payload limits in UTF-8 bytes and permits control input', () => {
    expect(validateCommand('session.input', { sessionId: 'session-1', data: '\u0003\u001b[A' }).data).toBe('\u0003\u001b[A');
    expect(() => validateCommand('session.input', { sessionId: 'session-1', data: '中'.repeat(21845) })).not.toThrow();
    expect(() => validateCommand('session.input', { sessionId: 'session-1', data: '中'.repeat(21846) })).toThrow(/64 KiB/);
  });

  it('bounds acknowledgements, dimensions and memory-related settings', () => {
    for (const bytes of [0, -1, 4 * 1024 * 1024 + 1, 1.2]) expect(() => validateCommand('session.ack', { sessionId: 's', bytes })).toThrow();
    expect(() => validateCommand('session.resize', { sessionId: 's', cols: 1001, rows: 24 })).toThrow();
    expect(() => settingsSchema.parse({ scrollback: 100001 })).toThrow();
    expect(() => settingsSchema.parse({ fontSize: 9 })).toThrow();
  });

  it('prevents renderer-supplied filesystem paths from bypassing native dialogs', () => {
    const upload = validateCommand('files.upload', { sessionId: 's', remotePath: '/tmp', localPaths: ['C:\\private\\secret.key'], overwrite: true });
    expect(upload).toEqual({ sessionId: 's', remotePath: '/tmp' });
    const log = validateCommand('session.logging', { sessionId: 's', enabled: true, path: 'C:\\arbitrary.txt' });
    expect(log).not.toHaveProperty('path');
  });

  it('rejects nul paths but permits quoted and Unicode remote names as data', () => {
    expect(() => validateCommand('files.mkdir', { sessionId: 's', path: '/tmp/a\0b' })).toThrow();
    const path = '/tmp/目录; $(not-a-command)';
    expect(validateCommand('files.mkdir', { sessionId: 's', path }).path).toBe(path);
    expect(() => profileDraftSchema.parse({ ...minimumProfile, privateKeyPath: 'C:\\bad\0key' })).toThrow();
  });

  it('does not accept path traversal as a suggested download basename', () => {
    for (const name of ['../secret', '..\\secret', '..', '.', 'bad\0name']) expect(() => validateCommand('files.download', { sessionId: 's', remotePath: '/a', name })).toThrow();
  });

  it('requires a forwarding target except for dynamic SOCKS tunnels', () => {
    const base = { sessionId: 's', bindHost: '127.0.0.1', bindPort: 1080 };
    expect(validateCommand('tunnel.open', { ...base, type: 'dynamic' })).toMatchObject({ targetHost: '', targetPort: 0 });
    expect(() => validateCommand('tunnel.open', { ...base, type: 'local' })).toThrow();
    expect(validateCommand('tunnel.open', { ...base, type: 'remote', targetHost: '[::1]', targetPort: 3000 }).targetHost).toBe('::1');
  });

  it('does not silently ignore a target proxy when a jump host is selected', () => {
    expect(() => profileDraftSchema.parse({ ...minimumProfile, jumpProfileId: 'bastion', proxy: { type: 'http', host: 'proxy.test', port: 8080 } })).toThrow('不能同时配置');
    expect(() => profileDraftSchema.parse({ ...minimumProfile, proxy: { type: 'socks5', host: 'proxy.test', port: 1080 } })).not.toThrow();
  });

  it('limits credential challenges and does not include secrets in errors', () => {
    const sensitive = 'private-value-that-must-not-appear';
    try { validateCommand('session.auth', { challengeId: '../bad', answers: [sensitive] }); } catch (error) {
      expect(String(error)).not.toContain(sensitive);
    }
    expect(() => validateCommand('session.auth', { challengeId: 'challenge', answers: Array(33).fill('x') })).toThrow();
  });

  it('rejects unknown and prototype-property commands', () => {
    for (const command of ['not-real', 'constructor', '__proto__']) expect(() => validateCommand(command as CommandName, {})).toThrow('不支持的操作');
    expect(() => validateCommand('bootstrap', { ignored: true })).toThrow();
  });

  it('requires undefined args for clipboard.readText', () => {
    expect(validateCommand('clipboard.readText', undefined)).toBeUndefined();
    expect(() => validateCommand('clipboard.readText', { extra: true })).toThrow();
  });

  it('preserves credential opt-in flags while dropping invalid helper metadata', () => {
    expect(profileDraftSchema.parse({ ...minimumProfile, password: 'secret', rememberPassword: false, clearCredentials: true, privateKeyPath: '', agentPath: '', jumpProfileId: '', lastConnected: 'forged' })).toMatchObject({ password: 'secret', rememberPassword: false, clearCredentials: true, privateKeyPath: undefined, agentPath: undefined, jumpProfileId: undefined });
  });
});
