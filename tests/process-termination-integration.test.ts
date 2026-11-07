import { afterEach, describe, expect, it } from 'vitest';
import { SSHEngine } from '../electron/ssh-engine';
import type { AppEvent, ServerMetrics, WorkerConnect } from '../shared/types';
import { createSSHFixture, fixtureFingerprint, fixtureProcessIdentity, type SSHFixtureOptions } from './helpers/ssh-fixture';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!test()) { if (Date.now() > deadline) throw new Error('Timed out waiting for process termination fixture'); await delay(10); }
}

describe('process termination over an isolated SSH exec channel', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setup(options: SSHFixtureOptions = { metrics: true }) {
    const fixture = await createSSHFixture(options);
    const events: AppEvent[] = [];
    const engine = new SSHEngine(event => events.push(event));
    cleanups.push(async () => { await engine.dispose(); await fixture.close(); });
    const connect = async (sessionId = 'process-session') => {
      const request: WorkerConnect = { sessionId, profile: fixture.profile, credentials: { password: 'fixture-password' }, knownHosts: [{ host: fixture.profile.host, port: fixture.port, fingerprint: fixtureFingerprint, addedAt: '' }] };
      await engine.execute('connect', request);
      await until(() => events.some(event => event.type === 'session-state' && event.sessionId === sessionId && event.status === 'connected'));
    };
    await connect();
    const sample = (sessionId = 'process-session') => engine.execute('metrics.sample', { sessionId }) as Promise<ServerMetrics>;
    await sample();
    let requests = 0;
    const terminate = (pid = 202, overrides: Record<string, unknown> = {}) => engine.execute('process.terminate', { sessionId: 'process-session', pid, identity: fixtureProcessIdentity(pid), requestId: `terminate-${++requests}`, ...overrides });
    const output = () => Buffer.concat(events.filter(event => event.type === 'terminal-data').map(event => Buffer.from(event.data, 'base64'))).toString('utf8');
    return { fixture, engine, events, connect, sample, terminate, output };
  }

  it('sends one graceful request, deduplicates the request ID and refreshes the process snapshot without typing into the terminal', async () => {
    const { fixture, engine, sample, terminate, output } = await setup({ metrics: true, processTerminationDelayMs: 100 });
    const results = await Promise.all([terminate(202, { requestId: 'same-request' }), terminate(202, { requestId: 'same-request' })]);
    expect(results).toEqual([{ status: 'signalled' }, { status: 'signalled' }]);
    expect(await terminate(202, { requestId: 'same-request' })).toEqual({ status: 'signalled' });
    expect(fixture.processTerminations).toHaveLength(1);
    expect(fixture.processTerminations[0]).toMatchObject({ connectionId: 1, pid: 202, identity: fixtureProcessIdentity(202) });
    expect(fixture.processTerminations[0].command).toContain('TERM');
    expect(fixture.processTerminations[0].command).not.toContain('SIGKILL');
    expect((await sample()).processes?.items.some(process => process.pid === 202)).toBe(false);
    expect(fixture.metricsRequests).toBe(2);
    expect(fixture.terminalInputs).toEqual([]);
    await engine.execute('session.input', { sessionId: 'process-session', data: 'termination-keeps-terminal\r' });
    await until(() => output().includes('termination-keeps-terminal'));
    expect(fixture.terminalInputs.join('')).toBe('termination-keeps-terminal\r');
    await until(() => fixture.activeTerminationChannels === 0);
  });

  it('keeps the action bound to the requested SSH session', async () => {
    const { fixture, connect, sample, terminate } = await setup();
    await connect('other-session');
    await sample('other-session');
    expect(await terminate(202, { sessionId: 'other-session' })).toEqual({ status: 'signalled' });
    expect(fixture.processTerminations[0]).toMatchObject({ connectionId: 2, pid: 202 });
    expect((await sample()).processes?.items.some(process => process.pid === 202)).toBe(true);
    expect((await sample('other-session')).processes?.items.some(process => process.pid === 202)).toBe(false);
  });

  it('reports denied permissions and permits a new explicit retry without escalating privileges', async () => {
    const options: SSHFixtureOptions = { metrics: true, processTerminationMode: 'denied' };
    const { fixture, sample, terminate } = await setup(options);
    await expect(terminate()).rejects.toThrow(/权限/);
    expect((await sample()).processes?.items.some(process => process.pid === 202)).toBe(true);
    options.processTerminationMode = 'signalled';
    expect(await terminate()).toEqual({ status: 'signalled' });
    expect(fixture.processTerminations).toHaveLength(2);
    expect(fixture.processTerminations.every(request => !request.command.includes('sudo'))).toBe(true);
  });

  it.each([
    ['changed', /身份|变化|复用/],
    ['unavailable', /读取|核对|身份/],
    ['unsupported', /支持|系统/],
  ] as const)('does not claim success for a %s target', async (mode, message) => {
    const { fixture, sample, terminate } = await setup({ metrics: true, processTerminationMode: mode });
    await expect(terminate()).rejects.toThrow(message);
    expect((await sample()).processes?.items.some(process => process.pid === 202)).toBe(true);
    expect(fixture.processTerminations).toHaveLength(1);
  });

  it('reports an already exited process without claiming that it sent a signal', async () => {
    const { terminate } = await setup({ metrics: true, processTerminationMode: 'exited' });
    expect(await terminate()).toEqual({ status: 'exited' });
  });

  it('rejects group/system PIDs and malformed identities before opening an exec channel', async () => {
    const { fixture, terminate } = await setup();
    for (const pid of [0, 1, -1, 1.5, 0x80000000]) await expect(terminate(pid)).rejects.toThrow();
    for (const identity of ['', 'x', '123; echo unexpected', '-1']) await expect(terminate(202, { identity })).rejects.toThrow();
    expect(fixture.processTerminations).toEqual([]);
  });

  it('bounds rejected exec requests and leaves the interactive shell usable', async () => {
    const { fixture, engine, terminate, output } = await setup({ metrics: true, processTerminationMode: 'reject' });
    await expect(terminate()).rejects.toThrow();
    await expect(terminate()).rejects.toThrow();
    expect(fixture.processTerminations).toHaveLength(1);
    await engine.execute('session.input', { sessionId: 'process-session', data: 'after-termination-rejection\r' });
    await until(() => output().includes('after-termination-rejection'));
  });

  it('cancels an outstanding termination request on disconnect', async () => {
    const { fixture, engine, terminate } = await setup({ metrics: true, processTerminationMode: 'hang' });
    const pending = terminate();
    const rejected = expect(pending).rejects.toThrow();
    await until(() => fixture.processTerminations.length === 1);
    await engine.execute('session.disconnect', { sessionId: 'process-session' });
    await rejected;
    await until(() => fixture.activeTerminationChannels === 0);
  });
});
