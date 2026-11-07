import { describe, expect, it } from 'vitest';
import type { ProcessMemoryMetric } from '../shared/types';
import { compareProcesses, type ProcessSortDirection, type ProcessSortKey } from '../src/processSort';

const process = (pid: number, cpuPercent: number | null, residentBytes: number | null): ProcessMemoryMetric => ({ pid, cpuPercent, residentBytes, name: `worker-${pid}`, uid: 1000, memoryPercent: null, identity: String(pid) });
const sortedPids = (items: ProcessMemoryMetric[], key: ProcessSortKey, direction: ProcessSortDirection) => items.slice().sort((a, b) => compareProcesses(a, b, key, direction)).map(item => item.pid);

describe('process resource ordering', () => {
  it('sorts by the selected resource numerically, including multi-core CPU and zero use', () => {
    const items = [process(1, 0, 2048), process(2, 150.5, 10), process(3, 9.5, 0)];
    expect(sortedPids(items, 'cpuPercent', 'descending')).toEqual([2, 3, 1]);
    expect(sortedPids(items, 'cpuPercent', 'ascending')).toEqual([1, 3, 2]);
    expect(sortedPids(items, 'residentBytes', 'descending')).toEqual([1, 2, 3]);
    expect(sortedPids(items, 'residentBytes', 'ascending')).toEqual([3, 2, 1]);
  });

  it('places unknown or invalid measurements last in either direction and orders ties by PID', () => {
    const items = [process(8, null, null), process(7, NaN, Infinity), process(6, -1, -1), process(5, 20, 100), process(4, 20, 100), process(3, 0, 0)];
    for (const key of ['cpuPercent', 'residentBytes'] as const) {
      expect(sortedPids(items, key, 'descending')).toEqual([4, 5, 3, 6, 7, 8]);
      expect(sortedPids(items, key, 'ascending')).toEqual([3, 4, 5, 6, 7, 8]);
    }
  });
});
