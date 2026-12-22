import { useEffect, useRef, useState } from 'react';
import { useGet, withQuery, type CustomerRow, type Page } from '../api.ts';
import { cx } from '../ui.tsx';

/** Type-ahead search over the customers this person can open. */
export function CustomerPicker({ value, onChange, ...p }: { id: string; 'aria-invalid': boolean; value: string; onChange: (id: string) => void }) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { const t = setTimeout(() => setQ(text), 250); return () => clearTimeout(t); }, [text]);
  const list = useGet<Page<CustomerRow>>(open ? withQuery('/customers', { q: value ? '' : q, pageSize: 8, sort: 'name', dir: 'asc' }) : null, { keep: true });
  const items = list.data?.items ?? [];
  const pick = (c: CustomerRow) => { onChange(c.id); setText(c.company ? `${c.name} (${c.company})` : c.name); setOpen(false); };
  return (
    <div className="relative" ref={box} onBlur={(e) => { if (!box.current?.contains(e.relatedTarget)) setOpen(false); }}>
      <input {...p} role="combobox" aria-expanded={open} aria-controls={`${p.id}-l`} autoComplete="off" className="input" placeholder="Search by name, company or email" value={text}
        onFocus={() => setOpen(true)} onChange={(e) => { setText(e.target.value); if (value) onChange(''); setOpen(true); setAt(0); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setAt(Math.min(at + 1, items.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setAt(Math.max(at - 1, 0)); }
          if (e.key === 'Enter' && open && items[at]) { e.preventDefault(); pick(items[at]); }
          if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
        }} />
      {open && (
        <ul id={`${p.id}-l`} role="listbox" className="menu absolute z-10 mt-1 max-h-64 w-full overflow-y-auto py-1">
          {items.map((c, i) => <li key={c.id} role="option" aria-selected={i === at}><button type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(c)} className={cx('block w-full px-3 py-1.5 text-left hover:bg-hover', i === at && 'bg-hover')}><span className="font-medium">{c.name}</span> <span className="text-muted">{[c.company, c.email].filter(Boolean).join(' · ')}</span></button></li>)}
          {!items.length && <li className="px-3 py-2 text-muted">{list.isLoading ? 'Searching…' : 'No customers found'}</li>}
        </ul>
      )}
    </div>
  );
}
