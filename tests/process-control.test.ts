import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'ssh2';
import { RemoteProcessController, PROCESS_TERMINATE_TIMEOUT_MS, PROCESS_TERMINATE_MAX_BYTES, buildProcessTerminationCommand, parseProcessTermination } from '../electron/process-control';

const request = { pid: 202, identity: '100202', requestId: 'request-1' };
const replyLine = (status = 'signalled') => `__DOCKSSH_TERMINATE_V1__\t202\t100202\t${status}\n`;
const stream = () => Object.assign(new EventEmitter(), { stderr: new EventEmitter(), signal: vi.fn(), destroy: vi.fn() });
function setup() {
  let callback: (error: Error | null, stream?: any) => void;
  const client = { exec: vi.fn((_command, _options, cb) => { callback = cb; }) };
  const controller = new RemoteProcessController(client as unknown as Client);
  return { client, controller, reply: (error: Error | null, channel?: any) => callback(error, channel) };
}
afterEach(() => vi.useRealTimers());

describe('process termination commands and protocol', () => {
  it('accepts only one positive non-init PID, numeric identity and fixed TERM', () => {
    const command = buildProcessTerminationCommand(202, '100202');
    expect(command).toContain('kill -TERM "$dockssh_pid"');
    expect(command).not.toContain('sudo');
    expect(command).not.toContain('KILL');
    for (const pid of [-1, 0, 1, NaN, 2.2, 0x80000000]) expect(() => buildProcessTerminationCommand(pid, '100202')).toThrow();
    for (const identity of ['', 'x', '1;exit', '1\n', '1'.repeat(21)]) expect(() => buildProcessTerminationCommand(202, identity)).toThrow();
  });
  it('reports signal acceptance separately from an already exited process', () => {
    expect(parseProcessTermination(replyLine(), 202, '100202')).toEqual({ status: 'signalled' });
    expect(parseProcessTermination(replyLine('exited'), 202, '100202')).toEqual({ status: 'exited' });
    for (const status of ['changed', 'denied', 'unavailable', 'unsupported', 'unknown']) expect(() => parseProcessTermination(replyLine(status), 202, '100202')).toThrow();
    expect(() => parseProcessTermination(replyLine(), 203, '100202')).toThrow('不一致');
    expect(() => parseProcessTermination(replyLine(), 202, '1')).toThrow('不一致');
    expect(() => parseProcessTermination(replyLine() + replyLine(), 202, '100202')).toThrow('未确认');
    expect(() => parseProcessTermination('no response', 202, '100202')).toThrow('未确认');
  });
});

describe('process termination SSH lifecycle', () => {
  it('deduplicates a request during and after completion, and rejects concurrent mutations', async () => {
    const { client, controller, reply } = setup();
    const pending = controller.terminate(request);
    expect(controller.terminate(request)).toBe(pending);
    await expect(controller.terminate({ ...request, requestId: 'second' })).rejects.toThrow('正在处理');
    await expect(controller.terminate({ ...request, pid: 203 })).rejects.toThrow('其他进程');
    const channel = stream(); reply(null, channel);
    channel.emit('data', Buffer.from(replyLine())); channel.emit('close', 0);
    await expect(pending).resolves.toEqual({ status: 'signalled' });
    expect(controller.terminate(request)).toBe(pending);
    expect(client.exec).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
  it('keeps permission failures visible and permits only an explicit new attempt', async () => {
    const { client, controller, reply } = setup();
    const pending = controller.terminate(request);
    const rejected = expect(pending).rejects.toThrow('权限不足');
    const channel = stream(); reply(null, channel); channel.emit('data', Buffer.from(replyLine('denied'))); channel.emit('close', 0);
    await rejected;
    expect(controller.terminate(request)).toBe(pending);
    const retry = controller.terminate({ ...request, requestId: 'second' });
    const next = stream(); reply(null, next); next.emit('data', Buffer.from(replyLine())); next.emit('close', 0);
    await expect(retry).resolves.toEqual({ status: 'signalled' });
    expect(client.exec).toHaveBeenCalledTimes(2);
    controller.dispose();
  });
  it('does not accumulate rejected or unacknowledged channels and closes a late reply', async () => {
    vi.useFakeTimers();
    for (const rejectOpening of [true, false]) {
      const { client, controller, reply } = setup();
      const pending = controller.terminate(request);
      const rejected = expect(pending).rejects.toThrow(rejectOpening ? '拒绝' : '超时');
      if (rejectOpening) reply(new Error('rejected'));
      else await vi.advanceTimersByTimeAsync(PROCESS_TERMINATE_TIMEOUT_MS + 1);
      await rejected;
      await expect(controller.terminate({ ...request, requestId: 'second' })).rejects.toThrow('重新连接');
      expect(client.exec).toHaveBeenCalledTimes(1);
      if (!rejectOpening) { const late = stream(); reply(null, late); expect(late.destroy).toHaveBeenCalledOnce(); }
      controller.dispose();
    }
  });
  it('bounds output and cancels an acknowledged operation on disconnect', async () => {
    for (const overflow of [true, false]) {
      const { controller, reply } = setup();
      const pending = controller.terminate(request);
      const rejected = expect(pending).rejects.toThrow(overflow ? '大小限制' : '断开');
      const channel = stream(); reply(null, channel);
      if (overflow) channel.emit('data', Buffer.alloc(PROCESS_TERMINATE_MAX_BYTES + 1));
      else controller.dispose();
      await rejected;
      expect(channel.destroy).toHaveBeenCalledOnce();
      controller.dispose();
    }
  });
  it('times out acknowledged operations without replaying the signal', async () => {
    vi.useFakeTimers();
    const { controller, client, reply } = setup();
    const pending = controller.terminate(request);
    const rejected = expect(pending).rejects.toThrow('结果未确认');
    const channel = stream(); reply(null, channel);
    await vi.advanceTimersByTimeAsync(PROCESS_TERMINATE_TIMEOUT_MS + 1); await rejected;
    expect(controller.terminate(request)).toBe(pending);
    expect(client.exec).toHaveBeenCalledTimes(1); expect(channel.destroy).toHaveBeenCalledOnce();
    controller.dispose();
  });
});
