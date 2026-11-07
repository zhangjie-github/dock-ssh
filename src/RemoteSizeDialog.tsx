import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, File, Folder, Link, LoaderCircle, RefreshCw } from 'lucide-react';
import type { RemoteFile, RemoteSizeResult } from '../shared/types';
import { Dialog } from './Dialog';
import { errorMessage, invoke } from './api';
import { formatMetricBytes } from './metricsFormat';
import './RemoteSizeDialog.css';

export function RemoteSizeDialog({ sessionId, file, onClose }: {
  sessionId: string;
  file: RemoteFile;
  onClose: () => void;
}) {
  const [result, setResult] = useState<RemoteSizeResult | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const activeRequest = useRef<string | null>(null);
  const pending = useRef(true);
  const closed = useRef(false);

  useEffect(() => {
    let current = true;
    const requestId = crypto.randomUUID();
    activeRequest.current = requestId;
    pending.current = true;
    setLoading(true);
    setResult(null);
    setError('');
    void invoke('files.size', { sessionId, path: file.path, requestId }).then(value => {
      if (!current || closed.current) return;
      if (value.requestId !== requestId || value.sessionId !== sessionId || value.path !== file.path) throw new Error('统计结果与当前文件不一致，请重新计算。');
      setResult(value);
    }).catch(reason => {
      if (current && !closed.current) setError(errorMessage(reason));
    }).finally(() => {
      if (activeRequest.current === requestId) activeRequest.current = null;
      if (current && !closed.current) { pending.current = false; setLoading(false); }
    });
    return () => {
      current = false;
      if (activeRequest.current === requestId) {
        activeRequest.current = null;
        void invoke('files.size.cancel', { sessionId, requestId }).catch(() => {});
      }
    };
  }, [sessionId, file.path, attempt]);

  function close() {
    if (closed.current) return;
    closed.current = true;
    const requestId = activeRequest.current;
    activeRequest.current = null;
    if (requestId) void invoke('files.size.cancel', { sessionId, requestId }).catch(() => {});
    onClose();
  }

  function retry() {
    if (pending.current || closed.current) return;
    pending.current = true;
    setLoading(true);
    setAttempt(value => value + 1);
  }

  const kind = result?.kind ?? (file.isSymlink ? 'symlink' : file.isDirectory ? 'directory' : 'file');
  const isDirectory = kind === 'directory';
  const state = loading ? 'loading' : error ? 'error' : result?.complete ? 'complete' : 'partial';

  return <Dialog title="查看大小" onClose={close}>
    <div className="remote-size-dialog" data-size-state={state}>
      <div className="dialog-body remote-size-body">
        <div className="remote-size-identity">
          <span className="feature-icon">{kind === 'symlink' ? <Link size={22} /> : isDirectory ? <Folder size={23} /> : <File size={22} />}</span>
          <div><strong>{file.name}</strong><code title={file.path}>{file.path}</code></div>
        </div>
        {loading ? <div className="remote-size-loading" role="status"><LoaderCircle className="spin" size={24} /><strong>{isDirectory ? '正在统计文件夹大小…' : '正在读取文件大小…'}</strong><p>文件较多时可能需要一些时间，可以随时取消。</p></div>
          : error ? <p className="inline-error remote-size-error" role="alert">{error}</p>
          : result && <div className="remote-size-result" data-complete={String(result.complete)} data-size-bytes={result.bytes}>
            {!result.complete && <div className="remote-size-incomplete" role="status"><AlertTriangle size={16} /><div><strong>统计不完整</strong><p>以下为已读取内容的大小，不能作为完整结果。</p></div></div>}
            <div className="remote-size-value"><span>{!result.complete ? '已统计内容大小' : isDirectory ? '文件内容总大小' : kind === 'symlink' ? '符号链接自身大小' : '文件大小'}</span><strong>{formatMetricBytes(result.bytes)}</strong><small data-size-exact>{result.bytes.toLocaleString('zh-CN')} 字节</small></div>
            {isDirectory && <dl className="remote-size-counts">
              <div><dt>文件</dt><dd data-size-count="files">{result.fileCount}</dd></div>
              <div><dt>子文件夹</dt><dd data-size-count="directories">{result.directoryCount}</dd></div>
              <div><dt>符号链接</dt><dd data-size-count="symlinks">{result.symlinkCount}</dd></div>
              <div><dt>未计入项目</dt><dd data-size-count="skipped">{result.skippedCount}</dd></div>
            </dl>}
            {result.issues.length > 0 && <ul className="remote-size-issues">{result.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
          </div>}
        <p className="remote-size-explanation">{isDirectory ? '递归汇总常规文件的逻辑字节数，不计算目录条目或符号链接目标，不代表磁盘实际占用。统计期间文件可能变化。' : kind === 'symlink' ? '显示符号链接自身的字节数，不读取或展开链接目标。' : kind === 'other' ? '特殊文件不按常规文件统计，具体情况见上方提示。' : '显示服务器报告的逻辑文件大小，不代表磁盘实际占用。'}</p>
      </div>
      <footer className="dialog-footer"><button type="button" className="button" onClick={close}>{loading ? '取消' : '关闭'}</button>{!loading && <button type="button" className="button primary" onClick={retry}><RefreshCw size={14} />{error ? '重试' : '重新计算'}</button>}</footer>
    </div>
  </Dialog>;
}
