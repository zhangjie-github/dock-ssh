import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { SSHEngine } from '../electron/ssh-engine';
import { METRICS_TIMEOUT_MS } from '../electron/server-metrics';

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

  it('caches quick exec failures briefly instead of flooding a refusing server', async () => {
    vi.useFakeTimers();
    const { engine, client, reply } = createEngine();
    try {
      const promise = engine.execute('metrics.sample', { sessionId: 'test' });
      const rejected = expect(promise).rejects.toThrow('不允许');
      reply(new Error('Exec rejected'));
      await rejected;
      await expect(engine.execute('metrics.sample', { sessionId: 'test' })).rejects.toThrow('不允许');
      expect(client.exec).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1100);
      const retry = engine.execute('metrics.sample', { sessionId: 'test' });
      const rejectedRetry = expect(retry).rejects.toThrow('不允许');
      reply(new Error('Exec rejected'));
      await rejectedRetry;
      expect(client.exec).toHaveBeenCalledTimes(2);
    } finally { await engine.dispose(); }
  });
});
