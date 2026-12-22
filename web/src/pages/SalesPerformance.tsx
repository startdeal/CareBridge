// Sales performance for a month. An Admin manages the team's targets here (SalesTargets.tsx); others see their own
// month, or the whole team's if their role is meant to.
import { Link } from 'react-router';
import { Download, Target } from 'lucide-react';
import { LEAD_SOURCE_LABEL, type LeadSource } from '@sscc/shared';
import { useGet, withQuery, type Money } from '../api.ts';
import { Bars } from '../components/charts.tsx';
import { monthKey, monthLabel, timeZone, useFilters } from '../filters.ts';
import { useMe } from '../session.tsx';
import { cx, Empty, Load, PageHeader, money, sums } from '../ui.tsx';
import { ManageTargets } from './SalesTargets.tsx';

export interface Row {
  /** Can be given a target. */ salesExecutive: boolean;
  id: string | null; name: string; isActive: boolean; added: number; won: number; /** Won this month, without further sales to existing customers. */ customers: number; lost: number; open: number; atProposal: number; interactions: number;
  proposals: { sent: number; accepted: number; rejected: number }; pipeline: Money[]; wonValue: Money[]; revenue: Money[];
  target: SalesTarget | null;
}
export interface SalesTarget { currency: string; revenue: string; conversions: number | null }
export interface PerformanceData {
  month: string; /** When the month starts and the next one does. */ from: string; to: string; all: boolean; includesTest: boolean; people: Row[];
  totals: Omit<Row, 'id' | 'name' | 'isActive' | 'salesExecutive' | 'target'> & { target: Money[]; targetConversions: number | null };
  trend: { month: string; won: number; revenue: Money[]; target: Money[] }[];
  lostReasons: { reason: string; count: number }[]; sources: { source: LeadSource; added: number; won: number }[];
}

/** How much of the target was reached, comparing only amounts in the same currency. */
export const reached = (revenue: Money[], target: Money[]) => {
  const t = target[0];
  if (target.length !== 1 || !t || !Number(t.amount)) return null;
  return Math.round((Number(revenue.find((r) => r.currency === t.currency)?.amount ?? 0) / Number(t.amount)) * 100);
};
export const share = (n: number, of: number) => (of ? Math.round((n / of) * 100) : null);

export function Progress({ label, text, pct }: { label: string; text: string; pct: number }) {
  const shown = Math.min(100, Math.max(0, pct));
  return <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shown} aria-valuetext={text} className="mt-1.5 h-2 overflow-hidden rounded-sm bg-sunken"><div className={cx('h-full', pct >= 100 ? 'bg-good' : 'bg-primary')} style={{ width: `${shown}%` }} /></div>;
}

type Status = 'Achieved' | 'On track' | 'Behind' | 'Missed' | 'Not started';
const STATUS_TONE: Record<Status, string> = { Achieved: 'text-good', 'On track': 'text-good', Behind: 'text-urgent-text', Missed: 'text-urgent-text', 'Not started': 'text-muted' };
/**
 * Where a target stands: reached, or set against how much of the month has gone. Halfway through the month, half the
 * target is on track.
 */
const statusOf = (pct: number, from: string, to: string, now = Date.now()): Status => {
  const start = new Date(from).getTime(), end = new Date(to).getTime();
  if (pct >= 100) return 'Achieved';
  if (now < start) return 'Not started';
  if (now >= end) return 'Missed';
  return pct >= ((now - start) / (end - start)) * 100 ? 'On track' : 'Behind';
};
const StatusTag = ({ s }: { s: Status }) => <span className={cx('rounded-sm bg-sunken px-1.5 py-px text-xs font-medium whitespace-nowrap', STATUS_TONE[s])}>{s}</span>;
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
/** "1 Dec – 31 Dec · 9 days left" */
const rangeText = (from: string, to: string, now = Date.now()) => {
  const start = new Date(from), end = new Date(to), left = Math.ceil((end.getTime() - now) / 86_400_000);
  const when = now < start.getTime() ? 'starts soon' : left <= 0 ? 'month ended' : left === 1 ? 'last day' : `${left} days left`;
  return `${dayFmt.format(start)} – ${dayFmt.format(new Date(end.getTime() - 1))} · ${when}`;
};

