import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper, type Stats } from 'ssh2';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import { type Duplex, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SocksClient } from 'socks';
import type { AppEvent, Credentials, Profile, RemoteFile, RemoteFileProperties, ServerMetrics, Transfer, Tunnel, TunnelSpec, WorkerConnect } from '../shared/types';
import { METRICS_COMMAND, METRICS_TIMEOUT_MS, METRICS_MAX_BYTES, METRICS_CACHE_MS, parseMetricsSample, type MetricsBaseline } from './server-metrics';
import { RemoteSizeScanner } from './remote-size';
import { RemoteProcessController } from './process-control';
import { resolveAgentPath } from './agent';

const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const MAX_SESSIONS = 50;
const MAX_TRANSFER_HISTORY = 500;

interface Session {
  id: string; profile: Profile; client: Client; jump?: Client; channel?: ClientChannel;
  closed: boolean; ready: boolean; cols: number; rows: number; unacked: number;
  output: Buffer[]; outputBytes: number; flushTimer?: NodeJS.Timeout;
  sftp?: SFTPWrapper; sftpPromise?: Promise<SFTPWrapper>; log?: WriteStream; logBlocked: boolean;
  sockets: Set<Duplex>;
  sizeScanner?: RemoteSizeScanner;
  processController?: RemoteProcessController;
  metrics?: { baseline?: MetricsBaseline; last?: ServerMetrics; lastError?: Error; blockedError?: Error; lastAt?: number; opening?: boolean; pending?: Promise<ServerMetrics>; cancel?: () => void };
}
interface Challenge {
  sessionId: string; kind: 'host' | 'auth'; timer: NodeJS.Timeout;
  resolve: (value: boolean | string[], remember?: boolean) => void;
}
interface TransferJob { transfer: Transfer; overwrite: boolean; controller?: AbortController; tempPath?: string }
interface TunnelRecord { tunnel: Tunnel; server?: net.Server; sockets: Set<Duplex> }

function errorMessage(error: unknown): string {
  const e = error as Error & { code?: string | number; level?: string };
  if (e?.level === 'client-authentication') return '认证失败，请检查用户名、密码、私钥或 SSH Agent。';
  const friendly: Record<string, string> = {
    ECONNREFUSED: '连接被拒绝，请检查 SSH 服务是否启动及端口设置。',
    ENOTFOUND: '无法解析主机地址，请检查主机名或 DNS。',
    ETIMEDOUT: '连接超时，请检查网络、防火墙或跳板机。',
    ECONNRESET: '远程连接已重置。', EACCES: '权限不足。', ENOENT: '文件或目录不存在。',
    '2': '远程文件或目录不存在。', '3': '远程文件权限不足。',
  };
  return friendly[String(e?.code)] || e?.message || '操作失败。';
}
function requiredString(value: unknown, label: string, max = 32768): string {
  if (typeof value !== 'string' || !value.length || value.length > max || value.includes('\0')) throw new Error(`${label}无效。`);
  return value;
}
function fingerprint(key: Buffer | string): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}
function isMissing(error: unknown): boolean { return Number((error as { code?: unknown })?.code) === 2; }
function safeUnsigned(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}

/** Owns network and file handles in the utility process. No renderer or Electron UI dependency. */
export class SSHEngine {
  private sessions = new Map<string, Session>();
  private challenges = new Map<string, Challenge>();
  private transfers = new Map<string, TransferJob>();
  private transferQueue: string[] = [];
  private activeTransfers = 0;
  private tunnels = new Map<string, TunnelRecord>();
  private disposed = false;
  constructor(private emit: (event: AppEvent) => void) {}

