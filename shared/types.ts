export type AuthType = 'password' | 'key' | 'agent';
export interface Profile {
  id: string; name: string; host: string; port: number; username: string;
  group: string; tags: string[]; favorite: boolean; authType: AuthType;
  privateKeyPath?: string; agentPath?: string; jumpProfileId?: string;
  proxy?: { type: 'socks5' | 'http'; host: string; port: number };
  keepaliveInterval: number; readyTimeout: number; environment: 'development' | 'production' | 'testing';
  hasPassword?: boolean; hasPassphrase?: boolean; lastConnected?: string; createdAt: string; updatedAt: string;
}
export interface Credentials { password?: string; passphrase?: string }
export type ProfileDraft = Omit<Profile, 'id' | 'createdAt' | 'updatedAt' | 'hasPassword' | 'hasPassphrase' | 'lastConnected'> & { id?: string; password?: string; passphrase?: string; rememberPassword?: boolean; rememberPassphrase?: boolean; clearCredentials?: boolean };
export interface Settings { theme: 'dark' | 'light' | 'system'; fontSize: number; fontFamily: string; scrollback: number; compact: boolean; confirmMultilinePaste: boolean; defaultDownloadPath?: string }
export interface Snippet { id: string; name: string; command: string; group: string }
export interface Workspace { profileIds: string[]; split: 'none' | 'horizontal' | 'vertical'; filesVisible: boolean }
export interface KnownHost { host: string; port: number; fingerprint: string; addedAt: string }
export interface Snapshot { profiles: Profile[]; settings: Settings; snippets: Snippet[]; workspace: Workspace; knownHosts: KnownHost[]; version: string; secureStorage: boolean; platform: NodeJS.Platform }
export type SessionStatus = 'connecting' | 'authenticating' | 'connected' | 'disconnected' | 'error';
export interface RemoteFile { name: string; path: string; size: number; modified: number; mode: number; isDirectory: boolean; isSymlink: boolean }
export interface RemoteFileProperties {
  path: string; kind: 'file' | 'directory' | 'symlink' | 'other';
  size: number | null; modified: number | null; accessed: number | null;
  mode: number | null; uid: number | null; gid: number | null; linkTarget?: string;
}
export interface RemoteSizeResult {
  requestId: string; sessionId: string; path: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  bytes: number; fileCount: number; directoryCount: number; symlinkCount: number;
  skippedCount: number; complete: boolean; issues: string[];
}
export interface Transfer { id: string; sessionId: string; direction: 'upload' | 'download'; name: string; localPath: string; remotePath: string; total: number; transferred: number; status: 'queued' | 'running' | 'completed' | 'cancelled' | 'error'; error?: string }
export interface TunnelSpec { id?: string; sessionId: string; type: 'local' | 'remote' | 'dynamic'; bindHost: string; bindPort: number; targetHost: string; targetPort: number }
export interface Tunnel extends TunnelSpec { id: string; status: 'active' | 'closed' | 'error'; error?: string }
export interface DiskMetric { filesystem: string; mount: string; totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number }
export interface NetworkMetric { name: string; receivedBytes: number; transmittedBytes: number; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null }
export interface ProcessMemoryMetric { pid: number; uid: number | null; name: string; residentBytes: number | null; memoryPercent: number | null; cpuPercent: number | null; identity: string | null }
export interface ProcessTerminationResult { status: 'signalled' | 'exited' }
export interface ProcessMemorySnapshot { items: ProcessMemoryMetric[]; totalCount: number; truncated: boolean; warnings: string[] }
export interface ServerMetrics {
  sessionId: string; sampledAt: number; status: 'ok' | 'unsupported'; platform: string;
  cpuPercent: number | null; cpuCores: number | null; loadAverage: [number, number, number] | null;
  uptimeSeconds: number | null;
  memory: { totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number } | null;
  swap: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
  disks: DiskMetric[]; interfaces: NetworkMetric[]; defaultInterface: string | null; warnings: string[];
  processes: ProcessMemorySnapshot | null;
}
export type AppEvent =
  | { type: 'app-close-requested'; requestId: string; mode: 'window' | 'app'; activeConnections: number; pendingTransfers: number }
  | { type: 'session-state'; sessionId: string; status: SessionStatus; message?: string }
  | { type: 'terminal-data'; sessionId: string; data: string }
  | { type: 'hostkey'; sessionId: string; challengeId: string; host: string; port: number; fingerprint: string; previous?: string }
  | { type: 'hostkey-trusted'; host: string; port: number; fingerprint: string }
  | { type: 'auth-prompt'; sessionId: string; challengeId: string; name: string; instructions: string; prompts: { prompt: string; echo: boolean }[] }
  | { type: 'transfer'; transfer: Transfer }
  | { type: 'tunnel'; tunnel: Tunnel }
  | { type: 'notice'; message: string };
