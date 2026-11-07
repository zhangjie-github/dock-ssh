import { afterEach, describe, expect, it } from 'vitest';
import { SSHEngine } from '../electron/ssh-engine';
import { METRICS_CACHE_MS } from '../electron/server-metrics';
import type { AppEvent, ServerMetrics, WorkerConnect } from '../shared/types';
import { createSSHFixture, fixtureFingerprint, type SSHFixtureOptions } from './helpers/ssh-fixture';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for metrics integration fixture');
    await delay(10);
  }
}

describe('server metrics over a real SSH exec channel', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setup(options: SSHFixtureOptions = { metrics: true }) {
    const fixture = await createSSHFixture(options);
    const events: AppEvent[] = [];
    const engine = new SSHEngine(event => events.push(event));
    cleanups.push(async () => { await engine.dispose(); await fixture.close(); });
    async function connect(sessionId = 'metrics-session') {
      const request: WorkerConnect = {
        sessionId, profile: fixture.profile, credentials: { password: 'fixture-password' },
        knownHosts: [{ host: fixture.profile.host, port: fixture.port, fingerprint: fixtureFingerprint, addedAt: '' }],
      };
      await engine.execute('connect', request);
      await until(() => events.some(e => e.type === 'session-state' && e.sessionId === sessionId && e.status === 'connected'));
    }
    await connect();
    const sample = (sessionId = 'metrics-session') => engine.execute('metrics.sample', { sessionId }) as Promise<ServerMetrics>;
    const output = () => Buffer.concat(events.filter(e => e.type === 'terminal-data').map(e => Buffer.from(e.data, 'base64'))).toString('utf8');
    return { fixture, engine, events, connect, sample, output };
  }

  it('samples through an independent exec channel and computes counter deltas without terminal interference', async () => {
    const { fixture, engine, sample, output } = await setup();
    const first = await sample();
    expect(first).toMatchObject({ sessionId: 'metrics-session', status: 'ok', platform: 'Linux', cpuPercent: null, cpuCores: 2 });
    expect(first.memory).toMatchObject({ totalBytes: 8 * 1024 ** 3, usedBytes: 3 * 1024 ** 3, usedPercent: 37.5 });
    expect(first.disks.find(disk => disk.mount === '/')).toMatchObject({ totalBytes: 100 * 1024 ** 3, usedPercent: 40 });
    expect(first.interfaces.map(network => network.name)).toEqual(['eth0', 'eth1']);
    expect(first.interfaces[0].receiveBytesPerSecond).toBeNull();
    expect(first.defaultInterface).toBe('eth0');
    expect(first.processes).toMatchObject({ totalCount: 18, truncated: false, warnings: [] });
    expect(first.processes?.items).toHaveLength(18);
    expect(first.processes?.items.slice(0, 5).map(process => process.pid)).toEqual([101, 202, 303, 401, 402]);
    expect(first.processes?.items[0]).toEqual({ pid: 101, uid: 26, name: 'postgres', residentBytes: 512 * 1024 ** 2, memoryPercent: 6.25, identity: '100101', cpuPercent: null });
    expect(first.processes?.items.every(process => process.cpuPercent === null)).toBe(true);
    expect(first.processes?.items.find(process => process.pid === 303)?.name).toBe('中文服务 worker');
    expect(first.processes?.items.at(-1)).toMatchObject({ pid: 2, residentBytes: 0, memoryPercent: 0 });
    expect(fixture.execCommands[0]).toContain('/proc/stat');
    expect(fixture.execCommands[0]).toContain('ps -e');
    expect(fixture.terminalInputs).toEqual([]);
    expect(output()).not.toContain('__DOCKSSH_METRICS');

    await delay(1100);
    const second = await sample();
    expect(second.cpuPercent).toBeCloseTo(80, 5);
    expect(second.processes?.items.find(process => process.pid === 500)?.cpuPercent).toBeCloseTo(120, 5);
    expect(second.processes?.items.find(process => process.pid === 202)?.cpuPercent).toBeCloseTo(20, 5);
    expect(second.processes?.items.find(process => process.pid === 303)?.cpuPercent).toBe(0);
    expect(second.processes?.items.find(process => process.pid === 503)?.cpuPercent).toBeNull();
    expect(second.interfaces.find(network => network.name === 'eth0')).toMatchObject({ receiveBytesPerSecond: 2048000, transmitBytesPerSecond: 512000 });
    expect(second.uptimeSeconds! - first.uptimeSeconds!).toBe(5);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'metrics-do-not-steal-my-terminal\r' });
    await until(() => output().includes('metrics-do-not-steal-my-terminal'));
    expect(fixture.terminalInputs.join('')).toBe('metrics-do-not-steal-my-terminal\r');
    await until(() => fixture.activeMetricChannels === 0);
  });

  it('coalesces concurrent samples and throttles rapid repeat requests', async () => {
    const { fixture, sample } = await setup();
    const values = await Promise.all([sample(), sample(), sample(), sample()]);
    expect(fixture.metricsRequests).toBe(1);
    expect(values.every(value => value.sampledAt === values[0].sampledAt)).toBe(true);
    await sample();
    expect(fixture.metricsRequests).toBe(1);
  });

  it('keeps system metrics and the terminal available when process listing fails', async () => {
    const { fixture, engine, events, sample, output } = await setup({ metrics: true, metricsMode: 'processes-error' });
    const metrics = await sample();
    expect(metrics.status).toBe('ok');
    expect(metrics.processes).toBeNull();
    expect(metrics.memory?.usedPercent).toBe(37.5);
    expect(metrics.warnings.join(' ')).toMatch(/进程/);
    expect(fixture.metricsRequests).toBe(1);
    expect(events.some(event => event.type === 'session-state' && event.status === 'error')).toBe(false);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'process-list-failure-keeps-terminal\r' });
    await until(() => output().includes('process-list-failure-keeps-terminal'));
    await until(() => fixture.activeMetricChannels === 0);
  });

  it('bounds rejected exec channels, keeps the terminal usable and restores sampling after reconnect', async () => {
    const options: SSHFixtureOptions = { metrics: true, metricsMode: 'reject' };
    const { fixture, engine, events, connect, sample, output } = await setup(options);
    const initialSessions = fixture.sessionRequests;
    await expect(sample()).rejects.toThrow('重新连接');
    expect(events.some(e => e.type === 'session-state' && e.status === 'error')).toBe(false);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'still-connected\r' });
    await until(() => output().includes('still-connected'));
    options.metricsMode = 'ok';
    await expect(sample()).rejects.toThrow('重新连接');
    expect(fixture.metricsRequests).toBe(1);
    await delay(METRICS_CACHE_MS + 100);
    await expect(sample()).rejects.toThrow('重新连接');
    await expect(sample()).rejects.toThrow('重新连接');
    expect(fixture.metricsRequests).toBe(1);
    expect(fixture.sessionRequests).toBe(initialSessions + 1);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'still-connected-after-retry\r' });
    await until(() => output().includes('still-connected-after-retry'));
    await engine.execute('session.disconnect', { sessionId: 'metrics-session' });
    await connect('after-rejection');
    expect((await sample('after-rejection')).status).toBe('ok');
    expect(fixture.metricsRequests).toBe(2);
    expect(fixture.sessionRequests).toBe(initialSessions + 3);
  });

  it.each(['unsupported', 'partial'] as const)('reports %s metrics instead of invented zero readings', async mode => {
    const { events, sample } = await setup({ metrics: true, metricsMode: mode });
    const metrics = await sample();
    expect(metrics.status).toBe(mode === 'unsupported' ? 'unsupported' : 'ok');
    expect(metrics.cpuPercent).toBeNull();
    expect(metrics.memory).toBeNull();
    expect(metrics.disks).toEqual([]);
    expect(metrics.interfaces).toEqual([]);
    if (mode === 'partial') {
      expect(metrics.warnings.length).toBeGreaterThan(0);
      expect(metrics.processes?.items).toHaveLength(18);
      expect(metrics.processes?.items.every(process => process.memoryPercent === null)).toBe(true);
      expect(metrics.processes?.items[0].residentBytes).toBe(512 * 1024 ** 2);
    } else expect(metrics.processes).toBeNull();
    expect(events.some(e => e.type === 'session-state' && e.status === 'error')).toBe(false);
  });

  it('closes an in-flight sampling channel and settles its promise when the session disconnects', async () => {
    const { fixture, engine, sample } = await setup({ metrics: true, metricsMode: 'hang' });
    const settled = sample().then(() => 'resolved', () => 'rejected');
    await until(() => fixture.activeMetricChannels === 1);
    await engine.execute('session.disconnect', { sessionId: 'metrics-session' });
    expect(await settled).toBe('rejected');
    await until(() => fixture.activeMetricChannels === 0);
    await expect(sample()).rejects.toThrow();
  });

  it('bounds remote command output without breaking the terminal connection', async () => {
    const { fixture, engine, events, sample, output } = await setup({ metrics: true, metricsMode: 'overflow' });
    await expect(sample()).rejects.toThrow();
    await until(() => fixture.activeMetricChannels === 0);
    expect(events.some(e => e.type === 'session-state' && e.status === 'error')).toBe(false);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'after-excess-output\r' });
    await until(() => output().includes('after-excess-output'));
  });

  it('times out a stalled sampler without disconnecting the interactive SSH session', async () => {
    const { fixture, engine, events, sample, output } = await setup({ metrics: true, metricsMode: 'hang' });
    const started = performance.now();
    await expect(sample()).rejects.toThrow('超时');
    expect(performance.now() - started).toBeLessThan(10000);
    await until(() => fixture.activeMetricChannels === 0);
    expect(events.some(e => e.type === 'session-state' && e.status === 'error')).toBe(false);
    await engine.execute('session.input', { sessionId: 'metrics-session', data: 'terminal-survives-metrics-timeout\r' });
    await until(() => output().includes('terminal-survives-metrics-timeout'));
  }, 12000);

  it('starts a fresh baseline after reconnect instead of reusing another session counters', async () => {
    const { engine, connect, sample } = await setup();
    await sample();
    await engine.execute('session.disconnect', { sessionId: 'metrics-session' });
    await connect('fresh-session');
    const first = await sample('fresh-session');
    expect(first.cpuPercent).toBeNull();
    expect(first.processes?.items.every(process => process.cpuPercent === null)).toBe(true);
    expect(first.interfaces[0].receiveBytesPerSecond).toBeNull();
  });

  it('keeps process CPU baselines separate for two simultaneously connected sessions', async () => {
    const { connect, sample } = await setup();
    await sample();
    await delay(METRICS_CACHE_MS + 100);
    const established = await sample();
    expect(established.processes?.items.find(process => process.pid === 500)?.cpuPercent).toBeCloseTo(120, 5);
    await connect('other-session');
    const fresh = await sample('other-session');
    expect(fresh.processes?.items.every(process => process.cpuPercent === null)).toBe(true);
    await delay(METRICS_CACHE_MS + 100);
    const [first, second] = await Promise.all([sample(), sample('other-session')]);
    expect(first.processes?.items.find(process => process.pid === 500)?.cpuPercent).toBeCloseTo(120, 5);
    expect(second.processes?.items.find(process => process.pid === 500)?.cpuPercent).toBeCloseTo(120, 5);
  });
});
