import type { DiskMetric, NetworkMetric, ProcessMemoryMetric, ProcessMemorySnapshot, ServerMetrics } from '../shared/types';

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
printf '\\n__DOCKSSH_METRICS_V1_PROCESSES__\\n'
if dockssh_processes=$(ps -e -o pid= -o uid= -o rss= -o comm= 2>/dev/null) &&
   dockssh_processes=$(printf '%s\\n' "$dockssh_processes" | sort -k3,3nr -k1,1n 2>/dev/null); then
  if printf '%s\\n' "$dockssh_processes" | awk '
    function identity(pid, name, statpath, statline, tail, fields, statname, readok) {
      if (pid !~ /^[1-9][0-9]*$/ || length(pid) > 10 || pid + 0 > 2147483647 ||
          name == "" || name ~ /[[:cntrl:]]/) return
      statpath = "/proc/" pid "/stat"
      readok = (getline statline < statpath)
      close(statpath)
      if (readok != 1 || index(statline, pid " (") != 1) return
      tail = statline
      sub(/^.*\\) /, "", tail)
      if (tail == statline || split(tail, fields, /[ \\t]+/) < 20 ||
          fields[1] !~ /^[A-Za-z]$/ || fields[20] !~ /^[0-9]+$/ || length(fields[20]) > 20) return
      statname = substr(statline, length(pid) + 3, length(statline) - length(tail) - length(pid) - 4)
      if (statname != name) return
      printf "I\\t%s\\t%s\\n", pid, fields[20]
      if (fields[12] ~ /^[0-9]+$/ && length(fields[12]) <= 30 &&
          fields[13] ~ /^[0-9]+$/ && length(fields[13]) <= 30)
        printf "C\\t%s\\t%s\\t%s\\n", pid, fields[12], fields[13]
    }
    NF {
      count++
      if (count <= 2000) {
        if (length($0) > 384) shortened++
        printf "P\\t%s\\n", substr($0, 1, 384)
        if (length($0) <= 384) {
          process_name = $0
          sub(/^[ \\t]*[^ \\t]+[ \\t]+[^ \\t]+[ \\t]+[^ \\t]+[ \\t]+/, "", process_name)
          identity($1, process_name)
        }
      }
    }
    END { printf "COUNT\\t%d\\nLONG\\t%d\\n", count, shortened }
  ' 2>/dev/null; then
    printf 'STATUS\\tok\\n'
  else
    printf 'STATUS\\terror\\n'
  fi
else
  printf 'STATUS\\terror\\n'
