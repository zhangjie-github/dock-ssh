import initSqlJs, { type Database } from 'sql.js';
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_SETTINGS, DEFAULT_WORKSPACE, type Profile, type ProfileDraft, type Settings, type Workspace, type Snippet, type KnownHost, type Credentials } from '../shared/types';

export interface SecretCodec { available(): boolean; encrypt(value: string): string; decrypt(value: string): string }

/** A single writer exports SQLite atomically; plaintext credentials never enter SQL. */
export class StateStore {
  private inTransaction = false;
  private constructor(private db: Database, private file: string, private codec: SecretCodec, private DatabaseType: new (data?: Uint8Array) => Database) {}
  static async open(directory: string, codec: SecretCodec, wasmPath: string) {
    mkdirSync(directory, { recursive: true });
    const SQL = await initSqlJs({ locateFile: () => wasmPath });
    const file = join(directory, 'dockssh.sqlite');
    const db = new SQL.Database(existsSync(file) ? readFileSync(file) : undefined);
    db.run('CREATE TABLE IF NOT EXISTS profiles(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS credentials(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS preferences(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS snippets(id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS known_hosts(id TEXT PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version = 1;');
    const store = new StateStore(db, file, codec, SQL.Database);
    store.flush();
    return store;
  }
  private get<T>(table: string, id: string): T | undefined {
    const statement = this.db.prepare(`SELECT data FROM ${table} WHERE id = ?`);
    try { statement.bind([id]); return statement.step() ? JSON.parse(statement.getAsObject().data as string) as T : undefined; } finally { statement.free(); }
  }
  private list<T>(table: string): T[] {
    const result = this.db.exec(`SELECT data FROM ${table} ORDER BY rowid`);
    return result[0]?.values.map(row => JSON.parse(row[0] as string) as T) ?? [];
  }
  private put(table: string, id: string, value: unknown) { this.db.run(`INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`, [id, JSON.stringify(value)]); }
  private remove(table: string, id: string) { this.db.run(`DELETE FROM ${table} WHERE id = ?`, [id]); }
  private flush() {
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, this.db.export(), { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
  private transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    const snapshot = this.db.export();
    this.inTransaction = true;
    this.db.run('BEGIN');
    try { const result = fn(); this.db.run('COMMIT'); this.flush(); return result; }
    catch (error) { this.db.close(); this.db = new this.DatabaseType(snapshot); throw error; }
    finally { this.inTransaction = false; }
  }
  profiles(): Profile[] { return this.list<Profile>('profiles').map(p => this.publicProfile(p)); }
  profile(id: string): Profile { const p = this.get<Profile>('profiles', id); if (!p) throw new Error('连接配置不存在'); return this.publicProfile(p); }
  private publicProfile(p: Profile): Profile {
    return { ...p, hasPassword: !!this.get('credentials', `${p.id}:password`), hasPassphrase: !!this.get('credentials', `${p.id}:passphrase`) };
  }
  saveProfile(draft: ProfileDraft): Profile {
    const { id = randomUUID(), password, passphrase, rememberPassword, rememberPassphrase, clearCredentials, ...fields } = draft;
    const previous = this.get<Profile>('profiles', id);
    if (fields.jumpProfileId === id) throw new Error('跳板机不能指向自身');
    if (fields.jumpProfileId) {
      const jump = this.profile(fields.jumpProfileId);
      if (jump.jumpProfileId) throw new Error('当前版本支持一层跳板机，请选择直连的跳板配置');
    }
    if (this.profiles().some(p => p.jumpProfileId === id) && fields.jumpProfileId) throw new Error('此连接已作为跳板使用，不能再配置另一层跳板');
    const encrypted: Record<string, string> = {};
    if (rememberPassword && password) encrypted.password = this.codec.encrypt(password);
    if (rememberPassphrase && passphrase) encrypted.passphrase = this.codec.encrypt(passphrase);
    const now = new Date().toISOString();
    const profile: Profile = { ...fields, id, createdAt: previous?.createdAt ?? now, updatedAt: now, lastConnected: previous?.lastConnected };
    return this.transaction(() => {
      this.put('profiles', id, profile);
      if (clearCredentials) { this.remove('credentials', `${id}:password`); this.remove('credentials', `${id}:passphrase`); }
      for (const [kind, remember] of [['password', rememberPassword], ['passphrase', rememberPassphrase]] as const) {
        if (remember === false || (remember !== true && (kind === 'password' ? password : passphrase) !== undefined)) this.remove('credentials', `${id}:${kind}`);
        if (encrypted[kind]) this.put('credentials', `${id}:${kind}`, encrypted[kind]);
      }
      return this.publicProfile(profile);
    });
  }
  deleteProfile(id: string) {
    if (this.profiles().some(p => p.jumpProfileId === id)) throw new Error('此连接正在被其他配置用作跳板机，请先修改关联');
    this.transaction(() => { this.remove('profiles', id); this.remove('credentials', `${id}:password`); this.remove('credentials', `${id}:passphrase`); const ws = this.workspace(); ws.profileIds = ws.profileIds.filter(p => p !== id); this.put('preferences', 'workspace', ws); });
  }
  credentials(id: string): Credentials {
    const result: Credentials = {};
    for (const kind of ['password', 'passphrase'] as const) { const encrypted = this.get<string>('credentials', `${id}:${kind}`); if (encrypted) { try { result[kind] = this.codec.decrypt(encrypted); } catch { throw new Error('无法解密保存的凭据，请编辑连接并重新输入'); } } }
    return result;
  }
  markConnected(id: string) { const p = this.get<Profile>('profiles', id); if (p) this.transaction(() => this.put('profiles', id, { ...p, lastConnected: new Date().toISOString() })); }
  settings(): Settings { return { ...DEFAULT_SETTINGS, ...this.get<Settings>('preferences', 'settings') }; }
  saveSettings(settings: Settings) { this.transaction(() => this.put('preferences', 'settings', settings)); return settings; }
  workspace(): Workspace { return { ...DEFAULT_WORKSPACE, ...this.get<Workspace>('preferences', 'workspace') }; }
  saveWorkspace(workspace: Workspace) { this.transaction(() => this.put('preferences', 'workspace', workspace)); }
  snippets(): Snippet[] { return this.list<Snippet>('snippets'); }
  saveSnippet(input: Omit<Snippet, 'id'> & { id?: string }) { const snippet = { ...input, id: input.id ?? randomUUID() }; this.transaction(() => this.put('snippets', snippet.id, snippet)); return snippet; }
  deleteSnippet(id: string) { this.transaction(() => this.remove('snippets', id)); }
  importConfiguration(profiles: ProfileDraft[], snippets: (Omit<Snippet, 'id'> & { id?: string })[]) {
    return this.transaction(() => { for (const profile of profiles) this.saveProfile(profile); for (const snippet of snippets) this.saveSnippet(snippet); return profiles.length; });
  }
  knownHosts(): KnownHost[] { return this.list<KnownHost>('known_hosts'); }
  trustHost(host: string, port: number, fingerprint: string) { this.transaction(() => this.put('known_hosts', `${host}:${port}`, { host, port, fingerprint, addedAt: new Date().toISOString() })); }
  forgetHost(host: string, port: number) { this.transaction(() => this.remove('known_hosts', `${host}:${port}`)); }
  close() { this.flush(); this.db.close(); }
}
