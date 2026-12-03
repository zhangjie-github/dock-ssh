import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

/** GUI apps do not inherit the user's shell environment on macOS. */
export function resolveAgentPath(
  platform: NodeJS.Platform,
  configuredPath: string | undefined,
  environment: NodeJS.ProcessEnv,
  pathExists: (path: string) => boolean = existsSync,
  readLaunchctl: () => string | undefined = () => {
    try { return execFileSync('launchctl', ['getenv', 'SSH_AUTH_SOCK'], { encoding: 'utf8', timeout: 1500, windowsHide: true }).trim(); }
    catch { return undefined; }
  },
): string | undefined {
  if (configuredPath) return configuredPath;
  if (environment.SSH_AUTH_SOCK) return environment.SSH_AUTH_SOCK;
  if (platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  if (platform === 'darwin') {
    const candidate = readLaunchctl()?.trim();
    if (candidate && !candidate.includes('\0') && pathExists(candidate)) return candidate;
  }
  return undefined;
}