  async execute(method: string, args: any): Promise<any> {
    if (this.disposed && method !== 'dispose') throw new Error('连接服务已关闭。');
    switch (method) {
      case 'connect': return this.connect(args as WorkerConnect);
      case 'session.disconnect': this.disconnect(args.sessionId); return;
      case 'session.input': {
        const s = this.connected(args.sessionId);
        if (typeof args.data !== 'string' || args.data.length > 1024 * 1024) throw new Error('单次输入过长。');
        if (!s.channel?.writable) throw new Error('终端尚未就绪。');
        if (s.channel.writableLength > 1024 * 1024) throw new Error('发送缓冲区已满，请稍后再试。');
        s.channel.write(args.data); return;
      }
      case 'session.resize': {
        const s = this.sessions.get(args.sessionId); if (!s || s.closed) return;
        s.cols = Math.max(2, Math.min(1000, Math.trunc(args.cols) || 80));
        s.rows = Math.max(1, Math.min(500, Math.trunc(args.rows) || 24));
        s.channel?.setWindow(s.rows, s.cols, 0, 0); return;
      }
      case 'session.ack': {
        const s = this.sessions.get(args.sessionId); if (!s || s.closed) return;
        const bytes = Math.max(0, Math.min(HIGH_WATER * 4, Number(args.bytes) || 0));
        s.unacked = Math.max(0, s.unacked - bytes); this.resumeOutput(s); return;
      }
      case 'session.trust': return this.answerChallenge(args.challengeId, 'host', !!args.accept, !!args.remember);
      case 'session.auth': return this.answerChallenge(args.challengeId, 'auth', args.answers);
      case 'session.logging': return this.logging(args);
      case 'metrics.sample': return this.sampleMetrics(args.sessionId);
      case 'process.terminate': {
        const s = this.connected(args.sessionId);
        const result = await (s.processController ??= new RemoteProcessController(s.client)).terminate(args);
        // Do not serve a pre-signal snapshot to the explicit UI refresh.
        if (s.metrics?.pending) await s.metrics.pending.catch(() => undefined);
        if (s.metrics) { s.metrics.last = undefined; s.metrics.lastAt = undefined; s.metrics.lastError = undefined; }
        return result;
      }
      case 'files.list': return this.listFiles(args.sessionId, args.path);
      case 'files.properties': return this.fileProperties(args.sessionId, args.path);
      case 'files.size': {
        const s = this.connected(args.sessionId);
        const requestId = requiredString(args.requestId, '统计编号', 200);
        const remotePath = requiredString(args.path, '路径');
        return (s.sizeScanner ??= new RemoteSizeScanner(s.client)).measure(s.id, requestId, remotePath);
      }
      case 'files.size.cancel': this.sessions.get(args.sessionId)?.sizeScanner?.cancel(args.requestId); return;
      case 'files.mkdir': { const sftp = await this.sftp(args.sessionId); return this.sftpVoid(cb => sftp.mkdir(requiredString(args.path, '路径'), cb)); }
      case 'files.rename': { const sftp = await this.sftp(args.sessionId); return this.sftpVoid(cb => sftp.rename(requiredString(args.oldPath, '原路径'), requiredString(args.newPath, '新路径'), cb)); }
      case 'files.delete': {
        const remotePath = requiredString(args.path, '路径');
        if (['/', '.', '..', '~'].includes(remotePath)) throw new Error('不能删除根目录或当前目录。');
        const sftp = await this.sftp(args.sessionId);
        return this.sftpVoid(cb => args.isDirectory ? sftp.rmdir(remotePath, cb) : sftp.unlink(remotePath, cb));
      }
      case 'files.chmod': {
        if (!Number.isInteger(args.mode) || args.mode < 0 || args.mode > 0o7777) throw new Error('权限必须是有效的八进制权限值。');
        const sftp = await this.sftp(args.sessionId); return this.sftpVoid(cb => sftp.chmod(requiredString(args.path, '路径'), args.mode, cb));
      }
      case 'files.upload': return this.upload(args);
      case 'files.download': return this.download(args);
      case 'transfer.cancel': return this.cancelTransfer(args.id);
      case 'transfer.retry': return this.retryTransfer(args.id);
      case 'tunnel.open': return this.openTunnel(args);
      case 'tunnel.close': return this.closeTunnel(args.id);
      case 'tunnel.list': return [...this.tunnels.values()].filter(r => r.tunnel.sessionId === args.sessionId).map(r => ({ ...r.tunnel }));
      case 'dispose': return this.dispose();
      default: throw new Error('不支持的连接服务操作。');
    }
  }

  private connect(input: WorkerConnect): { sessionId: string } {
    if (this.sessions.size >= MAX_SESSIONS) throw new Error(`最多同时打开 ${MAX_SESSIONS} 个会话。`);
    requiredString(input.sessionId, '会话编号', 200);
    if (this.sessions.has(input.sessionId)) throw new Error('会话编号已存在。');
    if (input.jump && input.profile.proxy) throw new Error('目标连接不能同时使用跳板机和代理；可以在跳板机连接中配置代理。');
    const s: Session = { id: input.sessionId, profile: input.profile, client: new Client(), closed: false, ready: false, cols: 100, rows: 30, unacked: 0, output: [], outputBytes: 0, logBlocked: false, sockets: new Set() };
    this.sessions.set(s.id, s);
    setImmediate(() => {
      if (s.closed) return;
      this.emit({ type: 'session-state', sessionId: s.id, status: 'connecting' });
      this.startSession(s, input).catch(error => this.fail(s, error));
    });
    return { sessionId: s.id };
  }