function Meter({ label, value, target, pct, status, note, to }: { label: string; value: string; target: string; pct: number | null; status?: Status; note?: string; to: string }) {
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="flex items-baseline gap-2 text-sm text-muted">{label}{status && <StatusTag s={status} />}</span><span className="num text-sm"><Link className="font-medium hover:underline" to={to}>{value}</Link>{pct === null ? <span className="text-muted"> · no target</span> : <> of {target} · <span className={cx('font-medium', pct >= 100 && 'text-good')}>{pct}%</span></>}</span></div>
      {pct !== null && <Progress label={label} text={`${value} of ${target}`} pct={pct} />}
      {note && <p className="mt-1 text-sm text-faint">{note}</p>}
    </div>
  );
}

/**
 * A person's own targets for the month: the dates, how far they are from payments received and customers won, what
 * is still to go, and a quick status for each.
 */
export function MyTargets({ month, from, to, target: t, revenue, customers }: { month: string; from: string; to: string; target: SalesTarget | null; revenue: Money[]; customers: number }) {
  const me = useMe();
  const range = <p className="text-sm text-muted">{monthLabel(month)}: {rangeText(from, to)}</p>;
  if (!t) return <div className="space-y-1 border-y border-line py-3">{range}<p className="text-muted">No target is set for you for this month. An administrator sets it.{customers > 0 && ` You have converted ${customers} ${customers === 1 ? 'customer' : 'customers'} so far.`}</p></div>;
  const got = Number(revenue.find((r) => r.currency === t.currency)?.amount ?? 0), goal = Number(t.revenue), rest = revenue.filter((r) => r.currency !== t.currency);
  const rPct = share(got, goal), cPct = t.conversions ? share(customers, t.conversions) : null;
  const toGo = (n: number, unit: (n: number) => string) => (n > 0 ? `${unit(n)} to go` : n < 0 ? `${unit(-n)} over the target` : 'Target reached');
  const done = `${customers} completed`;
  return (
    <div className="space-y-4 border-y border-line py-4">
      {range}
      <div className="grid gap-x-14 gap-y-5 sm:grid-cols-2">
        <Meter label="Revenue received" value={money(got, t.currency)} target={money(t.revenue, t.currency)} pct={rPct} status={rPct === null ? undefined : statusOf(rPct, from, to)}
          note={[rPct !== null && toGo(goal - got, (n) => money(n, t.currency)), rest.length > 0 && `also ${sums(rest)}, not counted: another currency`].filter(Boolean).join('; ') || 'No revenue target, only customers'} to="/leads/performance" />
        <Meter label="Customers converted" value={String(customers)} target={String(t.conversions)} pct={cPct} status={cPct === null ? undefined : statusOf(cPct, from, to)}
          note={cPct === null ? `${done}; no conversion target` : `${done} · ${toGo(t.conversions! - customers, (n) => `${n} ${n === 1 ? 'customer' : 'customers'}`)}`} to={`/leads?stage=WON&kind=NEW_BUSINESS&owner=${me.id}&closed=${month}`} />
      </div>
    </div>
  );
}
export const rate = (won: number, lost: number) => (won + lost ? `${Math.round((won / (won + lost)) * 100)}%` : '–');

