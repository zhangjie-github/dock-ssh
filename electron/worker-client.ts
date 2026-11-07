import { utilityProcess, type UtilityProcess } from 'electron';
import { randomUUID } from 'node:crypto';
import type { AppEvent, WorkerRequest, WorkerResponse } from '../shared/types';

export class WorkerClient {
  private child: UtilityProcess;
  private ready: Promise<void>;
  private pending = new Map<string, { resolve(value: any): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private ended = false;
  constructor(path: string, onEvent: (event: AppEvent) => void, onExit: () => void) {
    this.child = utilityProcess.fork(path, [], { serviceName: 'DockSSH connections', stdio: 'pipe' });
    this.ready = new Promise((resolve, reject) => { this.child.once('spawn', resolve); this.child.once('exit', () => reject(new Error('连接服务未能启动'))); });
    void this.ready.catch(() => {});
    this.child.on('message', (message: WorkerResponse) => {
      if ('event' in message) { onEvent(message.event); return; }
      const pending = this.pending.get(message.id);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(message.id); message.error ? pending.reject(new Error(message.error)) : pending.resolve(message.result); }
    });
    this.child.on('exit', () => { this.ended = true; for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('连接服务已停止，请重新启动应用')); } this.pending.clear(); onExit(); });
    this.child.stderr?.on('data', () => { /* errors cross the structured IPC channel without credential dumps */ });
  }
  async execute<T = any>(method: string, args: unknown): Promise<T> {
    await this.ready;
    if (this.ended) throw new Error('连接服务已停止，请重新启动应用');
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('操作超时，请检查连接后重试')); }, 60000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.child.postMessage({ id, method, args } satisfies WorkerRequest); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error instanceof Error ? error : new Error('无法向连接服务发送消息')); }
    });
  }
  async dispose() { if (this.ended) return; try { await Promise.race([this.execute('dispose', undefined), new Promise(resolve => setTimeout(resolve, 1500))]); } finally { this.child.kill(); } }
}
