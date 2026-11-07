import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowLeft, ArrowUp, Check, Copy, File, FileCode2, Folder, FolderOpen, FolderPlus, HardDrive, Info, Link, LoaderCircle, Pencil, RefreshCw, Ruler, Shield, Terminal, Trash2, Upload, X } from 'lucide-react';
import type { RemoteFile, Transfer } from '../shared/types';
import { Dialog } from './Dialog';
import { RemoteFileMenu, type RemoteFileMenuItem } from './RemoteFileMenu';
import { RemotePropertiesDialog } from './RemotePropertiesDialog';
import { RemoteSizeDialog } from './RemoteSizeDialog';
import { errorMessage, formatBytes, invoke, joinRemote, parentRemote } from './api';

type Action = 'mkdir' | 'rename' | 'delete' | 'chmod';
interface FileTarget {
    sessionId: string;
    directory: string;
    revision: number;
    file?: RemoteFile;
}
interface MenuTarget extends FileTarget { x: number; y: number; anchor: HTMLElement }

export function FilesPanel({ sessionId, connected, refreshKey, onError, onClose, onEnterDirectory }: {
    sessionId?: string;
    connected: boolean;
    refreshKey: number;
    onError: (message: string) => void;
    onClose: () => void;
    onEnterDirectory: (sessionId: string, path: string) => void;
}) {
    const [path, setPath] = useState('.');
    const [address, setAddress] = useState('');
    const [files, setFiles] = useState<RemoteFile[]>([]);
    const [selected, setSelected] = useState<RemoteFile | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [action, setAction] = useState<{ kind: Action; target: FileTarget } | null>(null);
    const [value, setValue] = useState('');
    const [working, setWorking] = useState(false);
    const [menu, setMenu] = useState<MenuTarget | null>(null);
    const [sizeTarget, setSizeTarget] = useState<FileTarget | null>(null);
    const [propertiesTarget, setPropertiesTarget] = useState<FileTarget | null>(null);
    const generation = useRef(0);
    const lastRefreshKey = useRef(refreshKey);
    const pendingAction = useRef<symbol | null>(null);
    const scope = useRef({ sessionId, connected, path, revision: 0, mounted: true });
    if (scope.current.sessionId !== sessionId || scope.current.connected !== connected) {
        scope.current = { sessionId, connected, path, revision: scope.current.revision + 1, mounted: true };
    } else {
        scope.current.path = path;
    }
    const isCurrent = (target: FileTarget) => scope.current.mounted && scope.current.connected && scope.current.sessionId === target.sessionId && scope.current.revision === target.revision;
    const capture = (file?: RemoteFile, directory = path): FileTarget | null => sessionId && connected ? { sessionId, directory, revision: scope.current.revision, file } : null;
    const load = useCallback(async (nextPath: string) => {
        const current = scope.current;
        if (!sessionId || !connected || !current.mounted || current.sessionId !== sessionId || !current.connected) return;
        const revision = current.revision;
        const request = ++generation.current;
        const valid = () => request === generation.current && scope.current.mounted && scope.current.sessionId === sessionId && scope.current.connected && scope.current.revision === revision;
        setLoading(true); setError(''); setSelected(null); setMenu(null);
        try {
            const result = await invoke('files.list', { sessionId, path: nextPath });
            if (!valid()) return;
            setPath(result.path); setAddress(result.path);
            setFiles(result.files.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name)));
        } catch (err) {
            if (valid()) setError(errorMessage(err));
        } finally {
            if (valid()) setLoading(false);
        }
    }, [sessionId, connected]);

    useEffect(() => {
        scope.current.mounted = true;
        return () => { scope.current.mounted = false; scope.current.revision++; generation.current++; };
    }, []);
    useEffect(() => {
        setFiles([]); setPath('.'); setAddress(''); setSelected(null); setMenu(null);
        setSizeTarget(null); setPropertiesTarget(null); setAction(null); setWorking(false); pendingAction.current = null;
        void load('.');
        return () => { generation.current++; };
    }, [load]);
    useEffect(() => {
        if (lastRefreshKey.current === refreshKey) return;
        lastRefreshKey.current = refreshKey;
        if (refreshKey) void load(scope.current.path);
    }, [refreshKey, load]);

    const startAction = (kind: Action, target: FileTarget | null) => {
        if (!target || !isCurrent(target) || pendingAction.current || (kind !== 'mkdir' && !target.file)) return;
        setMenu(null); setAction({ kind, target });
        setValue(kind === 'rename' ? target.file!.name : kind === 'chmod' ? (target.file!.mode & 0o7777).toString(8).padStart(3, '0') : '');
    };
    const showSize = (target: FileTarget | null) => {
        if (!target?.file || !isCurrent(target)) return;
        setMenu(null); setSelected(target.file); setSizeTarget(target);
    };
    const showProperties = (target: FileTarget) => {
        if (!target.file || !isCurrent(target)) return;
        setMenu(null); setSelected(target.file); setPropertiesTarget(target);
    };
    const openMenu = (file: RemoteFile | undefined, anchor: HTMLElement, x: number, y: number) => {
        const target = capture(file);
        if (!target || loading || pendingAction.current) return;
        setSelected(file ?? null);
        setMenu({ ...target, anchor, x, y });
    };
    const perform = async () => {
        if (!action || !isCurrent(action.target) || pendingAction.current) return;
        const { kind, target } = action;
        const token = Symbol('file-action');
        pendingAction.current = token; setWorking(true);
        try {
            if ((kind === 'mkdir' || kind === 'rename') && (!value || value === '.' || value === '..' || /[\/\\\0]/.test(value)))
                throw new Error('请输入有效名称，不能包含路径分隔符或使用 .、..。');
            if (kind === 'chmod' && !/^[0-7]{3,4}$/.test(value)) throw new Error('请输入 3 或 4 位八进制权限，例如 644、755。');
            const targetFile = target.file;
            if (kind === 'mkdir') await invoke('files.mkdir', { sessionId: target.sessionId, path: joinRemote(target.directory, value) });
            else if (kind === 'rename' && targetFile) await invoke('files.rename', { sessionId: target.sessionId, oldPath: targetFile.path, newPath: joinRemote(parentRemote(targetFile.path), value) });
            else if (kind === 'delete' && targetFile) await invoke('files.delete', { sessionId: target.sessionId, path: targetFile.path, isDirectory: targetFile.isDirectory });
            else if (kind === 'chmod' && targetFile) await invoke('files.chmod', { sessionId: target.sessionId, path: targetFile.path, mode: parseInt(value, 8) });
            if (!isCurrent(target)) return;
            setAction(null);
            if (scope.current.path === target.directory) await load(target.directory);
        } catch (err) {
            if (isCurrent(target)) onError(errorMessage(err));
        } finally {
            if (pendingAction.current === token) { pendingAction.current = null; if (isCurrent(target)) setWorking(false); }
        }
    };
    const download = async (target: FileTarget | null) => {
        if (!target?.file || !isCurrent(target)) return;
        if (target.file.isDirectory) { onError('目录下载尚不支持，请选择单个文件。'); return; }
        try { await invoke('files.download', { sessionId: target.sessionId, remotePath: target.file.path, name: target.file.name }); }
        catch (err) { if (isCurrent(target)) onError(errorMessage(err)); }
    };
    const upload = async (target: FileTarget | null) => {
        if (!target || !isCurrent(target)) return;
        try { await invoke('files.upload', { sessionId: target.sessionId, remotePath: target.file?.isDirectory ? target.file.path : target.directory }); }
        catch (err) { if (isCurrent(target)) onError(errorMessage(err)); }
    };
    const copy = async (target: FileTarget, text: string, label: string) => {
        if (!isCurrent(target)) return;
        try {
            await navigator.clipboard.writeText(text);
            if (isCurrent(target)) onError(label + '已复制');
        } catch (err) {
            if (isCurrent(target)) onError('复制失败：' + errorMessage(err));
        }
    };
    const enterDirectory = (target: FileTarget) => {
        if (isCurrent(target)) onEnterDirectory(target.sessionId, target.file?.isDirectory ? target.file.path : target.directory);
    };
    const menuItems = (target: MenuTarget): RemoteFileMenuItem[] => {
        const file = target.file;
        const items: RemoteFileMenuItem[] = [];
        if (file?.isDirectory) {
            items.push({ id: 'open', label: '打开目录', icon: <FolderOpen size={15}/>, onSelect: () => { if (isCurrent(target)) void load(file.path); } });
            items.push({ id: 'upload', label: '上传到此目录', icon: <Upload size={15}/>, onSelect: () => void upload(target) });
            items.push({ id: 'terminal', label: '在终端进入此目录', icon: <Terminal size={15}/>, onSelect: () => enterDirectory(target) });
        } else if (file) {
            items.push({ id: 'download', label: '下载', icon: <ArrowDownToLine size={15}/>, onSelect: () => void download(target) });
        } else {
            items.push({ id: 'upload', label: '上传到此目录', icon: <Upload size={15}/>, onSelect: () => void upload(target) });
            items.push({ id: 'mkdir', label: '新建文件夹', icon: <FolderPlus size={15}/>, onSelect: () => startAction('mkdir', target) });
            items.push({ id: 'refresh', label: '刷新', icon: <RefreshCw size={15}/>, onSelect: () => { if (isCurrent(target)) void load(target.directory); } });
        }
        if (file) items.push({ id: 'copy-name', label: '复制名称', icon: <Copy size={15}/>, separatorBefore: true, onSelect: () => void copy(target, file.name, '名称') });
        items.push({ id: 'copy-path', label: '复制完整路径', icon: <Link size={15}/>, separatorBefore: !file, onSelect: () => void copy(target, file?.path ?? target.directory, '完整路径') });
        if (file) {
            if (!file.isDirectory) items.push({ id: 'rename', label: '重命名', icon: <Pencil size={15}/>, separatorBefore: true, onSelect: () => startAction('rename', target) });
            items.push({ id: 'size', label: '查看大小', icon: <Ruler size={15}/>, separatorBefore: file.isDirectory, onSelect: () => showSize(target) });
            items.push({ id: 'properties', label: '属性', icon: <Info size={15}/>, onSelect: () => showProperties(target) });
            items.push({ id: 'chmod', label: '修改权限', icon: <Shield size={15}/>, onSelect: () => startAction('chmod', target) });
            if (file.isDirectory) items.push({ id: 'rename', label: '重命名', icon: <Pencil size={15}/>, onSelect: () => startAction('rename', target) });
            items.push({ id: 'delete', label: '删除', icon: <Trash2 size={15}/>, separatorBefore: true, danger: true, onSelect: () => startAction('delete', target) });
        } else {
            items.push({ id: 'terminal', label: '在终端进入此目录', icon: <Terminal size={15}/>, onSelect: () => enterDirectory(target) });
        }
        return items;
    };

    return <aside className="files-panel">
      <header className="panel-heading"><span><Folder size={16}/>远程文件</span><div><span className={'tiny-dot ' + (connected ? 'online' : '')}/><button className="icon-button" title="关闭文件面板" onClick={onClose}><X size={15}/></button></div></header>
      {connected && sessionId ? <>
        <form className="file-address" onSubmit={event => { event.preventDefault(); void load(address); }}><HardDrive size={14}/><input aria-label="远程路径" value={address} onChange={event => setAddress(event.target.value)} placeholder="输入远程路径"/><button className="icon-button" title="打开路径" type="submit"><ArrowLeft size={13} className="flip"/></button></form>
        <div className="file-toolbar">
          <button className="icon-button" title="上一级" disabled={path === '/' || loading} onClick={() => void load(parentRemote(path))}><ArrowUp size={16}/></button>
          <button className="icon-button" title="刷新" disabled={loading} onClick={() => void load(path)}><RefreshCw size={15} className={loading ? 'spin' : ''}/></button>
          <button className="icon-button" title="新建文件夹" disabled={loading} onClick={() => startAction('mkdir', capture())}><FolderPlus size={16}/></button>
          <button className="button small" disabled={loading} onClick={() => void upload(capture())}><Upload size={14}/>上传文件</button>
        </div>
        <div className="file-list" aria-label="远程文件列表" aria-busy={loading} tabIndex={0} aria-haspopup="menu" onContextMenu={event => {
            event.preventDefault();
            const bounds = event.currentTarget.getBoundingClientRect();
            openMenu(undefined, event.currentTarget, event.clientX || bounds.left + 20, event.clientY || bounds.top + 20);
        }} onKeyDown={event => {
            if (event.target !== event.currentTarget) return;
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault(); event.stopPropagation();
                const bounds = event.currentTarget.getBoundingClientRect();
                openMenu(undefined, event.currentTarget, bounds.left + 20, bounds.top + 20);
            }
        }}>
          {error ? <div className="panel-empty"><p className="inline-error" role="alert">{error}</p><button className="button" onClick={() => void load(path)}>重试</button></div> : loading && files.length === 0 ? <div className="panel-empty"><LoaderCircle className="spin"/><p>正在读取目录…</p></div> : files.length === 0 ? <div className="panel-empty"><Folder size={30}/><p>这个目录是空的</p></div> : files.map(file => <button key={file.path} className={'file-row ' + (selected?.path === file.path ? 'selected' : '')} aria-haspopup="menu" aria-expanded={menu?.file?.path === file.path} onClick={() => setSelected(file)} onDoubleClick={() => file.isDirectory ? void load(file.path) : void download(capture(file))} onContextMenu={event => {
              event.preventDefault(); event.stopPropagation();
              const bounds = event.currentTarget.getBoundingClientRect();
              openMenu(file, event.currentTarget, event.clientX || bounds.left + 20, event.clientY || bounds.bottom);
          }} onKeyDown={event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  event.preventDefault(); event.stopPropagation();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  openMenu(file, event.currentTarget, bounds.left + 20, bounds.bottom);
              }
          }} title={file.name + '\n' + (file.isDirectory ? '目录' : formatBytes(file.size)) + ' · ' + (file.mode & 0o7777).toString(8) + '\n右键显示文件操作'}>
            <span className={file.isDirectory ? 'file-folder' : 'file-icon'}>{file.isDirectory ? <Folder size={16}/> : file.name.match(/\.(json|ya?ml|conf|sh|js|ts|py)$/) ? <FileCode2 size={16}/> : <File size={16}/>}</span><span className="file-name">{file.name}{file.isSymlink && <small> ↗</small>}</span><small>{file.isDirectory ? '目录' : formatBytes(file.size)}</small>
          </button>)}
        </div>
        {selected && <div className="file-selection"><div><strong>{selected.name}</strong><small>{selected.isDirectory ? '目录' : formatBytes(selected.size)} · 权限 {(selected.mode & 0o7777).toString(8)}</small></div><div className="file-selection-actions">
          <button className="icon-button" title="查看大小" onClick={() => showSize(capture(selected))}><Ruler size={15}/></button>
          <button className="icon-button" title="下载文件" disabled={selected.isDirectory} onClick={() => void download(capture(selected))}><ArrowDownToLine size={15}/></button>
          <button className="icon-button" title="重命名" onClick={() => startAction('rename', capture(selected))}><Pencil size={14}/></button>
          <button className="icon-button" title="修改权限" onClick={() => startAction('chmod', capture(selected))}><Shield size={14}/></button>
          <button className="icon-button danger-text" title="删除" onClick={() => startAction('delete', capture(selected))}><Trash2 size={14}/></button>
        </div></div>}
        <footer className="file-foot">{files.length} 个项目<span>SFTP</span></footer>
      </> : <div className="panel-empty files-disconnected"><Folder size={34}/><strong>文件，触手可及</strong><p>连接服务器后，在这里浏览、上传和下载文件。</p></div>}
      {menu && isCurrent(menu) && <RemoteFileMenu x={menu.x} y={menu.y} anchor={menu.anchor} items={menuItems(menu)} onDismiss={() => setMenu(null)} />}
      {sizeTarget?.file && isCurrent(sizeTarget) && <RemoteSizeDialog key={sizeTarget.sessionId + ':' + sizeTarget.file.path} sessionId={sizeTarget.sessionId} file={sizeTarget.file} onClose={() => setSizeTarget(null)} />}
      {propertiesTarget?.file && isCurrent(propertiesTarget) && <RemotePropertiesDialog key={propertiesTarget.sessionId + ':' + propertiesTarget.file.path} sessionId={propertiesTarget.sessionId} file={propertiesTarget.file} onClose={() => setPropertiesTarget(null)} />}
      {action && isCurrent(action.target) && <Dialog title={{ mkdir: '新建远程文件夹', rename: '重命名', delete: '删除远程文件', chmod: '修改文件权限' }[action.kind]} closeDisabled={working} onClose={() => { if (!pendingAction.current) setAction(null); }}>
        <form onSubmit={event => { event.preventDefault(); void perform(); }}><div className="dialog-body">
          {action.kind === 'delete' ? <><p>确认删除 <strong>{action.target.file?.name}</strong>？此操作无法撤销。</p>{action.target.file?.isDirectory && <p className="muted">只删除空目录，不会递归删除其中的文件。</p>}</> : <label>{action.kind === 'chmod' ? '八进制权限（例如 644、755）' : '名称'}<input autoFocus required disabled={working} value={value} pattern={action.kind === 'chmod' ? '[0-7]{3,4}' : undefined} maxLength={action.kind === 'chmod' ? 4 : 255} onChange={event => setValue(event.target.value)}/></label>}
          <p className="field-hint" style={{ overflowWrap: 'anywhere' }}>{action.target.file?.path ?? action.target.directory}</p>
        </div><footer className="dialog-footer"><button type="button" className="button" disabled={working} onClick={() => { if (!pendingAction.current) setAction(null); }}>取消</button><button type="submit" className={'button ' + (action.kind === 'delete' ? 'danger' : 'primary')} disabled={working}>{working ? '处理中…' : action.kind === 'delete' ? '确认删除' : '保存'}</button></footer></form>
      </Dialog>}
    </aside>;
}
export function TransferTray({ transfers, onError, onClose }: {
    transfers: Transfer[];
    onError: (message: string) => void;
    onClose: () => void;
}) {
    const labels = { queued: '等待中', running: '传输中', completed: '已完成', cancelled: '已取消', error: '失败' };
    return <section className="transfer-tray"><header className="panel-heading"><span><ArrowDownToLine size={16}/>传输任务 <small>{transfers.length}</small></span><button className="icon-button" title="收起传输队列" onClick={onClose}><X size={16}/></button></header><div className="transfer-list">{transfers.length === 0 ? <p className="muted empty-transfers">上传和下载任务会显示在这里</p> : [...transfers].reverse().map(t => <div className="transfer-row" key={t.id}><span className={`transfer-symbol ${t.status === 'error' ? 'danger-text' : ''}`}>{t.status === 'completed' ? <Check size={17}/> : t.direction === 'upload' ? <Upload size={17}/> : <ArrowDownToLine size={17}/>}</span><div className="transfer-info"><strong title={`${t.localPath} ↔ ${t.remotePath}`}>{t.name}</strong><div className="transfer-progress"><span style={{ width: `${t.total ? Math.min(100, t.transferred / t.total * 100) : t.status === 'completed' ? 100 : 0}%` }}/></div><small className={t.status === 'error' ? 'danger-text' : ''}>{t.error || `${labels[t.status]} · ${formatBytes(t.transferred)} / ${formatBytes(t.total)}`}</small></div>{(t.status === 'running' || t.status === 'queued') && <button className="icon-button" title="取消传输" onClick={() => void invoke('transfer.cancel', { id: t.id }).catch(err => onError(errorMessage(err)))}><X size={16}/></button>}{(t.status === 'error' || t.status === 'cancelled') && <button className="icon-button" title="重试传输" onClick={() => void invoke('transfer.retry', { id: t.id }).catch(err => onError(errorMessage(err)))}><RefreshCw size={15}/></button>}</div>)}</div></section>;
}
