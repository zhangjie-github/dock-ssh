import { randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import type { ProfileDraft } from '../shared/types';
import { hostSchema, profileDraftSchema } from '../shared/validation';

interface Directive { key: string; values: string[]; line: number }
interface Section { patterns: string[]; directives: Directive[] }
interface Candidate { profile: ProfileDraft; jump?: string }
interface JumpAddress { host: string; user?: string; port?: number }

const supported = new Set(['hostname', 'user', 'port', 'identityfile', 'identityagent', 'proxyjump', 'proxycommand', 'serveraliveinterval', 'connecttimeout']);
// These settings have no faithful portable representation. Explicit notices are returned;
// the app retains its own stricter trust checks and does not execute config commands.
const ignored = new Set(['addkeystoagent', 'compression', 'controlmaster', 'controlpath', 'controlpersist', 'loglevel', 'visualhostkey', 'tcpkeepalive', 'hashknownhosts', 'checkhostip', 'stricthostkeychecking', 'userknownhostsfile', 'globalknownhostsfile', 'identitiesonly', 'serveralivecountmax', 'requesttty', 'batchmode']);

/** Split values without invoking a shell; preserve Windows path separators. */
function tokenize(value: string): string[] {
  const tokens: string[] = [];
  let current = '', quoted = false, started = false;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"') { quoted = !quoted; started = true; continue; }
    if (char === '\\' && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === '\\')) { current += value[++i]; started = true; continue; }
    if (!quoted && char === '#') break;
    if (!quoted && /\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false; }
    } else { current += char; started = true; }
  }
  if (quoted) throw new Error('引号未闭合');
  if (started) tokens.push(current);
  return tokens;
}

function patternMatch(pattern: string, alias: string) {
  // Match shell-style globs without constructing a potentially exponential RegExp.
  const text = alias.toLowerCase(), glob = pattern.toLowerCase();
  let i = 0, j = 0, lastStar = -1, retryAt = 0;
  while (i < text.length) {
    if (glob[j] === '?' || glob[j] === text[i]) { i++; j++; }
    else if (glob[j] === '*') { lastStar = j++; retryAt = i; }
    else if (lastStar >= 0) { j = lastStar + 1; i = ++retryAt; }
    else return false;
  }
  while (glob[j] === '*') j++;
  return j === glob.length;
}

function sectionMatches(patterns: string[], alias: string) {
  if (patterns.some(pattern => pattern.startsWith('!') && patternMatch(pattern.slice(1), alias))) return false;
  return patterns.some(pattern => !pattern.startsWith('!') && patternMatch(pattern, alias));
}

function parsePort(value: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('端口必须为 1–65535');
  return Number(value);
}

function seconds(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  if (!/^(?:\d+[smhdw])+$/i.test(value)) throw new Error('时间格式不受支持');
  const multiplier: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  return Array.from(value.matchAll(/(\d+)([smhdw])/gi)).reduce((sum, match) => sum + Number(match[1]) * multiplier[match[2].toLowerCase()], 0);
}

function expandPath(value: string) {
  if (/[\u0000\r\n]/.test(value) || /%|\$|^~[^/\\]/.test(value)) throw new Error('路径包含尚不支持的用户、令牌或环境变量展开');
  if (value === '~') return homedir();
  return /^~[/\\]/.test(value) ? join(homedir(), value.slice(2)) : value;
}

function parseJump(value: string): JumpAddress {
  if (value.includes(',')) throw new Error('暂不支持多跳 ProxyJump');
  if (value.startsWith('ssh://')) {
    const url = new URL(value);
    if (url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) throw new Error('ProxyJump URI 不受支持');
    return { host: hostSchema.parse(url.hostname), user: url.username ? decodeURIComponent(url.username) : undefined, port: url.port ? parsePort(url.port) : undefined };
  }
  const at = value.lastIndexOf('@');
  const user = at >= 0 ? value.slice(0, at) : undefined;
  const address = at >= 0 ? value.slice(at + 1) : value;
  if (user !== undefined && (!user || user.includes('@'))) throw new Error('ProxyJump 用户名不正确');
  if (address.startsWith('[')) {
    const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(address);
    if (!match || isIP(match[1]) !== 6) throw new Error('ProxyJump IPv6 地址不正确');
    return { host: match[1], user, port: match[2] ? parsePort(match[2]) : undefined };
  }
  if (isIP(address) === 6) return { host: address, user };
  const parts = address.split(':');
  if (parts.length > 2) throw new Error('ProxyJump 地址不正确');
  return { host: hostSchema.parse(parts[0]), user, port: parts[1] !== undefined ? parsePort(parts[1]) : undefined };
}

