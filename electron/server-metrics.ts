import type { DiskMetric, NetworkMetric, ServerMetrics } from '../shared/types';

/** Fixed, read-only command: it never includes connection names, paths or user input. */
const LINUX_METRICS_SCRIPT = `LC_ALL=C; export LC_ALL
printf '\\n__DOCKSSH_METRICS_V1_PLATFORM__\\n'
dockssh_platform=$(uname -s 2>/dev/null)
printf '%s\\n' "$dockssh_platform"
if [ "$dockssh_platform" != Linux ]; then
  printf '__DOCKSSH_METRICS_V1_END__\\n'
  exit 0
fi
printf '__DOCKSSH_METRICS_V1_UPTIME__\\n'
cat /proc/uptime 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_CPU__\\n'
awk '/^cpu/ { print; next } { exit }' /proc/stat 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_MEMORY__\\n'
cat /proc/meminfo 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_LOAD__\\n'
cat /proc/loadavg 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_NETWORK__\\n'
cat /proc/net/dev 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_ROUTE__\\n'
cat /proc/net/route 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_DISK__\\n'
df -Pk -l 2>/dev/null || df -Pk / 2>/dev/null || :
printf '\\n__DOCKSSH_METRICS_V1_END__\\n'`;

// The login shell may be fish/csh. Only the fixed literal is passed to POSIX sh.
export const METRICS_COMMAND = "sh -c '" + LINUX_METRICS_SCRIPT.replace(/'/g, "'\\''") + "'";

export const METRICS_TIMEOUT_MS = 8000;
export const METRICS_MAX_BYTES = 1024 * 1024;
export const METRICS_CACHE_MS = 1000;

export interface MetricsBaseline {
  uptime: number | null;
  cpu: bigint[] | null;
  cores: number | null;
  network: Map<string, { received: bigint; transmitted: bigint }>;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
function unsigned(value: string | undefined): number | null {
  if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const result = Number(value);
  return Number.isFinite(result) && result >= 0 ? result : null;
}
function counter(value: string | undefined): bigint | null {
  if (!value || !/^\d{1,30}$/.test(value)) return null;
  return BigInt(value);
}
function sections(output: string): Map<string, string> {
  if (Buffer.byteLength(output, 'utf8') > METRICS_MAX_BYTES) throw new Error('服务器监控输出超过大小限制。');
  const result = new Map<string, string>();
  const marker = /^__DOCKSSH_METRICS_V1_([A-Z]+)__\r?$/gm;
  let previous: { name: string; start: number } | undefined;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(output))) {
    if (previous) result.set(previous.name, output.slice(previous.start, match.index).trim());
    previous = { name: match[1], start: marker.lastIndex };
  }
  if (previous?.name !== 'END' || !result.has('PLATFORM')) throw new Error('服务器未返回完整的监控数据，可能不允许执行监控命令。');
  return result;
}

