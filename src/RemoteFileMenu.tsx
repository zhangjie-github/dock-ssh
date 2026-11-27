import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './RemoteFileMenu.css';

export interface RemoteFileMenuItem {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  separatorBefore?: boolean;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

export function RemoteFileMenu({ x, y, anchor, items, onDismiss, ariaLabel = '远程文件操作', dismissOnExternalScroll = true }: {
  x: number;
  y: number;
  anchor: HTMLElement;
  items: RemoteFileMenuItem[];
  onDismiss: () => void;
  ariaLabel?: string;
  dismissOnExternalScroll?: boolean;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const bounds = menu.current!.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8)) });
    // aria-disabled items stay focusable so keyboard users can read why an action is unavailable.
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [x, y]);
  useEffect(() => {
    const outside = (event: PointerEvent | FocusEvent) => { if (!menu.current?.contains(event.target as Node)) onDismiss(); };
    const restoreFocus = () => { if (anchor.isConnected) anchor.focus({ preventScroll: true }); };
    const key = (event: KeyboardEvent) => {
      if (!menu.current?.contains(document.activeElement)) return;
      const buttons = [...menu.current.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); onDismiss();
        restoreFocus();
      } else if (event.key === 'Tab') {
        onDismiss();
        restoreFocus();
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[index]?.focus({ preventScroll: true });
        buttons[index]?.scrollIntoView({ block: 'nearest' });
      } else if (event.key === 'Enter') {
        event.preventDefault(); event.stopPropagation();
        (document.activeElement as HTMLButtonElement).click();
      }
    };
    const dismiss = () => onDismiss();
    const scroll = (event: Event) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) onDismiss(); };
    const wheel = (event: WheelEvent) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) onDismiss(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', key, true);
    if (dismissOnExternalScroll) window.addEventListener('scroll', scroll, true);
    else window.addEventListener('wheel', wheel, { capture: true, passive: true });
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', key, true);
      if (dismissOnExternalScroll) window.removeEventListener('scroll', scroll, true);
      else window.removeEventListener('wheel', wheel, { capture: true });
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [onDismiss, anchor, dismissOnExternalScroll]);
  return createPortal(<div ref={menu} role="menu" aria-label={ariaLabel} className="remote-file-menu" style={position} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
    {items.map(item => <Fragment key={item.id}>
      {item.separatorBefore && <div className="remote-file-menu-separator" role="separator" />}
      <button type="button" role="menuitem" tabIndex={-1} aria-disabled={item.disabled || undefined} title={item.title} className={item.danger ? 'remote-file-menu-danger' : undefined} onClick={() => {
        if (item.disabled) return;
        if (anchor.isConnected) anchor.focus({ preventScroll: true });
        onDismiss();
        item.onSelect();
      }}>{item.icon}<span>{item.label}</span></button>
    </Fragment>)}
  </div>, document.body);
}