/**
 * Imports declarative OpenSSH settings only. Concrete aliases become profiles;
 * matched global/Host defaults follow OpenSSH's first-obtained-value rule.
 * Returned UUIDs already link single-hop jump profiles; direct hosts come first.
 */
export function parseOpenSSHConfig(text: string): { profiles: ProfileDraft[]; warnings: string[] } {
  const warnings = new Set<string>();
  const warn = (message: string) => warnings.add(message);
  if (text.length > 2 * 1024 * 1024) throw new Error('OpenSSH 配置超过 2 MiB 限制');
  if (text.includes('\0')) throw new Error('OpenSSH 配置包含空字符');
  const sections: Section[] = [{ patterns: ['*'], directives: [] }];
  let current = sections[0], hasMatch = false;
  const aliases = new Map<string, string>();
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((line, index) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return;
    const entry = /^\s*([^\s=]+)(?:\s*=\s*|\s+)(.*?)\s*$/.exec(line);
    if (!entry) { current.directives.push({ key: '__invalid__', values: [], line: index + 1 }); warn(`第 ${index + 1} 行格式无效，相关连接不会导入。`); return; }
    const key = entry[1].toLowerCase();
    let values: string[];
    try { values = tokenize(entry[2]); } catch { current.directives.push({ key: '__invalid__', values: [], line: index + 1 }); warn(`第 ${index + 1} 行引号未闭合，相关连接不会导入。`); return; }
    if (key === 'host') {
      if (sections.length >= 2000 || values.length > 1000 || values.some(value => value.length > 253)) throw new Error('OpenSSH Host 段或模式超过支持范围');
      current = { patterns: values, directives: [] };
      sections.push(current);
      for (const alias of values) if (!/[*!?]/.test(alias)) aliases.set(alias.toLowerCase(), alias);
      if (aliases.size > 1000) throw new Error('单次最多导入 1000 个连接');
      if (!values.length) current.directives.push({ key: '__invalid__', values: [], line: index + 1 });
    } else if (key === 'match') {
      hasMatch = true;
      warn(`第 ${index + 1} 行包含 Match 条件；为避免连接到错误目标，本文件未导入。请先导出具体主机配置。`);
    } else current.directives.push({ key, values, line: index + 1 });
  });
  if (hasMatch) return { profiles: [], warnings: [...warnings] };
  if (!aliases.size) warn('未找到可导入的具体 Host 别名；通配符段仅用于默认设置。');

  const candidates = new Map<string, Candidate | null>();
  const build = (alias: string): Candidate | null => {
    const cacheKey = alias.toLowerCase();
    if (candidates.has(cacheKey)) return candidates.get(cacheKey)!;
    const values = new Map<string, string>();
    const identities: string[] = [];
    let invalid = false;
    for (const section of sections) {
      if (!sectionMatches(section.patterns, alias)) continue;
      for (const directive of section.directives) {
        const { key, values: args, line } = directive;
        if (ignored.has(key)) { warn(`${alias}：未迁移 ${key}（第 ${line} 行），请在 DockSSH 中检查对应设置；主机指纹将重新验证。`); continue; }
        if (!supported.has(key)) { warn(`${alias}：不支持 ${key}（第 ${line} 行），已跳过该连接。`); invalid = true; continue; }
        if (args.length !== 1) { warn(`${alias}：${key} 需要一个完整参数（第 ${line} 行），已跳过该连接。`); invalid = true; continue; }
        if (key === 'identityfile') { if (!identities.includes(args[0])) identities.push(args[0]); continue; }
        const storageKey = key === 'proxyjump' || key === 'proxycommand' ? 'proxy' : key;
        if (!values.has(storageKey)) {
          values.set(storageKey, args[0]);
          if (storageKey === 'proxy') values.set('proxytype', key);
        }
      }
    }
    if (invalid) { candidates.set(cacheKey, null); return null; }
    try {
      if (identities.length > 1) throw new Error('多个 IdentityFile 的顺序认证暂不支持');
      const rawHost = values.get('hostname') ?? alias;
      const host = rawHost.replace(/%h/g, alias);
      if (host.includes('%') || host.includes('$')) throw new Error('HostName 包含尚不支持的展开令牌');
      const identity = identities[0] && identities[0].toLowerCase() !== 'none' ? expandPath(identities[0]) : undefined;
      const rawAgent = values.get('identityagent');
      const agentDisabled = rawAgent?.toLowerCase() === 'none';
      const useAgent = !!rawAgent && !agentDisabled;
      const agentPath = useAgent && rawAgent !== 'SSH_AUTH_SOCK' ? expandPath(rawAgent) : undefined;
      const authType = identity ? 'key' : useAgent ? 'agent' : 'password';
      if (!identity && !useAgent) warn(`${alias}：认证方式设为密码；如使用默认私钥或 SSH Agent，请在连接设置中调整。`);
      const proxy = values.get('proxy');
      if (values.get('proxytype') === 'proxycommand' && proxy?.toLowerCase() !== 'none') throw new Error('ProxyCommand 不会被执行，相关连接必须手动配置');
      const jump = values.get('proxytype') === 'proxyjump' && proxy?.toLowerCase() !== 'none' ? proxy : undefined;
      const profile = profileDraftSchema.parse({
        id: randomUUID(), name: alias, host, port: values.has('port') ? parsePort(values.get('port')!) : 22,
        username: values.get('user') ?? userInfo().username, group: 'OpenSSH', tags: [], favorite: false,
        authType, privateKeyPath: identity, agentPath,
        keepaliveInterval: values.has('serveraliveinterval') ? seconds(values.get('serveraliveinterval')!) * 1000 : 15000,
        readyTimeout: values.has('connecttimeout') ? seconds(values.get('connecttimeout')!) * 1000 : 20000,
        environment: 'development',
      });
      const result = { profile, jump };
      candidates.set(cacheKey, result);
      return result;
    } catch (error) {
      const reason = error instanceof Error && error.name !== 'ZodError' ? error.message : '连接字段不符合支持范围';
      warn(`${alias}：${reason}，已跳过该连接。`);
      candidates.set(cacheKey, null);
      return null;
    }
  };

  for (const alias of aliases.values()) build(alias);
  const profiles = new Map<string, ProfileDraft>();
  const syntheticJumps = new Map<string, ProfileDraft>();
  for (const alias of aliases.values()) {
    const candidate = build(alias);
    if (!candidate) continue;
    try {
      if (candidate.jump) {
        const jump = parseJump(candidate.jump);
        if (jump.host.toLowerCase() === alias.toLowerCase()) throw new Error('ProxyJump 不能指向自身');
        const base = build(aliases.get(jump.host.toLowerCase()) ?? jump.host);
        if (!base) throw new Error('ProxyJump 引用的连接无法安全导入');
        if (base.jump) throw new Error('暂不支持多跳或循环 ProxyJump');
        let jumper = base.profile;
        if (jump.user !== undefined || jump.port !== undefined || !aliases.has(jump.host.toLowerCase())) {
          const key = `${jump.user ?? jumper.username}@${jumper.host}:${jump.port ?? jumper.port}`;
          if (!syntheticJumps.has(key)) {
            syntheticJumps.set(key, profileDraftSchema.parse({ ...jumper, id: randomUUID(), name: `跳板 ${jump.host}`.slice(0, 128), group: 'OpenSSH / 跳板机', username: jump.user ?? jumper.username, port: jump.port ?? jumper.port }));
          }
          jumper = syntheticJumps.get(key)!;
        }
        profiles.set(jumper.id!, jumper);
        candidate.profile.jumpProfileId = jumper.id;
      }
      profiles.set(candidate.profile.id!, candidate.profile);
    } catch (error) { warn(`${alias}：${error instanceof Error ? error.message : '跳板配置无效'}，已跳过该连接。`); }
  }
  return { profiles: [...profiles.values()].sort((a, b) => Number(!!a.jumpProfileId) - Number(!!b.jumpProfileId)), warnings: [...warnings] };
}
