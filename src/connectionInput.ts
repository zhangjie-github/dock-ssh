import type { ProfileDraft } from '../shared/types';
export function blankProfile(): ProfileDraft {
    return {
        name: '', host: '', port: 22, username: 'root', group: '我的服务器',
        tags: [], favorite: false, authType: 'password', keepaliveInterval: 15000,
        readyTimeout: 20000, environment: 'development',
    };
}
export function parseQuick(input: string): ProfileDraft {
    let text = input.trim().replace(/^ssh\s+/, '');
    let host = '', username = 'root', port = 22;
    if (text.startsWith('ssh://')) {
        const url = new URL(text);
        if (url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
            throw new Error('快速连接地址只接受用户名、主机和端口，请在认证对话框中输入密码。');
        }
        host = url.hostname.replace(/^\[|\]$/g, '');
        username = decodeURIComponent(url.username) || 'root';
        port = url.port ? Number(url.port) : 22;
    }
    else {
        const at = text.lastIndexOf('@');
        if (at >= 0) {
            username = text.slice(0, at);
            text = text.slice(at + 1);
        }
        if (text.startsWith('[')) {
            const match = text.match(/^\[([^\]]+)\](?::(\d+))?$/);
            if (!match)
                throw new Error('IPv6 地址请使用 [地址]:端口 格式。');
            host = match[1];
            port = match[2] ? Number(match[2]) : 22;
        }
        else {
            const parts = text.split(':');
            if (parts.length === 2) {
                host = parts[0];
                port = Number(parts[1]);
            }
            else
                host = text;
        }
    }
    if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535 || /\s/.test(host) || /\s/.test(username)) {
        throw new Error('请输入 user@host:port，例如 root@192.0.2.10:22。');
    }
    return { ...blankProfile(), name: `${username}@${host}`, host, port, username };
}
/** Bound each IPC frame well below 64 KiB without splitting UTF-16 pairs. */
export function inputChunks(data: string): string[] {
    const chunks: string[] = [];
    for (let start = 0; start < data.length;) {
        let end = Math.min(start + 15000, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1]))
            end--;
        chunks.push(data.slice(start, end));
        start = end;
    }
    return chunks;
}
