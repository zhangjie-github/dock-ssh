import { z } from 'zod';
import { DEFAULT_SETTINGS, DEFAULT_WORKSPACE, type CommandName } from './types';

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, '标识符格式不正确');
const noControls = /^[^\u0000-\u001f\u007f]+$/;
const label = z.string().trim().min(1).max(128).regex(noControls, '不能包含控制字符');
const group = z.string().trim().max(128).refine(value => !/[\u0000-\u001f\u007f]/.test(value), '不能包含控制字符');
export const hostSchema = z.string().trim().min(1).max(253)
  .regex(/^[^\s\u0000-\u001f\u007f/\\@?#'"`]+$/, '主机地址不能包含空白、控制字符或 URL 路径')
  .refine(value => !value.startsWith('-'), '主机地址格式不正确')
  .transform(value => value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value);
const port = z.number().int().min(1).max(65535);
const path = z.string().min(1).max(4096).refine(value => !value.includes('\0'), '路径不能包含空字符');
const optionalPath = z.preprocess(value => value === '' ? undefined : value, path.optional());
const optionalId = z.preprocess(value => value === '' ? undefined : value, id.optional());
const secret = z.string().max(16384);
const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;
const terminalInput = z.string().max(65536).refine(value => utf8Length(value) <= 65536, '单次输入不能超过 64 KiB');
const credentials = z.object({ password: secret.optional(), passphrase: secret.optional() }).strip();
const session = z.object({ sessionId: id }).strip();
const item = z.object({ id }).strip();
const file = session.extend({ path });

export const profileDraftSchema = z.object({
  id: id.optional(),
  name: label,
  host: hostSchema,
  port: port.default(22),
  username: z.string().trim().min(1).max(128).regex(/^[^\s\u0000-\u001f\u007f]+$/, '用户名不能包含空白或控制字符'),
  group: group.default('未分组'),
  tags: z.array(z.string().trim().min(1).max(32).regex(noControls)).max(20).default([]),
  favorite: z.boolean().default(false),
  authType: z.enum(['password', 'key', 'agent']).default('password'),
  privateKeyPath: optionalPath,
  agentPath: optionalPath,
  jumpProfileId: optionalId,
  proxy: z.object({ type: z.enum(['socks5', 'http']), host: hostSchema, port }).strip().optional(),
  keepaliveInterval: z.number().int().min(0).max(600000).default(15000),
  readyTimeout: z.number().int().min(1000).max(120000).default(20000),
  environment: z.enum(['development', 'production', 'testing']).default('development'),
  password: secret.optional(),
  passphrase: secret.optional(),
  rememberPassword: z.boolean().optional(),
  rememberPassphrase: z.boolean().optional(),
  clearCredentials: z.boolean().optional(),
}).strip().superRefine((profile, context) => {
  if (profile.jumpProfileId && profile.proxy) context.addIssue({ code: 'custom', path: ['proxy'], message: '目标连接不能同时配置跳板机和代理；请把代理配置在跳板机上' });
});

export const settingsSchema = z.object({
  theme: z.enum(['dark', 'light', 'system']).default(DEFAULT_SETTINGS.theme),
  fontSize: z.number().int().min(10).max(32).default(DEFAULT_SETTINGS.fontSize),
  fontFamily: z.string().trim().min(1).max(256).regex(noControls).default(DEFAULT_SETTINGS.fontFamily),
  scrollback: z.number().int().min(1000).max(100000).default(DEFAULT_SETTINGS.scrollback),
  compact: z.boolean().default(DEFAULT_SETTINGS.compact),
  confirmMultilinePaste: z.boolean().default(DEFAULT_SETTINGS.confirmMultilinePaste),
  defaultDownloadPath: optionalPath,
}).strip();

export const workspaceSchema = z.object({
  profileIds: z.array(id).max(100).default(DEFAULT_WORKSPACE.profileIds),
  split: z.enum(['none', 'horizontal', 'vertical']).default(DEFAULT_WORKSPACE.split),
  filesVisible: z.boolean().default(DEFAULT_WORKSPACE.filesVisible),
}).strip();

export const snippetSchema = z.object({
  id: id.optional(), name: label, command: terminalInput.refine(value => value.trim().length > 0, '命令不能为空'),
  group: group.default('常用命令'),
}).strip();

const tunnelSchema = z.object({
  id: id.optional(), sessionId: id, type: z.enum(['local', 'remote', 'dynamic']),
  bindHost: hostSchema.default('127.0.0.1'), bindPort: port,
  targetHost: z.string().max(253).default(''), targetPort: z.number().int().min(0).max(65535).default(0),
}).strip().superRefine((value, ctx) => {
  if (value.type !== 'dynamic') {
    const checkedHost = hostSchema.safeParse(value.targetHost);
    if (!checkedHost.success) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targetHost'], message: '请输入有效的目标主机' });
    if (value.targetPort < 1) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targetPort'], message: '目标端口应为 1–65535' });
  }
}).transform(value => ({ ...value, targetHost: value.type === 'dynamic' ? '' : hostSchema.parse(value.targetHost), targetPort: value.type === 'dynamic' ? 0 : value.targetPort }));

const schemas: Record<CommandName, z.ZodTypeAny> = {
  bootstrap: z.undefined(),
  'profile.save': profileDraftSchema,
  'profile.delete': item,
  'profile.duplicate': item,
  'session.connect': z.object({ profileId: id, credentials: credentials.optional() }).strip(),
  'session.disconnect': session,
  'session.input': session.extend({ data: terminalInput }),
  'session.resize': session.extend({ cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }),
  'session.ack': session.extend({ bytes: z.number().int().min(1).max(4 * 1024 * 1024) }),
  'session.trust': z.object({ challengeId: id, accept: z.boolean(), remember: z.boolean() }).strip(),
  'session.auth': z.object({ challengeId: id, answers: z.array(secret).max(32) }).strip(),
  'session.logging': session.extend({ enabled: z.boolean() }),
  'metrics.sample': session,
  'process.terminate': session.extend({ pid: z.number().int().min(2).max(0x7fffffff), identity: z.string().regex(/^\d{1,20}$/, '进程身份无效'), requestId: id }),
  'files.list': file,
  'files.properties': file,
  'files.size': file.extend({ requestId: id }),
  'files.size.cancel': session.extend({ requestId: id }),
  'files.mkdir': file,
  'files.rename': session.extend({ oldPath: path, newPath: path }),
  'files.delete': file.extend({ isDirectory: z.boolean() }),
  'files.chmod': file.extend({ mode: z.number().int().min(0).max(0o7777) }),
  'files.upload': session.extend({ remotePath: path }),
  'files.download': session.extend({ remotePath: path, name: z.string().min(1).max(255).refine(value => !/[\u0000/\\]/.test(value) && value !== '.' && value !== '..', '文件名不能包含路径分隔符') }),
  'transfer.cancel': item,
  'transfer.retry': item,
  'tunnel.open': tunnelSchema,
  'tunnel.close': item,
  'tunnel.list': session,
  'settings.save': settingsSchema,
  'snippet.save': snippetSchema,
  'snippet.delete': item,
  'workspace.save': workspaceSchema,
  'config.export': z.undefined(),
  'config.import': z.undefined(),
  'config.importOpenSSH': z.undefined(),
  'hostkey.delete': z.object({ host: hostSchema, port }).strip(),
  'dialog.privateKey': z.undefined(),
  'app.openDataFolder': z.undefined(),
  'app.confirmClose': z.object({ requestId: id, mode: z.enum(['window', 'app']).default('app'), confirm: z.boolean() }).strip(),
  'clipboard.readText': z.undefined(),
};

/** The IPC boundary accepts only known commands and strips untrusted extra properties. */
export function validateCommand(method: CommandName, args: unknown): any {
  if (!Object.prototype.hasOwnProperty.call(schemas, method)) throw new Error('不支持的操作');
  const result = schemas[method].safeParse(args);
  if (!result.success) {
    const details = result.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || '参数'}：${issue.message}`).join('；');
    throw new Error(`参数不合法：${details}`);
  }
  return result.data;
}
