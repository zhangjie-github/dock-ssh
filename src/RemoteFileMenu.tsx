import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Ruler } from 'lucide-react';
import './RemoteSizeDialog.css';

export function RemoteFileMenu({ x, y, anchor, onInspect, onDismiss }: {
  x: number;
  y: number;
  anchor: HTMLElement;
  onInspect: () => void;
  onDismiss: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const item = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const bounds = menu.current!.getBoundingClientRect();
    setPosition({ left: Math.max(8, Math.min(x, window.innerWidth - bounds.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - bounds.height - 8)) });
    item.current?.focus({ preventScroll: true });
  }, [x, y]);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node)) onDismiss(); };
    const focusOutside = (event: FocusEvent) => { if (!menu.current?.contains(event.target as Node)) onDismiss(); };
    const key = (event: KeyboardEvent) => {
      if (!menu.current?.contains(document.activeElement)) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); onDismiss();
        if (anchor.isConnected) anchor.focus({ preventScroll: true });
      } else if (event.key === 'Tab') {
        onDismiss();
        if (anchor.isConnected) anchor.focus({ preventScroll: true });
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); item.current?.focus();
      }
    };
    const dismiss = () => onDismiss();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', focusOutside);
    document.addEventListener('keydown', key, true);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', focusOutside);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [onDismiss, anchor]);
  return createPortal(<div ref={menu} role="menu" aria-label="远程文件操作" className="remote-file-menu" style={position} onContextMenu={event => event.preventDefault()}>
    <button ref={item} type="button" role="menuitem" onClick={onInspect}><Ruler size={15} />查看大小</button>
  </div>, document.body);
}
