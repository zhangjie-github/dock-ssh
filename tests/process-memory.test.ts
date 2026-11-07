import { describe, expect, it } from 'vitest';
import { METRICS_MAX_BYTES, PROCESS_MEMORY_LIMIT, parseMetricsSample } from '../electron/server-metrics';

function sample(processes: string, memory = 'MemTotal: 1024000 kB\nMemAvailable: 500000 kB') {
  return parseMetricsSample(`__DOCKSSH_METRICS_V1_PLATFORM__\nLinux\n__DOCKSSH_METRICS_V1_MEMORY__\n${memory}\n__DOCKSSH_METRICS_V1_PROCESSES__\n${processes}\n__DOCKSSH_METRICS_V1_END__\n`, 'process-session').metrics;
}
function records(lines: string[], total = lines.length, long = 0) {
  return [...lines.map(line => 'P\t' + line), `COUNT\t${total}`, `LONG\t${long}`, 'STATUS\tok'].join('\n');
}

describe('process memory snapshots', () => {
  it('converts KiB to bytes, sorts descending with a stable PID tie-break, and preserves Unicode and spaces', () => {
    const snapshot = sample(records(['50 1000 51200 数据库 worker', '9 0 256000 root service', '7 1001 256000 other', '6 0 0 kernel'])).processes!;
    expect(snapshot.items.map(item => item.pid)).toEqual([7, 9, 50, 6]);
    expect(snapshot.items[0]).toMatchObject({ uid: 1001, residentBytes: 262144000, memoryPercent: 25 });
    expect(snapshot.items[2].name).toBe('数据库 worker');
    expect(snapshot.items[3]).toMatchObject({ uid: 0, residentBytes: 0, memoryPercent: 0 });
    expect(snapshot).toMatchObject({ totalCount: 4, truncated: false, warnings: [] });
  });

  it('uses MemTotal even when MemAvailable is missing; leaves percentages unknown without total RAM', () => {
    const lines = records(['1 0 1024 init']);
    expect(sample(lines, 'MemTotal: 2048 kB').processes!.items[0].memoryPercent).toBe(50);
    expect(sample(lines, '').processes!.items[0].memoryPercent).toBeNull();
    expect(sample(lines, 'MemTotal: 0 kB').processes!.items[0].memoryPercent).toBeNull();
  });

  it('does not convert missing or unsafe RSS / UID into zero', () => {
    const snapshot = sample(records(['1 - - unreadable', '2 4294967296 9007199254740991 oversized', '3 0 1.5 fractional', '4 0 -1 negative'])).processes!;
    expect(snapshot.items).toHaveLength(4);
    expect(snapshot.items.every(item => item.residentBytes === null && item.memoryPercent === null)).toBe(true);
    expect(snapshot.items[0].uid).toBeNull();
    expect(snapshot.items[1].uid).toBeNull();
    expect(snapshot.warnings.join(' ')).toContain('无法读取');
  });

  it('rejects invalid PIDs and duplicate records and flags a partial result', () => {
    const snapshot = sample(records(['0 0 10 invalid', '-1 0 10 invalid', '9007199254740992 0 10 invalid', '22 0 10 valid', '22 0 20 duplicate', 'invalid record'])).processes!;
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0].pid).toBe(22);
    expect(snapshot.totalCount).toBe(6);
    expect(snapshot.warnings.join(' ')).toContain('无效或重复');
  });

  it('distinguishes a successful empty list from failed or incomplete command data', () => {
    expect(sample(records([])).processes).toEqual({ items: [], totalCount: 0, truncated: false, warnings: [] });
    for (const output of ['', 'STATUS\terror', 'P\t1 0 10 init', 'COUNT\t0\nLONG\t0', 'COUNT\t0\nLONG\t0\nSTATUS\tok\nSTATUS\terror', 'COUNT\t-1\nLONG\t0\nSTATUS\tok']) {
      const metrics = sample(output);
      expect(metrics.processes).toBeNull();
      expect(metrics.memory).not.toBeNull();
      expect(metrics.warnings.join(' ')).toContain('进程');
    }
  });

  it('honors remote truncation, limits retained rows, and warns about unexpected row loss', () => {
    const lines = Array.from({ length: PROCESS_MEMORY_LIMIT + 1 }, (_, index) => `${index + 1} 0 ${index} worker`);
    const snapshot = sample(records(lines)).processes!;
    expect(snapshot.items).toHaveLength(PROCESS_MEMORY_LIMIT);
    expect(snapshot.items[0].pid).toBe(PROCESS_MEMORY_LIMIT + 1);
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.totalCount).toBe(PROCESS_MEMORY_LIMIT + 1);
    expect(snapshot.warnings.join(' ')).toContain('最多展示');
    expect(sample(records(['1 0 1 init'], 2)).processes!.warnings.join(' ')).toContain('不完整');
  });

  it('keeps markers inside names inert and replaces terminal control characters', () => {
    const snapshot = sample(records(['1 0 10 __DOCKSSH_METRICS_V1_END__', '2 0 20 bad\u001bname'])).processes!;
    expect(snapshot.items[1].name).toBe('__DOCKSSH_METRICS_V1_END__');
    expect(snapshot.items[0].name).toBe('bad�name');
    expect(sample(records(['3 0 1 ' + 'x'.repeat(500)], 1, 1)).processes!.warnings.join(' ')).toContain('截短');
    expect(sample(records(['4 0 1 ' + 'x'.repeat(500)])).processes!.items[0].name.length).toBe(384);
  });

  it('keeps the existing full-channel byte limit and unsupported-system behavior', () => {
    expect(() => sample('x'.repeat(METRICS_MAX_BYTES))).toThrow('大小');
    expect(parseMetricsSample('__DOCKSSH_METRICS_V1_PLATFORM__\nDarwin\n__DOCKSSH_METRICS_V1_END__\n', 'session').metrics.processes).toBeNull();
  });

  it('accepts exact start-tick identities without treating identity lines as missing records', () => {
    const metrics = sample(records(['12 1000 10 worker', '13 1000 20 other']) + '\nI\t12\t18446744073709551615');
    expect(metrics.processes?.items.find(item => item.pid === 12)?.identity).toBe('18446744073709551615');
    expect(metrics.processes?.items.find(item => item.pid === 13)?.identity).toBeNull();
    expect(metrics.processes?.warnings).toEqual([]);
  });

  it('discards malformed, repeated and ambiguous identities instead of binding a different process', () => {
    for (const token of ['abc', '1;kill', '-1', '1.5', '1'.repeat(21), '123\textra']) {
      const snapshot = sample(records(['12 1000 10 worker']) + '\nI\t12\t' + token).processes!;
      expect(snapshot.items[0].identity).toBeNull();
      expect(snapshot.warnings.join(' ')).toContain('身份');
    }
    const repeated = sample(records(['12 1000 10 worker']) + '\nI\t12\t1\nI\t12\t2\nI\t12\t3').processes!;
    expect(repeated.items[0].identity).toBeNull();
    expect(sample(records(['12 1000 10 worker', '12 1000 10 replacement']) + '\nI\t12\t99').processes!.items[0].identity).toBeNull();
    expect(sample(records(['12 1000 10 bad\u001bname']) + '\nI\t12\t99').processes!.items[0].identity).toBeNull();
    expect(sample(records(['12 1000 10 ' + 'x'.repeat(500)]) + '\nI\t12\t99').processes!.items[0].identity).toBeNull();
  });
});
