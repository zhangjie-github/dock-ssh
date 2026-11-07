import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { Client, SFTPWrapper, Stats } from 'ssh2';
import { RemoteSizeScanner, SIZE_LIMITS } from '../electron/remote-size';

afterEach(() => vi.useRealTimers());
const file = (size = 1) => ({ mode: 0o100644, size }) as Stats;
const directory = () => ({ mode: 0o040755, size: 4096 }) as Stats;
const entry = (filename: string, attrs: Partial<Stats> = file()) => ({ filename, longname: '', attrs });

function fakeSftp() {
  const tree = new Map<string, Stats>([['/', directory()]]);
  const batches = new Map<string, unknown[][]>([['/', []]]);
  const offsets = new Map<string, number>();
  const channel = Object.assign(new EventEmitter(), {
    lstat: vi.fn((path: string, cb: any) => tree.has(path) ? cb(undefined, tree.get(path)) : cb(Object.assign(new Error('Missing'), { code: 2 }))),
    opendir: vi.fn((path: string, cb: any) => { offsets.set(path, 0); cb(undefined, Buffer.from(path)); }),
    readdir: vi.fn((handle: Buffer, cb: any) => { const path = handle.toString(), offset = offsets.get(path) ?? 0; offsets.set(path, offset + 1); cb(undefined, batches.get(path)?.[offset] ?? false); }),
    close: vi.fn((_handle: Buffer, cb: any) => cb()),
    end: vi.fn(() => channel.emit('close')),
  });
  const client = { sftp: vi.fn((cb: any) => cb(undefined, channel)) } as unknown as Pick<Client, 'sftp'>;
  return { tree, batches, channel, client };
}

describe('bounded remote size traversal', () => {
  it('accepts false EOF and fetches missing directory-entry attributes', async () => {
    const { tree, batches, channel, client } = fakeSftp();
    tree.set('/data', file(8));
    batches.set('/', [[entry('data', { size: 8 })]]);
    const result = await new RemoteSizeScanner(client).measure('s', 'r', '/');
    expect(result).toMatchObject({ bytes: 8, fileCount: 1, complete: true, issues: [] });
    expect(channel.lstat).toHaveBeenCalledWith('/data', expect.any(Function));
    expect(channel.close).toHaveBeenCalledOnce();
    expect(channel.end).toHaveBeenCalledOnce();
  });

  it('stops at the entry limit and reports a partial total instead of a complete one', async () => {
    const { batches, channel, client } = fakeSftp();
    batches.set('/', [[entry('a'), entry('b'), entry('c'), entry('d')]]);
    const scanner = new RemoteSizeScanner(client, { ...SIZE_LIMITS, maxEntries: 2 });
    expect(await scanner.measure('s', 'r', '/')).toMatchObject({ bytes: 2, fileCount: 2, complete: false });
    expect(channel.end).toHaveBeenCalledOnce();
  });

  it('bounds recursion depth and does not open an over-depth directory', async () => {
    const { batches, channel, client } = fakeSftp();
    batches.set('/', [[entry('deeper', directory())]]);
    const scanner = new RemoteSizeScanner(client, { ...SIZE_LIMITS, maxDepth: 0 });
    const result = await scanner.measure('s', 'r', '/');
    expect(result).toMatchObject({ bytes: 0, directoryCount: 1, skippedCount: 1, complete: false });
    expect(result.issues[0]).toContain('层目录限制');
    expect(channel.opendir).toHaveBeenCalledTimes(1);
  });

  it('skips invalid/duplicate names and invalid sizes, with bounded diagnostics', async () => {
    const { batches, client } = fakeSftp();
    batches.set('/', [[entry('.'), entry('..'), entry('../escape'), entry('nul\0name'), entry('valid', file(2)), entry('valid', file(99)), entry('negative', file(-1)), entry('nan', file(NaN)), entry('huge', file(Number.MAX_SAFE_INTEGER + 1))]]);
    const result = await new RemoteSizeScanner(client, { ...SIZE_LIMITS, maxIssues: 2 }).measure('s', 'r', '/');
    expect(result).toMatchObject({ bytes: 2, fileCount: 1, skippedCount: 6, complete: false });
    expect(result.issues).toHaveLength(2);
  });

  it('does not silently round a sum exceeding safe integer precision', async () => {
    const { batches, client } = fakeSftp();
    batches.set('/', [[entry('large', file(Number.MAX_SAFE_INTEGER)), entry('extra', file(1))]]);
    expect(await new RemoteSizeScanner(client).measure('s', 'r', '/')).toMatchObject({ bytes: Number.MAX_SAFE_INTEGER, fileCount: 1, skippedCount: 1, complete: false });
  });

  it('returns partial data at the overall deadline and closes a stalled channel', async () => {
    vi.useFakeTimers();
    const { channel, client } = fakeSftp();
    channel.readdir.mockImplementationOnce((_handle, cb) => cb(undefined, [entry('first', file(9))])).mockImplementation(() => {});
    const pending = new RemoteSizeScanner(client).measure('s', 'r', '/');
    await vi.advanceTimersByTimeAsync(SIZE_LIMITS.timeoutMs + 1);
    const result = await pending;
    expect(result).toMatchObject({ bytes: 9, fileCount: 1, complete: false });
    expect(result.issues.join(' ')).toContain('时限');
    expect(channel.end).toHaveBeenCalledOnce();
  });

  it('bounds an unacknowledged open, closes a late channel and permits later scans', async () => {
    vi.useFakeTimers();
    const { channel } = fakeSftp();
    let reply!: (error?: Error, channel?: SFTPWrapper) => void;
    const sftp = vi.fn((callback: typeof reply) => { reply = callback; });
    const scanner = new RemoteSizeScanner({ sftp } as unknown as Pick<Client, 'sftp'>);
    const rejected = expect(scanner.measure('s', 'r', '/')).rejects.toThrow('未响应');
    await vi.advanceTimersByTimeAsync(SIZE_LIMITS.openTimeoutMs + 1);
    await rejected;
    await expect(scanner.measure('s', 'r2', '/')).rejects.toThrow('尚未关闭');
    expect(sftp).toHaveBeenCalledTimes(1);
    reply(undefined, channel as unknown as SFTPWrapper);
    expect(channel.end).toHaveBeenCalledOnce();
    const cancelled = expect(scanner.measure('s', 'r3', '/')).rejects.toThrow('取消');
    scanner.cancel('r3');
    await cancelled;
    expect(sftp).toHaveBeenCalledTimes(2);
    scanner.dispose();
  });

  it('keeps cancelled opens and unacknowledged closes bounded without terminating the SSH client', async () => {
    const { channel } = fakeSftp();
    let reply!: (error?: Error, channel?: SFTPWrapper) => void;
    const sftp = vi.fn((callback: typeof reply) => { reply = callback; });
    const scanner = new RemoteSizeScanner({ sftp } as unknown as Pick<Client, 'sftp'>);
    const rejected = expect(scanner.measure('s', 'r', '/')).rejects.toThrow('取消');
    scanner.cancel('r');
    await rejected;
    await expect(scanner.measure('s', 'r2', '/')).rejects.toThrow('尚未关闭');
    channel.end.mockImplementation(() => false);
    reply(undefined, channel as unknown as SFTPWrapper);
    await expect(scanner.measure('s', 'r3', '/')).rejects.toThrow('尚未关闭');
    expect(sftp).toHaveBeenCalledTimes(1);
    channel.emit('close');
    scanner.dispose();
  });
});
