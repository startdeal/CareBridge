import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { cx } from '../ui.tsx';

export interface Bar { key: string; label: string; value: number; color?: string; to?: string }

/** Horizontal bars with the value on every row, so it doubles as its own table. */
export function Bars({ data, total }: { data: Bar[]; total?: number }) {
  const max = Math.max(1, ...data.map((d) => d.value));
  const sum = total ?? data.reduce((n, d) => n + d.value, 0);
  return (
    <ul className="space-y-0.5">
      {data.map((d) => {
        const pct = sum ? Math.round((d.value / sum) * 100) : 0;
        const row = (
          <span className="grid grid-cols-[minmax(84px,150px)_1fr_64px] items-center gap-3 py-[5px]">
            <span className="truncate text-sm text-muted group-hover:text-ink">{d.label}</span>
            <span className="h-2"><span className="block h-full rounded-r-sm transition-[width] duration-500" style={{ width: `${(d.value / max) * 100}%`, minWidth: d.value ? 3 : 0, background: d.color ?? 'var(--series-1)' }} /></span>
            <span className="num text-right text-sm"><span className="font-medium">{d.value}</span><span className="ml-1.5 inline-block w-8 text-faint">{pct}%</span></span>
          </span>
        );
        return <li key={d.key} title={`${d.label}: ${d.value} (${pct}%)`} className="group">{d.to ? <Link to={d.to}>{row}</Link> : row}</li>;
      })}
    </ul>
  );
}

interface Point { day: string; a: number; b: number }
/** Created and resolved per day, filling in quiet days and grouping long ranges into weeks. */
export function Trend({ created, resolved, from, to }: { created: { day: string; count: number }[]; resolved: { day: string; count: number }[]; from: string; to: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const { points, weekly } = useMemo(() => {
    const A = new Map(created.map((x) => [x.day, x.count])), B = new Map(resolved.map((x) => [x.day, x.count]));
    const days: Point[] = [];
    const end = new Date(`${to}T00:00:00Z`);
    for (let d = new Date(`${from}T00:00:00Z`); d <= end && days.length < 1500; d = new Date(d.getTime() + 86_400_000)) { const k = d.toISOString().slice(0, 10); days.push({ day: k, a: A.get(k) ?? 0, b: B.get(k) ?? 0 }); }
    if (days.length <= 62) return { points: days, weekly: false };
    const weeks: Point[] = [];
    days.forEach((d, i) => { if (i % 7 === 0) weeks.push({ ...d }); else { const w = weeks.at(-1)!; w.a += d.a; w.b += d.b; } });
    return { points: weeks, weekly: true };
  }, [created, resolved, from, to]);
  // Drawn at its real width so the text keeps the page's type size on every screen.
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    if (!box.current) return;
    const watch = new ResizeObserver(([e]) => { if (e) setW(Math.max(240, Math.round(e.contentRect.width))); });
    watch.observe(box.current);
    return () => watch.disconnect();
  }, []);
  const H = 240, L = 34, R = 10, T = 12, B = 28;
  const top = Math.max(4, ...points.map((p) => Math.max(p.a, p.b)));
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500, 1000, 5000].find((s) => top / s <= 4) ?? Math.ceil(top / 4);
  const max = Math.ceil(top / step) * step;
  const x = (i: number) => L + (points.length < 2 ? (W - L - R) / 2 : (i / (points.length - 1)) * (W - L - R));
  const y = (v: number) => T + (1 - v / max) * (H - T - B);
  const path = (k: 'a' | 'b') => points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p[k]).toFixed(1)}`).join('');
  const label = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const every = Math.max(1, Math.ceil(points.length / Math.max(3, Math.floor(W / 100))));
  const h = hover === null ? null : points[hover];
  return (
    <figure>
      <figcaption className="mb-1 flex flex-wrap gap-4 text-sm text-muted">{[['Created', 'var(--series-1)', ''], ['Resolved', 'var(--series-2)', '5 3']].map(([n, c, dash]) => <span key={n} className="inline-flex items-center gap-2"><svg width="21" height="2" aria-hidden><path d="M0 1h21" stroke={c} strokeWidth="2" strokeDasharray={dash} /></svg>{n}</span>)}{weekly && <span>Grouped by week</span>}</figcaption>
      <div className="relative" ref={box}>
        <svg viewBox={`0 0 ${W} ${H}`} className="block w-full touch-pan-y" role="img" aria-label={`Tickets created and resolved ${weekly ? 'per week' : 'per day'}`}
          onPointerLeave={() => setHover(null)} onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * W; setHover(Math.max(0, Math.min(points.length - 1, Math.round(((px - L) / (W - L - R)) * (points.length - 1))))); }}>
          {Array.from({ length: max / step + 1 }, (_, i) => i * step).map((v) => <g key={v}><line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--line)" /><text x={L - 8} y={y(v) + 4} textAnchor="end" fontSize="12" fill="var(--faint)" className="num">{v}</text></g>)}
          {points.map((p, i) => i % every === 0 && <text key={p.day} x={x(i)} y={H - 8} textAnchor={i === 0 ? 'start' : 'middle'} fontSize="12" fill="var(--faint)">{label(p.day)}</text>)}
          {h && <line x1={x(hover!)} x2={x(hover!)} y1={T} y2={H - B} stroke="var(--line-strong)" />}
          <path d={path('a')} fill="none" stroke="var(--series-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          <path d={path('b')} fill="none" stroke="var(--series-2)" strokeWidth="2" strokeDasharray="6 4" strokeLinejoin="round" />
          {h && (['a', 'b'] as const).map((k) => <circle key={k} cx={x(hover!)} cy={y(h[k])} r="4.5" fill={k === 'a' ? 'var(--series-1)' : 'var(--series-2)'} stroke="var(--bg)" strokeWidth="2" />)}
        </svg>
        {h && <div className={cx('menu pointer-events-none absolute top-2 px-3 py-2 text-sm', hover! > points.length / 2 ? 'left-10' : 'right-3')}><p className="font-medium">{weekly && 'Week of '}{label(h.day)}</p><p className="num">{h.a} created</p><p className="num">{h.b} resolved</p></div>}
      </div>
    </figure>
  );
}
