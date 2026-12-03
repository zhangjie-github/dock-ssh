import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, Bookmark, Check, ChevronDown, ChevronRight, CircleHelp, Columns2, Copy, FileText, Folder, FolderOpen, History, KeyRound, LayoutPanelLeft, LoaderCircle, Maximize2, MoreHorizontal, Network, Pencil, Play, Plus, Radio, RefreshCw, Search, Server, Settings2, ShieldCheck, Star, Terminal, Trash2, Unplug, X, Zap } from 'lucide-react';
import type { AppEvent, Credentials, Profile, ProfileDraft, SessionStatus, Snapshot, Snippet, Transfer, Workspace } from '../shared/types';
import { DEFAULT_SETTINGS, DEFAULT_WORKSPACE } from '../shared/types';
import { errorMessage, invoke } from './api';
import { Dialog } from './Dialog';
import { CloseAppDialog } from './CloseAppDialog';
import { FilesPanel, TransferTray } from './FilesPanel';
import { ProfileDialog } from './ProfileDialog';
import { blankProfile, parseQuick, inputChunks } from './connectionInput';
import { SettingsDialog, SnippetDialog, SnippetParametersDialog, TunnelDialog } from './ToolsDialogs';
import { TerminalView } from './TerminalView';
import { ServerMetricsPanel } from './ServerMetricsPanel';
import { commandParameters } from './commandTemplate';
import { buildRemoteCdCommand } from './remotePathCommand';
import { pushTerminalData, releaseTerminal } from './terminalBus';
import { isMacPlatform, primaryModifier } from './platform';
type Tab = {
    id: string;
    profileId: string;
    name: string;
    host: string;
    username: string;
    environment: Profile['environment'];
    status: SessionStatus;
    message?: string;
    logging: boolean;
};
type Challenge = Extract<AppEvent, {
    type: 'hostkey' | 'auth-prompt';
}>;
const stateLabels: Record<SessionStatus, string> = { connecting: '连接中', authenticating: '等待认证', connected: '已连接', disconnected: '已断开', error: '连接失败' };
const environmentLabels = { development: '开发', testing: '测试', production: '生产' };
function profileDraft(profile: Profile): ProfileDraft { const { createdAt, updatedAt, hasPassword, hasPassphrase, lastConnected, ...draft } = profile; return draft; }
export default function App() {
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null), [bootError, setBootError] = useState(''), [loading, setLoading] = useState(true);
    const [sessions, setSessions] = useState<Tab[]>([]), [activeId, setActiveId] = useState(''), [peerId, setPeerId] = useState(''), [split, setSplit] = useState<Workspace['split']>('none'), [filesVisible, setFilesVisible] = useState(true), [sidebarVisible, setSidebarVisible] = useState(true);
    const [splitRatio, setSplitRatio] = useState(0.5);
    const [parameterSnippet, setParameterSnippet] = useState<Snippet | null>(null);
    const [closeRequest, setCloseRequest] = useState<Extract<AppEvent, { type: 'app-close-requested' }> | null>(null);
    const [visibleChallenge, setVisibleChallenge] = useState<Challenge | undefined>();
    const [search, setSearch] = useState(''), [filter, setFilter] = useState<'all' | 'favorites'>('all'), [quick, setQuick] = useState(''), [collapsed, setCollapsed] = useState<Set<string>>(new Set());
    const [profileEditor, setProfileEditor] = useState<Profile | ProfileDraft | null>(null), [settingsOpen, setSettingsOpen] = useState(false), [snippetsOpen, setSnippetsOpen] = useState(false), [tunnelSession, setTunnelSession] = useState<string | null>(null), [paletteOpen, setPaletteOpen] = useState(false), [paletteSearch, setPaletteSearch] = useState('');
    const [transfers, setTransfers] = useState<Transfer[]>([]), [transfersOpen, setTransfersOpen] = useState(false), [fileRefresh, setFileRefresh] = useState(0);
    const [challenges, setChallenges] = useState<Challenge[]>([]), [credentialRequest, setCredentialRequest] = useState<{
        profile: Profile;
        resolve: (result: Credentials | null) => void;
    } | null>(null);
    const [command, setCommand] = useState(''), [composerOpen, setComposerOpen] = useState(false), [broadcast, setBroadcast] = useState(false), [targets, setTargets] = useState<string[]>([]);
    const [directoryCommand, setDirectoryCommand] = useState<{ sessionId: string; path: string } | null>(null);
    const commandInput = useRef<HTMLTextAreaElement>(null);
    const [toast, setToast] = useState(''), [helpOpen, setHelpOpen] = useState(false), [contextProfile, setContextProfile] = useState<string | null>(null);
    const pendingStates = useRef(new Map<string, Extract<AppEvent, {
        type: 'session-state';
    }>>()), sessionRef = useRef(sessions), toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null), workspaceTimer = useRef<ReturnType<typeof setTimeout> | null>(null), initialWorkspace = useRef<Workspace | null>(null), credentialPending = useRef(false);
    sessionRef.current = sessions;
    const profiles = snapshot?.profiles ?? [], settings = snapshot?.settings ?? DEFAULT_SETTINGS;
    const isMac = isMacPlatform(snapshot?.platform), modifier = isMac ? '⌘' : 'Ctrl';
    const active = sessions.find(s => s.id === activeId), secondary = split === 'none' ? undefined : sessions.find(s => s.id === peerId && s.id !== activeId) ?? sessions.find(s => s.id !== activeId && s.status === 'connected') ?? sessions.find(s => s.id !== activeId);
    const firstPaneIndex = sessions.findIndex(tab => tab.id === activeId || tab.id === secondary?.id);
    function resizeSplit(event: { clientX: number; clientY: number; currentTarget: HTMLElement }) { const rect = event.currentTarget.parentElement!.getBoundingClientRect(); const ratio = split === 'vertical' ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width; setSplitRatio(Math.min(0.8, Math.max(0.2, ratio))); }
    function activate(id: string) { if (split !== 'none' && id === secondary?.id)
        setPeerId(activeId); setActiveId(id); }
    const connected = sessions.filter(s => s.status === 'connected'), runningTransfers = transfers.filter(t => t.status === 'running' || t.status === 'queued').length;
    const notify = useCallback((message: string) => { setToast(message); window.dispatchEvent(new CustomEvent('dockssh-notice', { detail: message })); if (toastTimer.current)
        clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 7000); }, []);
    const refresh = useCallback(async () => { const data = await invoke('bootstrap', undefined); setSnapshot(data); return data; }, []);
    useEffect(() => {
        if (directoryCommand && directoryCommand.sessionId !== activeId) {
            setDirectoryCommand(null);
            setCommand('');
        }
    }, [activeId, directoryCommand]);
    useEffect(() => { if (directoryCommand && composerOpen) commandInput.current?.focus(); }, [directoryCommand, composerOpen]);
    useEffect(() => {
        const unsub = window.dockssh?.subscribe(event => {
            if (event.type === 'app-close-requested') {
                setCloseRequest(event);
                return;
            }
            if (event.type === 'terminal-data') {
                pushTerminalData(event.sessionId, event.data);
                return;
            }
            if (event.type === 'session-state') {
                pendingStates.current.set(event.sessionId, event);
                setSessions(tabs => tabs.map(t => t.id === event.sessionId ? { ...t, status: event.status, message: event.message, logging: event.status === 'error' || event.status === 'disconnected' ? false : t.logging } : t));
                if (event.status === 'error' || event.status === 'disconnected') {
                    setChallenges(items => items.filter(c => c.sessionId !== event.sessionId));
                    setTargets(ids => ids.filter(id => id !== event.sessionId));
                }
                return;
            }
            if (event.type === 'hostkey' || event.type === 'auth-prompt') {
                setChallenges(list => list.some(c => c.challengeId === event.challengeId) ? list : [...list, event]);
                return;
            }
            if (event.type === 'hostkey-trusted') {
                void refresh().catch(() => { });
                return;
            }
            if (event.type === 'transfer') {
                setTransfers(list => [...list.filter(t => t.id !== event.transfer.id), event.transfer].slice(-200));
                if (event.transfer.status === 'completed')
                    setFileRefresh(n => n + 1);
                if (event.transfer.status === 'error')
                    notify(event.transfer.error ?? '文件传输失败');
                return;
            }
            if (event.type === 'notice')
                notify(event.message);
        });
        setLoading(true);
        void refresh().then(data => { initialWorkspace.current = data.workspace; setSplit(data.workspace.split); setFilesVisible(data.workspace.filesVisible); setBootError(''); }).catch(err => setBootError(errorMessage(err))).finally(() => setLoading(false));
        return () => { unsub?.(); if (toastTimer.current)
            clearTimeout(toastTimer.current); if (workspaceTimer.current)
            clearTimeout(workspaceTimer.current); };
    }, [refresh, notify]);
    // Keep an existing authentication form mounted beneath the close dialog.
    // New/next challenges wait until closing is cancelled, so showModal cannot
    // promote them above the close confirmation or discard partially typed input.
    useEffect(() => { if (!closeRequest) setVisibleChallenge(challenges[0]); }, [closeRequest, challenges]);
    useEffect(() => { const apply = () => { document.documentElement.dataset.theme = settings.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : settings.theme; }; apply(); const media = matchMedia('(prefers-color-scheme: dark)'); media.addEventListener('change', apply); return () => media.removeEventListener('change', apply); }, [settings.theme]);
    useEffect(() => { if (snapshot) document.documentElement.dataset.platform = snapshot.platform; }, [snapshot]);
    useEffect(() => { if (!snapshot || sessions.length === 0)
        return; if (workspaceTimer.current)
        clearTimeout(workspaceTimer.current); workspaceTimer.current = setTimeout(() => { void invoke('workspace.save', { profileIds: [...new Set(sessions.map(s => s.profileId))], split, filesVisible }).catch(() => { }); }, 500); }, [sessions.map(s => s.profileId).join(','), split, filesVisible]);
    useEffect(() => { const onKey = (e: KeyboardEvent) => { if (closeRequest) return; if (primaryModifier(e) && !e.shiftKey && e.code === 'KeyK') {
        e.preventDefault();
        setPaletteOpen(v => !v);
    } if (primaryModifier(e) && e.shiftKey && e.code === 'KeyN') {
        e.preventDefault();
        setProfileEditor(blankProfile());
    } if (primaryModifier(e) && e.shiftKey && e.code === 'KeyE') {
        e.preventDefault();
        setFilesVisible(v => !v);
    } if (primaryModifier(e) && !e.shiftKey && e.code === 'Comma') {
        e.preventDefault();
        setSettingsOpen(true);
    } }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, [closeRequest, snapshot?.platform]);
    async function beginConnect(profile: Profile, credentials?: Credentials, askAgain = false): Promise<string | null> { try {
        let auth = credentials;
        if (!auth && ((profile.authType === 'password' && !profile.hasPassword) || askAgain)) {
            if (credentialPending.current) {
                notify('请先完成当前身份认证。');
                return null;
            }
            credentialPending.current = true;
            const result = await new Promise<Credentials | null>(resolve => setCredentialRequest({ profile, resolve }));
            credentialPending.current = false;
            if (!result)
                return null;
            auth = result;
        }
        const { sessionId } = await invoke('session.connect', { profileId: profile.id, credentials: auth });
        const pending = pendingStates.current.get(sessionId);
        setSessions(tabs => [...tabs, { id: sessionId, profileId: profile.id, name: profile.name, host: profile.host, username: profile.username, environment: profile.environment, status: pending?.status ?? 'connecting', message: pending?.message, logging: false }]);
        setActiveId(sessionId);
        setContextProfile(null);
        return sessionId;
    }
    catch (err) {
        notify(errorMessage(err));
        return null;
    } }
    async function saveProfile(draft: ProfileDraft, connect: boolean) { const saved = await invoke('profile.save', draft); await refresh(); setProfileEditor(null); const credentials: Credentials = {}; if (draft.password !== undefined)
        credentials.password = draft.password; if (draft.passphrase !== undefined)
        credentials.passphrase = draft.passphrase; if (connect)
        await beginConnect(saved, Object.keys(credentials).length ? credentials : undefined); }
    async function closeSession(id: string) { if (transfers.some(t => t.sessionId === id && (t.status === 'running' || t.status === 'queued')) && !window.confirm('此会话仍有文件正在传输。关闭将中断传输，是否继续？'))
        return; try {
        await invoke('session.disconnect', { sessionId: id });
    }
    catch (err) {
        notify(errorMessage(err));
    } releaseTerminal(id); pendingStates.current.delete(id); setSessions(tabs => tabs.filter(t => t.id !== id)); setActiveId(current => current === id ? sessionRef.current.find(t => t.id !== id)?.id ?? '' : current); setTargets(ids => ids.filter(t => t !== id)); }
    async function reconnect(tab: Tab) { const profile = profiles.find(p => p.id === tab.profileId); if (!profile) {
        notify('该连接配置已删除，请新建连接。');
        return;
    } const id = await beginConnect(profile, undefined, tab.status === 'error' && profile.authType !== 'agent'); if (id)
        await closeSession(tab.id); }
    async function input(id: string, data: string) { for (const chunk of inputChunks(data))
        await invoke('session.input', { sessionId: id, data: chunk }); }
    function terminalInput(id: string, data: string) { void input(id, data).catch(err => notify(errorMessage(err))); }
    function enterDirectory(sessionId: string, path: string) {
        if (sessionId !== activeId || !sessionRef.current.some(s => s.id === sessionId && s.status === 'connected')) {
            notify('原会话已切换或断开，请在当前会话重新选择目录。');
            return;
        }
        try {
            setCommand(buildRemoteCdCommand(path));
            setDirectoryCommand({ sessionId, path });
            setBroadcast(false);
            setTargets([]);
            setComposerOpen(true);
        } catch (err) { notify(errorMessage(err)); }
    }
    async function sendCommand() {
        if (directoryCommand && (directoryCommand.sessionId !== activeId || !sessionRef.current.some(s => s.id === directoryCommand.sessionId && s.status === 'connected'))) {
            notify('原会话已切换或断开，请重新选择目录。');
            return;
        }
        const ids = directoryCommand ? [directoryCommand.sessionId] : broadcast ? targets.filter(id => connected.some(t => t.id === id)) : active?.status === 'connected' ? [active.id] : []; if (!ids.length) {
        notify(broadcast ? '请先选择广播目标会话。' : '请先连接服务器。');
        return;
    } if (!command.trim())
        return; if (broadcast && !window.confirm(`将命令发送到以下 ${ids.length} 个会话？\n${ids.map(id => sessions.find(t => t.id === id)?.name).join('\n')}\n\n${command.slice(0, 2000)}`))
        return; try {
        await Promise.all(ids.map(id => input(id, command.replace(/\r?\n/g, '\r') + '\r')));
        notify(`已发送到 ${ids.length} 个会话`);
    }
    catch (err) {
        notify(errorMessage(err));
    } }
    async function favorite(profile: Profile) { try {
        await invoke('profile.save', { ...profileDraft(profile), favorite: !profile.favorite });
        await refresh();
    }
    catch (err) {
        notify(errorMessage(err));
    } }
    async function removeProfile(profile: Profile) { if (!window.confirm(`删除连接“${profile.name}”？服务器上的数据不会受影响。`))
        return; try {
        await invoke('profile.delete', { id: profile.id });
        await refresh();
        setContextProfile(null);
    }
    catch (err) {
        notify(errorMessage(err));
    } }
    async function restoreWorkspace() { const ids = initialWorkspace.current?.profileIds ?? []; for (const id of ids) {
        const profile = profiles.find(p => p.id === id);
        if (profile && !sessionRef.current.some(t => t.profileId === id && t.status === 'connected'))
            await beginConnect(profile);
    } }
    const filtered = profiles.filter(p => (filter !== 'favorites' || p.favorite) && `${p.name} ${p.host} ${p.username} ${p.group} ${p.tags.join(' ')}`.toLowerCase().includes(search.toLowerCase()));
    const groups = [...new Set(filtered.map(p => p.group || '未分组'))].sort((a, b) => a.localeCompare(b));
    const challenge = visibleChallenge;
    return <div className={`app-shell ${settings.compact ? 'compact' : ''}`}>
    <header className="app-header"><div className="brand"><span className="brand-icon"><Terminal size={23}/></span><div><strong>DockSSH</strong><span>栈桥 SSH</span></div></div><form className="quick-connect" onSubmit={e => { e.preventDefault(); try {
        setProfileEditor(parseQuick(quick));
        setQuick('');
    }
    catch (err) {
        notify(errorMessage(err));
    } }}><Terminal size={16}/><input value={quick} onChange={e => setQuick(e.target.value)} placeholder="快速连接  user@host:22" aria-label="快速连接地址"/><button type="submit" title="配置并连接"><ArrowRight size={15}/></button></form><button className="command-palette-button" onClick={() => setPaletteOpen(true)}><Search size={15}/><span>搜索与操作</span><kbd>{modifier} K</kbd></button><div className="header-actions"><button className="icon-button" title="使用帮助" onClick={() => setHelpOpen(true)}><CircleHelp size={18}/></button><button className="icon-button" title="偏好设置" onClick={() => setSettingsOpen(true)}><Settings2 size={18}/></button></div></header>
    <div className={`app-content ${!sidebarVisible ? 'no-sidebar' : ''} ${!filesVisible ? 'no-files' : ''}`}>
      {sidebarVisible && <aside className="sidebar"><div className="sidebar-heading"><h2>连接空间</h2><button className="icon-button add-connection" title="新建连接（Ctrl+Shift+N）" onClick={() => setProfileEditor(blankProfile())}><Plus size={18}/></button></div><label className="sidebar-search"><Search size={15}/><input placeholder="搜索名称、主机、标签…" aria-label="搜索连接" value={search} onChange={e => setSearch(e.target.value)}/>{search && <button className="icon-button" aria-label="清空搜索" onClick={() => setSearch('')}><X size={13}/></button>}</label><div className="sidebar-tabs"><button className={filter === 'all' ? 'selected' : ''} onClick={() => setFilter('all')}><Server size={14}/>全部<span>{profiles.length}</span></button><button className={filter === 'favorites' ? 'selected' : ''} onClick={() => setFilter('favorites')}><Star size={14}/>收藏</button></div>
        <div className="profile-tree">{loading ? <div className="sidebar-empty"><LoaderCircle className="spin" size={23}/><p>正在加载配置…</p></div> : groups.length === 0 ? <div className="sidebar-empty"><FolderOpen size={30}/><p>{search ? '没有匹配的连接' : filter === 'favorites' ? '收藏常用连接，快速找到它们' : '添加第一台服务器，开始你的工作空间'}</p>{!search && filter === 'all' && <button className="button small" onClick={() => setProfileEditor(blankProfile())}><Plus size={14}/>新建连接</button>}</div> : groups.map(group => <section className="profile-group" key={group}><button className="group-label" onClick={() => setCollapsed(set => { const next = new Set(set); next.has(group) ? next.delete(group) : next.add(group); return next; })}>{collapsed.has(group) ? <ChevronRight size={13}/> : <ChevronDown size={13}/>}<Folder size={13}/><span>{group}</span><small>{filtered.filter(p => (p.group || '未分组') === group).length}</small></button>{!collapsed.has(group) && filtered.filter(p => (p.group || '未分组') === group).map(profile => { const online = sessions.some(t => t.profileId === profile.id && t.status === 'connected'); return <div key={profile.id} className={`profile-row ${active?.profileId === profile.id ? 'active' : ''}`} onContextMenu={e => { e.preventDefault(); setContextProfile(profile.id); }}><button className="profile-main" onDoubleClick={() => void beginConnect(profile)} onClick={() => { const tab = sessions.find(t => t.profileId === profile.id); if (tab)
            activate(tab.id);
        else
            setContextProfile(contextProfile === profile.id ? null : profile.id); }} title={`${profile.name}\n${profile.username}@${profile.host}:${profile.port}\n双击连接`}><span className={`server-symbol ${online ? 'online' : ''}`}><Server size={17}/></span><span className="profile-copy"><strong>{profile.name}</strong><small>{profile.username}@{profile.host}</small></span>{profile.favorite && <Star className="favorite-star" size={11} fill="currentColor"/>}<span className={`tiny-dot ${online ? 'online' : ''}`}/></button><button className="profile-menu-button icon-button" title={`${profile.name} 的操作`} onClick={() => setContextProfile(contextProfile === profile.id ? null : profile.id)}><MoreHorizontal size={16}/></button>{contextProfile === profile.id && <div className="profile-menu"><button onClick={() => void beginConnect(profile)}><Play size={14}/>连接</button><button onClick={() => { setProfileEditor(profile); setContextProfile(null); }}><Pencil size={14}/>编辑</button><button onClick={() => void favorite(profile)}><Star size={14}/>{profile.favorite ? '取消收藏' : '收藏'}</button><button onClick={() => void invoke('profile.duplicate', { id: profile.id }).then(refresh).then(() => setContextProfile(null)).catch(err => notify(errorMessage(err)))}><Copy size={14}/>复制</button><button className="danger-text" onClick={() => void removeProfile(profile)}><Trash2 size={14}/>删除</button></div>}</div>; })}</section>)}</div>
        <div className="sidebar-footer"><span><ShieldCheck size={15}/>本地保存 · 安全连接</span><button onClick={() => setSettingsOpen(true)}><Settings2 size={14}/>设置与数据</button></div></aside>}
      <main className="workspace"><div className="tab-bar"><button className="icon-button sidebar-toggle" title={sidebarVisible ? '隐藏会话栏' : '显示会话栏'} onClick={() => setSidebarVisible(v => !v)}><LayoutPanelLeft size={16}/></button><div className="tabs" role="tablist" aria-label="SSH 会话">{sessions.map(tab => <div className={`session-tab ${tab.id === activeId ? 'active' : ''}`} key={tab.id}><button role="tab" aria-selected={tab.id === activeId} onClick={() => activate(tab.id)} title={`${tab.name} · ${stateLabels[tab.status]}`}><span className={`tiny-dot ${tab.status === 'connected' ? 'online' : tab.status === 'error' ? 'error' : tab.status === 'connecting' || tab.status === 'authenticating' ? 'pending' : ''}`}/>{tab.name}</button><button className="tab-close" title={`关闭 ${tab.name}`} onClick={() => void closeSession(tab.id)}><X size={13}/></button></div>)}</div><button className="icon-button" title="新建连接" onClick={() => setProfileEditor(blankProfile())}><Plus size={17}/></button></div>
        {sessions.length === 0 ? <div className="welcome"><div className="welcome-art" aria-hidden="true"><span className="orbit orbit-one"/><span className="orbit orbit-two"/><div className="welcome-terminal"><Terminal size={42}/></div><span className="orbit-dot dot-one"/><span className="orbit-dot dot-two"/></div><div className="welcome-eyebrow">YOUR SERVERS, ONE WORKSPACE</div><h1>连接有序，操作从容。</h1><p>在一个安静的工作空间里，管理你的服务器、终端和文件。</p>{bootError ? <div className="boot-error" role="alert"><p>{bootError}</p>{window.dockssh && <button className="button" onClick={() => void refresh().then(() => setBootError('')).catch(err => setBootError(errorMessage(err)))}>重新加载</button>}</div> : <div className="welcome-actions"><button className="button primary" onClick={() => setProfileEditor(blankProfile())}><Plus size={17}/>新建 SSH 连接</button><button className="button" onClick={() => void invoke('config.importOpenSSH', undefined).then(async (result) => { if (result) {
            await refresh();
            notify(`已导入 ${result.imported} 个连接${result.warnings.length ? '；' + result.warnings.join('；') : ''}`);
        } }).catch(err => notify(errorMessage(err)))}>导入已有配置</button></div>}{!!initialWorkspace.current?.profileIds.length && <button className="restore-workspace" onClick={() => void restoreWorkspace()}><History size={14}/>重新连接上次的工作区（{initialWorkspace.current.profileIds.length} 个连接）</button>}<div className="welcome-features"><span><Columns2 size={17}/>多会话终端</span><span><FolderOpen size={17}/>SFTP 文件管理</span><span><Network size={17}/>SSH 隧道</span></div><div className="welcome-shortcuts"><span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>N</kbd> 新建连接</span><span><kbd>Ctrl</kbd><kbd>K</kbd> 快速查找</span></div></div> : <><div className="session-toolbar"><div className="session-address"><ShieldCheck size={14}/><span>{active?.username}@{active?.host}</span>{active && <span className={`environment ${active.environment}`}>{environmentLabels[active.environment]}</span>}</div><div className="session-tools"><button className={`tool-button ${split !== 'none' ? 'selected' : ''}`} disabled={sessions.length < 2} title="切换分屏：关闭 / 左右 / 上下" onClick={() => setSplit(s => s === 'none' ? 'horizontal' : s === 'horizontal' ? 'vertical' : 'none')}><Columns2 size={15}/><span>{split === 'vertical' ? '上下分屏' : '分屏'}</span></button><button className="tool-button" disabled={active?.status !== 'connected'} onClick={() => active && setTunnelSession(active.id)}><Network size={15}/><span>隧道</span></button><button className={`tool-button ${active?.logging ? 'selected' : ''}`} disabled={active?.status !== 'connected'} title="保存当前会话输出日志（可能包含敏感信息）" onClick={() => { if (!active)
            return; void invoke('session.logging', { sessionId: active.id, enabled: !active.logging }).then(r => { setSessions(tabs => tabs.map(t => t.id === active.id ? { ...t, logging: !t.logging } : t)); notify(active.logging ? '已停止会话日志' : `日志保存到 ${r.path}`); }).catch(err => notify(errorMessage(err))); }}><FileText size={15}/><span>日志</span></button><button className={`tool-button ${filesVisible ? 'selected' : ''}`} onClick={() => setFilesVisible(v => !v)}><FolderOpen size={15}/><span>文件</span></button><button className="icon-button" title="专注模式" onClick={() => { setFilesVisible(false); setSidebarVisible(false); }}><Maximize2 size={15}/></button></div></div>
        {active && <ServerMetricsPanel key={active.id} sessionId={active.id} connected={active.status === 'connected'} serverLabel={`${active.name} · ${active.username}@${active.host}`} />}
        <div className={`terminal-deck split-${secondary ? split : 'none'}`}>{sessions.map((tab, index) => {
                const visible = tab.id === activeId || tab.id === secondary?.id;
                return <section key={tab.id} className={`terminal-pane ${tab.id === activeId ? 'active-pane' : ''}`} style={{ display: visible ? 'flex' : 'none', order: index * 2, flexGrow: secondary ? index === firstPaneIndex ? splitRatio : 1 - splitRatio : 1 }} onMouseDown={() => { if (visible && tab.id !== activeId)
                    activate(tab.id); }} aria-label={`${tab.name} 终端`}>
          {!!secondary && <div className="pane-heading"><span className={`tiny-dot ${tab.status === 'connected' ? 'online' : ''}`}/>{tab.name}<small>{stateLabels[tab.status]}</small></div>}
          <TerminalView sessionId={tab.id} settings={settings} visible={visible} connected={tab.status === 'connected'} onError={notify} onInput={data => terminalInput(tab.id, data)}/>
          {tab.status !== 'connected' && <div className={`connection-banner ${tab.status === 'error' ? 'is-error' : ''}`}>{tab.status === 'connecting' || tab.status === 'authenticating' ? <LoaderCircle size={16} className="spin"/> : <Unplug size={16}/>}<div><strong>{stateLabels[tab.status]}</strong><span>{tab.message ?? (tab.status === 'connecting' ? '正在建立加密连接…' : tab.status === 'authenticating' ? '请完成身份认证' : '终端记录已保留，可以重新连接。')}</span></div>{(tab.status === 'error' || tab.status === 'disconnected') && <button className="button small" onClick={() => void reconnect(tab)}><RefreshCw size={14}/>重新连接</button>}{(tab.status === 'connecting' || tab.status === 'authenticating') && <button className="button small" onClick={() => void invoke('session.disconnect', { sessionId: tab.id }).catch(err => notify(errorMessage(err)))}>取消</button>}</div>}
        </section>;
            })}{secondary && <div className="split-resizer" role="separator" aria-label="调整终端分屏比例" aria-orientation={split === 'vertical' ? 'horizontal' : 'vertical'} aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(splitRatio * 100)} tabIndex={0} style={{ order: firstPaneIndex * 2 + 1 }} onPointerDown={event => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); resizeSplit(event); }} onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) resizeSplit(event); }} onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)} onDoubleClick={() => setSplitRatio(0.5)} onKeyDown={event => { if (['ArrowLeft','ArrowUp','ArrowRight','ArrowDown','Home','End'].includes(event.key)) { event.preventDefault(); setSplitRatio(ratio => event.key === 'Home' ? 0.2 : event.key === 'End' ? 0.8 : Math.min(0.8, Math.max(0.2, ratio + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -0.05 : 0.05)))); } }}/>}</div></>}
        <div className="snippet-bar"><button className={`snippet-toggle ${composerOpen ? 'selected' : ''}`} onClick={() => setComposerOpen(v => !v)}><Zap size={14}/>命令编辑</button><div className="snippet-chips">{(snapshot?.snippets ?? []).map(s => <button key={s.id} title={s.command} onClick={() => { if (commandParameters(s.command).length) setParameterSnippet(s); else { setDirectoryCommand(null); setCommand(s.command); setComposerOpen(true); } }}>{s.name}</button>)}</div><button className="icon-button" title="管理快捷命令" onClick={() => setSnippetsOpen(true)}><Settings2 size={14}/></button></div>
        {composerOpen && <div className={`command-composer ${broadcast ? 'broadcast-on' : ''}`}><div className="composer-heading"><span><Zap size={14}/>{directoryCommand ? '进入目录 · 仅当前会话' : broadcast ? '广播到指定会话' : '发送到当前会话'}</span><label className="check"><input type="checkbox" checked={broadcast} disabled={!!directoryCommand} onChange={e => { setBroadcast(e.target.checked); setTargets([]); }}/><Radio size={14}/>多会话广播</label></div>{directoryCommand && <div className="directory-command-hint"><span>确认终端处于命令提示符后发送；切换会话会清空此命令。</span><button className="icon-button" aria-label="清除目录命令" title="清除目录命令" onClick={() => { setDirectoryCommand(null); setCommand(''); }}><X size={13}/></button></div>}{broadcast && <div className="broadcast-targets">{connected.length === 0 ? <span>暂无已连接会话</span> : connected.map(t => <label className="check" key={t.id}><input type="checkbox" checked={targets.includes(t.id)} onChange={e => setTargets(ids => e.target.checked ? [...ids, t.id] : ids.filter(id => id !== t.id))}/>{t.name}<small>{t.host}</small></label>)}</div>}<div className="composer-input"><textarea ref={commandInput} aria-label="待发送命令" placeholder="在这里编辑命令，确认后发送…" rows={2} value={command} onChange={e => setCommand(e.target.value)}/><button className="button primary" disabled={!command.trim() || (directoryCommand ? directoryCommand.sessionId !== activeId || active?.status !== 'connected' : connected.length === 0)} onClick={() => void sendCommand()}><Play size={14}/>发送{broadcast ? ` (${targets.length})` : ''}</button></div></div>}
      </main>
      {filesVisible && <FilesPanel key={activeId || 'none'} sessionId={activeId || undefined} connected={active?.status === 'connected'} refreshKey={fileRefresh} onError={notify} onClose={() => setFilesVisible(false)} onEnterDirectory={enterDirectory}/>}
    </div>
    {transfersOpen && <TransferTray transfers={transfers} onError={notify} onClose={() => setTransfersOpen(false)}/>}
    <footer className="status-bar"><span><span className={`tiny-dot ${connected.length ? 'online' : ''}`}/>{connected.length} 个会话已连接</span>{active && <><span>{active.status === 'connected' ? 'SSH2 · UTF-8' : stateLabels[active.status]}</span>{active.logging && <span className="logging-indicator"><span />日志记录中</span>}</>}<span className="status-spacer"/>{broadcast && <span className="broadcast-indicator"><Radio size={12}/>广播已启用 · {targets.length} 个目标</span>}<button onClick={() => setTransfersOpen(v => !v)}><ArrowDownToLine size={13}/>传输{runningTransfers ? ` (${runningTransfers})` : ''}</button><span className="version">v{snapshot?.version ?? '0.1.0'}</span></footer>
    {toast && <div className="toast" role="status"><span>{toast}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setToast('')}><X size={15}/></button></div>}
    {profileEditor && <ProfileDialog initial={profileEditor} profiles={profiles} secureStorage={snapshot?.secureStorage ?? false} onClose={() => setProfileEditor(null)} onSave={saveProfile}/>}
    {settingsOpen && <SettingsDialog settings={settings} knownHosts={snapshot?.knownHosts ?? []} onClose={() => setSettingsOpen(false)} onError={notify} onRefresh={async () => { await refresh(); }} onSave={async (value) => { const saved = await invoke('settings.save', value); setSnapshot(s => s ? { ...s, settings: saved } : s); setSettingsOpen(false); }}/>}
    {snippetsOpen && <SnippetDialog snippets={snapshot?.snippets ?? []} onChanged={async () => { await refresh(); }} onClose={() => setSnippetsOpen(false)} onError={notify}/>}
    {parameterSnippet && <SnippetParametersDialog snippet={parameterSnippet} onClose={() => setParameterSnippet(null)} onApply={command => { setDirectoryCommand(null); setCommand(command); setComposerOpen(true); setParameterSnippet(null); }}/>}
    {tunnelSession && <TunnelDialog sessionId={tunnelSession} onClose={() => setTunnelSession(null)} onError={notify}/>}
    {credentialRequest && <CredentialDialog profile={credentialRequest.profile} onSubmit={result => { credentialRequest.resolve(result); setCredentialRequest(null); }}/>}
    {challenge && <ChallengeDialog key={challenge.challengeId} challenge={challenge} onClose={() => setChallenges(list => list.filter(item => item.challengeId !== challenge.challengeId))} onError={notify}/>}
    {paletteOpen && <Dialog title="搜索与操作" onClose={() => { setPaletteOpen(false); setPaletteSearch(''); }}><div className="dialog-body palette"><label className="palette-search"><Search size={19}/><input autoFocus value={paletteSearch} onChange={e => setPaletteSearch(e.target.value)} placeholder="搜索连接名称、主机或操作…"/></label><div className="palette-results"><button onClick={() => { setPaletteOpen(false); setProfileEditor(blankProfile()); }}><Plus size={17}/><span>新建 SSH 连接</span><kbd>{modifier} Shift N</kbd></button><button onClick={() => { setPaletteOpen(false); setSettingsOpen(true); }}><Settings2 size={17}/><span>偏好设置</span></button>{profiles.filter(p => `${p.name} ${p.host}`.toLowerCase().includes(paletteSearch.toLowerCase())).map(p => <button key={p.id} onClick={() => { setPaletteOpen(false); setPaletteSearch(''); void beginConnect(p); }}><Server size={17}/><span>{p.name}<small>{p.username}@{p.host}</small></span><ArrowRight size={15}/></button>)}</div></div></Dialog>}
    {helpOpen && <Dialog title="欢迎使用栈桥 SSH" onClose={() => setHelpOpen(false)}><div className="dialog-body help-content"><p>双击左侧连接建立会话；右键终端可使用复制、粘贴、全选、查找与清屏。文件面板跟随当前标签切换，双击目录进入、双击文件下载。</p><dl><dt>新建连接</dt><dd><kbd>{modifier} Shift N</kbd></dd><dt>快速查找</dt><dd><kbd>{modifier} K</kbd></dd><dt>显示 / 隐藏文件面板</dt><dd><kbd>{modifier} Shift E</kbd></dd><dt>搜索终端内容</dt><dd><kbd>{modifier} Shift F</kbd></dd><dt>复制终端选区</dt><dd><kbd>{modifier} Shift C</kbd></dd><dt>粘贴到终端</dt><dd><kbd>{modifier} Shift V</kbd></dd></dl><p className="muted">断线重连会创建新终端，不会重放命令或恢复远程进程。需要任务持续运行时，可在服务器上使用 tmux。会话日志可能包含敏感输出，请妥善保存。</p></div></Dialog>}
    {closeRequest && <CloseAppDialog key={closeRequest.requestId} request={closeRequest} onCancelled={() => setCloseRequest(current => current?.requestId === closeRequest.requestId ? null : current)} />}
  </div>;
}
function CredentialDialog({ profile, onSubmit }: {
    profile: Profile;
    onSubmit: (credentials: Credentials | null) => void;
}) { const value = useRef<HTMLInputElement>(null); return <Dialog title={`身份认证 · ${profile.name}`} onClose={() => onSubmit(null)}><form onSubmit={e => { e.preventDefault(); const secret = value.current?.value ?? ''; if (value.current)
    value.current.value = ''; onSubmit(profile.authType === 'key' ? { passphrase: secret } : { password: secret }); }}><div className="dialog-body"><p className="connection-identity"><Server size={16}/>{profile.username}@{profile.host}:{profile.port}</p><label>{profile.authType === 'key' ? '私钥口令' : '连接密码'}<input autoFocus ref={value} type="password" autoComplete="off" required={profile.authType !== 'key'} placeholder={profile.authType === 'key' ? '无口令私钥可留空' : '仅用于此次连接'}/></label><p className="field-hint">本次输入不会保存到磁盘。需要记住凭据可在连接设置中开启。</p></div><footer className="dialog-footer"><button type="button" className="button" onClick={() => onSubmit(null)}>取消</button><button className="button primary">连接</button></footer></form></Dialog>; }
