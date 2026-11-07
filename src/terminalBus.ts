import { invoke } from './api';
type Listener = (data: Uint8Array) => void;
const listeners = new Map<string, Listener>();
const pending = new Map<string, Uint8Array[]>();
const closed = new Set<string>();
export function pushTerminalData(id: string, encoded: string) {
    if (closed.has(id))
        return;
    const raw = atob(encoded), data = Uint8Array.from(raw, c => c.charCodeAt(0));
    const listener = listeners.get(id);
    if (listener)
        listener(data);
    else {
        const queue = pending.get(id) ?? [];
        queue.push(data);
        pending.set(id, queue);
        if (queue.reduce((n, chunk) => n + chunk.length, 0) > 2 * 1024 * 1024) {
            releaseTerminal(id);
            void invoke('session.disconnect', { sessionId: id }).catch(() => { });
        }
    }
}
export function bindTerminal(id: string, listener: Listener) { listeners.set(id, listener); for (const data of pending.get(id) ?? [])
    listener(data); pending.delete(id); return () => { listeners.delete(id); }; }
export function releaseTerminal(id: string) { listeners.delete(id); pending.delete(id); closed.add(id); if (closed.size > 500)
    closed.delete(closed.values().next().value!); }
