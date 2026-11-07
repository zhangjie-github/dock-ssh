import { useEffect, useRef, useState } from 'react';
import { File, Folder, Link, LoaderCircle, RefreshCw } from 'lucide-react';
import type { RemoteFile, RemoteFileProperties } from '../shared/types';
import { Dialog } from './Dialog';
import { errorMessage, invoke } from './api';
import { formatMetricBytes } from './metricsFormat';
import './RemotePropertiesDialog.css';

function formatTime(value: number | null) {
  if (value === null || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false });
}

function formatMode(mode: number | null) {
  if (mode === null) return '—';
  const permissions = [0o400, 0o200, 0o100, 0o40, 0o20, 0o10, 0o4, 0o2, 0o1].map((mask, index) => mode & mask ? 'rwx'[index % 3] : '-');
  if (mode & 0o4000) permissions[2] = mode & 0o100 ? 's' : 'S';
  if (mode & 0o2000) permissions[5] = mode & 0o10 ? 's' : 'S';
  if (mode & 0o1000) permissions[8] = mode & 0o1 ? 't' : 'T';
  return `${(mode & 0o7777).toString(8).padStart(4, '0')} · ${permissions.join('')}`;
}

export function RemotePropertiesDialog({ sessionId, file, onClose }: {
  sessionId: string;
  file: RemoteFile;
  onClose: () => void;
}) {
  const [result, setResult] = useState<RemoteFileProperties | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef(true);

  useEffect(() => {
    let current = true;
    pending.current = true;
    setLoading(true); setResult(null); setError('');
    void invoke('files.properties', { sessionId, path: file.path }).then(value => {
      if (!current) return;
      if (value.path !== file.path) throw new Error('属性结果与当前文件不一致，请刷新后重试。');
      setResult(value);
    }).catch(reason => { if (current) setError(errorMessage(reason)); })
      .finally(() => { if (current) { pending.current = false; setLoading(false); } });
    return () => { current = false; };
  }, [sessionId, file.path, attempt]);

  const kind = result?.kind ?? (file.isSymlink ? 'symlink' : file.isDirectory ? 'directory' : 'file');
  const kindLabel = { file: '文件', directory: '文件夹', symlink: '符号链接', other: result?.mode == null || (result.mode & 0o170000) === 0 ? '未知' : '特殊文件' };
  return <Dialog title="文件属性" onClose={onClose}>
    <div className="remote-properties-dialog" data-properties-state={loading ? 'loading' : error ? 'error' : 'ready'}>
      <div className="dialog-body">
        <div className="remote-properties-identity"><span className="feature-icon">{kind === 'symlink' ? <Link size={22} /> : kind === 'directory' ? <Folder size={23} /> : <File size={22} />}</span><div><strong>{file.name}</strong><span>{kindLabel[kind]}</span></div></div>
        {loading ? <div className="remote-properties-loading" role="status"><LoaderCircle className="spin" size={23} /><span>正在读取最新属性…</span></div> : error ? <p className="inline-error" role="alert">{error}</p> : result && <dl className="remote-properties-fields">
          <div><dt>完整路径</dt><dd data-property="path"><code>{result.path}</code></dd></div>
          <div><dt>类型</dt><dd data-property="kind">{kindLabel[result.kind]}</dd></div>
          <div><dt>{result.kind === 'symlink' ? '链接自身大小' : '大小'}</dt><dd data-property="size" data-size-bytes={result.kind !== 'directory' ? result.size ?? undefined : undefined}>{result.kind === 'directory' ? '请使用「查看大小」统计文件内容' : result.size === null ? '—' : <>{formatMetricBytes(result.size)}<small>（{result.size.toLocaleString('zh-CN')} 字节）</small></>}</dd></div>
          <div><dt>修改时间</dt><dd data-property="modified">{formatTime(result.modified)}</dd></div>
          <div><dt>访问时间</dt><dd data-property="accessed">{formatTime(result.accessed)}</dd></div>
          <div><dt>权限</dt><dd data-property="mode"><code>{formatMode(result.mode)}</code></dd></div>
          <div><dt>所有者 UID</dt><dd data-property="uid">{result.uid ?? '—'}</dd></div>
          <div><dt>所属组 GID</dt><dd data-property="gid">{result.gid ?? '—'}</dd></div>
          {result.kind === 'symlink' && <div><dt>链接目标</dt><dd data-property="linkTarget"><code>{result.linkTarget ?? '—'}</code></dd></div>}
        </dl>}
        <p className="remote-properties-note">属性直接读取自服务器。符号链接显示链接自身的信息，未提供的属性显示为 —。</p>
      </div>
      <footer className="dialog-footer"><button type="button" className="button" onClick={onClose}>关闭</button><button type="button" className="button primary" disabled={loading} onClick={() => { if (pending.current) return; pending.current = true; setLoading(true); setAttempt(value => value + 1); }}><RefreshCw size={14} />{error ? '重试' : '刷新属性'}</button></footer>
    </div>
  </Dialog>;
}
