import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react';
import type { Settings } from '../shared/types';
import { bindTerminal } from './terminalBus';
import { errorMessage, invoke } from './api';
import '@xterm/xterm/css/xterm.css';
export function TerminalView({ sessionId, settings, visible, connected, onError, onInput }: {
    sessionId: string;
    settings: Settings;
    visible: boolean;
    connected: boolean;
    onError: (message: string) => void;
    onInput: (data: string) => void;
}) {
    const container = useRef<HTMLDivElement>(null), termRef = useRef<Terminal | null>(null), fitRef = useRef<FitAddon | null>(null), searchRef = useRef<SearchAddon | null>(null);
    const live = useRef({ connected, visible, settings, onError, onInput });
    live.current = { connected, visible, settings, onError, onInput };
    const [searching, setSearching] = useState(false), [query, setQuery] = useState('');
    const searchInput = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (!container.current)
            return;
        const term = new Terminal({ cursorBlink: true, fontFamily: settings.fontFamily, fontSize: settings.fontSize, scrollback: settings.scrollback, lineHeight: 1.18, allowProposedApi: false, convertEol: false, theme: { background: '#0c111b', foreground: '#dce5f3', cursor: '#82b4ff', selectionBackground: '#385b8580', black: '#172235', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#dce5f3', brightBlack: '#61718c' } });
        const fit = new FitAddon(), search = new SearchAddon();
        term.loadAddon(fit);
        term.loadAddon(search);
        term.open(container.current);
        termRef.current = term;
        fitRef.current = fit;
        searchRef.current = search;
        const clipboardBlock = term.parser.registerOscHandler(52, () => true);
        const resize = () => { if (!live.current.visible || !container.current || container.current.clientWidth < 20 || container.current.clientHeight < 20)
            return; try {
            fit.fit();
        }
        catch { /* element is being removed */ } };
        const observer = new ResizeObserver(resize);
        observer.observe(container.current);
        const data = term.onData(value => { if (live.current.connected)
            live.current.onInput(value); });
        const sizes = term.onResize(({ cols, rows }) => { if (live.current.connected)
            void invoke('session.resize', { sessionId, cols, rows }).catch(() => { }); });
        const unbind = bindTerminal(sessionId, bytes => { term.write(bytes, () => { void invoke('session.ack', { sessionId, bytes: bytes.byteLength }).catch(() => { }); }); });
        const paste = (e: ClipboardEvent) => { e.preventDefault(); e.stopImmediatePropagation(); if (!live.current.connected)
            return; const value = e.clipboardData?.getData('text/plain') ?? ''; if (live.current.settings.confirmMultilinePaste && /[\r\n]/.test(value) && !window.confirm(`向当前终端粘贴多行文本？请核对内容，粘贴可能执行命令。\n\n${value.slice(0, 1500)}${value.length > 1500 ? '\n…' : ''}`))
            return; term.paste(value); };
        container.current.addEventListener('paste', paste, true);
        term.attachCustomKeyEventHandler(e => { if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
            setSearching(true);
            return false;
        } if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && e.code === 'KeyC') {
            const value = term.getSelection();
            if (value)
                void navigator.clipboard.writeText(value).catch(err => live.current.onError(errorMessage(err)));
            return false;
        } return true; });
        const el = container.current;
        resize();
        return () => { el.removeEventListener('paste', paste, true); observer.disconnect(); unbind(); data.dispose(); sizes.dispose(); clipboardBlock.dispose(); term.dispose(); termRef.current = null; };
    }, [sessionId]);
    useEffect(() => { const term = termRef.current; if (!term)
        return; term.options.fontSize = settings.fontSize; term.options.fontFamily = settings.fontFamily; term.options.scrollback = settings.scrollback; if (visible)
        requestAnimationFrame(() => { fitRef.current?.fit(); if (connected) {
            void invoke('session.resize', { sessionId, cols: term.cols, rows: term.rows }).catch(() => { });
            term.focus();
        } }); }, [visible, connected, settings.fontSize, settings.fontFamily, settings.scrollback, sessionId]);
    useEffect(() => { if (searching)
        searchInput.current?.focus(); }, [searching]);
    return <div className="terminal-view" aria-label="SSH 终端">
    {searching && <div className="terminal-search"><Search size={14}/><input ref={searchInput} aria-label="搜索终端内容" placeholder="搜索终端…" value={query} onChange={e => { setQuery(e.target.value); searchRef.current?.findNext(e.target.value); }} onKeyDown={e => { if (e.key === 'Enter') {
        e.shiftKey ? searchRef.current?.findPrevious(query) : searchRef.current?.findNext(query);
    } if (e.key === 'Escape') {
        setSearching(false);
        termRef.current?.focus();
    } }}/><button className="icon-button" title="上一个" onClick={() => searchRef.current?.findPrevious(query)}><ArrowUp size={14}/></button><button className="icon-button" title="下一个" onClick={() => searchRef.current?.findNext(query)}><ArrowDown size={14}/></button><button className="icon-button" title="关闭搜索" onClick={() => { setSearching(false); termRef.current?.focus(); }}><X size={14}/></button></div>}
    <div className="terminal-mount" ref={container}/>
    <button className="terminal-search-trigger icon-button" title="搜索终端（Ctrl+Shift+F）" onClick={() => setSearching(s => !s)}><Search size={14}/></button>
  </div>;
}
