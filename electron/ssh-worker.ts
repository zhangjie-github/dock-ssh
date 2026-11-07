import { SSHEngine } from './ssh-engine';
import type { WorkerRequest, WorkerResponse } from '../shared/types';

// Electron utilityProcess has a MessagePort-like parentPort, not worker_threads.parentPort.
const parent = (process as unknown as { parentPort: { on(event: 'message', listener: (message: { data: WorkerRequest }) => void): void; postMessage(message: WorkerResponse): void } }).parentPort;
if (!parent) throw new Error('DockSSH 连接服务必须由桌面应用启动。');
const engine = new SSHEngine(event => parent.postMessage({ event }));
parent.on('message', async ({ data }) => {
  if (!data || typeof data.id !== 'string' || typeof data.method !== 'string') return;
  try { parent.postMessage({ id: data.id, result: await engine.execute(data.method, data.args) }); }
  catch (error) { parent.postMessage({ id: data.id, error: error instanceof Error ? error.message : '连接服务操作失败。' }); }
});
process.once('SIGTERM', () => { void engine.dispose().finally(() => process.exit(0)); });
