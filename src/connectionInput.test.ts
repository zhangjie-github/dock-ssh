import { describe, expect, it } from 'vitest';
import { inputChunks, parseQuick } from './connectionInput';
describe('quick connection addresses', () => {
    it('parses user, host and nondefault ports', () => {
        expect(parseQuick('deploy@example.net:2222')).toMatchObject({ username: 'deploy', host: 'example.net', port: 2222 });
        expect(parseQuick(' ssh root@example.net ')).toMatchObject({ username: 'root', host: 'example.net', port: 22 });
    });
    it('accepts IPv6 with explicit port and SSH URLs', () => {
        expect(parseQuick('user@[2001:db8::1]:2222')).toMatchObject({ host: '2001:db8::1', port: 2222 });
        expect(parseQuick('ssh://user@[2001:db8::1]:2222')).toMatchObject({ username: 'user', host: '2001:db8::1', port: 2222 });
    });
    it.each(['host:0', 'host:65536', 'host:abc', 'user@[::1]:0', 'a b@host', '@host', ''])('rejects malformed address %s', input => {
        expect(() => parseQuick(input)).toThrow();
    });
    it('does not silently drop passwords or commands embedded in URLs', () => {
        expect(() => parseQuick('ssh://user:secret@example.net')).toThrow();
        expect(() => parseQuick('ssh://user@example.net/reboot')).toThrow();
    });
});
describe('terminal IPC input frames', () => {
    it('preserves Unicode across chunk boundaries and caps UTF-8 bytes', () => {
        const text = 'a'.repeat(14999) + '😀' + '中'.repeat(60000) + '\r';
        const chunks = inputChunks(text);
        expect(chunks.join('')).toBe(text);
        expect(chunks.every(chunk => Buffer.byteLength(chunk, 'utf8') <= 65536)).toBe(true);
        expect(chunks.every(chunk => !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
    });
    it('does not generate frames for empty input', () => expect(inputChunks('')).toEqual([]));
});
