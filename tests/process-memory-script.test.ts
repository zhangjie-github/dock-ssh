import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { METRICS_COMMAND, METRICS_MAX_BYTES, PROCESS_MEMORY_LIMIT, parseMetricsSample } from '../electron/server-metrics';

function shellPath() {
  if (process.platform !== 'win32') return '/bin/sh';
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
  const candidate = resolve(git.stdout?.trim() || '.', '../../..', 'bin/bash.exe');
  return existsSync(candidate) ? candidate : undefined;
}
const shell = shellPath();
const script = METRICS_COMMAND.slice("sh -c '".length, -1).replaceAll("'\\''", "'");
const base = `uname() { printf 'Linux\\n'; }
cat() { if [ "$1" = /proc/meminfo ]; then printf 'MemTotal: 1024000 kB\\nMemAvailable: 512000 kB\\n'; fi; }
df() { printf '/dev/test 1000 500 500 50%% /\\n'; }
`;

describe.skipIf(!shell)('fixed metrics shell script', () => {
  const run = (setup: string, scriptToRun = script, extraEnv: Record<string, string> = {}) => {
    const result = spawnSync(shell!, [], { input: base + setup + '\n' + scriptToRun, encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 2 * METRICS_MAX_BYTES, env: { ...process.env, ...extraEnv } });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    return { output: result.stdout, metrics: parseMetricsSample(result.stdout, 'script-session').metrics };
  };

  it('passes POSIX-shell syntax validation', () => {
    const result = spawnSync(shell!, ['-n'], { input: script, encoding: 'utf8', timeout: 5000, windowsHide: true });
    expect(result.status, result.stderr).toBe(0);
  });

  it('preserves ps/sort failure status while keeping system memory available', () => {
    for (const setup of [
      `ps() { printf '8 0 100 incomplete\\n'; return 1; }`,
      `ps() { printf '8 0 100 init\\n'; }; sort() { return 1; }`,
    ]) {
      const result = run(setup).metrics;
      expect(result.processes).toBeNull();
      expect(result.memory?.totalBytes).toBe(1024000 * 1024);
      expect(result.disks).toHaveLength(1);
    }
  });

  it('emits only the highest-RSS rows, total count and bounded records from the real pipeline', () => {
    const { metrics, output } = run(`ps() { awk 'BEGIN { for (i=1; i<=2001; i++) printf "%d 0 %d worker %d\\n", i, i, i }'; }`);
    expect(metrics.processes?.items).toHaveLength(PROCESS_MEMORY_LIMIT);
    expect(metrics.processes).toMatchObject({ totalCount: 2001, truncated: true });
    expect(metrics.processes?.items[0]).toMatchObject({ pid: 2001, residentBytes: 2001 * 1024 });
    expect(metrics.processes?.items.at(-1)?.pid).toBe(2);
    expect(Buffer.byteLength(output)).toBeLessThan(METRICS_MAX_BYTES);
  });

  it('prefixes marker-like names and flags overlong records', () => {
    const { metrics } = run(`ps() { printf '7 0 9 __DOCKSSH_METRICS_V1_END__\\n'; awk 'BEGIN { printf "8 0 10 "; for(i=0;i<500;i++) printf "x"; print "" }'; }`);
    expect(metrics.processes?.items).toHaveLength(2);
    expect(metrics.processes?.items[1].name).toBe('__DOCKSSH_METRICS_V1_END__');
    expect(metrics.processes?.warnings.join(' ')).toContain('截短');
  });

  it('reads identity from the matching proc record and ignores replaced, unreadable or malformed records', () => {
    const root = mkdtempSync(join(tmpdir(), 'dockssh-stat-'));
    const stat = (pid: number, name: string, identity: string, user = '18446744073709551000', system = '100') => {
      const tail = ['S', ...Array<string>(18).fill('0'), identity, '0', '0'];
      tail[11] = user; tail[12] = system;
      tail[13] = '999999'; tail[14] = '888888'; // Child ticks must not enter process CPU.
      return `${pid} (${name}) ${tail.join(' ')}\n`;
    };
    const files: Record<string, string> = {
      '11': stat(11, 'worker', '18446744073709551615'),
      '12': stat(12, 'a)b worker', '12345'),
      '13': stat(13, 'replacement', '555'),
      '14': stat(999, 'wrongpid', '444'),
      '15': stat(15, 'badtime', 'not-digits'),
      '16': stat(16, 'line\nbreak', '666'),
      '17': '17 (truncated) S 0 0\n',
      '19': stat(19, 'bad\u001bname', '777'),
      '20': stat(20, 'badcpu', '888', 'invalid'),
    };
    try {
      for (const [pid, contents] of Object.entries(files)) {
        mkdirSync(join(root, pid));
        writeFileSync(join(root, pid, 'stat'), contents);
      }
      const testScript = script.replace('statpath = "/proc/" pid "/stat"', 'statpath = ENVIRON["DOCKSSH_TEST_PROC"] "/" pid "/stat"');
      expect(testScript).not.toBe(script);
      const { metrics, output } = run(`ps() { printf '%s\\n' '11 0 100 worker' '12 0 90 a)b worker' '13 0 80 original' '14 0 70 wrongpid' '15 0 60 badtime' '16 0 50 line?break' '17 0 40 truncated' '18 0 30 missing' '20 0 10 badcpu'; printf '19 0 20 bad\\033name\\n'; }`, testScript, { DOCKSSH_TEST_PROC: root.replaceAll('\\', '/') });
      const items = metrics.processes!.items;
      expect(items).toHaveLength(10);
      expect(items.find(item => item.pid === 11)?.identity).toBe('18446744073709551615');
      expect(items.find(item => item.pid === 12)?.identity).toBe('12345');
      expect(items.filter(item => item.pid > 12 && item.pid < 20).every(item => item.identity === null)).toBe(true);
      expect(items.find(item => item.pid === 20)?.identity).toBe('888');
      expect(output.split('\n').filter(line => line.startsWith('C\t'))).toEqual(['C\t11\t18446744073709551000\t100', 'C\t12\t18446744073709551000\t100']);
      expect(items.every(item => item.cpuPercent === null)).toBe(true);
      expect(metrics.processes?.warnings.join(' ')).not.toContain('不完整');
    } finally {
      if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('dockssh-stat-')) throw new Error('Unsafe test cleanup path');
      rmSync(root, { recursive: true, force: true });
    }
  });
});