function ChallengeDialog({ challenge, onClose, onError }: {
    challenge: Challenge;
    onClose: () => void;
    onError: (message: string) => void;
}) { const [remember, setRemember] = useState(true), [busy, setBusy] = useState(false); const form = useRef<HTMLFormElement>(null); const cancel = () => { setBusy(true); void (challenge.type === 'hostkey' ? invoke('session.trust', { challengeId: challenge.challengeId, accept: false, remember: false }) : invoke('session.disconnect', { sessionId: challenge.sessionId })).catch(err => onError(errorMessage(err))).finally(() => { setBusy(false); onClose(); }); }; return <Dialog title={challenge.type === 'hostkey' ? '验证服务器身份' : challenge.name || '服务器身份认证'} onClose={cancel}><form ref={form} onSubmit={e => { e.preventDefault(); setBusy(true); const request = challenge.type === 'hostkey' ? invoke('session.trust', { challengeId: challenge.challengeId, accept: !challenge.previous, remember }) : invoke('session.auth', { challengeId: challenge.challengeId, answers: challenge.prompts.map((_, i) => (form.current?.elements.namedItem(`answer-${i}`) as HTMLInputElement)?.value ?? '') }); void request.catch(err => onError(errorMessage(err))).finally(() => { form.current?.reset(); setBusy(false); onClose(); }); }}><div className="dialog-body">{challenge.type === 'hostkey' ? <><div className="form-intro"><span className="feature-icon"><ShieldCheck size={24}/></span><div><strong>{challenge.host}:{challenge.port}</strong><p>{challenge.previous ? '服务器指纹与保存记录不一致，已阻止连接。' : '首次连接此服务器，请核对 SSH 主机指纹。'}</p></div></div><label>SHA-256 指纹<code className="fingerprint">{challenge.fingerprint}</code></label>{challenge.previous ? <><label>之前的指纹<code className="fingerprint">{challenge.previous}</code></label><p className="inline-warning">请向管理员核实。确认服务器更换密钥后，可在设置中移除旧记录再连接。</p></> : <label className="check"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)}/>信任并记住此服务器</label>}</> : <><p className="auth-instructions">{challenge.instructions || '请完成服务器要求的认证。'}</p>{challenge.prompts.map((p, i) => <label key={i}>{p.prompt}<input autoFocus={i === 0} name={`answer-${i}`} type={p.echo ? 'text' : 'password'} autoComplete="off"/></label>)}</>}</div><footer className="dialog-footer"><button type="button" className="button" disabled={busy} onClick={cancel}>{challenge.type === 'hostkey' && challenge.previous ? '关闭' : '取消连接'}</button>{!(challenge.type === 'hostkey' && challenge.previous) && <button className="button primary" disabled={busy}>{busy ? '处理中…' : challenge.type === 'hostkey' ? '确认并连接' : '继续'}</button>}</footer></form></Dialog>; }
