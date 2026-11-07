import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildProcessTerminationCommand, parseProcessTermination } from '../electron/process-control';

const git = process.platform === 'win32' ? spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }) : null;
const candidate = process.platform === 'win32' ? resolve(git?.stdout?.trim() || '.', '../../..', 'bin/bash.exe') : '/bin/sh';
const shell = existsSync(candidate) ? candidate : undefined;
const command = buildProcessTerminationCommand(202, '100202');
const source = command.slice("sh -c '".length, -1).replaceAll("'\\''", "'");
// Always replace the proc file and stub kill. These tests never signal an OS PID.
const script = source.replaceAll('"/proc/$dockssh_pid/stat"', '"/dev/null"').replaceAll('"/proc/$dockssh_pid"', '"/"');
const stat = (ticks = '100202', state = 'S') => `202 (test ) worker) ${state} ${Array(18).fill('0').join(' ')} ${ticks} 1 2`;
function run(text: string, killExit = 0, readExit = 0) {
  const input = `uname() { printf 'Linux\\n'; }\nread() { dockssh_stat='${text}'; return ${readExit}; }\nkill() { printf 'TEST_SIGNAL %s\\n' "$*"; return ${killExit}; }\n` + script;
  const result = spawnSync(shell!, [], { input, encoding: 'utf8', timeout: 5000, windowsHide: true });
  expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}
describe.skipIf(!shell)('termination shell checks with a stubbed signal boundary', () => {
  it('passes shell syntax checks and sends exactly one TERM to the verified PID', () => {
    expect(spawnSync(shell!, ['-n'], { input: source, encoding: 'utf8', windowsHide: true }).status).toBe(0);
    const output = run(stat());
    expect(output.match(/TEST_SIGNAL/g)).toHaveLength(1);
    expect(output).toContain('TEST_SIGNAL -TERM 202');
    expect(parseProcessTermination(output, 202, '100202')).toEqual({ status: 'signalled' });
  });
  it('never calls kill for changed identity, unreadable or malformed stat, or an exited process', () => {
    for (const [text, readExit, status] of [[stat('100203'), 0, 'changed'], ['malformed', 0, 'unavailable'], [stat(), 1, 'denied'], [stat('100202', 'Z'), 0, 'exited']] as const) {
      const output = run(text, 0, readExit);
      expect(output).not.toContain('TEST_SIGNAL'); expect(output).toContain('\t' + status);
    }
  });
  it('reports a denied signal instead of a successful exit', () => {
    const output = run(stat(), 1);
    expect(output.match(/TEST_SIGNAL/g)).toHaveLength(1);
    expect(() => parseProcessTermination(output, 202, '100202')).toThrow('权限不足');
  });
});