/** Parse procfs and POSIX df output; counter state never crosses a session boundary. */
export function parseMetricsSample(output: string, sessionId: string, previous?: MetricsBaseline, sampledAt = Date.now()): { metrics: ServerMetrics; baseline: MetricsBaseline } {
  const data = sections(output);
  const platform = (data.get('PLATFORM') ?? '').split(/\r?\n/)[0].slice(0, 128);
  if (!platform) throw new Error('无法识别服务器操作系统。');
  const metrics: ServerMetrics = { sessionId, sampledAt, status: platform === 'Linux' ? 'ok' : 'unsupported', platform, cpuPercent: null, cpuCores: null, loadAverage: null, uptimeSeconds: null, memory: null, swap: null, disks: [], interfaces: [], defaultInterface: null, warnings: [] };
  const baseline: MetricsBaseline = { uptime: null, cpu: null, cores: null, network: new Map() };
  if (platform !== 'Linux') return { metrics, baseline };

  baseline.uptime = unsigned(data.get('UPTIME')?.split(/\s+/)[0]);
  metrics.uptimeSeconds = baseline.uptime;
  if (baseline.uptime === null) metrics.warnings.push('无法读取运行时间，CPU 和网络速率暂不可计算。');
  const elapsed = baseline.uptime !== null && previous?.uptime !== null && previous?.uptime !== undefined ? baseline.uptime - previous.uptime : null;
  const validInterval = elapsed !== null && elapsed > 0 && elapsed <= 30;
  const cpuLines = (data.get('CPU') ?? '').split(/\r?\n/);
  const cpuLine = cpuLines.find(line => /^cpu\s/.test(line));
  const cpuFields = cpuLine?.trim().split(/\s+/).slice(1, 9);
  if (cpuFields && cpuFields.length >= 4) {
    const parsed = cpuFields.map(counter);
    if (parsed.every((value): value is bigint => value !== null)) baseline.cpu = [...parsed, ...Array<bigint>(8 - parsed.length).fill(0n)];
  }
  const cores = cpuLines.filter(line => /^cpu\d+\s/.test(line)).length;
  baseline.cores = metrics.cpuCores = cores > 0 ? cores : null;
  if (!baseline.cpu) metrics.warnings.push('无法读取 CPU 计数。');
  if (validInterval && baseline.cpu && previous?.cpu && baseline.cores === previous.cores && baseline.cpu.every((v, i) => v >= previous.cpu![i])) {
    const delta = baseline.cpu.map((v, i) => v - previous.cpu![i]);
    const total = delta.reduce((sum, value) => sum + value, 0n);
    const idle = delta[3] + delta[4];
    if (total > 0n && idle <= total) metrics.cpuPercent = clamp(Number(total - idle) / Number(total) * 100, 0, 100);
  }

  const memory = new Map<string, number>();
  for (const line of (data.get('MEMORY') ?? '').split(/\r?\n/)) {
    const match = /^([A-Za-z_]+):\s+(\d+)\s+kB\s*$/.exec(line);
    if (match) { const value = Number(match[2]) * 1024; if (Number.isFinite(value)) memory.set(match[1], value); }
  }
  const total = memory.get('MemTotal');
  let available = memory.get('MemAvailable');
  if (available === undefined && memory.has('MemFree')) {
    available = memory.get('MemFree')! + (memory.get('Buffers') ?? 0) + (memory.get('Cached') ?? 0) + (memory.get('SReclaimable') ?? 0) - (memory.get('Shmem') ?? 0);
    metrics.warnings.push('内核未提供 MemAvailable，内存使用量为兼容估算。');
  }
  if (total !== undefined && total > 0 && available !== undefined) {
    available = clamp(available, 0, total);
    metrics.memory = { totalBytes: total, availableBytes: available, usedBytes: total - available, usedPercent: (total - available) / total * 100 };
  } else metrics.warnings.push('无法读取内存使用量。');
  const swapTotal = memory.get('SwapTotal'), swapFree = memory.get('SwapFree');
  if (swapTotal !== undefined && swapFree !== undefined) { const used = clamp(swapTotal - swapFree, 0, swapTotal); metrics.swap = { totalBytes: swapTotal, usedBytes: used, usedPercent: swapTotal ? used / swapTotal * 100 : 0 }; }

  const load = (data.get('LOAD') ?? '').split(/\s+/).slice(0, 3).map(unsigned);
  if (load.length === 3 && load.every((v): v is number => v !== null)) metrics.loadAverage = load as [number, number, number];

  for (const line of (data.get('NETWORK') ?? '').split(/\r?\n/)) {
    const match = /^\s*([^\s:]+):\s*(.+)$/.exec(line);
    if (!match || match[1] === 'lo') continue;
    const fields = match[2].trim().split(/\s+/);
    if (fields.length < 16) continue;
    const received = counter(fields[0]), transmitted = counter(fields[8]);
    if (received === null || transmitted === null) continue;
    const name = match[1];
    baseline.network.set(name, { received, transmitted });
    const before = previous?.network.get(name);
    const validCounters = before && received >= before.received && transmitted >= before.transmitted;
    const item: NetworkMetric = { name, receivedBytes: Number(received), transmittedBytes: Number(transmitted), receiveBytesPerSecond: null, transmitBytesPerSecond: null };
    if (validInterval && validCounters) {
      const receiveRate = Number(received - before.received) / elapsed!;
      const transmitRate = Number(transmitted - before.transmitted) / elapsed!;
      item.receiveBytesPerSecond = Number.isFinite(receiveRate) ? receiveRate : null;
      item.transmitBytesPerSecond = Number.isFinite(transmitRate) ? transmitRate : null;
    }
    metrics.interfaces.push(item);
  }
  if (!metrics.interfaces.length) metrics.warnings.push('未读取到非回环网卡。');
  const routes = (data.get('ROUTE') ?? '').split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(fields => fields[1] === '00000000' && /^[0-9a-f]+$/i.test(fields[3] ?? '') && (parseInt(fields[3], 16) & 1) !== 0 && baseline.network.has(fields[0])).sort((a, b) => (Number(a[6]) || 0) - (Number(b[6]) || 0));
  metrics.defaultInterface = routes[0]?.[0] ?? metrics.interfaces[0]?.name ?? null;

  const seenMounts = new Set<string>();
  for (const line of (data.get('DISK') ?? '').split(/\r?\n/)) {
    const match = /^(.+?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)%\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const filesystem = match[1], totalBytes = Number(match[2]) * 1024, usedBytes = Number(match[3]) * 1024, availableBytes = Number(match[4]) * 1024;
    const mount = match[6].replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (!mount.startsWith('/') || totalBytes <= 0 || ![totalBytes, usedBytes, availableBytes].every(Number.isFinite) || seenMounts.has(mount)) continue;
    const disk: DiskMetric = { filesystem, mount, totalBytes, usedBytes: Math.min(usedBytes, totalBytes), availableBytes: Math.max(0, availableBytes), usedPercent: clamp(Number(match[5]), 0, 100) };
    metrics.disks.push(disk); seenMounts.add(mount);
  }
  if (!metrics.disks.length) metrics.warnings.push('无法读取本地文件系统容量。');
  return { metrics, baseline };
}
