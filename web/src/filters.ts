import { useCallback } from 'react';
import { useSearchParams } from 'react-router';
import { clockIn, dayIn } from '@sscc/shared';

/** Filters live in the address bar, so they survive a refresh and can be shared. */
export function useFilters() {
  const [sp, setSp] = useSearchParams();
  const get = (k: string) => sp.get(k) ?? '';
  const set = useCallback((patch: Record<string, string>, keepPage = false) => setSp((prev) => {
    const n = new URLSearchParams(prev);
    for (const [k, v] of Object.entries(patch)) if (v) n.set(k, v); else n.delete(k);
    if (!keepPage) n.delete('page');
    return n;
  }, { replace: true }), [setSp]);
  return { get, set };
}

/** The day if it is a real one ("2026-01-31") in a year that makes sense, else '': addresses can be typed or cut short. */
export const validDay = (d: string) => (/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d) ? d : '');
/** A calendar day in the viewer's time zone, as the exact moments the API expects. Empty for anything that is not a day. */
export const dayStart = (d: string) => (validDay(d) ? new Date(`${d}T00:00:00`).toISOString() : '');
export const dayEnd = (d: string) => (validDay(d) ? new Date(`${d}T23:59:59.999`).toISOString() : '');
export const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Attendance is kept, and shown, on the company's clock wherever the viewer is: "9:05 AM". */
export const clockTime = (d: string, tz: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone: tz }).format(new Date(d));
/** Names the company's time zone to someone whose device shows another time; nothing for everyone else. */
export const otherClock = (tz: string) => { const d = new Date(); return isoDay(d) === dayIn(d, tz) && clockIn(d, timeZone()) === clockIn(d, tz) ? '' : ` (${tz} time)`; };
/** "2026-12" for this month, or `ahead` months from it, in the viewer's time zone. */
export const monthKey = (ahead = 0) => { const d = new Date(); return isoDay(new Date(d.getFullYear(), d.getMonth() + ahead, 1)).slice(0, 7); };
const monthStart = (key: string, ahead = 0) => { const [y, m] = key.split('-').map(Number) as [number, number]; return new Date(y, m - 1 + ahead, 1); };
export const monthLabel = (key: string) => monthStart(key).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
/** When a month starts and the next one does, for the API. Empty for anything that is not a month. */
export const monthBounds = (key: string) => (/^20\d{2}-(0[1-9]|1[0-2])$/.test(key) ? { from: monthStart(key).toISOString(), to: monthStart(key, 1).toISOString() } : { from: '', to: '' });
export const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return isoDay(d); };
