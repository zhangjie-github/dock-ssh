import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowLeft, ArrowUp, Check, File, FileCode2, Folder, FolderPlus, HardDrive, LoaderCircle, Pencil, RefreshCw, Ruler, Shield, Trash2, Upload, X } from 'lucide-react';
import type { RemoteFile, Transfer } from '../shared/types';
import { Dialog } from './Dialog';
import { RemoteFileMenu } from './RemoteFileMenu';
import { RemoteSizeDialog } from './RemoteSizeDialog';
import { errorMessage, formatBytes, invoke, joinRemote, parentRemote } from './api';
type Action = 'mkdir' | 'rename' | 'delete' | 'chmod';
export function FilesPanel({ sessionId, connected, refreshKey, onError, onClose }: {
    sessionId?: string;
    connected: boolean;
    refreshKey: number;
    onError: (message: string) => void;
    onClose: () => void;
}) {
    const [path, setPath] = useState('.'), [address, setAddress] = useState(''), [files, setFiles] = useState<RemoteFile[]>([]), [selected, setSelected] = useState<RemoteFile | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState(''), [action, setAction] = useState<Action | null>(null), [value, setValue] = useState(''), [working, setWorking] = useState(false);
    const [menu, setMenu] = useState<{ sessionId: string; file: RemoteFile; x: number; y: number; anchor: HTMLElement } | null>(null);
    const [sizeTarget, setSizeTarget] = useState<{ sessionId: string; file: RemoteFile } | null>(null);
    const generation = useRef(0);
    const load = useCallback(async (next: string) => { if (!sessionId || !connected)
        return; const request = ++generation.current; setLoading(true); setError(''); setSelected(null); setMenu(null); try {
        const result = await invoke('files.list', { sessionId, path: next });
        if (request !== generation.current)
            return;
        setPath(result.path);
        setAddress(result.path);
        setFiles(result.files.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name)));
    }
    catch (err) {
        if (request === generation.current)
            setError(errorMessage(err));
    }
    finally {
        if (request === generation.current)
            setLoading(false);
    } }, [sessionId, connected]);
    useEffect(() => { setFiles([]); setPath('.'); setAddress(''); setSelected(null); setMenu(null); setSizeTarget(null); void load('.'); return () => { generation.current++; }; }, [load]);
    useEffect(() => { if (refreshKey)
        void load(path); }, [refreshKey]);
    const startAction = (next: Action) => { setAction(next); setValue(next === 'rename' ? selected?.name ?? '' : next === 'chmod' ? (selected!.mode & 0o777).toString(8) : ''); setError(''); };
    const showSize = (file: RemoteFile) => { if (!sessionId || !connected) return; setMenu(null); setSelected(file); setSizeTarget({ sessionId, file }); };
    const openMenu = (file: RemoteFile, anchor: HTMLElement, x: number, y: number) => { if (!sessionId || !connected) return; setSelected(file); setMenu({ sessionId, file, anchor, x, y }); };
    const perform = async () => { if (!sessionId)
        return; setWorking(true); try {
        if ((action === 'mkdir' || action === 'rename') && (!value || value === '.' || value === '..' || /[\/\\\0]/.test(value)))
            throw new Error('请输入有效名称，不能包含路径分隔符或使用 .、..。');
        const target = selected;
        if (action === 'mkdir')
            await invoke('files.mkdir', { sessionId, path: joinRemote(path, value) });
        if (action === 'rename' && target)
            await invoke('files.rename', { sessionId, oldPath: target.path, newPath: joinRemote(path, value) });
        if (action === 'delete' && target)
            await invoke('files.delete', { sessionId, path: target.path, isDirectory: target.isDirectory });
        if (action === 'chmod' && target)
            await invoke('files.chmod', { sessionId, path: target.path, mode: parseInt(value, 8) });
        setAction(null);
        await load(path);
    }
    catch (err) {
        onError(errorMessage(err));
    }
    finally {
        setWorking(false);
    } };
    const download = async (file: RemoteFile) => { if (!sessionId)
        return; if (file.isDirectory) {
        onError('目录下载尚不支持，请选择单个文件。');
        return;
    } try {
        await invoke('files.download', { sessionId, remotePath: file.path, name: file.name });
    }
    catch (err) {
        onError(errorMessage(err));
    } };
    return <aside className="files-panel"><header className="panel-heading"><span><Folder size={16}/>远程文件</span><div><span className={`tiny-dot ${connected ? 'online' : ''}`}/><button className="icon-button" title="关闭文件面板" onClick={onClose}><X size={15}/></button></div></header>
    {connected && sessionId ? <><form className="file-address" onSubmit={e => { e.preventDefault(); void load(address); }}><HardDrive size={14}/><input aria-label="远程路径" value={address} onChange={e => setAddress(e.target.value)} placeholder="输入远程路径"/><button className="icon-button" title="打开路径" type="submit"><ArrowLeft size={13} className="flip"/></button></form>
      <div className="file-toolbar"><button className="icon-button" title="上一级" disabled={path === '/' || loading} onClick={() => void load(parentRemote(path))}><ArrowUp size={16}/></button><button className="icon-button" title="刷新" disabled={loading} onClick={() => void load(path)}><RefreshCw size={15} className={loading ? 'spin' : ''}/></button><button className="icon-button" title="新建文件夹" onClick={() => startAction('mkdir')}><FolderPlus size={16}/></button><button className="button small" onClick={() => void invoke('files.upload', { sessionId, remotePath: path }).catch(err => onError(errorMessage(err)))}><Upload size={14}/>上传文件</button></div>
      <div className="file-list" aria-label="远程文件列表" aria-busy={loading}>{error ? <div className="panel-empty"><p className="inline-error" role="alert">{error}</p><button className="button" onClick={() => void load(path)}>重试</button></div> : loading && files.length === 0 ? <div className="panel-empty"><LoaderCircle className="spin"/><p>正在读取目录…</p></div> : files.length === 0 ? <div className="panel-empty"><Folder size={30}/><p>这个目录是空的</p></div> : files.map(file => <button key={file.path} className={`file-row ${selected?.path === file.path ? 'selected' : ''}`} aria-haspopup="menu" aria-expanded={menu?.file.path === file.path} onClick={() => setSelected(file)} onDoubleClick={() => file.isDirectory ? void load(file.path) : void download(file)} onContextMenu={event => { event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect(); openMenu(file, event.currentTarget, event.clientX || bounds.left + 20, event.clientY || bounds.bottom); }} onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect(); openMenu(file, event.currentTarget, bounds.left + 20, bounds.bottom); } }} title={`${file.name}\n${file.isDirectory ? '目录' : formatBytes(file.size)} · ${(file.mode & 0o777).toString(8)}\n右键查看大小`}><span className={file.isDirectory ? 'file-folder' : 'file-icon'}>{file.isDirectory ? <Folder size={16}/> : file.name.match(/\.(json|ya?ml|conf|sh|js|ts|py)$/) ? <FileCode2 size={16}/> : <File size={16}/>}</span><span className="file-name">{file.name}{file.isSymlink && <small> ↗</small>}</span><small>{file.isDirectory ? '目录' : formatBytes(file.size)}</small></button>)}</div>
      {selected && <div className="file-selection"><div><strong>{selected.name}</strong><small>{selected.isDirectory ? '目录' : formatBytes(selected.size)} · 权限 {(selected.mode & 0o777).toString(8)}</small></div><div className="file-selection-actions"><button className="icon-button" title="查看大小" onClick={() => showSize(selected)}><Ruler size={15}/></button><button className="icon-button" title="下载文件" disabled={selected.isDirectory} onClick={() => void download(selected)}><ArrowDownToLine size={15}/></button><button className="icon-button" title="重命名" onClick={() => startAction('rename')}><Pencil size={14}/></button><button className="icon-button" title="修改权限" onClick={() => startAction('chmod')}><Shield size={14}/></button><button className="icon-button danger-text" title="删除" onClick={() => startAction('delete')}><Trash2 size={14}/></button></div></div>}
      <footer className="file-foot">{files.length} 个项目<span>SFTP</span></footer></> : <div className="panel-empty files-disconnected"><Folder size={34}/><strong>文件，触手可及</strong><p>连接服务器后，在这里浏览、上传和下载文件。</p></div>}
    {connected && menu && menu.sessionId === sessionId && <RemoteFileMenu x={menu.x} y={menu.y} anchor={menu.anchor} onDismiss={() => setMenu(null)} onInspect={() => showSize(menu.file)} />}
    {connected && sizeTarget && sizeTarget.sessionId === sessionId && <RemoteSizeDialog key={`${sizeTarget.sessionId}:${sizeTarget.file.path}`} sessionId={sizeTarget.sessionId} file={sizeTarget.file} onClose={() => setSizeTarget(null)} />}
    {action && <Dialog title={{ mkdir: '新建远程文件夹', rename: '重命名', delete: '删除远程文件', chmod: '修改文件权限' }[action]} onClose={() => setAction(null)}><form onSubmit={e => { e.preventDefault(); void perform(); }}><div className="dialog-body">{action === 'delete' ? <><p>确认删除 <strong>{selected?.name}</strong>？此操作无法撤销。</p>{selected?.isDirectory && <p className="muted">只删除空目录，不会递归删除其中的文件。</p>}</> : <label>{action === 'chmod' ? '八进制权限（例如 644、755）' : '名称'}<input autoFocus required value={value} pattern={action === 'chmod' ? '[0-7]{3,4}' : undefined} maxLength={action === 'chmod' ? 4 : 255} onChange={e => setValue(e.target.value)}/></label>}</div><footer className="dialog-footer"><button type="button" className="button" disabled={working} onClick={() => setAction(null)}>取消</button><button type="submit" className={`button ${action === 'delete' ? 'danger' : 'primary'}`} disabled={working}>{working ? '处理中…' : action === 'delete' ? '确认删除' : '保存'}</button></footer></form></Dialog>}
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
