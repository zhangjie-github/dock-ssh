import { useMemo, useState } from 'react';
import { ArrowDown, Info, Search, X } from 'lucide-react';
import type { ProcessMemorySnapshot } from '../shared/types';
import { formatMetricBytes } from './metricsFormat';
import './ProcessMemoryPanel.css';

export function ProcessMemoryPanel({ snapshot, sessionId, sampledAt, connected, suspended }: {
  snapshot: ProcessMemorySnapshot | null | undefined;
  sessionId: string;
  sampledAt?: number;
  connected: boolean;
  suspended: 'paused' | 'hidden' | null;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState('10');
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return (snapshot?.items ?? []).filter(item => !needle || item.name.toLocaleLowerCase().includes(needle) || String(item.pid).includes(needle))
      .slice().sort((a, b) => (b.residentBytes ?? -1) - (a.residentBytes ?? -1) || a.pid - b.pid);
  }, [snapshot, query]);
  const rows = limit === 'all' ? filtered : filtered.slice(0, Number(limit));
  const sampledTime = sampledAt === undefined ? '' : new Date(sampledAt).toLocaleTimeString('zh-CN', { hour12: false });
  const status = suspended === 'paused' ? '已暂停 · 保留上次数据' : suspended === 'hidden' ? '后台暂停 · 保留上次数据' : '与服务器状态同步更新';

  return <section className="process-memory-panel" aria-label="进程内存" data-session-id={sessionId} data-sampled-at={sampledAt} data-process-state={!connected ? 'disconnected' : snapshot === undefined ? 'loading' : snapshot === null ? 'unavailable' : suspended ?? 'ready'}>
    <div className="process-memory-heading"><strong>进程内存</strong><span>{snapshot ? `${status}${sampledTime ? ` · ${sampledTime}` : ''}` : suspended ? '已暂停，恢复监控后读取' : '当前账户可见的进程'}</span></div>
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
            <colgroup><col className="process-name-column" /><col className="process-pid-column" /><col className="process-user-column" /><col className="process-rss-column" /><col className="process-percent-column" /></colgroup>
            <thead><tr><th scope="col">进程名</th><th scope="col">PID</th><th scope="col">用户 UID</th><th scope="col" aria-sort="descending" title="驻留内存（RSS），按占用从高到低排列"><span>驻留内存 <ArrowDown size={10} aria-hidden="true" /></span></th><th scope="col" title="RSS 占服务器总物理内存的比例">占总内存</th></tr></thead>
            <tbody>{rows.map(item => <tr key={item.pid} data-process-pid={item.pid}>
              <td className="process-name" title={item.name}>{item.name || '—'}</td><td>{item.pid}</td><td>{item.uid ?? '—'}</td>
              <td data-resident-bytes={item.residentBytes ?? undefined} title={item.residentBytes === null ? '未知' : `${item.residentBytes.toLocaleString('zh-CN')} 字节`}>{formatMetricBytes(item.residentBytes)}</td>
              <td data-memory-percent={item.memoryPercent ?? undefined}>{item.memoryPercent !== null && Number.isFinite(item.memoryPercent) && item.memoryPercent >= 0 ? `${item.memoryPercent.toFixed(1)}%` : '—'}</td>
            </tr>)}</tbody>
          </table>
          {!rows.length && <p className="process-memory-empty" role="status">{query.trim() ? '没有匹配的进程' : '本次采样未返回可见进程'}</p>}
        </div>
        <div className="process-memory-summary"><span>{query.trim() ? `显示 ${rows.length} / ${filtered.length} 项匹配` : `显示 ${rows.length} / ${snapshot.items.length} 项`}{snapshot.truncated ? ` · 已采集 ${snapshot.totalCount} 项，仅保留占用最高的 ${snapshot.items.length} 项` : ''}</span></div>
        {snapshot.warnings.length > 0 && <ul className="process-memory-warnings">{snapshot.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      </>}
    <p className="process-memory-note">RSS 为当前驻留物理内存的估算值；共享页可能被多个进程重复计算，不能直接相加作为系统已用内存。</p>
  </section>;
}
