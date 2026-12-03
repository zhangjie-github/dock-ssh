import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { ArrowDown, ArrowUp, ChevronsDown, ClipboardPaste, Copy, Eraser, Search, TextSelect, X } from 'lucide-react';
import type { Settings } from '../shared/types';
import { RemoteFileMenu, type RemoteFileMenuItem } from './RemoteFileMenu';
import { multilinePastePrompt, searchSeedFromSelection, shouldConfirmMultilinePaste, terminalMenuState } from './terminalMenu';
import { bindTerminal } from './terminalBus';
import { errorMessage, invoke } from './api';
import { isMacPlatform, primaryModifier, shortcutLabel } from './platform';
import '@xterm/xterm/css/xterm.css';

interface TerminalMenuTarget {
    id: number;
    sessionId: string;
    revision: number;
    x: number;
    y: number;
    anchor: HTMLElement;
    selection: string;
    canScrollBottom: boolean;
}

export function TerminalView({ sessionId, settings, visible, connected, onError, onInput }: {
    sessionId: string;
    settings: Settings;
    visible: boolean;
    connected: boolean;
    onError: (message: string) => void;
    onInput: (data: string) => void;
}) {
    const viewRef = useRef<HTMLDivElement>(null), container = useRef<HTMLDivElement>(null), termRef = useRef<Terminal | null>(null), fitRef = useRef<FitAddon | null>(null), searchRef = useRef<SearchAddon | null>(null);
    const [searching, setSearching] = useState(false), [query, setQuery] = useState(''), [menu, setMenu] = useState<TerminalMenuTarget | null>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const menuSeq = useRef(0);
    const scope = useRef({ sessionId, connected, visible, revision: 0, mounted: true });
    if (scope.current.sessionId !== sessionId || scope.current.connected !== connected || scope.current.visible !== visible) {
        scope.current = { sessionId, connected, visible, revision: scope.current.revision + 1, mounted: true };
    }
    const isSameView = (target: TerminalMenuTarget) => scope.current.mounted && scope.current.visible && scope.current.sessionId === target.sessionId;
    const canSendToSession = (target: TerminalMenuTarget) => isSameView(target) && scope.current.connected && scope.current.revision === target.revision;
    const openSearch = (seed?: string) => {
        if (seed) setQuery(seed);
        setSearching(true);
        requestAnimationFrame(() => {
            searchInput.current?.focus();
            searchInput.current?.select();
            if (seed) searchRef.current?.findNext(seed);
        });
    };
    const openMenu = (clientX?: number, clientY?: number) => {
        const term = termRef.current;
        const view = viewRef.current;
        const anchor = term?.textarea ?? container.current;
        if (!term || !view || !anchor || !live.current.visible) return;
        const viewBounds = view.getBoundingClientRect();
        let x = clientX ?? 0;
        let y = clientY ?? 0;
        if (x === 0 && y === 0) {
            const cursor = term.textarea?.getBoundingClientRect();
            if (cursor && cursor.width > 0 && cursor.height > 0 && cursor.right >= viewBounds.left && cursor.left <= viewBounds.right && cursor.bottom >= viewBounds.top && cursor.top <= viewBounds.bottom) {
                x = cursor.left + Math.min(12, cursor.width);
                y = cursor.bottom + 4;
            } else {
                x = viewBounds.left + 24;
                y = viewBounds.top + 24;
            }
        }
        const buffer = term.buffer.active;
        setMenu({
            id: ++menuSeq.current,
            sessionId: scope.current.sessionId,
            revision: scope.current.revision,
            x,
            y,
            anchor,
            selection: term.hasSelection() ? term.getSelection() : '',
            canScrollBottom: buffer.viewportY < buffer.baseY,
        });
    };
    const live = useRef({ connected, visible, settings, onError, onInput, openMenu, openSearch });
    live.current = { connected, visible, settings, onError, onInput, openMenu, openSearch };
    useEffect(() => {
        scope.current.mounted = true;
        return () => { scope.current.mounted = false; scope.current.revision++; };
    }, []);
    useEffect(() => { setMenu(null); }, [sessionId, connected, visible]);
    useEffect(() => {
        if (!container.current)
            return;
        const term = new Terminal({ cursorBlink: true, fontFamily: settings.fontFamily, fontSize: settings.fontSize, scrollback: settings.scrollback, lineHeight: 1.18, rightClickSelectsWord: false, allowProposedApi: false, convertEol: false, theme: { background: '#0c111b', foreground: '#dce5f3', cursor: '#82b4ff', selectionBackground: '#385b8580', selectionInactiveBackground: '#385b8559', black: '#172235', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#dce5f3', brightBlack: '#61718c' } });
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
            return; const value = e.clipboardData?.getData('text/plain') ?? ''; if (!value)
            return; if (shouldConfirmMultilinePaste(value, live.current.settings.confirmMultilinePaste) && !window.confirm(multilinePastePrompt(value)))
            return; term.paste(value); };
        container.current.addEventListener('paste', paste, true);
        term.attachCustomKeyEventHandler(e => { if (!e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
            e.preventDefault();
            if (e.type === 'keydown') live.current.openMenu();
            return false;
        } if (e.type === 'keydown') {
            const primary = primaryModifier(e), mac = isMacPlatform();
            if (primary && (mac || e.shiftKey) && e.code === 'KeyF') {
                e.preventDefault();
                live.current.openSearch();
                return false;
            }
            if (primary && (mac ? !e.shiftKey : e.shiftKey) && e.code === 'KeyC') {
                const value = term.getSelection();
                if (value) {
                    e.preventDefault();
                    void navigator.clipboard.writeText(value).catch(err => live.current.onError(errorMessage(err)));
                    return false;
                }
            }
            if (mac && primary && !e.shiftKey && e.code === 'KeyA') {
                e.preventDefault();
                term.selectAll();
                return false;
            }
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
    const copySelection = async (target: TerminalMenuTarget) => {
        if (!target.selection || !isSameView(target)) return;
        try {
            await navigator.clipboard.writeText(target.selection);
        } catch (err) {
            if (isSameView(target)) live.current.onError('复制失败：' + errorMessage(err));
        }
    };
    const pasteFromClipboard = async (target: TerminalMenuTarget) => {
        if (!canSendToSession(target)) return;
        try {
            const text = await invoke('clipboard.readText', undefined);
            if (!text || !canSendToSession(target)) return;
            if (shouldConfirmMultilinePaste(text, live.current.settings.confirmMultilinePaste) && !window.confirm(multilinePastePrompt(text))) return;
            if (!canSendToSession(target)) return;
            termRef.current?.paste(text);
            termRef.current?.focus();
        } catch (err) {
            if (isSameView(target)) live.current.onError('粘贴失败：' + errorMessage(err));
        }
    };
    const menuItems = (target: TerminalMenuTarget): RemoteFileMenuItem[] => {
        const state = terminalMenuState({
            selection: target.selection,
            connected,
            canScrollBottom: target.canScrollBottom,
        }, isMacPlatform());
        return [
            {
                id: 'copy', label: '复制', icon: <Copy size={15} />,
                disabled: state.copyDisabled, title: state.copyTitle,
                onSelect: () => { void copySelection(target); },
            },
            {
                id: 'paste', label: '粘贴', icon: <ClipboardPaste size={15} />,
                disabled: state.pasteDisabled, title: state.pasteTitle,
                onSelect: () => { void pasteFromClipboard(target); },
            },
            {
                id: 'select-all', label: '全选', icon: <TextSelect size={15} />,
                onSelect: () => {
                    if (!isSameView(target)) return;
                    termRef.current?.selectAll();
                    termRef.current?.focus();
                },
            },
            {
                id: 'search', label: '查找', icon: <Search size={15} />, separatorBefore: true,
                onSelect: () => {
                    if (!isSameView(target)) return;
                    openSearch(searchSeedFromSelection(target.selection));
                },
            },
            {
                id: 'scroll-bottom', label: '滚动到底部', icon: <ChevronsDown size={15} />,
                disabled: state.scrollBottomDisabled, title: state.scrollBottomTitle,
                onSelect: () => {
                    if (!isSameView(target)) return;
                    termRef.current?.scrollToBottom();
                    termRef.current?.focus();
                },
            },
            {
                id: 'clear', label: '清屏', icon: <Eraser size={15} />,
                onSelect: () => {
                    if (!isSameView(target)) return;
                    termRef.current?.clearSelection();
                    termRef.current?.clear();
                    termRef.current?.focus();
                },
            },
        ];
    };
    return <div ref={viewRef} className="terminal-view" aria-label="SSH 终端" onContextMenuCapture={event => {
        if ((event.target as Element | null)?.closest('.terminal-search, .terminal-search-trigger')) return;
        event.preventDefault();
        event.stopPropagation();
        openMenu(event.clientX, event.clientY);
    }}>
    {searching && <div className="terminal-search"><Search size={14}/><input ref={searchInput} aria-label="搜索终端内容" placeholder="搜索终端…" value={query} onChange={e => { setQuery(e.target.value); searchRef.current?.findNext(e.target.value); }} onKeyDown={e => { if (e.key === 'Enter') {
        e.shiftKey ? searchRef.current?.findPrevious(query) : searchRef.current?.findNext(query);
    } if (e.key === 'Escape') {
        setSearching(false);
        termRef.current?.focus();
    } }}/><button className="icon-button" title="上一个" onClick={() => searchRef.current?.findPrevious(query)}><ArrowUp size={14}/></button><button className="icon-button" title="下一个" onClick={() => searchRef.current?.findNext(query)}><ArrowDown size={14}/></button><button className="icon-button" title="关闭搜索" onClick={() => { setSearching(false); termRef.current?.focus(); }}><X size={14}/></button></div>}
    <div className="terminal-mount" ref={container}/>
    <button className="terminal-search-trigger icon-button" title={`搜索终端（${shortcutLabel('Ctrl+Shift+F')}）`} onClick={() => openSearch()}><Search size={14}/></button>
    {menu && isSameView(menu) && <RemoteFileMenu key={menu.id} ariaLabel="终端操作" dismissOnExternalScroll={false} x={menu.x} y={menu.y} anchor={menu.anchor} onDismiss={() => setMenu(null)} items={menuItems(menu)} />}
  </div>;
}
