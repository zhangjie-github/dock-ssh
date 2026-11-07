import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { StateStore, type SecretCodec } from '../electron/store';
import type { ProfileDraft } from '../shared/types';
const require = createRequire(import.meta.url);
const codec: SecretCodec = { available: () => true, encrypt: s => Buffer.from(s.split('').reverse().join('')).toString('base64'), decrypt: s => Buffer.from(s, 'base64').toString().split('').reverse().join('') };
const draft: ProfileDraft = { name: 'Test', host: '127.0.0.1', port: 22, username: 'tester', authType: 'password', group: '开发', tags: [], favorite: false, keepaliveInterval: 15000, readyTimeout: 20000, environment: 'development' };
describe('SQLite persistence', () => {
  it('rolls back both in-memory and disk state on a failed write, and imports atomically', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dockssh-store-'));
    const store = await StateStore.open(directory, codec, require.resolve('sql.js/dist/sql-wasm.wasm'));
    const temporaryFile = join(directory, 'dockssh.sqlite.tmp');
    try {
      const bytes = readFileSync(join(directory, 'dockssh.sqlite'));
      mkdirSync(temporaryFile);
      expect(() => store.saveProfile(draft)).toThrow();
      expect(store.profiles()).toEqual([]);
      expect(readFileSync(join(directory, 'dockssh.sqlite')).equals(bytes)).toBe(true);
      rmSync(temporaryFile, { recursive: true });
      expect(() => store.importConfiguration([draft, { ...draft, jumpProfileId: 'missing' }], [])).toThrow();
      expect(store.profiles()).toEqual([]);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
  });
  it('persists only encrypted credentials, reopens data and deletes credentials with profiles', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dockssh-store-'));
    let store = await StateStore.open(directory, codec, require.resolve('sql.js/dist/sql-wasm.wasm'));
    try {
      const p = store.saveProfile({ ...draft, password: 'unique-test-secret-82', rememberPassword: true });
      expect(store.credentials(p.id).password).toBe('unique-test-secret-82');
      expect(p.hasPassword).toBe(true);
      expect(readFileSync(join(directory, 'dockssh.sqlite')).includes(Buffer.from('unique-test-secret-82'))).toBe(false);
      store.close();
      store = await StateStore.open(directory, codec, require.resolve('sql.js/dist/sql-wasm.wasm'));
      expect(store.profile(p.id).name).toBe('Test');
      expect(store.credentials(p.id).password).toBe('unique-test-secret-82');
      store.saveProfile({ ...draft, id: p.id, rememberPassword: false });
      expect(store.credentials(p.id)).toEqual({});
      store.deleteProfile(p.id);
      expect(store.profiles()).toHaveLength(0);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
  });
  it('preserves jump references and never persists a profile when encryption fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dockssh-store-'));
    const store = await StateStore.open(directory, { ...codec, encrypt: () => { throw new Error('Unavailable'); } }, require.resolve('sql.js/dist/sql-wasm.wasm'));
    try {
      expect(() => store.saveProfile({ ...draft, password: 'x', rememberPassword: true })).toThrow('Unavailable');
      expect(store.profiles()).toHaveLength(0);
      const jump = store.saveProfile(draft);
      const target = store.saveProfile({ ...draft, name: 'target', jumpProfileId: jump.id });
      expect(() => store.deleteProfile(jump.id)).toThrow('跳板机');
      expect(() => store.saveProfile({ ...draft, id: jump.id, jumpProfileId: target.id })).toThrow();
      store.deleteProfile(target.id); store.deleteProfile(jump.id);
    } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});
