import { describe, expect, it } from 'vitest';
import { METRICS_COMMAND, METRICS_MAX_BYTES, parseMetricsSample } from '../electron/server-metrics';

function output(overrides: Record<string, string> = {}): string {
  const sections: Record<string, string> = {
    PLATFORM: 'Linux', UPTIME: '100.00 200.00',
    CPU: 'cpu 100 20 30 800 10 5 5 30 80 10\ncpu0 50 10 15 400 5 2 3 15\ncpu1 50 10 15 400 5 3 2 15',
    MEMORY: 'MemTotal: 10000 kB\nMemFree: 1000 kB\nMemAvailable: 4000 kB\nBuffers: 200 kB\nCached: 1000 kB\nSReclaimable: 100 kB\nShmem: 50 kB\nSwapTotal: 2000 kB\nSwapFree: 1500 kB',
    LOAD: '0.10 0.20 0.30 1/100 1234',
    NETWORK: 'Inter-| Receive | Transmit\n lo: 500 1 0 0 0 0 0 0 500 1 0 0 0 0 0 0\n eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0\n eth1: 3000 1 0 0 0 0 0 0 4000 1 0 0 0 0 0 0',
    ROUTE: 'Iface Destination Gateway Flags RefCnt Use Metric Mask\neth1 00000000 01020304 0003 0 0 100 00000000\neth0 00000000 01020304 0003 0 0 10 00000000',
    DISK: 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 10000 6000 3000 67% /\n/dev/sdb1 20000 4000 16000 20% /data disk',
    PROCESSES: 'COUNT\t0\nLONG\t0\nSTATUS\tok',
    ...overrides,
  };
  return Object.entries(sections).map(([name, content]) => `__DOCKSSH_METRICS_V1_${name}__\n${content}\n`).join('') + '__DOCKSSH_METRICS_V1_END__\n';
}

