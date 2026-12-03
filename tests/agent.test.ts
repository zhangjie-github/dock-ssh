import { describe, expect, it, vi } from 'vitest';
import { resolveAgentPath } from '../electron/agent';

describe('SSH Agent resolution', () => {
  it('prefers an explicit path and the inherited environment', () => {
    const read = vi.fn(() => '/from-launchctl');
    expect(resolveAgentPath('darwin', '/configured', { SSH_AUTH_SOCK: '/inherited' }, () => true, read)).toBe('/configured');
    expect(resolveAgentPath('darwin', undefined, { SSH_AUTH_SOCK: '/inherited' }, () => true, read)).toBe('/inherited');
    expect(read).not.toHaveBeenCalled();
  });

  it('uses launchctl only when the macOS socket exists', () => {
    expect(resolveAgentPath('darwin', undefined, {}, () => true, () => '  /tmp/agent.sock\n')).toBe('/tmp/agent.sock');
    expect(resolveAgentPath('darwin', undefined, {}, () => false, () => '/tmp/agent.sock')).toBeUndefined();
    expect(resolveAgentPath('darwin', undefined, {}, () => true, () => '')).toBeUndefined();
  });

  it('keeps Windows and Linux behavior unchanged', () => {
    expect(resolveAgentPath('win32', undefined, {}, () => false, () => { throw new Error('must not run'); })).toBe('\\\\.\\pipe\\openssh-ssh-agent');
    expect(resolveAgentPath('linux', undefined, {}, () => false, () => { throw new Error('must not run'); })).toBeUndefined();
  });
});
