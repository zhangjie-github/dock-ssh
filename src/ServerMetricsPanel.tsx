import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowDown, ArrowUp, ChevronDown, ChevronUp, Cpu, HardDrive, Info, MemoryStick, Network, Pause, Play, RefreshCw } from 'lucide-react';
import type { ServerMetrics } from '../shared/types';
import { errorMessage, invoke } from './api';
import { formatMetricBytes, formatMetricPercent, formatMetricRate, formatUptime } from './metricsFormat';
import { ProcessMemoryPanel } from './ProcessMemoryPanel';
import './ServerMetricsPanel.css';

const SAMPLE_INTERVAL = 5000;

function UsageTrack({ value, label }: { value: number | null | undefined; label: string }) {
  const valid = value != null && Number.isFinite(value);
  return <div className={`metric-track ${valid ? '' : 'metric-track-empty'}`} role={valid ? 'meter' : undefined} aria-label={valid ? label : undefined} aria-hidden={valid ? undefined : true} aria-valuemin={valid ? 0 : undefined} aria-valuemax={valid ? 100 : undefined} aria-valuenow={valid ? Math.max(0, Math.min(100, value)) : undefined}>
    {valid && <span style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />}
  </div>;
}

export function ServerMetricsPanel({ sessionId, connected, serverLabel }: {
  sessionId: string;
  connected: boolean;
  serverLabel: string;
}) {
  const [metrics, setMetrics] = useState<ServerMetrics | null>(null);
  const [error, setError] = useState('');
  const [fetching, setFetching] = useState(false);
  const [paused, setPaused] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [details, setDetails] = useState(false);
  const [processesOpen, setProcessesOpen] = useState(false);
  const [hidden, setHidden] = useState(document.hidden);
  const [refresh, setRefresh] = useState(0);
  const [diskChoice, setDiskChoice] = useState('');
  const [interfaceChoice, setInterfaceChoice] = useState('');
  const inFlight = useRef<Promise<ServerMetrics> | null>(null);

  useEffect(() => {
    const change = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', change);
    return () => document.removeEventListener('visibilitychange', change);
  }, []);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!connected) { setMetrics(null); setError(''); setFetching(false); return; }
    if (paused || collapsed || hidden) { setFetching(false); return; }
    setMetrics(null);
    setError('');
    async function sample() {
      // Pause/resume may happen before an older request settles. Await it without
      // applying its result, so even quick toggles never open overlapping polls.
      if (inFlight.current) await inFlight.current.catch(() => undefined);
      if (!current) return;
      setFetching(true);
      let nextSample = false;
      const request = invoke('metrics.sample', { sessionId });
      inFlight.current = request;
      try {
        const result = await request;
        if (!current || result.sessionId !== sessionId) return;
        setMetrics(result);
        setError('');
        nextSample = result.status === 'ok';
      } catch (reason) {
        if (current) { setMetrics(null); setError(errorMessage(reason)); }
      } finally {
        if (inFlight.current === request) inFlight.current = null;
        if (current) {
          setFetching(false);
          if (nextSample) timer = setTimeout(() => void sample(), SAMPLE_INTERVAL);
        }
      }
    }
    void sample();
    return () => { current = false; if (timer) clearTimeout(timer); };
  }, [sessionId, connected, paused, collapsed, hidden, refresh]);

  const data = connected && metrics?.sessionId === sessionId ? metrics : null;
  const disk = data?.disks.find(item => item.mount === diskChoice)
    ?? data?.disks.find(item => item.mount === '/') ?? data?.disks[0];
  const network = data?.interfaces.find(item => item.name === interfaceChoice)
    ?? data?.interfaces.find(item => item.name === data.defaultInterface) ?? data?.interfaces[0];
  const unsupported = data?.status === 'unsupported';
  const state = !connected ? 'disconnected' : collapsed ? 'collapsed' : paused ? 'paused'
    : hidden ? 'hidden' : error ? 'error' : unsupported ? 'unsupported' : data ? 'ready' : 'loading';
  const stateLabel = { disconnected: '未连接', collapsed: '已收起 · 暂停采集', paused: '已暂停', hidden: '后台暂停', error: '采集失败', unsupported: '暂不支持', ready: '每 5 秒更新', loading: '正在读取' }[state];
  const sampledTime = data ? new Date(data.sampledAt).toLocaleTimeString('zh-CN', { hour12: false }) : '';
  const showValues = !collapsed && !unsupported && !error;
  const retry = () => { setPaused(false); setRefresh(value => value + 1); };
  const toggleProcesses = () => { setProcessesOpen(value => !value); setDetails(false); };

  return <section className={`server-metrics metrics-state-${state} ${processesOpen ? 'metrics-processes-open' : ''}`} aria-label="服务器状态" data-session-id={sessionId} data-monitor-state={state}>
    <header className="metrics-header">
      <div className="metrics-heading"><Activity size={13} aria-hidden="true" /><strong>服务器状态</strong><span className="metrics-host" title={serverLabel}>{serverLabel}</span></div>
      <div className="metrics-controls">
        <span className="metrics-status" title={sampledTime ? `上次采样 ${sampledTime}` : undefined}>{stateLabel}</span>
        <button className="icon-button" aria-label={paused ? '恢复服务器监控' : '暂停服务器监控'} title={paused ? '恢复自动采集' : '暂停自动采集'} disabled={!connected || collapsed} onClick={() => setPaused(value => !value)}>{paused ? <Play size={12} /> : <Pause size={12} />}</button>
        <button className="icon-button" aria-label="刷新服务器状态" title="立即刷新" disabled={!connected || paused || collapsed || hidden || fetching} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={12} className={fetching ? 'spin' : ''} /></button>
        <button className="icon-button" aria-label={collapsed ? '展开服务器监控' : '收起服务器监控'} aria-expanded={!collapsed} title={collapsed ? '展开服务器监控' : '收起并暂停采集'} onClick={() => setCollapsed(value => !value)}>{collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}</button>
      </div>
    </header>
    {!collapsed && (error || unsupported) && <div className="metrics-message" role="status">
      <Info size={15} aria-hidden="true" /><span>{error || `当前系统${data?.platform ? `（${data.platform}）` : ''}暂不支持资源监控；目前支持 Linux。终端和文件操作可继续使用。`}</span>
      <button className="button small" onClick={retry} disabled={hidden}>重试采集</button>
    </div>}
    {showValues && <>
      <div className="metrics-grid">
        <div className="metric-item" data-metric="cpu">
          <div className="metric-label"><Cpu size={13} aria-hidden="true" /><span>CPU</span><small>{data?.cpuCores != null ? `${data.cpuCores} 逻辑 CPU` : ''}</small></div>
          <strong className="metric-number">{data?.cpuPercent != null ? formatMetricPercent(data.cpuPercent) : data?.cpuCores != null ? '采样中' : '—'}</strong>
          <UsageTrack value={data?.cpuPercent} label="CPU使用率" />
          <span className="metric-description">{data?.cpuPercent == null && data?.cpuCores != null ? '等待下一次采样' : '总处理器使用率'}</span>
        </div>
        <div className="metric-item" data-metric="memory">
          <div className="metric-label"><MemoryStick size={13} aria-hidden="true" /><span>内存</span><button className="metric-process-link" aria-label="查看进程内存" aria-expanded={processesOpen} onClick={() => { setProcessesOpen(true); setDetails(false); }}>查看进程</button></div>
          <strong className="metric-number">{formatMetricPercent(data?.memory?.usedPercent)}</strong>
          <UsageTrack value={data?.memory?.usedPercent} label="内存使用率" />
          <span className="metric-description">{data?.memory ? `${formatMetricBytes(data.memory.usedBytes)} / ${formatMetricBytes(data.memory.totalBytes)}` : '等待内存数据'}</span>
        </div>
        <div className="metric-item" data-metric="disk">
          <div className="metric-label"><HardDrive size={13} aria-hidden="true" /><span>磁盘</span>{disk && <select aria-label="监控磁盘挂载点" value={disk.mount} title={`文件系统 ${disk.filesystem}`} onChange={event => setDiskChoice(event.target.value)}>{data!.disks.map(item => <option key={`${item.filesystem}:${item.mount}`} value={item.mount}>{item.mount}</option>)}</select>}</div>
          <strong className="metric-number">{formatMetricPercent(disk?.usedPercent)}</strong>
          <UsageTrack value={disk?.usedPercent} label="磁盘使用率" />
          <span className="metric-description">{disk ? `${formatMetricBytes(disk.usedBytes)} / ${formatMetricBytes(disk.totalBytes)}` : '等待磁盘容量数据'}</span>
        </div>
        <div className="metric-item metric-network" data-metric="network" role="group" aria-label="网络流量">
          <div className="metric-label"><Network size={13} aria-hidden="true" /><span>网络</span>{network && <select aria-label="监控网卡" value={network.name} onChange={event => setInterfaceChoice(event.target.value)}>{data!.interfaces.map(item => <option key={item.name} value={item.name}>{item.name}</option>)}</select>}</div>
          <div className="metric-network-rate metric-network-receive"><ArrowDown size={12} aria-hidden="true" /><span>接收</span><strong>{network ? formatMetricRate(network.receiveBytesPerSecond) : '—'}</strong></div>
          <div className="metric-network-rate metric-network-transmit"><ArrowUp size={12} aria-hidden="true" /><span>发送</span><strong>{network ? formatMetricRate(network.transmitBytesPerSecond) : '—'}</strong></div>
          <span className="metric-description" title="按所选网卡计数计算接收与发送速率；服务器的链路总带宽未知，不显示带宽占用百分比。">网卡实时流量</span>
        </div>
      </div>
      <div className="metrics-footnote"><span>{!connected ? '连接服务器后自动采集' : data ? `${paused || hidden ? '保留上次数据 · ' : ''}${sampledTime}` : '首次采样后显示资源数据'}</span>
        <div className="metrics-detail-actions"><button className={processesOpen ? 'selected' : undefined} aria-label={processesOpen ? '收起进程内存' : '展开进程内存'} aria-expanded={processesOpen} onClick={toggleProcesses}><MemoryStick size={11} />进程内存{processesOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}</button><button aria-expanded={details} onClick={() => { setDetails(value => !value); setProcessesOpen(false); }}>{data?.warnings.length ? <><Info size={11} />{data.warnings.length} 项提示 · </> : null}更多状态{details ? <ChevronUp size={12} /> : <ChevronDown size={12} />}</button></div>
      </div>
      {processesOpen && <ProcessMemoryPanel key={sessionId} snapshot={data?.processes} sessionId={sessionId} sampledAt={data?.sampledAt} connected={connected} suspended={paused ? 'paused' : hidden ? 'hidden' : null} serverLabel={serverLabel} onTerminated={() => { if (!paused && !hidden) setRefresh(value => value + 1); }} />}
      {details && <div className="metrics-details">
        <dl><div><dt>系统负载（1 / 5 / 15 分钟）</dt><dd>{data?.loadAverage ? data.loadAverage.map(value => value.toFixed(2)).join(' / ') : '—'}</dd></div><div><dt>运行时间</dt><dd>{formatUptime(data?.uptimeSeconds)}</dd></div><div><dt>交换空间</dt><dd>{data?.swap ? data.swap.totalBytes === 0 ? '未启用' : `${formatMetricBytes(data.swap.usedBytes)} / ${formatMetricBytes(data.swap.totalBytes)}` : '—'}</dd></div><div><dt>所选磁盘可用</dt><dd>{formatMetricBytes(disk?.availableBytes)}</dd></div></dl>
        <p>磁盘显示容量使用率；网络显示所选网卡收发速率，不代表总带宽百分比。</p>
        {data?.warnings.length ? <ul>{data.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}
      </div>}
    </>}
  </section>;
}
