import { useRef, useState, type FormEvent } from 'react';
import { ChevronDown, FolderOpen, KeyRound, Shield, TerminalSquare } from 'lucide-react';
import type { Profile, ProfileDraft } from '../shared/types';
import { Dialog } from './Dialog';
import { errorMessage, invoke } from './api';
import { blankProfile } from './connectionInput';
export function ProfileDialog({ initial, profiles, secureStorage, onClose, onSave }: {
    initial?: Profile | ProfileDraft;
    profiles: Profile[];
    secureStorage: boolean;
    onClose: () => void;
    onSave: (draft: ProfileDraft, connect: boolean) => Promise<void>;
}) {
    const [draft, setDraft] = useState<ProfileDraft>(() => ({ ...blankProfile(), ...initial, password: undefined, passphrase: undefined }));
    const [tagsText, setTagsText] = useState(initial?.tags.join(', ') ?? '');
    const [advanced, setAdvanced] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
    const password = useRef<HTMLInputElement>(null), passphrase = useRef<HTMLInputElement>(null);
    const patch = (value: Partial<ProfileDraft>) => setDraft(d => ({ ...d, ...value }));
    async function submit(e: FormEvent<HTMLFormElement>) { e.preventDefault(); setError(''); setBusy(true); const connect = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'connect'; try {
        await onSave({ ...draft, tags: tagsText.split(',').map(s => s.trim()).filter(Boolean), name: draft.name.trim() || `${draft.username}@${draft.host}`, host: draft.host.trim(), username: draft.username.trim(), password: password.current?.value || undefined, passphrase: passphrase.current?.value || undefined }, connect);
        if (password.current)
            password.current.value = '';
        if (passphrase.current)
            passphrase.current.value = '';
    }
    catch (err) {
        setError(errorMessage(err));
    }
    finally {
        setBusy(false);
    } }
    return <Dialog title={initial?.id ? '编辑连接' : '新建 SSH 连接'} onClose={onClose} wide><form onSubmit={submit}>
    <div className="dialog-body"><div className="form-intro"><span className="feature-icon"><TerminalSquare size={23}/></span><div><strong>连接到你的服务器</strong><p>配置保存在本机，连接通过 SSH 加密传输。</p></div></div>
    <div className="form-grid"><label>连接名称<input autoFocus value={draft.name} onChange={e => patch({ name: e.target.value })} placeholder="例如：生产环境 · Web 01" maxLength={120}/></label><label>分组<input value={draft.group} onChange={e => patch({ group: e.target.value })} list="profile-groups" maxLength={120}/><datalist id="profile-groups">{[...new Set(profiles.map(p => p.group))].map(g => <option key={g} value={g}/>)}</datalist></label>
    <label>主机地址 <span className="required">*</span><input value={draft.host} onChange={e => patch({ host: e.target.value })} placeholder="IP 地址或域名" required autoComplete="off" maxLength={253}/></label><label>端口<input type="number" value={draft.port} onChange={e => patch({ port: Number(e.target.value) })} min={1} max={65535} required/></label>
    <label>用户名 <span className="required">*</span><input value={draft.username} onChange={e => patch({ username: e.target.value })} required autoComplete="off" maxLength={128}/></label><label>环境<select value={draft.environment} onChange={e => patch({ environment: e.target.value as ProfileDraft['environment'] })}><option value="development">开发环境</option><option value="testing">测试环境</option><option value="production">生产环境</option></select></label></div>
    <div className="form-section"><span><KeyRound size={15}/>身份认证</span><div className="segmented">{([['password', '密码'], ['key', 'SSH 私钥'], ['agent', 'SSH Agent']] as const).map(([value, label]) => <button type="button" className={draft.authType === value ? 'selected' : ''} key={value} onClick={() => patch({ authType: value })}>{label}</button>)}</div></div>
    {draft.authType === 'password' && <><label>密码<input ref={password} type="password" autoComplete="new-password" placeholder={(initial as Profile)?.hasPassword ? '已加密保存；留空保留原密码' : '连接密码，可在连接时输入'}/></label><label className="check"><input type="checkbox" checked={!!draft.rememberPassword} disabled={!secureStorage} onChange={e => patch({ rememberPassword: e.target.checked })}/>加密保存新输入的密码</label></>}
    {draft.authType === 'key' && <><label>私钥文件<div className="input-action"><input value={draft.privateKeyPath ?? ''} onChange={e => patch({ privateKeyPath: e.target.value })} placeholder="选择 OpenSSH / PEM 私钥文件" required/><button type="button" className="button" onClick={() => void invoke('dialog.privateKey', undefined).then(path => { if (path)
        patch({ privateKeyPath: path }); }).catch(err => setError(errorMessage(err)))}><FolderOpen size={16}/>浏览</button></div></label><label>私钥口令<input ref={passphrase} type="password" autoComplete="new-password" placeholder={(initial as Profile)?.hasPassphrase ? '已保存；留空保留原口令' : '无口令的私钥可留空'}/></label><label className="check"><input type="checkbox" checked={!!draft.rememberPassphrase} disabled={!secureStorage} onChange={e => patch({ rememberPassphrase: e.target.checked })}/>加密保存新输入的私钥口令</label></>}
    {draft.authType === 'agent' && <label>Agent 地址<input value={draft.agentPath ?? ''} onChange={e => patch({ agentPath: e.target.value })} placeholder="留空使用系统 SSH Agent"/><span className="field-hint">请先将密钥加载到系统 SSH Agent。</span></label>}
    {!secureStorage && <p className="inline-warning"><Shield size={15}/>当前系统加密存储不可用，凭据仅用于本次运行。</p>}
    <button type="button" className="advanced-toggle" aria-expanded={advanced} onClick={() => setAdvanced(v => !v)}><ChevronDown size={15} className={advanced ? 'rotated' : ''}/>高级设置<span>跳板机、代理、连接参数</span></button>
    {advanced && <div className="advanced-content"><div className="form-grid"><label>跳板机<select value={draft.jumpProfileId ?? ''} onChange={e => patch({ jumpProfileId: e.target.value || undefined, proxy: e.target.value ? undefined : draft.proxy })}><option value="">直接连接</option>{profiles.filter(p => p.id !== draft.id).map(p => <option value={p.id} key={p.id}>{p.name}</option>)}</select><span className="field-hint">跳板机使用该连接已保存的认证资料。</span></label><label>标签<input value={tagsText} onChange={e => setTagsText(e.target.value)} placeholder="Linux, 运维"/></label><label>连接超时（秒）<input type="number" min={5} max={120} value={draft.readyTimeout / 1000} onChange={e => patch({ readyTimeout: Number(e.target.value) * 1000 })}/></label><label>保活间隔（秒）<input type="number" min={0} max={300} value={draft.keepaliveInterval / 1000} onChange={e => patch({ keepaliveInterval: Number(e.target.value) * 1000 })}/></label></div>
    <label>网络代理<select disabled={!!draft.jumpProfileId} value={draft.proxy?.type ?? 'none'} onChange={e => patch({ proxy: e.target.value === 'none' ? undefined : { type: e.target.value as 'socks5' | 'http', host: draft.proxy?.host ?? '127.0.0.1', port: draft.proxy?.port ?? 1080 } })}><option value="none">无代理</option><option value="socks5">SOCKS5</option><option value="http">HTTP CONNECT</option></select></label>{draft.proxy && <div className="form-grid"><label>代理地址<input required value={draft.proxy.host} onChange={e => patch({ proxy: { ...draft.proxy!, host: e.target.value } })}/></label><label>代理端口<input type="number" required min={1} max={65535} value={draft.proxy.port} onChange={e => patch({ proxy: { ...draft.proxy!, port: Number(e.target.value) } })}/></label></div>}
    {initial?.id && <label className="check"><input type="checkbox" checked={!!draft.clearCredentials} onChange={e => patch({ clearCredentials: e.target.checked })}/>清除该连接之前保存的密码和口令</label>}</div>}
    {error && <p className="inline-error" role="alert">{error}</p>}</div>
    <footer className="dialog-footer"><button type="button" className="button" onClick={onClose} disabled={busy}>取消</button><button type="submit" value="save" className="button" disabled={busy}>{busy ? '正在保存…' : '仅保存'}</button><button type="submit" value="connect" className="button primary" disabled={busy}>{busy ? '请稍候…' : '保存并连接'}</button></footer>
    </form></Dialog>;
}