/** Next month can be planned; a year can be looked back on. */
export const monthsToPick = (month: string) => [...new Set([...Array.from({ length: 13 }, (_, i) => monthKey(1 - i)), month])].sort().reverse();
/** The month on screen, its figures, and the controls that go with them. */
export function usePerformance() {
  const f = useFilters();
  const now = monthKey();
  const month = f.get('month') || now;
  const setMonth = (m: string) => f.set({ month: m === now ? '' : m });
  const q = useGet<PerformanceData>(withQuery('/leads/performance', { month, tz: timeZone() }), { keep: true });
  const controls = <>
    <select aria-label="Month" className="input !w-44" value={month} onChange={(e) => setMonth(e.target.value)}>{monthsToPick(month).map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select>
    <a className="btn" href={withQuery('/api/leads/performance/export', { month, tz: timeZone() })} download><Download size={16} />Export CSV</a>
  </>;
  return { month, setMonth, q, controls };
}

export const SalesPerformance = () => (useMe().isAdmin ? <ManageTargets /> : <Performance />);

function Performance() {
  const me = useMe();
  const { q, controls } = usePerformance();
  const Figure = ({ label, value, sub, to }: { label: string; value: string | number; sub?: string; to?: string }) => <div className="min-w-0 py-4"><dt className="text-sm text-muted">{label}</dt><dd className="num text-xl font-semibold tracking-[-0.01em] break-words">{to ? <Link className="hover:underline" to={to}>{value}</Link> : value}</dd>{sub && <dd className="text-sm text-faint">{sub}</dd>}</div>;
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title="Sales performance" sub={q.data && (q.data.all ? 'The whole sales team' : 'Your own leads and targets')} actions={controls} />
      <Load q={q} rows={12}>{(d) => {
        const t = d.totals, pct = reached(t.revenue, t.target), missing = d.people.filter((p) => !p.target).length;
        const own = d.all ? '' : `&owner=${me.id}`;
        return (
          <div className={cx('space-y-10', q.isPlaceholderData && 'opacity-60')}>
            {!d.all && d.people[0] && <section aria-label="My targets"><h2 className="mb-2">My targets</h2><MyTargets month={d.month} from={d.from} to={d.to} target={d.people[0].target} revenue={d.people[0].revenue} customers={d.people[0].customers} /></section>}
            <section aria-label="Key figures">
              <dl className="grid grid-cols-2 gap-x-6 divide-line border-y border-line sm:grid-cols-4">
                <Figure label="Actual revenue" value={sums(t.revenue, money(0, me.settings.currency))} sub={pct === null ? 'Payments received' : `${pct}% of the target`} />
                <Figure label="Monthly target" value={sums(t.target, 'Not set')} sub={[t.targetConversions !== null && `and ${t.targetConversions} new customers`, missing > 0 && missing < d.people.length && `not set for ${missing} of ${d.people.length} people`].filter(Boolean).join(', ') || undefined} />
                <Figure label="Converted" value={t.won} sub={t.wonValue.length ? `Expected value ${sums(t.wonValue)}` : undefined} to={`/leads?stage=WON&closed=${d.month}${own}`} />
                <Figure label="Lost" value={t.lost} sub={`Win rate ${rate(t.won, t.lost)}`} to={`/leads?stage=LOST&closed=${d.month}${own}`} />
                <Figure label="Leads added" value={t.added} />
                <Figure label="Open leads now" value={t.open} sub={t.pipeline.length ? `Expected value ${sums(t.pipeline)}` : undefined} to={`/leads?stage=open${own}`} />
                <Figure label="Proposals sent" value={t.proposals.sent} sub={`${t.proposals.accepted} accepted, ${t.proposals.rejected} rejected`} />
                <Figure label="Interactions" value={t.interactions} sub="Calls, emails, meetings, messages and notes" />
              </dl>
              <p className="mt-2 text-sm text-muted">Revenue is payments received, less refunds, from customers converted from these leads. New customers leaves out further sales to existing ones.{d.includesTest && ' This is not the live system, so test payments are included.'}</p>
            </section>
            <section className="min-w-0">
              <h2 className="mb-2">{d.all ? 'By sales person' : 'Your month'}</h2>
              {d.people.length ? <div className="scroll-x"><table className="w-full">
                <thead><tr><th className="th">Sales person</th>{['Added', 'Open', 'Converted', 'Lost', 'Win rate', 'Proposals', 'New customers', 'Revenue', 'Revenue target', 'Reached'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead>
                <tbody>{d.people.map((p) => {
                  const target = p.target ? [{ currency: p.target.currency, amount: p.target.revenue }] : [], r = reached(p.revenue, target);
                  return (
                    <tr key={p.id ?? 'none'}>
                      <td className="td font-medium whitespace-nowrap">{d.all ? <Link className="hover:underline" to={`/leads?owner=${p.id ?? 'none'}`}>{p.name}</Link> : p.name}{!p.isActive && <span className="font-normal text-faint"> (inactive)</span>}</td>
                      <td className="td num text-right">{p.added}</td><td className="td num text-right">{p.open}</td>
                      <td className="td num text-right">{p.won}</td><td className="td num text-right">{p.lost}</td><td className="td num text-right">{rate(p.won, p.lost)}</td>
                      <td className="td num text-right" title={`${p.proposals.accepted} accepted, ${p.proposals.rejected} rejected`}>{p.proposals.sent}</td>
                      <td className={cx('td num text-right whitespace-nowrap', !!p.target?.conversions && p.customers >= p.target.conversions && 'font-medium text-good')}>{p.customers}{!!p.target?.conversions && <span className="text-faint"> of {p.target.conversions}</span>}</td>
                      <td className="td num text-right whitespace-nowrap">{sums(p.revenue)}</td><td className="td num text-right whitespace-nowrap">{sums(target, 'Not set')}</td><td className={cx('td num text-right', r !== null && r >= 100 && 'font-medium text-good')}>{r === null ? '–' : `${r}%`}</td>
                    </tr>
                  );
                })}</tbody>
              </table></div> : <Empty icon={Target} title="No sales people yet" />}
            </section>
            <Breakdown d={d} />
          </div>
        );
      }}</Load>
    </>
  );
}

/** The last six months, why leads were lost, and where they came from. */
export function Breakdown({ d }: { d: PerformanceData }) {
  return (
    <div className="grid gap-x-14 gap-y-10 lg:grid-cols-2">
      <section className="min-w-0"><h2 className="mb-2">{d.all ? 'Team, last six months' : 'Last six months'}</h2>
        <div className="scroll-x"><table className="w-full"><thead><tr><th className="th">Month</th>{['Converted', 'Revenue', 'Target'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead><tbody>{[...d.trend].reverse().map((m) => (
          <tr key={m.month}><td className="td whitespace-nowrap">{monthLabel(m.month)}</td><td className="td num text-right">{m.won}</td><td className="td num text-right whitespace-nowrap">{sums(m.revenue)}</td><td className="td num text-right whitespace-nowrap">{sums(m.target)}</td></tr>
        ))}</tbody></table></div>
      </section>
      <div className="min-w-0 space-y-10">
        <section><h2 className="mb-2">Why leads were lost</h2>{d.lostReasons.length ? <Bars data={d.lostReasons.map((r) => ({ key: r.reason, label: r.reason, value: r.count, color: 'var(--low)' }))} /> : <p className="py-2 text-muted">No leads were lost this month.</p>}</section>
        <section><h2 className="mb-2">Where leads came from</h2>{d.sources.length ? <table className="w-full"><thead><tr><th className="th">Source</th><th className="th !text-right">Added</th><th className="th !text-right">Converted</th></tr></thead><tbody>{d.sources.map((s) => <tr key={s.source}><td className="td">{LEAD_SOURCE_LABEL[s.source]}</td><td className="td num text-right">{s.added}</td><td className="td num text-right">{s.won}</td></tr>)}</tbody></table> : <p className="py-2 text-muted">No leads were added or converted this month.</p>}</section>
      </div>
    </div>
  );
}
