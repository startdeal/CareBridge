import { useLayoutEffect, useRef, useState } from 'react';
import { cx } from '../ui.tsx';

/** Long text shows its first `lines` lines with See more; short text shows in full, with no button. */
export function Expandable({ text, lines = 8, className }: { text: string; lines?: number; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    const check = () => { if (!open) setLong(el.scrollHeight > el.clientHeight + 1); };
    check();
    const o = new ResizeObserver(check);
    o.observe(el);
    return () => o.disconnect();
  }, [open, text]);
  return (
    <div>
      <p ref={ref} className={cx('break-words whitespace-pre-wrap', className)}
        style={open ? undefined : { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines, overflow: 'hidden' }}>{text}</p>
      {(long || open) && <button type="button" className="link mt-1 text-sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'See less' : 'See more'}</button>}
    </div>
  );
}
