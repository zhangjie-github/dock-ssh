import { useEffect, useState } from 'react';
import { ArrowRight, Check, FolderOpen, KeyRound, Monitor, Moon, Plus, ShieldCheck, Sun, Trash2, Unplug, Zap } from 'lucide-react';
import type { KnownHost, Settings, Snippet, Tunnel, TunnelSpec } from '../shared/types';
import { Dialog } from './Dialog';
import { errorMessage, invoke } from './api';
import { commandParameters, fillCommandParameters } from './commandTemplate';

export function SnippetParametersDialog({ snippet, onApply, onClose }: { snippet: Snippet; onApply: (command: string) => void; onClose: () => void }) {
    const parameters = commandParameters(snippet.command);
    const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(parameters.map(name => [name, ''])));
    const preview = fillCommandParameters(snippet.command, values);
    return <Dialog title={`填写命令参数 · ${snippet.name}`} onClose={onClose} wide>
        <form onSubmit={event => { event.preventDefault(); onApply(preview); }}>
            <div className="dialog-body">
                <p className="field-hint">填写参数后，命令会进入编辑区。核对内容后再点击发送。</p>
                <div className="parameter-fields">
                    {parameters.map((name, index) => <label key={name}>{name}<input autoFocus={index === 0} required value={values[name]} onChange={event => setValues(current => ({ ...current, [name]: event.target.value }))} autoComplete="off"/></label>)}
                </div>
                <label>命令预览<textarea className="code-input" rows={5} readOnly value={preview}/></label>
            </div>
            <footer className="dialog-footer"><button type="button" className="button" onClick={onClose}>取消</button><button className="button primary" type="submit">填入命令编辑器</button></footer>
        </form>
    </Dialog>;
}
export function SettingsDialog({ settings, knownHosts, onSave, onClose, onRefresh, onError }: {
    settings: Settings;
    knownHosts: KnownHost[];
    onSave: (settings: Settings) => Promise<void>;
    onClose: () => void;
    onRefresh: () => Promise<void>;
    onError: (message: string) => void;
}) {
    const [draft, setDraft] = useState(settings), [tab, setTab] = useState<'appearance' | 'security' | 'data'>('appearance'), [busy, setBusy] = useState(false), [error, setError] = useState('');
    const change = (value: Partial<Settings>) => setDraft(s => ({ ...s, ...value }));
    return <Dialog title="偏好设置" onClose={onClose} wide><form onSubmit={e => { e.preventDefault(); setBusy(true); void onSave(draft).catch(err => setError(errorMessage(err))).finally(() => setBusy(false)); }}><nav className="settings-tabs">{([['appearance', '外观与终端'], ['security', '主机信任'], ['data', '数据与迁移']] as const).map(([id, label]) => <button type="button" className={tab === id ? 'selected' : ''} key={id} onClick={() => setTab(id)}>{label}</button>)}</nav><div className="dialog-body">
    {tab === 'appearance' && <><label>外观主题</label><div className="theme-choices">{([['dark', '深色', Moon], ['light', '浅色', Sun], ['system', '跟随系统', Monitor]] as const).map(([value, label, Icon]) => <button key={value} type="button" className={draft.theme === value ? 'selected' : ''} onClick={() => change({ theme: value })}><Icon size={20}/><span>{label}</span>{draft.theme === value && <Check size={14}/>}</button>)}</div><div className="form-grid"><label>终端字体<input value={draft.fontFamily} onChange={e => change({ fontFamily: e.target.value })} required/></label><label>字号<input type="number" min={10} max={32} value={draft.fontSize} onChange={e => change({ fontSize: Number(e.target.value) })}/></label><label>滚动缓冲行数<input type="number" min={1000} max={100000} step={1000} value={draft.scrollback} onChange={e => change({ scrollback: Number(e.target.value) })}/></label></div><label className="check"><input type="checkbox" checked={draft.compact} onChange={e => change({ compact: e.target.checked })}/>紧凑会话列表</label><label className="check"><input type="checkbox" checked={draft.confirmMultilinePaste} onChange={e => change({ confirmMultilinePaste: e.target.checked })}/>粘贴多行文本前预览确认</label></>}
    {tab === 'security' && <><div className="form-intro"><span className="feature-icon"><ShieldCheck size={22}/></span><div><strong>已信任的服务器</strong><p>指纹变化时会停止连接。重新信任之前，请向管理员核对。</p></div></div>{knownHosts.length === 0 ? <p className="muted">尚未保存任何主机指纹。</p> : <div className="trusted-list">{knownHosts.map(h => <div className="trusted-row" key={`${h.host}:${h.port}`}><KeyRound size={16}/><div><strong>{h.host}:{h.port}</strong><code>{h.fingerprint}</code></div><button type="button" className="icon-button danger-text" title="移除已保存的指纹" onClick={() => { if (window.confirm(`移除 ${h.host}:${h.port} 的已保存指纹？下次连接将重新核验。`))
        void invoke('hostkey.delete', { host: h.host, port: h.port }).then(onRefresh).catch(err => onError(errorMessage(err))); }}><Trash2 size={15}/></button></div>)}</div>}</>}
    {tab === 'data' && <><div className="data-action"><div><strong>导出配置备份</strong><p>包含连接、分组和命令片段，不包含密码、私钥或已信任指纹。</p></div><button type="button" className="button" onClick={() => void invoke('config.export', undefined).catch(err => onError(errorMessage(err)))}>导出</button></div><div className="data-action"><div><strong>导入 DockSSH 配置</strong><p>已有连接保留，导入的连接会加入列表。</p></div><button type="button" className="button" onClick={() => void invoke('config.import', undefined).then(async (r) => { if (r) {
        await onRefresh();
        onError(`已导入 ${r.imported} 个连接${r.warnings.length ? '；' + r.warnings.join('；') : ''}`);
    } }).catch(err => onError(errorMessage(err)))}>导入</button></div><div className="data-action"><div><strong>导入 OpenSSH config</strong><p>读取具体主机配置，无法兼容的项目会在导入后说明。</p></div><button type="button" className="button" onClick={() => void invoke('config.importOpenSSH', undefined).then(async (r) => { if (r) {
        await onRefresh();
        onError(`已导入 ${r.imported} 个连接${r.warnings.length ? '；' + r.warnings.join('；') : ''}`);
    } }).catch(err => onError(errorMessage(err)))}>选择文件</button></div><button type="button" className="button" onClick={() => void invoke('app.openDataFolder', undefined).catch(err => onError(errorMessage(err)))}><FolderOpen size={15}/>打开本地数据目录</button></>}
    {error && <p className="inline-error" role="alert">{error}</p>}</div><footer className="dialog-footer"><button type="button" className="button" onClick={onClose}>取消</button><button type="submit" className="button primary" disabled={busy}>{busy ? '保存中…' : '保存设置'}</button></footer></form></Dialog>;
}
export function SnippetDialog({ snippets, onChanged, onClose, onError }: {
    snippets: Snippet[];
    onChanged: () => Promise<void>;
    onClose: () => void;
    onError: (message: string) => void;
}) {
    const [editing, setEditing] = useState<Partial<Snippet>>({ name: '', command: '', group: '常用命令' }), [busy, setBusy] = useState(false);
    return <Dialog title="快捷命令管理" onClose={onClose} wide><div className="snippet-manager"><div className="snippet-list"><button className="button" onClick={() => setEditing({ name: '', command: '', group: '常用命令' })}><Plus size={15}/>新建命令</button>{snippets.map(s => <div className={`snippet-item ${editing.id === s.id ? 'selected' : ''}`} key={s.id}><button onClick={() => setEditing(s)}><Zap size={14}/><span>{s.name}<small>{s.group}</small></span></button><button className="icon-button danger-text" title="删除命令" onClick={() => { if (window.confirm(`删除快捷命令“${s.name}”？`))
        void invoke('snippet.delete', { id: s.id }).then(onChanged).catch(err => onError(errorMessage(err))); }}><Trash2 size={14}/></button></div>)}</div><form onSubmit={e => { e.preventDefault(); setBusy(true); void invoke('snippet.save', { id: editing.id, name: editing.name ?? '', command: editing.command ?? '', group: editing.group ?? '常用命令' }).then(async (saved) => { setEditing(saved); await onChanged(); }).catch(err => onError(errorMessage(err))).finally(() => setBusy(false)); }}><label>名称<input required value={editing.name ?? ''} onChange={e => setEditing(s => ({ ...s, name: e.target.value }))} placeholder="例如：查看系统负载"/></label><label>分组<input value={editing.group ?? ''} onChange={e => setEditing(s => ({ ...s, group: e.target.value }))}/></label><label>命令内容<textarea required rows={7} className="code-input" value={editing.command ?? ''} onChange={e => setEditing(s => ({ ...s, command: e.target.value }))} placeholder="uptime"/></label><p className="field-hint">使用 {'{{变量名}}'} 定义参数，例如 {'tail -n {{行数}} /var/log/{{文件名}}'}。填写后会进入编辑区，确认后再发送。</p><button className="button primary" disabled={busy}>{busy ? '保存中…' : '保存命令'}</button></form></div></Dialog>;
}
export function TunnelDialog({ sessionId, onClose, onError }: {
    sessionId: string;
    onClose: () => void;
    onError: (message: string) => void;
}) {
    const [tunnels, setTunnels] = useState<Tunnel[]>([]), [spec, setSpec] = useState<TunnelSpec>({ sessionId, type: 'local', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '127.0.0.1', targetPort: 80 }), [busy, setBusy] = useState(false);
    const refresh = () => invoke('tunnel.list', { sessionId }).then(setTunnels);
    useEffect(() => { void refresh().catch(err => onError(errorMessage(err))); return window.dockssh?.subscribe(e => { if (e.type === 'tunnel' && e.tunnel.sessionId === sessionId)
        setTunnels(list => [...list.filter(t => t.id !== e.tunnel.id), e.tunnel]); }); }, [sessionId]);
    const patch = (value: Partial<TunnelSpec>) => setSpec(s => ({ ...s, ...value }));
    return <Dialog title="SSH 隧道" onClose={onClose} wide><form onSubmit={e => { e.preventDefault(); setBusy(true); void invoke('tunnel.open', spec).then(refresh).catch(err => onError(errorMessage(err))).finally(() => setBusy(false)); }}><div className="dialog-body"><label>转发方式<select value={spec.type} onChange={e => patch({ type: e.target.value as TunnelSpec['type'] })}><option value="local">本地转发：本机 → 远程服务</option><option value="remote">远程转发：远程端口 → 本机服务</option><option value="dynamic">动态转发：本地 SOCKS5 代理</option></select></label><div className="tunnel-route"><div className="form-grid"><label>监听地址<input required value={spec.bindHost} onChange={e => patch({ bindHost: e.target.value })}/></label><label>监听端口<input type="number" required min={1} max={65535} value={spec.bindPort} onChange={e => patch({ bindPort: Number(e.target.value) })}/></label></div>{spec.type !== 'dynamic' && <><ArrowRight size={18}/><div className="form-grid"><label>目标地址<input required value={spec.targetHost} onChange={e => patch({ targetHost: e.target.value })}/></label><label>目标端口<input type="number" required min={1} max={65535} value={spec.targetPort} onChange={e => patch({ targetPort: Number(e.target.value) })}/></label></div></>}</div><p className="field-hint">默认只监听回环地址。隧道随当前 SSH 会话关闭。</p><button className="button primary" disabled={busy}><Plus size={15}/>{busy ? '正在创建…' : '创建隧道'}</button><div className="tunnel-list">{tunnels.length === 0 ? <p className="muted">当前会话还没有隧道。</p> : tunnels.map(t => <div className="tunnel-item" key={t.id}><span className={`tiny-dot ${t.status === 'active' ? 'online' : ''}`}/><div><strong>{t.type === 'dynamic' ? 'SOCKS5' : t.type === 'local' ? '本地转发' : '远程转发'} · {t.bindHost}:{t.bindPort}</strong><small>{t.type !== 'dynamic' ? `→ ${t.targetHost}:${t.targetPort}` : '动态代理'} · {t.error ?? (t.status === 'active' ? '运行中' : t.status === 'closed' ? '已关闭' : '失败')}</small></div>{t.status === 'active' && <button type="button" className="icon-button" title="关闭隧道" onClick={() => void invoke('tunnel.close', { id: t.id }).then(refresh).catch(err => onError(errorMessage(err)))}><Unplug size={15}/></button>}</div>)}</div></div></form></Dialog>;
}
