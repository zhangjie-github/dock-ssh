import type { Client, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2';
import { posix } from 'node:path';
import type { RemoteSizeResult } from '../shared/types';

export const SIZE_LIMITS = { timeoutMs: 30000, openTimeoutMs: 8000, maxEntries: 50000, maxDepth: 64, maxIssues: 20 };
type Limits = typeof SIZE_LIMITS;
type Task = { requestId: string; done: boolean; opening: boolean; cancel: (message: string) => void };
const kind = (attrs: Stats): RemoteSizeResult['kind'] => {
  switch (attrs.mode & 0o170000) {
    case 0o100000: return 'file';
    case 0o040000: return 'directory';
    case 0o120000: return 'symlink';
    default: return 'other';
  }
};
const message = (error: unknown) => {
  const e = error as Error & { code?: number | string };
  return Number(e?.code) === 3 ? '权限不足' : Number(e?.code) === 2 ? '文件或目录已不存在' : e?.message || '无法读取';
};

/** One private, read-only SFTP channel per scan; no shell interpolation or file reads. */
export class RemoteSizeScanner {
  private active?: Task;
  private blockedError?: Error;
  private disposed = false;
  constructor(private client: Pick<Client, 'sftp'>, private limits: Limits = SIZE_LIMITS) {}

  cancel(requestId: string) { if (this.active?.requestId === requestId) this.active.cancel('已取消大小统计。'); }
  dispose() { this.disposed = true; this.active?.cancel('连接已断开，停止大小统计。'); }

  measure(sessionId: string, requestId: string, inputPath: string): Promise<RemoteSizeResult> {
    if (this.disposed) return Promise.reject(new Error('连接已断开。'));
    if (this.blockedError) return Promise.reject(this.blockedError);
    if (this.active) return Promise.reject(new Error(this.active.done ? '前一次统计通道尚未关闭，请稍后重试；服务器无响应时请重新连接。' : '当前连接已有大小统计任务，请先取消或等待完成。'));
    // A trailing slash can make LSTAT dereference a symlink on some servers.
    const remotePath = posix.normalize(inputPath).replace(/\/$/, '') || '/';
    const result: RemoteSizeResult = { sessionId, requestId, path: inputPath, kind: 'other', bytes: 0, fileCount: 0, directoryCount: 0, symlinkCount: 0, skippedCount: 0, complete: true, issues: [] };
    const controller = new AbortController();
    const signal = controller.signal;
    let stream: SFTPWrapper | undefined;
    let rootRead = false, entriesSeen = 0, batchesRead = 0;
    let finish!: (error?: Error, partial?: boolean) => void;
    const task: Task = { requestId, done: false, opening: true, cancel: text => finish(new Error(text)) };
    this.active = task;
    const release = () => { if (this.active === task) this.active = undefined; };
    const issue = (text: string, skipped = false) => {
      result.complete = false;
      if (skipped) result.skippedCount++;
      if (result.issues.length < this.limits.maxIssues) result.issues.push(text.slice(0, 1000));
    };
    const call = <T>(action: (callback: (error?: Error | null, value?: T) => void) => void): Promise<T> => new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const callback = (error?: Error | null, value?: T) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) return;
        if (error) reject(error); else resolve(value as T);
      };
      try { action(callback); } catch (error) { signal.removeEventListener('abort', abort); reject(error); }
    });
    const addFile = (attrs: Stats, filePath: string) => {
      if (!Number.isSafeInteger(attrs.size) || attrs.size < 0 || !Number.isSafeInteger(result.bytes + attrs.size)) {
        issue(`${filePath}：大小缺失或超过精确计数范围。`, true); return;
      }
      result.bytes += attrs.size; result.fileCount++;
    };
    const walk = async (directory: string, depth: number): Promise<void> => {
      if (depth > this.limits.maxDepth) { issue(`${directory}：超过 ${this.limits.maxDepth} 层目录限制。`, true); return; }
      let handle: Buffer | undefined;
      const seen = new Set<string>();
      try {
        handle = await call<Buffer>(cb => stream!.opendir(directory, cb));
        while (!signal.aborted) {
          if (++batchesRead > this.limits.maxEntries) { finish(new Error('目录读取次数达到上限，统计未完成。'), true); return; }
          let list: FileEntryWithStats[] | false;
          try { list = await call<FileEntryWithStats[] | false>(cb => stream!.readdir(handle!, cb)); }
          catch (error) { if (Number((error as { code?: number }).code) === 1) break; throw error; }
          if (list === false) break;
          for (const entry of list) {
            if (++entriesSeen > this.limits.maxEntries) { finish(new Error(`达到 ${this.limits.maxEntries} 个目录项上限，统计未完成。`), true); return; }
            if (entry.filename === '.' || entry.filename === '..') continue;
            if (!entry.filename || /[\0/]/.test(entry.filename) || seen.has(entry.filename)) { issue('忽略了无效或重复的远程目录项。', true); continue; }
            seen.add(entry.filename);
            const child = posix.join(directory, entry.filename);
            if (child.length > 32768) { issue('远程路径过长，已跳过该项目。', true); continue; }
            try {
              // SFTP v3 attributes may omit mode/size; fetch only when necessary.
              const attrs = typeof entry.attrs.mode === 'number' && (kind(entry.attrs) !== 'file' || typeof entry.attrs.size === 'number')
                ? entry.attrs : await call<Stats>(cb => stream!.lstat(child, cb));
              switch (kind(attrs)) {
                case 'file': addFile(attrs, child); break;
                case 'symlink': result.symlinkCount++; break;
                case 'directory': result.directoryCount++; await walk(child, depth + 1); break;
                default: issue(`${child}：跳过非常规文件。`, true);
              }
            } catch (error) { if (signal.aborted) throw error; issue(`${child}：${message(error)}。`, true); }
            if (signal.aborted) return;
          }
        }
      } catch (error) { if (signal.aborted) throw error; issue(`${directory}：${message(error)}。`, true); }
      finally {
        if (handle && !signal.aborted) {
          try { await call<void>(cb => stream!.close(handle!, cb)); }
          catch (error) { if (!signal.aborted) issue(`${directory}：关闭目录句柄失败（${message(error)}）。`); }
        }
      }
    };
    return new Promise<RemoteSizeResult>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('大小统计已达到 30 秒时限，结果尚不完整。'), true), this.limits.timeoutMs);
      const openingTimer = setTimeout(() => finish(new Error('服务器未响应大小统计通道请求，请稍后重试或重新连接。')), Math.min(this.limits.openTimeoutMs, this.limits.timeoutMs));
      timer.unref(); openingTimer.unref();
      finish = (error, partial = false) => {
        if (task.done) return;
        task.done = true;
        clearTimeout(timer); clearTimeout(openingTimer);
        controller.abort(error ?? new Error('大小统计已完成。'));
        if (stream) { try { stream.end(); } catch { /* already closed */ } }
        // Retain the task until a pending open or channel close is acknowledged.
        if (!task.opening && !stream) release();
        if (error && partial && rootRead) { issue(error.message); resolve({ ...result, issues: [...result.issues] }); }
        else if (error) reject(error);
        else resolve({ ...result, issues: [...result.issues] });
      };
      try {
        this.client.sftp((error, opened) => {
          task.opening = false;
          clearTimeout(openingTimer);
          if (error) {
            // ssh2 does not expose/close the channel when subsystem setup fails.
            this.blockedError = new Error(`无法打开大小统计通道，请检查 SFTP 权限并重新连接后重试：${message(error)}`);
            finish(this.blockedError); release(); return;
          }
          stream = opened;
          stream.on('error', (error: Error) => finish(new Error(`大小统计通道异常：${message(error)}`), true));
          stream.once('close', () => { finish(new Error('大小统计通道已关闭，结果尚不完整。'), true); release(); });
          if (task.done || this.disposed) { stream.end(); return; }
          void (async () => {
            const attrs = await call<Stats>(cb => stream!.lstat(remotePath, cb));
            rootRead = true; result.kind = kind(attrs);
            if (result.kind === 'directory') await walk(remotePath, 0);
            else if (result.kind === 'file') addFile(attrs, remotePath);
            else if (result.kind === 'symlink') {
              result.symlinkCount = 1;
              if (Number.isSafeInteger(attrs.size) && attrs.size >= 0) result.bytes = attrs.size;
              else issue('无法读取符号链接自身大小。', true);
            } else issue('该项目不是常规文件或目录，无法统计内容大小。', true);
            finish();
          })().catch(error => finish(new Error(`无法统计远程大小：${message(error)}`), rootRead));
        });
      } catch (error) { task.opening = false; finish(new Error(`无法开始大小统计：${message(error)}`)); }
    });
  }
}