  /** A bounded exec channel is separate from the user's interactive PTY. */
  private sampleMetrics(sessionId: string): Promise<ServerMetrics> {
    const s = this.connected(sessionId);
    const state = s.metrics ??= {};
    if (state.pending) return state.pending;
    if (state.blockedError) return Promise.reject(state.blockedError);
    // ssh2 exposes the channel only after the exec request is acknowledged. If
    // that reply never arrives, don't accumulate more unacknowledged channels.
    if (state.opening) return Promise.reject(state.lastError ?? new Error('服务器尚未响应状态采集请求，请稍后重试。'));
    if (state.lastAt !== undefined && performance.now() - state.lastAt < METRICS_CACHE_MS) {
      if (state.lastError) return Promise.reject(state.lastError);
      if (state.last) return Promise.resolve(state.last);
    }
    state.opening = true;
    const request = new Promise<ServerMetrics>((resolve, reject) => {
      let channel: ClientChannel | undefined;
      let done = false, bytes = 0;
      const chunks: Buffer[] = [];
      const terminate = () => {
        if (!channel) return;
        try { channel.signal('TERM'); } catch { /* server may not support signals */ }
        channel.destroy();
      };
      const finish = (error?: Error) => {
        if (done) return;
        done = true; clearTimeout(timer); state.cancel = undefined;
        if (error) { state.lastError = error; state.lastAt = performance.now(); terminate(); reject(error); return; }
        try {
          if (s.closed) throw new Error('连接已断开，停止服务器状态采集。');
          const parsed = parseMetricsSample(Buffer.concat(chunks).toString('utf8'), s.id, state.baseline);
          state.baseline = parsed.baseline; state.last = parsed.metrics; state.lastError = undefined; state.lastAt = performance.now();
          resolve(parsed.metrics);
        } catch (error) { state.lastError = error instanceof Error ? error : new Error('无法解析服务器状态。'); state.lastAt = performance.now(); reject(state.lastError); }
      };
      const timer = setTimeout(() => finish(new Error('服务器状态采集超时，终端连接仍可继续使用。')), METRICS_TIMEOUT_MS);
      timer.unref();
      state.cancel = () => finish(new Error('连接已断开，停止服务器状态采集。'));
      try {
        s.client.exec(METRICS_COMMAND, { pty: false }, (error, stream) => {
          state.opening = false;
          if (error) {
            const failure = new Error(`服务器无法启动状态采集，请检查权限并重新连接后重试：${errorMessage(error)}`);
            // ssh2 may keep a rejected exec channel open without exposing it.
            // Bound that case to one request until this SSH session is closed.
            if (!stream) state.blockedError = failure;
            finish(failure); return;
          }
          channel = stream;
          channel.on('error', (error: Error) => finish(new Error(`服务器状态采集失败：${errorMessage(error)}`)));
          if (done || s.closed) { terminate(); return; }
          const receive = (data: Buffer, stdout: boolean) => {
            if (done) return;
            const chunk = Buffer.from(data); bytes += chunk.length;
            if (bytes > METRICS_MAX_BYTES) { finish(new Error('服务器状态输出超过 1 MiB，已停止本次采集。')); return; }
            if (stdout) chunks.push(chunk);
          };
          stream.on('data', (data: Buffer) => receive(data, true));
          stream.stderr.on('data', (data: Buffer) => receive(data, false));
          stream.on('close', (code: number | null | undefined) => finish(typeof code === 'number' && code !== 0 ? new Error(`服务器状态命令未成功执行（退出码 ${code}）。`) : undefined));
        });
      } catch (error) { state.opening = false; finish(new Error(`无法开始服务器状态采集：${errorMessage(error)}`)); }
    });
    state.pending = request;
    void request.then(() => { if (state.pending === request) state.pending = undefined; }, () => { if (state.pending === request) state.pending = undefined; });
    return request;
  }

  private async startSession(s: Session, input: WorkerConnect): Promise<void> {
    let sock: Duplex | undefined;
    if (input.jump) {
      if (input.jump.profile.id === input.profile.id) throw new Error('跳板机不能是当前连接自身。');
      s.jump = new Client();
      const jumpSocket = await this.proxySocket(input.jump.profile, s);
      await this.openClient(s, s.jump, input.jump.profile, input.jump.credentials, input, jumpSocket);
      sock = await new Promise<ClientChannel>((resolve, reject) => s.jump!.forwardOut('127.0.0.1', 0, input.profile.host, input.profile.port, (error, channel) => error ? reject(error) : resolve(channel)));
      this.trackSocket(s.sockets, sock);
    } else sock = await this.proxySocket(input.profile, s);
    if (s.closed) { sock?.destroy(); return; }
    await this.openClient(s, s.client, input.profile, input.credentials, input, sock);
    if (s.closed) return;
    s.channel = await new Promise<ClientChannel>((resolve, reject) => s.client.shell({ term: 'xterm-256color', cols: s.cols, rows: s.rows }, (error, stream) => error ? reject(error) : resolve(stream)));
    if (s.closed) { s.channel.destroy(); return; }
    s.ready = true;
    s.channel.on('data', (data: Buffer) => this.receiveOutput(s, data));
    s.channel.stderr.on('data', (data: Buffer) => this.receiveOutput(s, data));
    s.channel.on('error', (error: Error) => this.fail(s, error));
    s.channel.on('close', () => { if (!s.closed) this.disconnect(s.id, '远程终端已退出。'); });
    s.client.on('tcp connection', (info, accept, reject) => this.remoteConnection(s, info, accept, reject));
    this.emit({ type: 'session-state', sessionId: s.id, status: 'connected' });
  }

