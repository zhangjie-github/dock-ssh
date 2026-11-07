import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOpenSSHConfig } from '../electron/openssh-import';

describe('OpenSSH configuration import', () => {
  it('applies concrete settings followed by general defaults using first obtained value', () => {
    const { profiles } = parseOpenSSHConfig('Host web\n HostName 192.0.2.10\n User deploy\n Port 2200\nHost *\n User general\n Port 22\n ServerAliveInterval 30\n');
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({ name: 'web', host: '192.0.2.10', username: 'deploy', port: 2200, keepaliveInterval: 30000 });
  });

  it('does not incorrectly override an earlier global default', () => {
    const { profiles } = parseOpenSSHConfig('User first\nHost *\n Port 2200\nHost host-a host-b\n User later\n Port 22');
    expect(profiles).toHaveLength(2);
    for (const profile of profiles) expect(profile).toMatchObject({ username: 'first', port: 2200 });
  });

  it('supports wildcard defaults and negated patterns without creating wildcard sessions', () => {
    const { profiles } = parseOpenSSHConfig('Host prod-* !prod-special\n Port 2201\nHost prod-one prod-special other\n User dev\nHost *\n Port 22');
    expect(profiles.map(profile => [profile.name, profile.port])).toEqual([['prod-one', 2201], ['prod-special', 22], ['other', 22]]);
  });

  it('handles quoted paths, comments, equals syntax and tilde without executing anything', () => {
    const { profiles } = parseOpenSSHConfig('# comment\nHOST = quoted\n HostName = example.test # tail\n User = dev\n IdentityFile "~/.ssh/key # one" # actual comment\n');
    expect(profiles[0]).toMatchObject({ host: 'example.test', authType: 'key', privateKeyPath: join(homedir(), '.ssh/key # one') });
  });

  it('preserves ordinary Windows paths', () => {
    const { profiles } = parseOpenSSHConfig('Host win\n User dev\n IdentityFile "C:\\Users\\dev\\keys\\id_ed25519"');
    expect(profiles[0]?.privateKeyPath).toBe('C:\\Users\\dev\\keys\\id_ed25519');
  });

  it('maps explicit SSH Agent authentication and time units', () => {
    const { profiles } = parseOpenSSHConfig('Host agent\n User dev\n IdentityAgent SSH_AUTH_SOCK\n ConnectTimeout 1m\n ServerAliveInterval 15s');
    expect(profiles[0]).toMatchObject({ authType: 'agent', readyTimeout: 60000, keepaliveInterval: 15000 });
  });

  it('creates a linked direct jump profile before the destination', () => {
    const { profiles } = parseOpenSSHConfig('Host target\n HostName 192.0.2.20\n User app\n ProxyJump bastion\nHost bastion\n HostName 192.0.2.1\n User jump\n');
    const target = profiles.find(profile => profile.name === 'target')!;
    const jump = profiles.find(profile => profile.name === 'bastion')!;
    expect(target.jumpProfileId).toBe(jump.id);
    expect(profiles.indexOf(jump)).toBeLessThan(profiles.indexOf(target));
  });

  it('handles direct user@IPv6:port jump addresses independently of target credentials', () => {
    const { profiles } = parseOpenSSHConfig('Host target\n User app\n ProxyJump jump@[2001:db8::5]:2222');
    expect(profiles).toHaveLength(2);
    const jumper = profiles.find(profile => !profile.jumpProfileId)!;
    expect(jumper).toMatchObject({ host: '2001:db8::5', username: 'jump', port: 2222, group: 'OpenSSH / 跳板机' });
    expect(profiles[1].jumpProfileId).toBe(jumper.id);
  });

  it('rejects chained and cyclic jumps rather than silently making direct connections', () => {
    const chained = parseOpenSSHConfig('Host target\n User dev\n ProxyJump first,second');
    expect(chained.profiles).toHaveLength(0);
    expect(chained.warnings.join(' ')).toContain('多跳');
    const cycle = parseOpenSSHConfig('Host a\n User dev\n ProxyJump b\nHost b\n User dev\n ProxyJump a');
    expect(cycle.profiles).toHaveLength(0);
  });

  it('rejects a destination whose jump host cannot be faithfully imported', () => {
    const { profiles, warnings } = parseOpenSSHConfig('Host target\n User dev\n ProxyJump jump\nHost jump\n ProxyCommand "run-local-command"');
    expect(profiles).toHaveLength(0);
    expect(warnings.join(' ')).toContain('跳过');
  });

  it('does not execute ProxyCommand or Include and leaves unrelated hosts available', () => {
    const result = parseOpenSSHConfig('Host blocked\n Include another-file\n ProxyCommand "touch should-not-exist"\nHost safe\n User dev\n HostName 192.0.2.3');
    expect(result.profiles.map(profile => profile.name)).toEqual(['safe']);
    expect(result.warnings.join(' ')).toContain('include');
  });

  it('rejects Match-dependent files, including exec matches', () => {
    const result = parseOpenSSHConfig('Host app\n User dev\nMatch exec "echo should-not-run"\n HostName elsewhere');
    expect(result.profiles).toHaveLength(0);
    expect(result.warnings.join(' ')).toContain('Match');
  });

  it('keeps the first of competing ProxyJump and ProxyCommand directives', () => {
    const result = parseOpenSSHConfig('Host app\n User dev\n ProxyCommand none\n ProxyJump jump');
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0].jumpProfileId).toBeUndefined();
  });

  it('does not silently choose one of multiple identity files', () => {
    const result = parseOpenSSHConfig('Host app\n User dev\n IdentityFile ~/.ssh/a\n IdentityFile ~/.ssh/b');
    expect(result.profiles).toHaveLength(0);
    expect(result.warnings.join(' ')).toContain('多个 IdentityFile');
  });

  it('reports malformed addresses, unresolved tokens and broken quotes', () => {
    for (const fragment of ['Port 70000', 'IdentityFile "%d/.ssh/id"', 'HostName "bad host"', 'IdentityFile "unterminated']) {
      const result = parseOpenSSHConfig(`Host bad\n User dev\n ${fragment}`);
      expect(result.profiles).toHaveLength(0);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  });

  it('does not expand wildcard-only host sections into invented hosts', () => {
    const result = parseOpenSSHConfig('Host *\n User dev');
    expect(result.profiles).toHaveLength(0);
    expect(result.warnings.join(' ')).toContain('具体 Host');
  });

  it('reports ignored security or multiplexing settings without importing trust', () => {
    const result = parseOpenSSHConfig('Host app\n User dev\n StrictHostKeyChecking no\n ControlMaster auto');
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]).not.toHaveProperty('knownHosts');
    expect(result.warnings.join(' ')).toContain('指纹将重新验证');
  });

  it('rejects binary and oversized input', () => {
    expect(() => parseOpenSSHConfig('Host x\0')).toThrow('空字符');
    expect(() => parseOpenSSHConfig('x'.repeat(2 * 1024 * 1024 + 1))).toThrow('2 MiB');
    expect(() => parseOpenSSHConfig(Array.from({ length: 1001 }, (_, index) => `Host h${index}`).join('\n'))).toThrow('1000');
  });

  it('handles adversarial wildcard patterns without regex backtracking', () => {
    const alias = 'a'.repeat(120);
    const { profiles } = parseOpenSSHConfig(`Host ${'*a'.repeat(100)}b\n Port 23\nHost ${alias}\n User dev`);
    expect(profiles).toHaveLength(1);
    expect(profiles[0].port).toBe(22);
  });
});
