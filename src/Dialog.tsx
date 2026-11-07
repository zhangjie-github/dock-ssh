import { useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
export function Dialog({ title, children, onClose, wide = false, closeDisabled = false }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
    wide?: boolean;
    closeDisabled?: boolean;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const [notice, setNotice] = useState('');
    useEffect(() => { const listener = (event: Event) => setNotice(String((event as CustomEvent).detail)); window.addEventListener('dockssh-notice', listener); return () => window.removeEventListener('dockssh-notice', listener); }, []);
    useEffect(() => { const dialog = ref.current; dialog?.showModal(); return () => dialog?.close(); }, []);
    return <dialog aria-label={title} ref={ref} className={`dialog ${wide ? 'dialog-wide' : ''}`} onCancel={e => { e.preventDefault(); if (!closeDisabled) onClose(); }} onClick={e => { if (!closeDisabled && e.target === ref.current) {
        const r = ref.current.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
            onClose();
    } }}><header className="dialog-header"><h2>{title}</h2><button type="button" className="icon-button" disabled={closeDisabled} onClick={onClose} aria-label="关闭对话框"><X size={18}/></button></header>{notice && <div className="dialog-notice" role="status"><span>{notice}</span><button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice('')}><X size={14}/></button></div>}{children}</dialog>;
}
