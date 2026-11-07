import { Server, utils, type Attributes, type Connection, type SFTPWrapper, type ServerChannel, type ParsedKey } from 'ssh2';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import * as net from 'node:net';
import { createHash } from 'node:crypto';
import type { Profile } from '../../shared/types';

const keys = utils.generateKeyPairSync('ed25519');
const parsed = utils.parseKey(keys.private);
if (parsed instanceof Error || Array.isArray(parsed)) throw new Error('Test SSH key generation failed');
const parsedKey: ParsedKey = parsed;
export const fixtureFingerprint = `SHA256:${createHash('sha256').update(parsed.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;

type MetricsMode = 'ok' | 'reject' | 'hang' | 'overflow' | 'unsupported' | 'partial' | 'processes-error';
type ProcessTerminationMode = 'signalled' | 'exited' | 'changed' | 'denied' | 'unavailable' | 'unsupported' | 'reject' | 'hang' | 'overflow';
export interface SSHFixtureOptions {
  keyboardAuth?: boolean; rejectSftp?: boolean; keyAuth?: boolean;
  metrics?: boolean; metricsMode?: MetricsMode;
  sftpPageSize?: number; sftpDenyPaths?: string[]; sftpHangPaths?: string[];
  sftpAttributes?: Record<string, Partial<Attributes>>; sftpReadlinkDenyPaths?: string[];
  processRows?: string; processTerminationMode?: ProcessTerminationMode; processTerminationDelayMs?: number;
}

// Deliberately unsorted ps fields: PID, numeric UID, RSS in KiB, executable name.
// Names never contain command arguments; the UI must preserve spaces and Unicode.
export const fixtureProcessRows = [
  '202 1000 262144 python worker',
  '402 1000 65536 background-b',
  '101 26 524288 postgres',
  '303 1000 131072 中文服务 worker',
  '401 1000 65536 background-a',
  ...Array.from({ length: 12 }, (_, index) => `${500 + index} 1000 ${1024 * (index + 1)} helper-${index + 1}`),
  '2 0 0 kthreadd',
].join('\n');
export const fixtureProcessIdentity = (pid: number) => String(100000 + pid);

// CPU order differs from RSS order; PID 500 uses more than one logical CPU,
// 401/402 tie, 303 is idle, and 503 models a temporarily unreadable CPU record.
const processCpuTicksPerStep: Record<number, number> = { 500: 300, 202: 50, 101: 25, 401: 5, 402: 5 };

/** Deterministic proc snapshots: five remote seconds, 80% CPU, 2 MB/s RX per step. */
export function fixtureMetricsOutput(sample: number, mode: MetricsMode = 'ok', processRows = fixtureProcessRows): string {
  const section = (name: string, body = '') => `__DOCKSSH_METRICS_V1_${name}__\n${body}\n`;
  if (mode === 'unsupported') return section('PLATFORM', 'Darwin') + section('END');
  const cpu = `cpu  ${1000 + sample * 300} 0 ${500 + sample * 100} ${3500 + sample * 100} 0 0 0 0 300 0\ncpu0 500 0 250 1750 0 0 0 0 150 0\ncpu1 500 0 250 1750 0 0 0 0 150 0`;
  const memory = 'MemTotal:        8388608 kB\nMemFree:         2097152 kB\nMemAvailable:    5242880 kB\nBuffers:          262144 kB\nCached:          2097152 kB\nSwapTotal:       2097152 kB\nSwapFree:        1572864 kB';
  const network = `Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: ${sample * 10000} 0 0 0 0 0 0 0 ${sample * 10000} 0 0 0 0 0 0 0\n  eth0: ${1000000 + sample * 10240000} 100 0 0 0 0 0 0 ${500000 + sample * 2560000} 100 0 0 0 0 0 0\n  eth1: ${100000 + sample * 5000} 10 0 0 0 0 0 0 ${100000 + sample * 10000} 10 0 0 0 0 0 0`;
  const route = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0';
  const disk = 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 104857600 41943040 62914560 40% /\n/dev/sdb1 209715200 41943040 167772160 20% /data';
  const processes = mode === 'processes-error' ? 'STATUS\terror'
    : processRows.split('\n').filter(Boolean).flatMap(line => {
      const pid = Number(line.trim().split(/\s+/)[0]);
      return [`P\t${line}`, `I\t${pid}\t${fixtureProcessIdentity(pid)}`,
        ...(pid === 503 ? [] : [`C\t${pid}\t${1000 + sample * (processCpuTicksPerStep[pid] ?? 0)}\t200`])];
    }).join('\n') + `\nCOUNT\t${processRows.split('\n').filter(Boolean).length}\nLONG\t0\nSTATUS\tok`;
  return section('PLATFORM', 'Linux') + section('UPTIME', `${10000 + sample * 5}.00 5000.00`)
    + section('CPU', mode === 'partial' ? '' : cpu)
    + section('MEMORY', mode === 'partial' ? '' : memory)
    + section('LOAD', '1.00 0.75 0.50 1/100 1234')
    + section('NETWORK', mode === 'partial' ? '' : network)
    + section('ROUTE', route) + section('DISK', mode === 'partial' ? '' : disk) + section('PROCESSES', processes) + section('END');
}

export async function createSSHFixture(options: SSHFixtureOptions = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dockssh-test-'));
  const clients = new Set<Connection>();
  const remoteServers = new Map<number, net.Server>();
  const sockets = new Set<net.Socket>();
  let authenticated = 0, metricsRequests = 0, sessionRequests = 0, connectionCount = 0;
  const terminalInputs: string[] = [], execCommands: string[] = [];
  const processTerminations: { connectionId: number; pid: number; identity: string; command: string }[] = [];
  const terminationChannels = new Set<ServerChannel>();
  const metricsChannels = new Set<ServerChannel>();
  const sftpChannels = new Set<SFTPWrapper>();
  const track = (socket: net.Socket) => { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); return socket; };
  const server = new Server({ hostKeys: [keys.private] }, client => {
    const connectionId = ++connectionCount;
    const terminatedPids = new Set<number>();
    const processRows = () => (options.processRows ?? fixtureProcessRows).split('\n').filter(line => line && !terminatedPids.has(Number(line.trim().split(/\s+/)[0]))).join('\n');
    clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.username !== 'tester') return ctx.reject();
      if (options.keyAuth) {
        if (ctx.method !== 'publickey' || !ctx.key.data.equals(parsedKey.getPublicSSH())) return ctx.reject(['publickey']);
        if (ctx.signature && parsedKey.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject(['publickey']);
        ctx.accept();
      } else if (options.keyboardAuth) {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        ctx.prompt([{ prompt: 'Verification code: ', echo: false }], answers => answers[0] === '123456' ? ctx.accept() : ctx.reject());
      } else if (ctx.method === 'password' && ctx.password === 'fixture-password') ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => { authenticated++; });
    client.on('session', accept => {
      sessionRequests++;
      const session = accept();
      session.on('pty', acceptPty => acceptPty?.());
      session.on('window-change', acceptResize => acceptResize?.());
      session.on('shell', acceptShell => {
        const channel = acceptShell(); channel.on('error', () => {});
        const hello = Buffer.from('欢迎 DockSSH\r\n$ ');
        channel.write(hello.subarray(0, 1)); channel.write(hello.subarray(1));
        channel.on('data', (data: Buffer) => { terminalInputs.push(data.toString()); channel.write(data); });
      });
      session.on('exec', (acceptExec, rejectExec, info) => {
        execCommands.push(info.command);
        if (info.command.includes('__DOCKSSH_TERMINATE_V1__')) {
          // This server models protocol outcomes only; it never sends an OS signal.
          const pid = Number(/dockssh_pid=(\d+)/.exec(info.command)?.[1]);
          const identity = /dockssh_identity=(\d+)/.exec(info.command)?.[1] ?? '';
          if (!options.metrics || !Number.isInteger(pid) || !identity) { rejectExec(); return; }
          processTerminations.push({ connectionId, pid, identity, command: info.command });
          const mode = options.processTerminationMode ?? 'signalled';
          if (mode === 'reject') { rejectExec(); return; }
          const channel = acceptExec();
          terminationChannels.add(channel);
          channel.on('error', () => {});
          channel.resume();
          let timer: ReturnType<typeof setTimeout> | undefined;
          channel.once('close', () => { if (timer) clearTimeout(timer); terminationChannels.delete(channel); });
          if (mode === 'hang') return;
          if (mode === 'overflow') { channel.end(Buffer.alloc(1024 * 1024 + 1, 65)); return; }
          const reply = () => {
            const exists = processRows().split('\n').some(line => Number(line.trim().split(/\s+/)[0]) === pid);
            const status = !exists ? 'exited' : identity !== fixtureProcessIdentity(pid) ? 'changed' : mode;
            if (status === 'signalled' || status === 'exited') terminatedPids.add(pid);
            channel.write(`__DOCKSSH_TERMINATE_V1__\t${pid}\t${identity}\t${status}\n`);
            channel.exit(0);
            channel.end();
          };
          if (options.processTerminationDelayMs) timer = setTimeout(reply, options.processTerminationDelayMs);
          else reply();
          return;
        }
        if (!options.metrics) { rejectExec(); return; }
        metricsRequests++;
        const mode = options.metricsMode ?? 'ok';
        if (mode === 'reject') { rejectExec(); return; }
        const channel = acceptExec();
        metricsChannels.add(channel);
        channel.on('error', () => {});
        channel.once('close', () => metricsChannels.delete(channel));
        // Consume the unused stdin side so ssh2 emits end/close promptly.
        channel.resume();
        if (mode === 'hang') return;
        if (mode === 'overflow') { channel.end(Buffer.alloc(1024 * 1024 + 1, 65)); return; }
        channel.write(fixtureMetricsOutput(metricsRequests, mode, processRows()));
        channel.exit(0);
        channel.end();
      });
      session.on('sftp', (acceptSftp, reject) => {
        if (options.rejectSftp) { reject(); return; }
        const channel = acceptSftp();
        sftpChannels.add(channel);
        channel.once('close', () => sftpChannels.delete(channel));
        installSftp(channel, directory, options);
      });
    });
    client.on('tcpip', (accept, reject, info) => {
      const socket = track(net.createConnection({ host: info.destIP, port: info.destPort }));
      socket.once('error', () => reject());
      socket.once('connect', () => { const channel = accept(); channel.on('error', () => {}); socket.pipe(channel).pipe(socket); channel.on('close', () => socket.destroy()); socket.on('close', () => channel.destroy()); });
    });
    client.on('request', (accept, reject, name, info) => {
      if (name === 'cancel-tcpip-forward') { remoteServers.get(info.bindPort)?.close(); remoteServers.delete(info.bindPort); accept?.(); return; }
      if (name !== 'tcpip-forward') { reject?.(); return; }
      const remote = net.createServer(socket => {
        track(socket); const port = (remote.address() as net.AddressInfo).port;
        client.forwardOut(info.bindAddr, port, socket.remoteAddress || '127.0.0.1', socket.remotePort || 0, (error, channel: ServerChannel) => {
          if (error) { socket.destroy(); return; } channel.on('error', () => {});
          socket.pipe(channel).pipe(socket); channel.on('close', () => socket.destroy()); socket.on('close', () => channel.destroy());
        });
      });
      remote.once('error', () => reject?.());
      remote.listen(info.bindPort, info.bindAddr, () => { const port = (remote.address() as net.AddressInfo).port; remoteServers.set(port, remote); accept?.(port); });
    });
  });
  server.on('error', () => {});
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as net.AddressInfo).port;
  const now = new Date().toISOString();
  const profile: Profile = { id: 'test-profile', name: 'Local test fixture', host: '127.0.0.1', port, username: 'tester', group: 'tests', tags: [], favorite: false, authType: 'password', keepaliveInterval: 0, readyTimeout: 5000, environment: 'testing', createdAt: now, updatedAt: now };
  return {
    directory, port, profile, privateKey: keys.private, get authenticated() { return authenticated; },
    get metricsRequests() { return metricsRequests; },
    get sessionRequests() { return sessionRequests; },
    get activeMetricChannels() { return metricsChannels.size; },
    get activeTerminationChannels() { return terminationChannels.size; },
    get processTerminations() { return processTerminations.map(request => ({ ...request })); },
    get activeSftpChannels() { return sftpChannels.size; },
    get terminalInputs() { return [...terminalInputs]; },
    get execCommands() { return [...execCommands]; },
    async close() {
      for (const socket of sockets) socket.destroy();
      for (const remote of remoteServers.values()) remote.close();
      for (const client of clients) client.end();
      await new Promise<void>(resolve => server.close(() => resolve()));
      const resolved = path.resolve(directory);
      if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep + 'dockssh-test-')) throw new Error('Refusing unsafe test cleanup');
      await fs.rm(resolved, { recursive: true, force: true });
    },
  };
}

function installSftp(sftp: SFTPWrapper, directory: string, options: SSHFixtureOptions): void {
  const status = utils.sftp.STATUS_CODE;
  const files = new Map<string, fs.FileHandle>();
  const dirs = new Map<string, { path: string; offset: number }>();
  let next = 1;
  const local = (remote: string) => {
    const result = path.resolve(directory, '.' + path.posix.resolve('/', remote));
    if (result !== directory && !result.startsWith(directory + path.sep)) throw new Error('Invalid fixture path');
    return result;
  };
  const run = (id: number, action: () => Promise<void>) => { void action().catch((error: NodeJS.ErrnoException) => sftp.status(id, error.code === 'ENOENT' ? status.NO_SUCH_FILE : error.code === 'EACCES' ? status.PERMISSION_DENIED : status.FAILURE)); };
  const attrs = (stat: Awaited<ReturnType<typeof fs.stat>>) => ({ mode: Number(stat.mode), size: Number(stat.size), uid: 1000, gid: 1000, atime: Math.floor(Number(stat.atimeMs) / 1000), mtime: Math.floor(Number(stat.mtimeMs) / 1000) });
  sftp.on('error', () => {});
  sftp.on('close', () => { sftp.end(); for (const handle of files.values()) void handle.close().catch(() => {}); });
  sftp.on('REALPATH', (id: number, remote: string) => sftp.name(id, [{ filename: path.posix.resolve('/', remote), longname: '', attrs: { mode: 0o40755, uid: 1000, gid: 1000, size: 0, atime: 0, mtime: 0 } }]));
  const blocked = (id: number, remote: string) => {
    if (options.sftpHangPaths?.includes(remote)) return true;
    if (options.sftpDenyPaths?.includes(remote)) { sftp.status(id, status.PERMISSION_DENIED); return true; }
    return false;
  };
  for (const event of ['STAT', 'LSTAT']) sftp.on(event, (id: number, remote: string) => {
    if (!blocked(id, remote)) run(id, async () => {
      const stat = await (event === 'LSTAT' ? fs.lstat : fs.stat)(local(remote));
      sftp.attrs(id, (options.sftpAttributes?.[remote] ?? attrs(stat)) as Attributes);
    });
  });
  sftp.on('READLINK', (id: number, remote: string) => {
    if (blocked(id, remote)) return;
    if (options.sftpReadlinkDenyPaths?.includes(remote)) { sftp.status(id, status.PERMISSION_DENIED); return; }
    run(id, async () => {
      let target = await fs.readlink(local(remote));
      // Windows junctions store absolute local paths; expose the fixture's remote namespace.
      if (path.isAbsolute(target) && (target === directory || target.startsWith(directory + path.sep))) {
        target = '/' + path.relative(directory, target).split(path.sep).join('/');
      }
      sftp.name(id, [{ filename: target, longname: '', attrs: {} as Attributes }]);
    });
  });
  sftp.on('OPENDIR', (id: number, remote: string) => {
    if (!blocked(id, remote)) run(id, async () => { await fs.readdir(local(remote)); const handle = String(next++); dirs.set(handle, { path: local(remote), offset: 0 }); sftp.handle(id, Buffer.from(handle)); });
  });
  sftp.on('READDIR', (id: number, handle: Buffer) => run(id, async () => {
    const dir = dirs.get(handle.toString()); if (!dir) { sftp.status(id, status.FAILURE); return; }
    const entries = (await fs.readdir(dir.path)).slice(dir.offset, dir.offset + (options.sftpPageSize ?? 64));
    dir.offset += entries.length;
    if (!entries.length) { sftp.status(id, status.EOF); return; }
    sftp.name(id, await Promise.all(entries.map(async name => ({ filename: name, longname: name, attrs: attrs(await fs.lstat(path.join(dir.path, name))) }))));
  }));
  sftp.on('OPEN', (id: number, remote: string, flags: number) => run(id, async () => {
    const handle = await fs.open(local(remote), utils.sftp.flagsToString(flags) || 'r'); const key = String(next++); files.set(key, handle); sftp.handle(id, Buffer.from(key));
  }));
  sftp.on('WRITE', (id: number, handle: Buffer, offset: number, data: Buffer) => run(id, async () => { await files.get(handle.toString())!.write(data, 0, data.length, offset); sftp.status(id, status.OK); }));
  sftp.on('READ', (id: number, handle: Buffer, offset: number, length: number) => run(id, async () => { const data = Buffer.alloc(length); const { bytesRead } = await files.get(handle.toString())!.read(data, 0, length, offset); if (!bytesRead) sftp.status(id, status.EOF); else sftp.data(id, data.subarray(0, bytesRead)); }));
  sftp.on('FSTAT', (id: number, handle: Buffer) => run(id, async () => sftp.attrs(id, attrs(await files.get(handle.toString())!.stat()))));
  sftp.on('CLOSE', (id: number, handle: Buffer) => run(id, async () => { const key = handle.toString(); if (files.has(key)) { await files.get(key)!.close(); files.delete(key); } dirs.delete(key); sftp.status(id, status.OK); }));
  sftp.on('MKDIR', (id: number, remote: string) => run(id, async () => { await fs.mkdir(local(remote)); sftp.status(id, status.OK); }));
  sftp.on('RMDIR', (id: number, remote: string) => run(id, async () => { await fs.rmdir(local(remote)); sftp.status(id, status.OK); }));
  sftp.on('REMOVE', (id: number, remote: string) => run(id, async () => { await fs.unlink(local(remote)); sftp.status(id, status.OK); }));
  sftp.on('SETSTAT', (id: number, remote: string, attr: { mode?: number }) => run(id, async () => { if (attr.mode !== undefined) await fs.chmod(local(remote), attr.mode); sftp.status(id, status.OK); }));
  sftp.on('RENAME', (id: number, oldPath: string, newPath: string) => run(id, async () => {
    try { await fs.lstat(local(newPath)); sftp.status(id, status.FAILURE); return; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await fs.rename(local(oldPath), local(newPath)); sftp.status(id, status.OK);
  }));
  sftp.on('EXTENDED', (id: number) => sftp.status(id, status.OP_UNSUPPORTED));
}
