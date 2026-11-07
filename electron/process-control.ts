import type { Client, ClientChannel } from 'ssh2';
import type { ProcessTerminationResult } from '../shared/types';

export const PROCESS_TERMINATE_TIMEOUT_MS = 8000;
export const PROCESS_TERMINATE_MAX_BYTES = 16384;
const marker = '__DOCKSSH_TERMINATE_V1__';
export interface ProcessTerminationRequest { pid: number; identity: string; requestId: string }

export function validateProcessTarget(pid: number, identity: string): void {
  if (!Number.isInteger(pid) || pid < 2 || pid > 0x7fffffff) throw new Error('不能结束系统初始化进程、进程组或无效 PID。');
  if (typeof identity !== 'string' || !/^\d{1,20}$/.test(identity)) throw new Error('无法核对进程身份，请刷新列表后重试。');
}

/** Only validated numeric literals enter the command; the process name never does.
 * starttime is rechecked immediately before the shell's SIGTERM. This is a
 * best-effort identity check, not an atomic pidfd operation on older Linux hosts.
 */
export function buildProcessTerminationCommand(pid: number, identity: string): string {
  validateProcessTarget(pid, identity);
  const script = `LC_ALL=C; export LC_ALL
dockssh_pid=${pid}
dockssh_identity=${identity}
dockssh_reply() { printf '${marker}\\t%s\\t%s\\t%s\\n' "$dockssh_pid" "$dockssh_identity" "$1"; }
if [ "$(uname -s 2>/dev/null)" != Linux ]; then dockssh_reply unsupported; exit 0; fi
if ! { IFS= read -r dockssh_stat < "/proc/$dockssh_pid/stat"; } 2>/dev/null; then
  if [ -d "/proc/$dockssh_pid" ]; then dockssh_reply denied; else dockssh_reply exited; fi
  exit 0
fi
case "$dockssh_stat" in "$dockssh_pid ("*") "*) ;; *) dockssh_reply unavailable; exit 0 ;; esac
dockssh_fields=\${dockssh_stat##*) }
IFS=' \t\n'
set -f
set -- $dockssh_fields
if [ "$#" -lt 20 ]; then dockssh_reply unavailable; exit 0; fi
dockssh_state=$1
shift 19
dockssh_actual=$1
case "$dockssh_actual" in ''|*[!0-9]*) dockssh_reply unavailable; exit 0 ;; esac
if [ "$dockssh_actual" != "$dockssh_identity" ]; then dockssh_reply changed; exit 0; fi
case "$dockssh_state" in Z|X|x) dockssh_reply exited; exit 0 ;; esac
if kill -TERM "$dockssh_pid" 2>/dev/null; then
  dockssh_reply signalled
elif [ ! -d "/proc/$dockssh_pid" ]; then
  dockssh_reply exited
else
  dockssh_reply denied
fi`;
  return "sh -c '" + script.replace(/'/g, "'\\''") + "'";
}

export function parseProcessTermination(output: string, pid: number, identity: string): ProcessTerminationResult {
  const records = output.split(/\r?\n/).filter(line => line.startsWith(marker + '\t'));
  if (records.length !== 1) throw new Error('结束进程的结果未确认，请先刷新列表核实状态，不要重复提交。');
  const fields = records[0].split('\t');
  if (fields.length !== 4 || fields[1] !== String(pid) || fields[2] !== identity) throw new Error('结束进程的响应与目标不一致，请核实服务器状态。');
  if (fields[3] === 'signalled' || fields[3] === 'exited') return { status: fields[3] };
  const errors: Record<string, string> = {
    changed: '进程身份已变化，可能是 PID 已被复用。本次未发送信号，请刷新列表重新选择。',
    denied: '权限不足，无法读取或结束此进程。请使用有权限的账户连接后操作。',
    unavailable: '无法核对进程身份，本次未发送信号。请刷新列表后重试。',
    unsupported: '当前系统不支持结束进程，目前支持 Linux。',
  };
  throw new Error(errors[fields[3]] ?? '结束进程的结果未确认，请先核实进程状态。');
}

/** One mutation at a time per SSH session. Never retry a signal automatically. */
export class RemoteProcessController {
  private disposed = false;
  private blocked?: Error;
  private pending?: { key: string; promise: Promise<ProcessTerminationResult> };
  private history = new Map<string, { target: string; promise: Promise<ProcessTerminationResult> }>();
  private cancel?: () => void;
  constructor(private client: Client) {}

  terminate(request: ProcessTerminationRequest): Promise<ProcessTerminationResult> {
    validateProcessTarget(request.pid, request.identity);
    if (typeof request.requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(request.requestId)) throw new Error('操作编号无效。');
    if (this.disposed) return Promise.reject(new Error('连接已断开，结束进程的结果未确认。'));
    const target = `${request.pid}:${request.identity}`;
    const previous = this.history.get(request.requestId);
    if (previous) return previous.target === target ? previous.promise : Promise.reject(new Error('操作编号已用于其他进程。'));
    if (this.blocked) return Promise.reject(this.blocked);
    if (this.pending) return Promise.reject(new Error('已有结束进程请求正在处理，请稍候。'));
    const promise = this.run(request);
    this.pending = { key: request.requestId, promise };
    this.history.set(request.requestId, { target, promise });
    while (this.history.size > 128) this.history.delete(this.history.keys().next().value!);
    const settled = () => { if (this.pending?.promise === promise) this.pending = undefined; };
    void promise.then(settled, settled);
    return promise;
  }

  private run(request: ProcessTerminationRequest): Promise<ProcessTerminationResult> {
    return new Promise((resolve, reject) => {
      let channel: ClientChannel | undefined;
      let done = false, opening = true, bytes = 0;
      const chunks: Buffer[] = [];
      const stop = () => { if (channel) { try { channel.signal('TERM'); } catch {} channel.destroy(); } };
      const finish = (error?: Error) => {
        if (done) return;
        done = true; clearTimeout(timer); this.cancel = undefined;
        if (error) { stop(); reject(error); return; }
        try { resolve(parseProcessTermination(Buffer.concat(chunks).toString('utf8'), request.pid, request.identity)); }
        catch (error) { reject(error instanceof Error ? error : new Error('无法确认结束进程的结果。')); }
      };
      const timer = setTimeout(() => {
        const error = new Error('结束进程请求超时，结果未确认。请先核实进程状态，不要重复提交。');
        if (opening) this.blocked = new Error('服务器未确认结束进程请求，请核实状态并重新连接后操作。');
        finish(error);
      }, PROCESS_TERMINATE_TIMEOUT_MS);
      timer.unref();
      this.cancel = () => finish(new Error('连接已断开，结束进程的结果未确认，请核实服务器状态。'));
      try {
        this.client.exec(buildProcessTerminationCommand(request.pid, request.identity), { pty: false }, (error, stream) => {
          opening = false;
          if (error) {
            const failure = new Error('服务器拒绝结束进程请求，请检查 SSH 执行权限并重新连接后操作。');
            if (!stream) this.blocked = failure;
            else { channel = stream; channel.on('error', () => {}); }
            if (done) stop(); else finish(failure);
            return;
          }
          channel = stream;
          channel.on('error', () => finish(new Error('结束进程连接异常，结果未确认，请先核实进程状态。')));
          if (done || this.disposed) { stop(); return; }
          const receive = (data: Buffer, stdout: boolean) => {
            if (done) return;
            const chunk = Buffer.from(data); bytes += chunk.length;
            if (bytes > PROCESS_TERMINATE_MAX_BYTES) { finish(new Error('结束进程响应超过大小限制，结果未确认，请先核实状态。')); return; }
            if (stdout) chunks.push(chunk);
          };
          stream.on('data', (data: Buffer) => receive(data, true));
          stream.stderr.on('data', (data: Buffer) => receive(data, false));
          stream.on('close', (code: number | null | undefined) => finish(typeof code === 'number' && code !== 0 ? new Error('结束进程命令未成功完成，结果未确认，请先核实状态。') : undefined));
        });
      } catch { opening = false; finish(new Error('无法发起结束进程请求，请检查连接。')); }
    });
  }

  dispose(): void { this.disposed = true; this.cancel?.(); this.history.clear(); }
}
