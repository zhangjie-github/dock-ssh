import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, LoaderCircle, LogOut, Server } from 'lucide-react';
import type { AppEvent } from '../shared/types';
import { errorMessage, invoke } from './api';
import { Dialog } from './Dialog';
import './CloseAppDialog.css';

type CloseRequest = Extract<AppEvent, { type: 'app-close-requested' }>;

export function CloseAppDialog({ request, onCancelled }: {
  request: CloseRequest;
  onCancelled: () => void;
}) {
  const [busy, setBusy] = useState<'cancel' | 'confirm' | null>(null);
  const [error, setError] = useState('');
  const deciding = useRef(false);
  const continueButton = useRef<HTMLButtonElement>(null);

  // The shared dialog opens first; explicitly focus the non-destructive action.
  useEffect(() => { continueButton.current?.focus(); }, []);

  async function decide(confirm: boolean) {
    if (deciding.current) return;
    deciding.current = true;
    setBusy(confirm ? 'confirm' : 'cancel');
    setError('');
    try {
      await invoke('app.confirmClose', { requestId: request.requestId, mode: request.mode, confirm });
      if (!confirm) onCancelled();
      // Keep the dialog locked while the main process finishes shutdown.
    } catch (reason) {
      setError(errorMessage(reason));
      deciding.current = false;
      setBusy(null);
    }
  }

  return <Dialog title={request.mode === 'app' ? '退出 DockSSH' : '关闭窗口'} onClose={() => void decide(false)} closeDisabled={busy !== null}>
    <div className="close-app-dialog" aria-busy={busy !== null}>
      <div className="dialog-body close-app-body">
        <div className="close-app-intro">
          <span className="feature-icon"><LogOut size={23} aria-hidden="true" /></span>
          <div><h3>{request.mode === 'app' ? '退出当前工作区？' : '关闭当前工作区？'}</h3><p>{request.mode === 'app' ? '退出应用将断开当前连接，并取消未完成的文件传输。' : '关闭窗口将断开当前连接，并取消未完成的文件传输。'}</p></div>
        </div>
        <dl className="close-app-summary">
          <div><dt><Server size={15} aria-hidden="true" />活动连接</dt><dd data-close-count="connections">{request.activeConnections}<span>个连接</span></dd></div>
          <div><dt><ArrowDownToLine size={15} aria-hidden="true" />未完成传输</dt><dd data-close-count="transfers">{request.pendingTransfers}<span>个任务</span></dd></div>
        </dl>
        {request.pendingTransfers > 0 && <p className="close-app-transfer-note">建议等待文件传输完成后再关闭。</p>}
        {error && <p className="inline-error close-app-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-footer close-app-actions">
        <button ref={continueButton} type="button" className="button" disabled={busy !== null} onClick={() => void decide(false)}>继续使用</button>
        <button type="button" className="button danger" disabled={busy !== null} onClick={() => void decide(true)}>{busy === 'confirm' ? <><LoaderCircle size={15} className="spin" aria-hidden="true" />{request.mode === 'app' ? '正在退出…' : '正在关闭…'}</> : request.mode === 'app' ? '退出应用' : '关闭窗口'}</button>
      </footer>
    </div>
  </Dialog>;
}
