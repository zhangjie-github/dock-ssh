import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Info, LoaderCircle, Search, Square, X } from 'lucide-react';
import type { ProcessMemoryMetric, ProcessMemorySnapshot } from '../shared/types';
import { Dialog } from './Dialog';
import { RemoteFileMenu } from './RemoteFileMenu';
import { errorMessage, invoke } from './api';
import { formatMetricBytes } from './metricsFormat';
import { compareProcesses, type ProcessSortDirection, type ProcessSortKey } from './processSort';
import './ProcessMemoryPanel.css';

interface ProcessTarget {
  sessionId: string;
  revision: number;
  serverLabel: string;
  process: ProcessMemoryMetric;
}
interface ProcessMenuTarget extends ProcessTarget { x: number; y: number; anchor: HTMLElement }

function terminationUnavailable(process: ProcessMemoryMetric): string | undefined {
  if (process.pid <= 1) return '不能在此结束系统初始进程。';
  if (!process.identity) return '无法核对进程身份，请刷新监控后重试。';
}

export function ProcessMemoryPanel({ snapshot, sessionId, sampledAt, connected, suspended, serverLabel, onTerminated }: {
  snapshot: ProcessMemorySnapshot | null | undefined;
  sessionId: string;
  sampledAt?: number;
  connected: boolean;
  suspended: 'paused' | 'hidden' | null;
  serverLabel: string;
  onTerminated: () => void;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState('10');
  const [sort, setSort] = useState<{ key: ProcessSortKey; direction: ProcessSortDirection }>({ key: 'residentBytes', direction: 'descending' });
  const [menu, setMenu] = useState<ProcessMenuTarget | null>(null);
  const [target, setTarget] = useState<ProcessTarget | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const cancelButton = useRef<HTMLButtonElement>(null);
  const pending = useRef<symbol | null>(null);
  const scope = useRef({ sessionId, connected, revision: 0, mounted: true });
  if (scope.current.sessionId !== sessionId || scope.current.connected !== connected) {
    scope.current = { sessionId, connected, revision: scope.current.revision + 1, mounted: true };
  }
  const isCurrent = (value: ProcessTarget) => scope.current.mounted && scope.current.connected && scope.current.sessionId === value.sessionId && scope.current.revision === value.revision;
  useEffect(() => {
    scope.current.mounted = true;
    return () => { scope.current.mounted = false; scope.current.revision++; };
  }, []);
  useEffect(() => {
    setMenu(null); setTarget(null); setWorking(false); setError(''); setNotice(''); pending.current = null;
  }, [sessionId, connected]);
  // Dialog.showModal runs before this parent effect, so cancellation is the default action.
  useEffect(() => { if (target) cancelButton.current?.focus(); }, [target]);

  const openMenu = (process: ProcessMemoryMetric, anchor: HTMLElement, x: number, y: number) => {
    if (!connected || pending.current) return;
    setMenu({ sessionId, revision: scope.current.revision, serverLabel, process: { ...process }, anchor, x, y });
  };
  const dismissTarget = () => { if (!pending.current) { setTarget(null); setError(''); } };
  const terminate = async () => {
    if (!target || !isCurrent(target) || pending.current) return;
    const unavailable = terminationUnavailable(target.process);
    if (unavailable) { setError(unavailable); return; }
    const token = Symbol('terminate-process');
    pending.current = token; setWorking(true); setError('');
    try {
      const result = await invoke('process.terminate', { sessionId: target.sessionId, pid: target.process.pid, identity: target.process.identity!, requestId: crypto.randomUUID() });
      if (!isCurrent(target)) return;
      setTarget(null);
      setNotice(result.status === 'exited' ? `进程 ${target.process.name}（PID ${target.process.pid}）已退出。` : `已发送结束请求：${target.process.name}（PID ${target.process.pid}）。${suspended ? '监控已暂停，恢复后查看最新状态。' : '正在刷新进程状态。'}`);
      onTerminated();
    } catch (reason) {
      if (isCurrent(target)) setError(errorMessage(reason));
    } finally {
      if (pending.current === token) { pending.current = null; if (isCurrent(target)) setWorking(false); }
    }
  };
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (snapshot?.items ?? []).filter(item => !needle || item.name.toLocaleLowerCase().includes(needle) || String(item.pid).includes(needle))
      .sort((a, b) => compareProcesses(a, b, sort.key, sort.direction));
  }, [snapshot, query, sort]);
  const changeSort = (key: ProcessSortKey) => setSort(current => ({ key, direction: current.key === key && current.direction === 'descending' ? 'ascending' : 'descending' }));
  const sortIcon = (key: ProcessSortKey) => sort.key !== key ? <ArrowUpDown size={11} aria-hidden="true" /> : sort.direction === 'descending' ? <ArrowDown size={11} aria-hidden="true" /> : <ArrowUp size={11} aria-hidden="true" />;
  const sortTitle = (key: ProcessSortKey) => `点击按${key === 'cpuPercent' ? ' CPU 占用' : '驻留内存'}${sort.key === key && sort.direction === 'descending' ? '从低到高' : '从高到低'}排序`;
  const rows = limit === 'all' ? filtered : filtered.slice(0, Number(limit));
  const sampledTime = sampledAt === undefined ? '' : new Date(sampledAt).toLocaleTimeString('zh-CN', { hour12: false });
  const status = suspended === 'paused' ? '已暂停 · 保留上次数据' : suspended === 'hidden' ? '后台暂停 · 保留上次数据' : '与服务器状态同步更新';

  return <section className="process-memory-panel" aria-label="进程内存" data-session-id={sessionId} data-sampled-at={sampledAt} data-process-state={!connected ? 'disconnected' : snapshot === undefined ? 'loading' : snapshot === null ? 'unavailable' : suspended ?? 'ready'}>
    <div className="process-memory-heading"><strong>进程 CPU 与内存</strong><span>{snapshot ? `${status}${sampledTime ? ` · ${sampledTime}` : ''}` : suspended ? '已暂停，恢复监控后读取' : '当前账户可见的进程'}</span></div>
    {notice && <div className="process-action-notice" role="status"><span>{notice}</span><button type="button" className="icon-button" aria-label="关闭进程提示" onClick={() => setNotice('')}><X size={12} /></button></div>}
    <div className="process-memory-toolbar">
      <label className="process-search"><Search size={12} aria-hidden="true" /><input aria-label="筛选进程" placeholder="搜索进程名或 PID" value={query} onChange={event => setQuery(event.target.value)} />{query && <button type="button" className="icon-button" aria-label="清空进程筛选" onClick={() => setQuery('')}><X size={12} /></button>}</label>
      <select aria-label="显示进程数量" value={limit} onChange={event => setLimit(event.target.value)}><option value="10">前 10 项</option><option value="50">前 50 项</option><option value="all">全部已采集项</option></select>
    </div>
    {!connected ? <p className="process-memory-message" role="status">连接服务器后显示进程内存。</p>
      : snapshot === undefined ? <p className="process-memory-message" role="status">{suspended ? '恢复服务器监控后读取进程数据。' : '正在等待进程数据…'}</p>
      : snapshot === null ? <p className="process-memory-message" role="status"><Info size={13} aria-hidden="true" />暂时无法读取进程信息，请检查服务器的 ps 命令与读取权限。</p>
      : <>
        <div className="process-memory-table-wrap" tabIndex={0} aria-label="进程内存列表，可滚动">
          <table className="process-memory-table" aria-label="进程内存列表">
            <colgroup><col className="process-name-column" /><col className="process-pid-column" /><col className="process-user-column" /><col className="process-cpu-column" /><col className="process-rss-column" /><col className="process-percent-column" /></colgroup>
            <thead><tr><th scope="col">进程名</th><th scope="col">PID</th><th scope="col">用户 UID</th><th scope="col" aria-sort={sort.key === 'cpuPercent' ? sort.direction : undefined}><button type="button" className="process-sort-button" aria-label="按 CPU 占用排序" title={sortTitle('cpuPercent')} onClick={() => changeSort('cpuPercent')}>CPU {sortIcon('cpuPercent')}</button></th><th scope="col" aria-sort={sort.key === 'residentBytes' ? sort.direction : undefined}><button type="button" className="process-sort-button" aria-label="按驻留内存排序" title={sortTitle('residentBytes')} onClick={() => changeSort('residentBytes')}>驻留内存 {sortIcon('residentBytes')}</button></th><th scope="col" title="RSS 占服务器总物理内存的比例">占总内存</th></tr></thead>
            <tbody>{rows.map(item => <tr key={item.pid} data-process-pid={item.pid} tabIndex={0} aria-haspopup="menu" aria-expanded={menu?.process.pid === item.pid} className={menu?.process.pid === item.pid ? 'process-row-selected' : undefined} onContextMenu={event => {
              event.preventDefault(); event.stopPropagation();
              const bounds = event.currentTarget.getBoundingClientRect();
              openMenu(item, event.currentTarget, event.clientX || bounds.left + 20, event.clientY || bounds.bottom);
            }} onKeyDown={event => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault(); event.stopPropagation();
                const bounds = event.currentTarget.getBoundingClientRect();
                openMenu(item, event.currentTarget, bounds.left + 20, bounds.bottom);
              }
            }}>
              <td className="process-name" title={item.name}>{item.name || '—'}</td><td>{item.pid}</td><td>{item.uid ?? '—'}</td>
              <td data-cpu-percent={item.cpuPercent ?? undefined} title={item.cpuPercent == null ? '等待有效的连续采样；首次采样或数据不可用时显示 —' : '最近采样间隔的 CPU 占用；单个逻辑 CPU 为 100%，多线程可超过 100%'}>{item.cpuPercent != null && Number.isFinite(item.cpuPercent) && item.cpuPercent >= 0 ? `${item.cpuPercent.toFixed(1)}%` : '—'}</td>
              <td data-resident-bytes={item.residentBytes ?? undefined} title={item.residentBytes === null ? '未知' : `${item.residentBytes.toLocaleString('zh-CN')} 字节`}>{formatMetricBytes(item.residentBytes)}</td>
              <td data-memory-percent={item.memoryPercent ?? undefined}>{item.memoryPercent !== null && Number.isFinite(item.memoryPercent) && item.memoryPercent >= 0 ? `${item.memoryPercent.toFixed(1)}%` : '—'}</td>
            </tr>)}</tbody>
          </table>
          {!rows.length && <p className="process-memory-empty" role="status">{query.trim() ? '没有匹配的进程' : '本次采样未返回可见进程'}</p>}
        </div>
        <div className="process-memory-summary"><span>{query.trim() ? `显示 ${rows.length} / ${filtered.length} 项匹配` : `显示 ${rows.length} / ${snapshot.items.length} 项`}{snapshot.truncated ? ` · 检测到 ${snapshot.totalCount} 项，仅保留内存占用最高的 ${snapshot.items.length} 项；排序与筛选仅针对已采集项` : ''}</span></div>
        {snapshot.warnings.length > 0 && <ul className="process-memory-warnings">{snapshot.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      </>}
    <p className="process-memory-note">CPU 为最近采样间隔的占用率，单个逻辑 CPU 为 100%，多线程可超过 100%；首次采样或数据不可用时显示 —。点击 CPU 或驻留内存列头可切换排序。</p>
    <p className="process-memory-note">RSS 为当前驻留物理内存的估算值；共享页可能被多个进程重复计算，不能直接相加作为系统已用内存。</p>
    {menu && isCurrent(menu) && <RemoteFileMenu ariaLabel="进程操作" x={menu.x} y={menu.y} anchor={menu.anchor} onDismiss={() => setMenu(null)} items={[{
      id: 'terminate', label: '结束进程', icon: <Square size={14} />, danger: true,
      disabled: !!terminationUnavailable(menu.process), title: terminationUnavailable(menu.process),
      onSelect: () => { if (!isCurrent(menu) || pending.current) return; setTarget(menu); setError(''); },
    }]} />}
    {target && isCurrent(target) && <Dialog title="结束进程" onClose={dismissTarget} closeDisabled={working}>
      <div className="process-terminate-dialog" aria-busy={working}>
        <div className="dialog-body">
          <div className="process-terminate-intro"><span className="feature-icon"><Square size={22} aria-hidden="true" /></span><div><strong>结束这个进程？</strong><p>将请求进程正常退出。结束进程可能中断服务或丢失尚未保存的数据。</p></div></div>
          <dl className="process-terminate-details"><div><dt>服务器</dt><dd data-terminate-field="server">{target.serverLabel}</dd></div><div><dt>进程名</dt><dd data-terminate-field="name">{target.process.name}</dd></div><div><dt>PID</dt><dd data-terminate-field="pid">{target.process.pid}</dd></div><div><dt>用户 UID</dt><dd data-terminate-field="uid">{target.process.uid ?? '—'}</dd></div></dl>
          <p className="process-terminate-note">操作只发送到此服务器。进程可能拒绝或延迟退出，请以刷新后的状态为准。</p>
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>
        <footer className="dialog-footer"><button ref={cancelButton} type="button" className="button" disabled={working} onClick={dismissTarget}>取消</button><button type="button" className="button danger" disabled={working} onClick={() => void terminate()}>{working ? <><LoaderCircle size={14} className="spin" />正在发送…</> : '结束进程'}</button></footer>
      </div>
    </Dialog>}
  </section>;
}
