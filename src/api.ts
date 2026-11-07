import type { Commands, CommandName } from '../shared/types';
export function invoke<K extends CommandName>(method: K, args: Commands[K]['args']): Promise<Commands[K]['result']> {
    if (!window.dockssh)
        return Promise.reject(new Error('请在 DockSSH 桌面应用中使用此功能。浏览器预览无法访问 SSH 服务。'));
    return window.dockssh.invoke(method, args);
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error); }
export function formatBytes(bytes: number): string { if (bytes < 1024)
    return `${bytes} B`; const units = ['KB', 'MB', 'GB', 'TB']; let n = bytes / 1024, i = 0; while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
} return `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`; }
export function joinRemote(base: string, name: string): string { return `${base.replace(/\/+$/, '')}/${name}` || '/'; }
export function parentRemote(path: string): string { return path.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/'; }