fi
unset dockssh_processes
printf '\\n__DOCKSSH_METRICS_V1_END__\\n'`;

// The login shell may be fish/csh. Only the fixed literal is passed to POSIX sh.
export const METRICS_COMMAND = "sh -c '" + LINUX_METRICS_SCRIPT.replace(/'/g, "'\\''") + "'";

export const METRICS_TIMEOUT_MS = 8000;
export const METRICS_MAX_BYTES = 1024 * 1024;
export const METRICS_CACHE_MS = 1000;
export const PROCESS_MEMORY_LIMIT = 2000;

export interface MetricsBaseline {
  sessionId: string;
  uptime: number | null;
  cpu: bigint[] | null;
  cores: number | null;
  network: Map<string, { received: bigint; transmitted: bigint }>;
  processes: Map<number, { identity: string; user: bigint; system: bigint }>;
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
function safeInteger(value: string | undefined, maximum = Number.MAX_SAFE_INTEGER): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= maximum ? parsed : null;
}

/** Every record is prefixed, so process names cannot become metrics section markers. */
function processMemory(data: string | undefined, totalMemory: number | undefined, baseline: MetricsBaseline, previous: MetricsBaseline | undefined, cpuTotalDelta: bigint | null): ProcessMemorySnapshot | null {
  if (data === undefined) return null;
  const lines = data.split(/\r?\n/);
  const statuses = lines.filter(line => line.startsWith('STATUS\t'));
  const counts = lines.filter(line => line.startsWith('COUNT\t'));
  const shortened = lines.filter(line => line.startsWith('LONG\t'));
  if (statuses.length !== 1 || statuses[0] !== 'STATUS\tok' || counts.length !== 1 || shortened.length !== 1) return null;
  const totalCount = safeInteger(counts[0].slice(6)), longCount = safeInteger(shortened[0].slice(5));
  if (totalCount === null || longCount === null) return null;
  const records = lines.filter(line => line.startsWith('P\t'));
  const identities = lines.filter(line => line.startsWith('I\t'));
  const cpuRecords = lines.filter(line => line.startsWith('C\t'));
  const cpuMap = new Map<number, { user: bigint; system: bigint } | null>();
  let invalidCpu = 0;
  for (const line of cpuRecords) {
    const match = /^C\t([1-9][0-9]{0,9})\t([0-9]{1,30})\t([0-9]{1,30})$/.exec(line);
    const pid = safeInteger(line.split('\t')[1], 0x7fffffff);
    if (!match || pid === null || pid === 0 || cpuMap.has(pid)) {
      invalidCpu++;
      if (pid !== null) cpuMap.set(pid, null);
    } else cpuMap.set(pid, { user: BigInt(match[2]), system: BigInt(match[3]) });
  }
  const identityMap = new Map<number, string | null>();
  let invalidIdentity = 0;
  for (const line of identities) {
    const match = /^I\t([1-9][0-9]{0,9})\t([0-9]{1,20})$/.exec(line);
    const candidatePid = safeInteger(line.split('\t')[1], 0x7fffffff);
    if (!match || candidatePid === null || candidatePid === 0 || identityMap.has(candidatePid)) {
      invalidIdentity++;
      // An invalid or duplicate token cannot restore a previously rejected identity.
      if (candidatePid !== null) identityMap.set(candidatePid, null);
    } else identityMap.set(candidatePid, match[2]);
  }
  const metadataLines = statuses.length + counts.length + shortened.length;
  const warnings: string[] = [];
  if (records.length !== Math.min(totalCount, PROCESS_MEMORY_LIMIT) || lines.length !== records.length + identities.length + cpuRecords.length + metadataLines) warnings.push('部分进程记录缺失或格式无效，列表可能不完整。');
  const items: ProcessMemoryMetric[] = [];
  const pids = new Set<number>();
  const duplicatePids = new Set<number>();
  let invalid = 0, unknown = 0;
  for (const line of records) {
    const match = /^P\t\s*(\S+)\s+(\S+)\s+(\S+)(?:[ \t]+(.*))?$/.exec(line);
    if (!match) { invalid++; continue; }
    const pid = safeInteger(match[1], 0x7fffffff);
    if (pid === null || pid === 0 || pids.has(pid)) { if (pid !== null && pids.has(pid)) duplicatePids.add(pid); invalid++; continue; }
    const uid = safeInteger(match[2], 0xffffffff);
    const rss = safeInteger(match[3], Math.floor(Number.MAX_SAFE_INTEGER / 1024));
    const residentBytes = rss === null ? null : rss * 1024;
    const name = (match[4] ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '�').trim().slice(0, 384);
    if (uid === null || residentBytes === null || !name) unknown++;
    pids.add(pid);
    const rawName = match[4] ?? '';
    const identity = rawName === name && name.length > 0 ? identityMap.get(pid) ?? null : null;
    items.push({ pid, uid, name: name || '（未知）', residentBytes, identity, cpuPercent: null,
      memoryPercent: residentBytes !== null && totalMemory !== undefined && Number.isSafeInteger(totalMemory) && totalMemory > 0 ? residentBytes / totalMemory * 100 : null });
  }
  for (const item of items) if (duplicatePids.has(item.pid)) item.identity = null;
  items.sort((a, b) => (b.residentBytes ?? -1) - (a.residentBytes ?? -1) || a.pid - b.pid);
  const truncated = totalCount > PROCESS_MEMORY_LIMIT || items.length > PROCESS_MEMORY_LIMIT;
  if (invalid) warnings.push(`${invalid} 条进程记录无效或重复，未展示这些记录。`);
  if (invalidIdentity) warnings.push('部分进程身份信息无效，无法对这些进程执行结束操作。');
  if (invalidCpu) warnings.push('部分进程 CPU 计数无效，相关占用率暂不可用。');
  if (unknown) warnings.push(`${unknown} 个进程存在无法读取的字段，以 — 或未知显示。`);
  if (longCount) warnings.push(`${longCount} 个进程名称过长，已截短显示。`);
  if (truncated) warnings.push(`最多展示内存占用最高的 ${PROCESS_MEMORY_LIMIT} 个进程。`);
  const retained = items.slice(0, PROCESS_MEMORY_LIMIT);
  for (const item of retained) {
    const current = cpuMap.get(item.pid);
    if (!item.identity || !current) continue;
    baseline.processes.set(item.pid, { identity: item.identity, ...current });
    const before = previous?.processes.get(item.pid);
    if (cpuTotalDelta === null || !baseline.cores || !before || before.identity !== item.identity ||
        current.user < before.user || current.system < before.system) continue;
    // Normalize aggregate ticks to one logical CPU = 100%, as in top's Irix mode.
    // Do not count cutime/cstime or guest ticks a second time.
    const percent = Number(current.user - before.user + current.system - before.system) / Number(cpuTotalDelta) * baseline.cores * 100;
    if (Number.isFinite(percent) && percent >= 0) item.cpuPercent = percent;
  }
  return { items: retained, totalCount, truncated, warnings };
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
  if (previous?.sessionId !== sessionId) previous = undefined;
  const data = sections(output);
  const platform = (data.get('PLATFORM') ?? '').split(/\r?\n/)[0].slice(0, 128);
  if (!platform) throw new Error('无法识别服务器操作系统。');
  const metrics: ServerMetrics = { sessionId, sampledAt, status: platform === 'Linux' ? 'ok' : 'unsupported', platform, cpuPercent: null, cpuCores: null, loadAverage: null, uptimeSeconds: null, memory: null, swap: null, disks: [], interfaces: [], defaultInterface: null, processes: null, warnings: [] };
  const baseline: MetricsBaseline = { sessionId, uptime: null, cpu: null, cores: null, network: new Map(), processes: new Map() };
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
  let cpuTotalDelta: bigint | null = null;
  if (validInterval && baseline.cpu && previous?.cpu && baseline.cores === previous.cores && baseline.cpu.every((v, i) => v >= previous.cpu![i])) {
    const delta = baseline.cpu.map((v, i) => v - previous.cpu![i]);
    const total = delta.reduce((sum, value) => sum + value, 0n);
    const idle = delta[3] + delta[4];
    if (total > 0n && idle <= total) {
      cpuTotalDelta = total;
      metrics.cpuPercent = clamp(Number(total - idle) / Number(total) * 100, 0, 100);
    }
  }

  const memory = new Map<string, number>();
  for (const line of (data.get('MEMORY') ?? '').split(/\r?\n/)) {
    const match = /^([A-Za-z_]+):\s+(\d+)\s+kB\s*$/.exec(line);
    if (match) { const value = Number(match[2]) * 1024; if (Number.isFinite(value)) memory.set(match[1], value); }
  }
  const total = memory.get('MemTotal');
  metrics.processes = processMemory(data.get('PROCESSES'), total, baseline, previous, cpuTotalDelta);
  if (metrics.processes === null) metrics.warnings.push('无法读取进程内存；服务器可能缺少兼容的 ps / sort / awk 命令，或当前账号无权读取。');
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