describe('Linux server metrics parsing', () => {
  it('reports capacities immediately while CPU and per-interface rates need a second sample', () => {
    const { metrics } = parseMetricsSample(output(), 'session', undefined, 123);
    expect(metrics).toMatchObject({ sessionId: 'session', sampledAt: 123, cpuPercent: null, cpuCores: 2, uptimeSeconds: 100, loadAverage: [0.1, 0.2, 0.3], defaultInterface: 'eth0' });
    expect(metrics.memory).toEqual({ totalBytes: 10240000, usedBytes: 6144000, availableBytes: 4096000, usedPercent: 60 });
    expect(metrics.swap?.usedPercent).toBe(25);
    expect(metrics.interfaces.map(i => i.name)).toEqual(['eth0', 'eth1']);
    expect(metrics.interfaces.every(i => i.receiveBytesPerSecond === null)).toBe(true);
    expect(metrics.disks[0].usedPercent).toBe(67); // df accounts for reserved blocks.
    expect(metrics.disks[1].mount).toBe('/data disk');
    expect(metrics.warnings).toEqual([]);
  });
  it('computes CPU from first eight counters only and rates using remote monotonic time', () => {
    const first = parseMetricsSample(output(), 'session');
    const second = parseMetricsSample(output({ UPTIME: '105.00 210.00', CPU: 'cpu 120 20 40 860 20 5 5 30 80000 10000\ncpu0 0\ncpu1 0', NETWORK: 'eth0: 6120 1 0 0 0 0 0 0 12240 1 0 0 0 0 0 0' }), 'session', first.baseline);
    expect(second.metrics.cpuPercent).toBe(30);
    expect(second.metrics.interfaces[0]).toMatchObject({ receiveBytesPerSecond: 1024, transmitBytesPerSecond: 2048 });
  });
  it.each(['100.00 0', '99.00 0', '131.00 0'])('re-baselines when remote time is unchanged, reset or stale (%s)', uptime => {
    const first = parseMetricsSample(output(), 'session');
    const next = parseMetricsSample(output({ UPTIME: uptime }), 'session', first.baseline);
    expect(next.metrics.cpuPercent).toBeNull();
    expect(next.metrics.interfaces[0].receiveBytesPerSecond).toBeNull();
  });
  it('does not convert a decreasing iowait counter or CPU hotplug into a false utilization', () => {
    const first = parseMetricsSample(output(), 'session');
    const decreased = parseMetricsSample(output({ UPTIME: '105 0', CPU: 'cpu 120 20 40 860 9 5 5 30\ncpu0 0\ncpu1 0' }), 'session', first.baseline);
    expect(decreased.metrics.cpuPercent).toBeNull();
    const hotplug = parseMetricsSample(output({ UPTIME: '105 0', CPU: 'cpu 120 20 40 860 20 5 5 30\ncpu0 0' }), 'session', first.baseline);
    expect(hotplug.metrics.cpuPercent).toBeNull();
  });
  it('handles new interfaces and counter resets independently, without aggregating virtual traffic', () => {
    const first = parseMetricsSample(output(), 'session');
    const next = parseMetricsSample(output({ UPTIME: '105 0', NETWORK: 'eth0: 500 1 0 0 0 0 0 0 4000 1 0 0 0 0 0 0\nveth0: 100 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0' }), 'session', first.baseline);
    expect(next.metrics.interfaces).toHaveLength(2);
    expect(next.metrics.interfaces.every(i => i.receiveBytesPerSecond === null && i.transmitBytesPerSecond === null)).toBe(true);
  });
  it('keeps large byte counters precise when calculating deltas', () => {
    const big = 10000000000000000000n;
    const network = (n: bigint) => `eth0: ${n} 1 0 0 0 0 0 0 ${n} 1 0 0 0 0 0 0`;
    const first = parseMetricsSample(output({ NETWORK: network(big) }), 'session');
    const next = parseMetricsSample(output({ UPTIME: '105 0', NETWORK: network(big + 5n) }), 'session', first.baseline);
    expect(next.metrics.interfaces[0].receiveBytesPerSecond).toBe(1);
  });
  it('estimates legacy available memory and explains the fallback', () => {
    const metrics = parseMetricsSample(output({ MEMORY: 'MemTotal: 10000 kB\nMemFree: 1000 kB\nBuffers: 200 kB\nCached: 1000 kB\nSReclaimable: 100 kB\nShmem: 50 kB' }), 'session').metrics;
    expect(metrics.memory?.availableBytes).toBe(2250 * 1024);
    expect(metrics.warnings.join(' ')).toContain('兼容估算');
    expect(metrics.swap).toBeNull();
  });
  it('distinguishes missing data from reported zero and does not fake unavailable metrics', () => {
    const metrics = parseMetricsSample(output({ CPU: '', MEMORY: '', LOAD: '', NETWORK: '', DISK: '', UPTIME: '' }), 'session').metrics;
    expect(metrics.cpuPercent).toBeNull(); expect(metrics.memory).toBeNull(); expect(metrics.swap).toBeNull();
    expect(metrics.disks).toEqual([]); expect(metrics.interfaces).toEqual([]); expect(metrics.loadAverage).toBeNull();
    expect(metrics.warnings.length).toBeGreaterThanOrEqual(4);
    const noSwap = parseMetricsSample(output({ MEMORY: 'MemTotal: 100 kB\nMemAvailable: 100 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB' }), 'session').metrics;
    expect(noSwap.swap).toEqual({ totalBytes: 0, usedBytes: 0, usedPercent: 0 });
    expect(noSwap.memory?.usedPercent).toBe(0);
  });
  it('returns unsupported OS without issuing Linux-looking measurements', () => {
    const metrics = parseMetricsSample('__DOCKSSH_METRICS_V1_PLATFORM__\nDarwin\n__DOCKSSH_METRICS_V1_END__\n', 'session').metrics;
    expect(metrics.status).toBe('unsupported'); expect(metrics.platform).toBe('Darwin');
    expect(metrics.cpuPercent).toBeNull(); expect(metrics.interfaces).toEqual([]);
  });
  it('rejects truncated or unframed command responses and excessive output', () => {
    expect(() => parseMetricsSample('permission denied', 'session')).toThrow('完整');
    expect(() => parseMetricsSample(output().replace('__DOCKSSH_METRICS_V1_END__', ''), 'session')).toThrow('完整');
    expect(() => parseMetricsSample('x'.repeat(METRICS_MAX_BYTES + 1), 'session')).toThrow('大小');
  });
  it('decodes escaped mount names and ignores invalid df or network rows', () => {
    const metrics = parseMetricsSample(output({ DISK: '/dev/sda1 100 20 80 20% /data\\040disk\ninvalid\n/dev/sdb 0 0 0 0% /zero', NETWORK: 'eth0: NaN 0 0 0 0 0 0 0 5 0 0 0 0 0 0 0' }), 'session').metrics;
    expect(metrics.disks).toHaveLength(1); expect(metrics.disks[0].mount).toBe('/data disk');
    expect(metrics.interfaces).toEqual([]);
  });
  it('uses an explicitly quoted POSIX shell command with no sudo or user input', () => {
    expect(METRICS_COMMAND.startsWith("sh -c '")).toBe(true);
    expect(METRICS_COMMAND.endsWith("'")).toBe(true);
    expect(METRICS_COMMAND).toContain('df -Pk -l');
    expect(METRICS_COMMAND).not.toContain('sudo');
  });
});
