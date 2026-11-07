import type { ProcessMemoryMetric } from '../shared/types';

export type ProcessSortKey = 'cpuPercent' | 'residentBytes';
export type ProcessSortDirection = 'ascending' | 'descending';

/** Keep unavailable measurements last in either direction and ties stable by PID. */
export function compareProcesses(a: ProcessMemoryMetric, b: ProcessMemoryMetric, key: ProcessSortKey, direction: ProcessSortDirection): number {
  const first = a[key], second = b[key];
  const firstKnown = first != null && Number.isFinite(first) && first >= 0;
  const secondKnown = second != null && Number.isFinite(second) && second >= 0;
  if (firstKnown !== secondKnown) return firstKnown ? -1 : 1;
  if (firstKnown && secondKnown && first !== second) return direction === 'ascending' ? first - second : second - first;
  return a.pid - b.pid;
}