  private async openClient(s: Session, client: Client, profile: Profile, credentials: Credentials, input: WorkerConnect, sock?: Duplex): Promise<void> {
    if (s.closed) throw new Error('连接已取消。');
    // ssh2's built-in readyTimeout includes user interaction. Own the deadline so
    // checking a fingerprint or typing an OTP does not consume network timeout.
    let handshakeTimer: NodeJS.Timeout | undefined;
    let rejectHandshake: ((error: Error) => void) | undefined;
    const pauseDeadline = () => { if (handshakeTimer) clearTimeout(handshakeTimer); handshakeTimer = undefined; };
    const resumeDeadline = () => {
      pauseDeadline();
      if (s.closed) return;
      handshakeTimer = setTimeout(() => { const error = new Error('连接超时，请检查网络、防火墙或认证配置。'); rejectHandshake?.(error); this.fail(s, error); }, profile.readyTimeout || 30000);
      handshakeTimer.unref();
    };
    const config: ConnectConfig = {
      host: profile.host, port: profile.port, username: profile.username, sock,
      readyTimeout: 0, keepaliveInterval: profile.keepaliveInterval,
      keepaliveCountMax: 3, tryKeyboard: true,
      hostVerifier: (key: Buffer, callback: (valid: boolean) => void) => {
        const hash = fingerprint(key);
        const known = input.knownHosts.find(k => k.host.toLowerCase() === profile.host.toLowerCase() && k.port === profile.port);
        if (known?.fingerprint === hash) { callback(true); return; }
        if (known) {
          callback(false);
          this.fail(s, new Error(`主机 ${profile.host}:${profile.port} 的指纹已变化，连接已停止。请核查后在设置中移除旧指纹。`));
          return;
        }
        pauseDeadline();
        const challengeId = this.addChallenge(s, 'host', (accepted, remember) => {
          if (accepted === true && remember) this.emit({ type: 'hostkey-trusted', host: profile.host, port: profile.port, fingerprint: hash });
          resumeDeadline();
          callback(accepted === true && !s.closed);
        });
        this.emit({ type: 'hostkey', sessionId: s.id, challengeId, host: profile.host, port: profile.port, fingerprint: hash });
      },
    };
    if (profile.authType === 'key') {
      const keyPath = requiredString(profile.privateKeyPath, '私钥路径');
      const stat = await fs.stat(keyPath); if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('私钥文件无效或过大。');
      config.privateKey = await fs.readFile(keyPath); config.passphrase = credentials.passphrase;
    } else if (profile.authType === 'agent') {
      config.agent = resolveAgentPath(process.platform, profile.agentPath, process.env);
      if (!config.agent) throw new Error(process.platform === 'darwin'
        ? '未找到 SSH Agent，请启动 Agent、确认 launchctl 中的 SSH_AUTH_SOCK，或在连接设置中填写代理套接字路径。'
        : process.platform === 'win32'
          ? '未找到 SSH Agent，请启动 OpenSSH Agent，或在连接设置中填写 named pipe 路径。'
          : '未找到 SSH Agent，请设置 SSH_AUTH_SOCK 或在连接设置中填写代理套接字路径。');
    } else config.password = credentials.password;
    client.on('keyboard-interactive', (name, instructions, _language, prompts, finish) => {
      if (s.closed) { finish([]); return; }
      pauseDeadline();
      this.emit({ type: 'session-state', sessionId: s.id, status: 'authenticating', message: '等待交互式认证。' });
      const challengeId = this.addChallenge(s, 'auth', answers => { resumeDeadline(); finish(Array.isArray(answers) ? answers : []); });
      this.emit({ type: 'auth-prompt', sessionId: s.id, challengeId, name, instructions, prompts: prompts.map(p => ({ prompt: p.prompt, echo: !!p.echo })) });
    });
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      rejectHandshake = reject; resumeDeadline();
      client.once('ready', () => { pauseDeadline(); ready = true; resolve(); });
      client.on('error', error => { pauseDeadline(); if (!ready) reject(error); else this.fail(s, error); });
      client.on('close', () => { pauseDeadline(); if (!ready) reject(new Error('SSH 连接在认证完成前关闭。')); else if (!s.closed) this.disconnect(s.id, 'SSH 连接已断开。'); });
      try { client.connect(config); } catch (error) { pauseDeadline(); reject(error); }
    });
  }

  private addChallenge(s: Session, kind: Challenge['kind'], resolve: Challenge['resolve']): string {
    const id = randomUUID();
    const timer = setTimeout(() => {
      this.challenges.delete(id); resolve(kind === 'host' ? false : []);
      this.fail(s, new Error('确认或认证等待超时，请重新连接。'));
    }, 120000);
    timer.unref(); this.challenges.set(id, { sessionId: s.id, kind, timer, resolve }); return id;
  }
  private answerChallenge(id: string, kind: Challenge['kind'], value: boolean | string[], remember?: boolean): void {
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.kind !== kind) throw new Error('认证请求已过期，请重新连接。');
    if (kind === 'auth' && (!Array.isArray(value) || value.some(v => typeof v !== 'string' || v.length > 32768))) throw new Error('认证输入无效。');
    this.challenges.delete(id); clearTimeout(challenge.timer); challenge.resolve(value, remember);
  }

  private async proxySocket(profile: Profile, s: Session): Promise<Duplex | undefined> {
    if (!profile.proxy) return;
    const { type, host, port } = profile.proxy;
    if (type === 'socks5') {
      const { socket } = await SocksClient.createConnection({ proxy: { host, port, type: 5 }, command: 'connect', destination: { host: profile.host, port: profile.port }, timeout: profile.readyTimeout });
      if (s.closed) { socket.destroy(); throw new Error('连接已取消。'); }
      this.trackSocket(s.sockets, socket); return socket;
    }
    const socket = net.createConnection({ host, port }); this.trackSocket(s.sockets, socket);
    return new Promise<net.Socket>((resolve, reject) => {
      let buffer = Buffer.alloc(0); let done = false;
      const fail = (error: Error) => { if (done) return; done = true; socket.destroy(); reject(error); };
      socket.setTimeout(profile.readyTimeout || 30000, () => fail(new Error('HTTP 代理连接超时。')));
      socket.once('error', fail);
      socket.once('connect', () => {
        const hostName = net.isIP(profile.host) === 6 ? `[${profile.host}]` : profile.host;
        if (/[\r\n]/.test(hostName)) return fail(new Error('主机地址无效。'));
        socket.write(`CONNECT ${hostName}:${profile.port} HTTP/1.1\r\nHost: ${hostName}:${profile.port}\r\n\r\n`);
      });
      const onData = (data: Buffer) => {
        buffer = Buffer.concat([buffer, data]);
        if (buffer.length > 32768) return fail(new Error('HTTP 代理响应过大。'));
        const end = buffer.indexOf('\r\n\r\n'); if (end < 0) return;
        if (!/^HTTP\/1\.[01] 200(?:\s|\r)/.test(buffer.toString('ascii', 0, end))) return fail(new Error('HTTP 代理拒绝建立隧道（仅支持无认证 CONNECT 代理）。'));
        done = true; socket.setTimeout(0); socket.removeListener('data', onData); socket.removeListener('error', fail);
        socket.pause(); if (buffer.length > end + 4) socket.unshift(buffer.subarray(end + 4)); resolve(socket);
      };
      socket.on('data', onData);
      socket.once('close', () => { if (!done) fail(new Error('HTTP 代理连接已关闭。')); });
    });
  }

  private receiveOutput(s: Session, data: Buffer): void {
    if (s.closed) return;
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (s.log && !s.log.write(chunk)) { s.logBlocked = true; s.channel?.pause(); s.channel?.stderr.pause(); }
    s.output.push(chunk); s.outputBytes += chunk.length;
    if (s.outputBytes >= 64 * 1024) this.flushOutput(s);
    else if (!s.flushTimer) s.flushTimer = setTimeout(() => this.flushOutput(s), 12);
    if (s.unacked + s.outputBytes >= HIGH_WATER) { s.channel?.pause(); s.channel?.stderr.pause(); }
  }
  private flushOutput(s: Session): void {
    if (s.flushTimer) clearTimeout(s.flushTimer); s.flushTimer = undefined;
    if (!s.outputBytes) return;
    const data = Buffer.concat(s.output, s.outputBytes); s.output = []; s.outputBytes = 0;
    s.unacked += data.length; this.emit({ type: 'terminal-data', sessionId: s.id, data: data.toString('base64') });
  }
  private resumeOutput(s: Session): void {
    if (!s.closed && !s.logBlocked && s.unacked < LOW_WATER) { s.channel?.resume(); s.channel?.stderr.resume(); }
  }
  private async logging(args: { sessionId: string; enabled: boolean; path?: string }): Promise<{ path?: string }> {
    const s = this.connected(args.sessionId);
    s.log?.end(); s.log = undefined; s.logBlocked = false; this.resumeOutput(s);
    if (!args.enabled) return {};
    const logPath = requiredString(args.path, '日志路径');
    const stream = createWriteStream(logPath, { flags: 'a', mode: 0o600 }); s.log = stream;
    stream.on('drain', () => { s.logBlocked = false; this.resumeOutput(s); });
    stream.on('error', () => { if (s.log === stream) s.log = undefined; s.logBlocked = false; this.resumeOutput(s); this.emit({ type: 'notice', message: '会话日志写入失败，请检查磁盘空间和权限。' }); });
    await new Promise<void>((resolve, reject) => { stream.once('open', () => resolve()); stream.once('error', reject); });
    return { path: logPath };
  }

  private connected(id: string): Session {
    const s = this.sessions.get(id); if (!s || s.closed || !s.ready) throw new Error('会话尚未连接或已经断开。'); return s;
  }
  private async sftp(id: string): Promise<SFTPWrapper> {
    const s = this.connected(id); if (s.sftp) return s.sftp;
    if (!s.sftpPromise) {
      s.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => s.client.sftp((error, sftp) => {
        if (error) { reject(new Error(`SFTP 不可用：${errorMessage(error)}`)); return; }
        if (s.closed) { sftp.end(); reject(new Error('会话已断开。')); return; }
        s.sftp = sftp;
        sftp.on('error', () => { s.sftp = undefined; s.sftpPromise = undefined; });
        sftp.on('close', () => { s.sftp = undefined; s.sftpPromise = undefined; });
        resolve(sftp);
      })).catch(error => { s.sftpPromise = undefined; throw error; });
    }
    return s.sftpPromise;
  }
  private sftpVoid(action: (cb: (error?: Error | null) => void) => void): Promise<void> {
    return new Promise((resolve, reject) => { try { action(error => error ? reject(new Error(errorMessage(error))) : resolve()); } catch (error) { reject(error); } });
  }
  private async listFiles(sessionId: string, remotePath: string): Promise<{ path: string; files: RemoteFile[] }> {
    const sftp = await this.sftp(sessionId);
    const input = remotePath === '~' || !remotePath ? '.' : requiredString(remotePath, '路径');
    const resolved = await new Promise<string>((resolve, reject) => sftp.realpath(input, (error, value) => error ? reject(new Error(errorMessage(error))) : resolve(value)));
    const files = await new Promise<RemoteFile[]>((resolve, reject) => sftp.readdir(resolved, (error, entries) => {
      if (error) { reject(new Error(errorMessage(error))); return; }
      resolve(entries.filter(e => e.filename !== '.' && e.filename !== '..').map(e => ({ name: e.filename, path: path.posix.join(resolved, e.filename), size: e.attrs.size, modified: e.attrs.mtime * 1000, mode: e.attrs.mode, isDirectory: e.attrs.isDirectory(), isSymlink: e.attrs.isSymbolicLink() })));
    }));
    files.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name)); return { path: resolved, files };
  }

  private async fileProperties(sessionId: string, remotePath: string): Promise<RemoteFileProperties> {
    const input = requiredString(remotePath, '路径');
    // A trailing slash may cause lstat to follow a selected directory symlink.
    // Keep other path components intact: resolving '..' can change symlink semantics.
    const target = input.replace(/\/+$/, '') || '/';
    const sftp = await this.sftp(sessionId);
    const attrs = await new Promise<Stats>((resolve, reject) => sftp.lstat(target, (error, value) => error ? reject(new Error(errorMessage(error))) : resolve(value)));
    const mode = safeUnsigned(attrs.mode, 0xffffffff);
    const type = mode === null ? 0 : mode & 0o170000;
    const accessed = safeUnsigned(attrs.atime, 0xffffffff), modified = safeUnsigned(attrs.mtime, 0xffffffff);
    const result: RemoteFileProperties = {
      path: input, kind: type === 0o100000 ? 'file' : type === 0o040000 ? 'directory' : type === 0o120000 ? 'symlink' : 'other',
      size: safeUnsigned(attrs.size), accessed: accessed === null ? null : accessed * 1000, modified: modified === null ? null : modified * 1000,
      mode, uid: safeUnsigned(attrs.uid, 0xffffffff), gid: safeUnsigned(attrs.gid, 0xffffffff),
    };
    if (result.kind === 'symlink') {
      // Some servers allow lstat but deny READLINK. Other attributes remain useful.
      try {
        const linkTarget = await new Promise<string>((resolve, reject) => sftp.readlink(target, (error, value) => error ? reject(error) : resolve(value)));
        if (typeof linkTarget === 'string') result.linkTarget = linkTarget;
      } catch { /* optional link target is unavailable */ }
    }
    return result;
  }

  private async upload(args: { sessionId: string; remotePath: string; localPaths: string[]; overwrite?: boolean }): Promise<Transfer[]> {
    this.connected(args.sessionId); requiredString(args.remotePath, '远程目录');
    if (!Array.isArray(args.localPaths) || !args.localPaths.length || args.localPaths.length > 100) throw new Error('一次最多上传 100 个文件。');
    const jobs: Transfer[] = [];
    for (const localPath of args.localPaths) {
      requiredString(localPath, '本地路径'); const stat = await fs.stat(localPath);
      if (!stat.isFile()) throw new Error('仅支持上传文件，请先将文件夹打包。');
      jobs.push({ id: randomUUID(), sessionId: args.sessionId, direction: 'upload', name: path.basename(localPath), localPath, remotePath: path.posix.join(args.remotePath, path.basename(localPath)), total: stat.size, transferred: 0, status: 'queued' });
    }
    for (const transfer of jobs) this.enqueue(transfer, !!args.overwrite);
    return jobs.map(t => ({ ...t }));
  }
  private async download(args: { sessionId: string; remotePath: string; localPath: string; overwrite?: boolean }): Promise<Transfer> {
    const sftp = await this.sftp(args.sessionId); requiredString(args.remotePath, '远程路径'); requiredString(args.localPath, '本地路径');
    const stat = await new Promise<{ size: number; isDirectory(): boolean }>((resolve, reject) => sftp.stat(args.remotePath, (error, attrs) => error ? reject(new Error(errorMessage(error))) : resolve(attrs)));
    if (stat.isDirectory()) throw new Error('仅支持下载文件，请先将文件夹打包。');
    const transfer: Transfer = { id: randomUUID(), sessionId: args.sessionId, direction: 'download', name: path.posix.basename(args.remotePath), localPath: args.localPath, remotePath: args.remotePath, total: stat.size, transferred: 0, status: 'queued' };
    this.enqueue(transfer, !!args.overwrite); return { ...transfer };
  }
  private enqueue(transfer: Transfer, overwrite: boolean): void {
    if (this.transfers.size >= MAX_TRANSFER_HISTORY) {
      for (const [id, job] of this.transfers) { if (!['queued', 'running'].includes(job.transfer.status)) this.transfers.delete(id); if (this.transfers.size < MAX_TRANSFER_HISTORY) break; }
    }
    if (this.transfers.size >= MAX_TRANSFER_HISTORY) throw new Error('传输队列已满，请等待当前任务完成。');
    this.transfers.set(transfer.id, { transfer, overwrite }); this.transferQueue.push(transfer.id);
    this.emit({ type: 'transfer', transfer: { ...transfer } }); this.pumpTransfers();
  }
  private pumpTransfers(): void {
    while (this.activeTransfers < 2 && this.transferQueue.length) {
      const id = this.transferQueue.shift()!; const job = this.transfers.get(id);
      if (!job || job.transfer.status !== 'queued') continue;
      this.activeTransfers++;
      this.runTransfer(job).finally(() => { this.activeTransfers--; this.pumpTransfers(); });
    }
  }
  private async runTransfer(job: TransferJob): Promise<void> {
    const t = job.transfer; job.controller = new AbortController(); t.status = 'running'; this.emit({ type: 'transfer', transfer: { ...t } });
    let sftp: SFTPWrapper | undefined;
    try {
      sftp = await this.sftp(t.sessionId);
      let lastProgress = 0;
      const progress = new Transform({ transform: (chunk: Buffer, _encoding, cb) => { t.transferred += chunk.length; if (Date.now() - lastProgress >= 80) { lastProgress = Date.now(); this.emit({ type: 'transfer', transfer: { ...t } }); } cb(null, chunk); } });
      if (t.direction === 'upload') {
        if (!job.overwrite) {
          const exists = await new Promise<boolean>((resolve, reject) => sftp!.lstat(t.remotePath, (error) => !error ? resolve(true) : isMissing(error) ? resolve(false) : reject(error)));
          if (exists) throw new Error('目标文件已存在。请确认覆盖后重新上传。');
        }
        job.tempPath = path.posix.join(path.posix.dirname(t.remotePath), `.dockssh-${t.id}.part`);
        await pipeline(createReadStream(t.localPath), progress, sftp.createWriteStream(job.tempPath, { flags: 'wx', mode: 0o600 }), { signal: job.controller.signal });
        if (job.controller.signal.aborted) throw new Error('传输已取消。');
        if (job.overwrite) await this.sftpVoid(cb => sftp!.ext_openssh_rename(job.tempPath!, t.remotePath, cb));
        else await this.sftpVoid(cb => sftp!.rename(job.tempPath!, t.remotePath, cb));
      } else {
        job.tempPath = `${t.localPath}.dockssh-${t.id}.part`;
        await pipeline(sftp.createReadStream(t.remotePath), progress, createWriteStream(job.tempPath, { flags: 'wx', mode: 0o600 }), { signal: job.controller.signal });
        if (job.controller.signal.aborted) throw new Error('传输已取消。');
        if (job.overwrite) await fs.rename(job.tempPath, t.localPath);
        else { await fs.copyFile(job.tempPath, t.localPath, fsConstants.COPYFILE_EXCL); await fs.unlink(job.tempPath); }
      }
      job.tempPath = undefined; t.status = 'completed'; t.total = t.transferred;
    } catch (error) {
      t.status = job.controller.signal.aborted ? 'cancelled' : 'error';
      if (t.status === 'error') t.error = errorMessage(error);
    } finally {
      if (job.tempPath) {
        if (t.direction === 'download') await fs.unlink(job.tempPath).catch(() => {});
        else if (sftp) await Promise.race([this.sftpVoid(cb => sftp!.unlink(job.tempPath!, cb)).catch(() => {}), new Promise<void>(resolve => { const timer = setTimeout(resolve, 1500); timer.unref(); })]);
      }
      job.controller = undefined; this.emit({ type: 'transfer', transfer: { ...t } });
    }
  }
  private cancelTransfer(id: string): void {
    const job = this.transfers.get(id); if (!job) throw new Error('传输任务不存在。');
    if (job.transfer.status === 'queued') { job.transfer.status = 'cancelled'; this.emit({ type: 'transfer', transfer: { ...job.transfer } }); }
    else if (job.transfer.status === 'running') job.controller?.abort();
  }
  private retryTransfer(id: string): Transfer {
    const job = this.transfers.get(id); if (!job || !['error', 'cancelled'].includes(job.transfer.status)) throw new Error('该任务不能重试。');
    this.connected(job.transfer.sessionId);
    const transfer: Transfer = { ...job.transfer, id: randomUUID(), transferred: 0, status: 'queued', error: undefined };
    this.enqueue(transfer, job.overwrite); return { ...transfer };
  }

  private trackSocket(set: Set<Duplex>, socket: Duplex): void {
    set.add(socket); socket.on('error', () => {}); socket.once('close', () => set.delete(socket));
  }
  private bridge(record: TunnelRecord, a: Duplex, b: Duplex): void {
    this.trackSocket(record.sockets, a); this.trackSocket(record.sockets, b);
    a.once('close', () => b.destroy()); b.once('close', () => a.destroy());
    a.pipe(b).pipe(a);
  }
  private async openTunnel(spec: TunnelSpec): Promise<Tunnel> {
    const s = this.connected(spec.sessionId);
    if (!['local', 'remote', 'dynamic'].includes(spec.type)) throw new Error('隧道类型无效。');
    requiredString(spec.bindHost, '监听地址', 253);
    if (!Number.isInteger(spec.bindPort) || spec.bindPort < 0 || spec.bindPort > 65535) throw new Error('监听端口无效。');
    if (spec.type !== 'dynamic') { requiredString(spec.targetHost, '目标地址', 253); if (!Number.isInteger(spec.targetPort) || spec.targetPort < 1 || spec.targetPort > 65535) throw new Error('目标端口无效。'); }
    if ([...this.tunnels.values()].filter(r => r.tunnel.sessionId === s.id).length >= 30) throw new Error('单个会话最多打开 30 个隧道。');
    const tunnel: Tunnel = { ...spec, id: randomUUID(), status: 'active' };
    const record: TunnelRecord = { tunnel, sockets: new Set() }; this.tunnels.set(tunnel.id, record);
    try {
      if (spec.type === 'remote') {
        tunnel.bindPort = await new Promise<number>((resolve, reject) => s.client.forwardIn(spec.bindHost, spec.bindPort, (error, port) => error ? reject(error) : resolve(port || spec.bindPort)));
      } else {
        record.server = net.createServer(socket => {
          if (record.sockets.size >= 200) { socket.destroy(); return; }
          this.trackSocket(record.sockets, socket);
          if (spec.type === 'dynamic') this.socksConnection(s, record, socket);
          else s.client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, spec.targetHost, spec.targetPort, (error, channel) => {
            if (error || tunnel.status !== 'active' || socket.destroyed) { socket.destroy(); channel?.destroy(); return; }
            this.bridge(record, socket, channel);
          });
        });
        await new Promise<void>((resolve, reject) => { record.server!.once('error', reject); record.server!.listen(spec.bindPort, spec.bindHost, () => { record.server!.removeListener('error', reject); resolve(); }); });
        tunnel.bindPort = (record.server.address() as net.AddressInfo).port;
        record.server.on('error', error => { tunnel.status = 'error'; tunnel.error = errorMessage(error); this.emit({ type: 'tunnel', tunnel: { ...tunnel } }); });
      }
      if (s.closed) { await this.closeTunnel(tunnel.id); throw new Error('会话已断开。'); }
      this.emit({ type: 'tunnel', tunnel: { ...tunnel } }); return { ...tunnel };
    } catch (error) { this.tunnels.delete(tunnel.id); record.server?.close(); throw new Error(`无法创建隧道：${errorMessage(error)}`); }
  }

  private socksConnection(s: Session, record: TunnelRecord, socket: net.Socket): void {
    let buffer: Buffer = Buffer.alloc(0); let stage: 'greeting' | 'request' | 'connecting' = 'greeting';
    socket.setTimeout(15000, () => socket.destroy());
    const reject = (code = 1) => { socket.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])); };
    const onData = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (buffer.length > 65536) { socket.destroy(); return; }
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const length = 2 + buffer[1]; if (buffer.length < length) return;
        if (buffer[0] !== 5 || !buffer.subarray(2, length).includes(0)) { socket.end(Buffer.from([5, 255])); return; }
        socket.write(Buffer.from([5, 0])); buffer = buffer.subarray(length); stage = 'request';
      }
      if (stage !== 'request' || buffer.length < 4) return;
      if (buffer[0] !== 5 || buffer[1] !== 1 || buffer[2] !== 0) { reject(7); return; }
      let host: string; let end: number;
      if (buffer[3] === 1) { end = 10; if (buffer.length < end) return; host = [...buffer.subarray(4, 8)].join('.'); }
      else if (buffer[3] === 3) { if (buffer.length < 5) return; end = 7 + buffer[4]; if (buffer.length < end) return; host = buffer.toString('utf8', 5, end - 2); }
      else if (buffer[3] === 4) { end = 22; if (buffer.length < end) return; host = Array.from({ length: 8 }, (_, i) => buffer.readUInt16BE(4 + i * 2).toString(16)).join(':'); }
      else { reject(8); return; }
      const port = buffer.readUInt16BE(end - 2); const rest = buffer.subarray(end); stage = 'connecting'; socket.pause(); socket.removeListener('data', onData);
      if (!host || !port || host.includes('\0')) { reject(8); return; }
      s.client.forwardOut(socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, host, port, (error, channel) => {
        if (error) { reject(5); return; }
        if (socket.destroyed || record.tunnel.status !== 'active') { channel.destroy(); return; }
        socket.setTimeout(0); socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (rest.length) channel.write(rest); this.bridge(record, socket, channel); socket.resume();
      });
    };
    socket.on('data', onData);
  }
  private remoteConnection(s: Session, info: { destIP: string; destPort: number }, accept: () => ClientChannel, reject: () => void): void {
    const record = [...this.tunnels.values()].find(r => r.tunnel.sessionId === s.id && r.tunnel.type === 'remote' && r.tunnel.status === 'active' && r.tunnel.bindPort === info.destPort && (r.tunnel.bindHost === info.destIP || ['', '0.0.0.0', '::'].includes(r.tunnel.bindHost) || (r.tunnel.bindHost === 'localhost' && ['127.0.0.1', '::1'].includes(info.destIP))));
    if (!record || record.sockets.size >= 200) { reject(); return; }
    const socket = net.createConnection({ host: record.tunnel.targetHost, port: record.tunnel.targetPort }); this.trackSocket(record.sockets, socket);
    socket.setTimeout(15000, () => socket.destroy());
    let accepted = false;
    socket.once('connect', () => { if (record.tunnel.status !== 'active') { reject(); socket.destroy(); return; } accepted = true; socket.setTimeout(0); this.bridge(record, socket, accept()); });
    socket.once('error', () => { if (!accepted) reject(); });
  }
  private async closeTunnel(id: string): Promise<void> {
    const record = this.tunnels.get(id); if (!record) return;
    this.tunnels.delete(id); record.tunnel.status = 'closed';
    for (const socket of record.sockets) socket.destroy(); record.sockets.clear();
    if (record.server) await new Promise<void>(resolve => record.server!.close(() => resolve()));
    else {
      const s = this.sessions.get(record.tunnel.sessionId);
      if (s && !s.closed) await new Promise<void>(resolve => s.client.unforwardIn(record.tunnel.bindHost, record.tunnel.bindPort, () => resolve()));
    }
    this.emit({ type: 'tunnel', tunnel: { ...record.tunnel } });
  }

  private fail(s: Session, error: unknown): void {
    if (s.closed) return; this.cleanup(s); this.emit({ type: 'session-state', sessionId: s.id, status: 'error', message: errorMessage(error) });
  }
  private disconnect(id: string, message = '已断开连接。'): void {
    const s = this.sessions.get(id); if (!s || s.closed) return;
    this.cleanup(s); this.emit({ type: 'session-state', sessionId: id, status: 'disconnected', message });
  }
  private cleanup(s: Session): void {
    if (s.closed) return; this.flushOutput(s); s.closed = true; s.ready = false;
    s.metrics?.cancel?.(); s.metrics = undefined;
    s.processController?.dispose(); s.processController = undefined;
    s.sizeScanner?.dispose(); s.sizeScanner = undefined;
    for (const [id, challenge] of this.challenges) if (challenge.sessionId === s.id) { this.challenges.delete(id); clearTimeout(challenge.timer); try { challenge.resolve(challenge.kind === 'host' ? false : []); } catch {} }
    for (const job of this.transfers.values()) if (job.transfer.sessionId === s.id && ['running', 'queued'].includes(job.transfer.status)) this.cancelTransfer(job.transfer.id);
    for (const [id, record] of this.tunnels) if (record.tunnel.sessionId === s.id) void this.closeTunnel(id).catch(() => {});
    s.log?.end(); s.sftp?.end(); s.channel?.destroy();
    for (const socket of s.sockets) socket.destroy(); s.sockets.clear();
    s.client.destroy(); s.jump?.destroy(); this.sessions.delete(s.id);
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const s of [...this.sessions.values()]) this.disconnect(s.id);
    for (const id of [...this.tunnels.keys()]) await this.closeTunnel(id);
  }
}