export interface Commands {
  'bootstrap': { args: undefined; result: Snapshot };
  'profile.save': { args: ProfileDraft; result: Profile };
  'profile.delete': { args: { id: string }; result: void };
  'profile.duplicate': { args: { id: string }; result: Profile };
  'session.connect': { args: { profileId: string; credentials?: Credentials }; result: { sessionId: string } };
  'session.disconnect': { args: { sessionId: string }; result: void };
  'session.input': { args: { sessionId: string; data: string }; result: void };
  'session.resize': { args: { sessionId: string; cols: number; rows: number }; result: void };
  'session.ack': { args: { sessionId: string; bytes: number }; result: void };
  'session.trust': { args: { challengeId: string; accept: boolean; remember: boolean }; result: void };
  'session.auth': { args: { challengeId: string; answers: string[] }; result: void };
  'session.logging': { args: { sessionId: string; enabled: boolean }; result: { path?: string } };
  'metrics.sample': { args: { sessionId: string }; result: ServerMetrics };
  'process.terminate': { args: { sessionId: string; pid: number; identity: string; requestId: string }; result: ProcessTerminationResult };
  'files.list': { args: { sessionId: string; path: string }; result: { path: string; files: RemoteFile[] } };
  'files.properties': { args: { sessionId: string; path: string }; result: RemoteFileProperties };
  'files.size': { args: { sessionId: string; path: string; requestId: string }; result: RemoteSizeResult };
  'files.size.cancel': { args: { sessionId: string; requestId: string }; result: void };
  'files.mkdir': { args: { sessionId: string; path: string }; result: void };
  'files.rename': { args: { sessionId: string; oldPath: string; newPath: string }; result: void };
  'files.delete': { args: { sessionId: string; path: string; isDirectory: boolean }; result: void };
  'files.chmod': { args: { sessionId: string; path: string; mode: number }; result: void };
  'files.upload': { args: { sessionId: string; remotePath: string }; result: Transfer[] };
  'files.download': { args: { sessionId: string; remotePath: string; name: string }; result: Transfer | null };
  'transfer.cancel': { args: { id: string }; result: void };
  'transfer.retry': { args: { id: string }; result: Transfer };
  'tunnel.open': { args: TunnelSpec; result: Tunnel };
  'tunnel.close': { args: { id: string }; result: void };
  'tunnel.list': { args: { sessionId: string }; result: Tunnel[] };
  'settings.save': { args: Settings; result: Settings };
  'snippet.save': { args: Omit<Snippet, 'id'> & { id?: string }; result: Snippet };
  'snippet.delete': { args: { id: string }; result: void };
  'workspace.save': { args: Workspace; result: void };
  'config.export': { args: undefined; result: boolean };
  'config.import': { args: undefined; result: { imported: number; warnings: string[] } | null };
  'config.importOpenSSH': { args: undefined; result: { imported: number; warnings: string[] } | null };
  'hostkey.delete': { args: { host: string; port: number }; result: void };
  'dialog.privateKey': { args: undefined; result: string | null };
  'app.openDataFolder': { args: undefined; result: void };
  'app.confirmClose': { args: { requestId: string; mode: 'window' | 'app'; confirm: boolean }; result: void };
  'clipboard.readText': { args: undefined; result: string };
}
export type CommandName = keyof Commands;
export interface DockSSHBridge {
  invoke<K extends CommandName>(method: K, args: Commands[K]['args']): Promise<Commands[K]['result']>;
  subscribe(listener: (event: AppEvent) => void): () => void;
}
export const COMMANDS: CommandName[] = ['bootstrap','profile.save','profile.delete','profile.duplicate','session.connect','session.disconnect','session.input','session.resize','session.ack','session.trust','session.auth','session.logging','metrics.sample','process.terminate','files.list','files.properties','files.size','files.size.cancel','files.mkdir','files.rename','files.delete','files.chmod','files.upload','files.download','transfer.cancel','transfer.retry','tunnel.open','tunnel.close','tunnel.list','settings.save','snippet.save','snippet.delete','workspace.save','config.export','config.import','config.importOpenSSH','hostkey.delete','dialog.privateKey','app.openDataFolder','app.confirmClose','clipboard.readText'];
export const DEFAULT_SETTINGS: Settings = { theme: 'dark', fontSize: 14, fontFamily: 'ui-monospace, "SF Mono", Menlo, "Cascadia Code", Consolas, monospace', scrollback: 10000, compact: false, confirmMultilinePaste: true };
export const DEFAULT_WORKSPACE: Workspace = { profileIds: [], split: 'none', filesVisible: true };
export interface WorkerConnect { sessionId: string; profile: Profile; credentials: Credentials; jump?: { profile: Profile; credentials: Credentials }; knownHosts: KnownHost[] }
export interface WorkerRequest { id: string; method: string; args: unknown }
export type WorkerResponse = { id: string; result?: unknown; error?: string } | { event: AppEvent };
declare global { interface Window { dockssh?: DockSSHBridge } }
