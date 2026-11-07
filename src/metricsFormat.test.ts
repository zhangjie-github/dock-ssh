import { describe, expect, it } from 'vitest';
import { formatMetricBytes, formatMetricPercent, formatMetricRate, formatUptime } from './metricsFormat';

describe('server metric labels', () => {
  it('keeps unavailable values distinct from actual zero counters', () => {
    expect(formatMetricBytes(null)).toBe('—');
    expect(formatMetricBytes(Number.NaN)).toBe('—');
    expect(formatMetricBytes(-1)).toBe('—');
    expect(formatMetricBytes(0)).toBe('0 B');
    expect(formatMetricRate(null)).toBe('采样中');
    expect(formatMetricRate(0)).toBe('0 B/s');
    expect(formatMetricPercent(null)).toBe('—');
    expect(formatMetricPercent(0)).toBe('0.0%');
  });
  it('uses binary units for capacity and bytes per second for interface traffic', () => {
    expect(formatMetricBytes(1024)).toBe('1.0 KiB');
    expect(formatMetricBytes(3 * 1024 ** 3)).toBe('3.0 GiB');
    expect(formatMetricRate(2.5 * 1024 ** 2)).toBe('2.5 MiB/s');
    expect(formatMetricPercent(100.5)).toBe('100.0%');
  });
  it('handles uptime without mistaking missing readings for a reboot', () => {
    expect(formatUptime(undefined)).toBe('—');
    expect(formatUptime(0)).toBe('0 分钟');
    expect(formatUptime(3660)).toBe('1 小时 1 分钟');
    expect(formatUptime(2 * 86400 + 3 * 3600)).toBe('2 天 3 小时');
  });
});
