import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { SSHEngine } from '../electron/ssh-engine';
import { METRICS_CACHE_MS, METRICS_TIMEOUT_MS } from '../electron/server-metrics';

afterEach(() => { vi.useRealTimers(); });

function createEngine() {
  let callback: ((error: Error | null, stream?: any) => void) | undefined;
  const client = { exec: vi.fn((_command, _options, cb) => { callback = cb; }), destroy: vi.fn() };
  const engine = new SSHEngine(() => {});
  const session = { id: 'test', profile: {}, client, ready: true, closed: false, output: [], outputBytes: 0, sockets: new Set(), unacked: 0 };
  (engine as unknown as { sessions: Map<string, unknown> }).sessions.set('test', session);
  return { engine, client, reply: (error: Error | null, stream?: any) => callback!(error, stream) };
}

describe('server metrics RPC lifecycle', () => {
  it('times out when exec never acknowledges, bounds further requests and destroys a late stream', async () => {
    vi.useFakeTimers();
    const { engine, client, reply } = createEngine();
    try {
      const promise = engine.execute('metrics.sample', { sessionId: 'test' });
      const rejected = expect(promise).rejects.toThrow('超时');
      await vi.advanceTimersByTimeAsync(METRICS_TIMEOUT_MS + 1);
      await rejected;
      await vi.advanceTimersByTimeAsync(2000);
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('超时');
      expect(client.exec).toHaveBeenCalledTimes(1);
      const channel = Object.assign(new EventEmitter(), { signal: vi.fn(), destroy: vi.fn(), stderr: new EventEmitter() });
      reply(null, channel);
      expect(channel.destroy).toHaveBeenCalledOnce();
      expect(client.destroy).not.toHaveBeenCalled();
    } finally { await engine.dispose(); }
  });

  it('blocks further sampling after an exec rejection until the SSH session is closed', async () => {
    vi.useFakeTimers();
    const { engine, client, reply } = createEngine();
    try {
      const promise = engine.execute('metrics.sample', { sessionId: 'test' });
      const rejected = expect(promise).rejects.toThrow('重新连接');
      reply(new Error('Exec rejected'));
      await rejected;
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('重新连接');
      expect(client.exec).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(METRICS_CACHE_MS + 100);
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('重新连接');
      await vi.advanceTimersByTimeAsync(METRICS_TIMEOUT_MS * 2);
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('重新连接');
      expect(client.exec).toHaveBeenCalledTimes(1);
      expect(client.destroy).not.toHaveBeenCalled();
    } finally { await engine.dispose(); }
  });

  it('allows a retry after a synchronous exec throw once the short error cache expires', async () => {
    vi.useFakeTimers();
    const { engine, client } = createEngine();
    client.exec.mockImplementation(() => { throw new Error('Not connected'); });
    try {
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('无法开始');
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('无法开始');
      expect(client.exec).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(METRICS_CACHE_MS + 100);
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('无法开始');
      expect(client.exec).toHaveBeenCalledTimes(2);
      expect(client.destroy).not.toHaveBeenCalled();
    } finally { await engine.dispose(); }
  });
});
