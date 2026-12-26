import { useState } from 'react';
import { Link } from 'react-router';
import { Download, Inbox } from 'lucide-react';
import { PRIORITY_LABEL, STATUS_LABEL } from '@sscc/shared';
import { download, useGet, withQuery, type Breakdown, type ManagerStat, type Ticket } from '../api.ts';
import { Bars, Trend } from '../components/charts.tsx';
import { dayEnd, dayStart, daysAgo, isoDay, useFilters, validDay } from '../filters.ts';
import { useCan } from '../session.tsx';
import { Ago, Button, cx, DateFilter, Empty, fmtDate, fmtHours, Load, P_COLOR, PageHeader, StatusBadge, toast, Views } from '../ui.tsx';
import { ManagerTable, onTime } from './Dashboard.tsx';

interface Day { day: string; count: number }
interface Data {
  customers: { total: number; active: number; new: number } | null; tickets: (Breakdown & { resolved: number; avgResolutionHours: number | null }) | null; managers: ManagerStat[] | null;
  byCustomer: { id: string; name: string; company: string; total: number; open: number; urgent: number; completed: number; lastRequest: string; avgHours: number | null; visible: boolean }[] | null;
  /** Ticket deadlines: resolved in the period on time or late, and open tickets overdue now. */
  deadlines: { met: number; missed: number; overdue: number; startedAt: string } | null;
  createdPerDay: Day[] | null; resolvedPerDay: Day[] | null; urgentCount: number | null; urgentPending: (Pick<Ticket, 'id' | 'number' | 'subject' | 'status' | 'createdAt' | 'assignee'> & { customer: { name: string } })[] | null;
}
const RANGES: [string, number][] = [['7 days', 6], ['30 days', 29], ['90 days', 89], ['12 months', 364]];

function Export({ kind, range, children = 'Export CSV' }: { kind: string; range: { from: string; to: string }; children?: string }) {
  const [busy, setBusy] = useState(false);
  const run = async () => { setBusy(true); try { await download(withQuery('/reports/export', { kind, ...range })); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); } };
  return <Button sm icon={Download} busy={busy} onClick={() => void run()}>{children}</Button>;
}

export function Reports() {
  const can = useCan();
  const f = useFilters();
  const from = validDay(f.get('from')) || daysAgo(29), to = validDay(f.get('to')) || isoDay(new Date());
  const range = { from: dayStart(from), to: dayEnd(to) };
  const q = useGet<Data>(withQuery('/reports', { ...range, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }), { keep: true });
  const Figure = ({ label, value, sub }: { label: string; value: string | number; sub?: string }) => <div className="py-4"><dt className="text-sm text-muted">{label}{sub && `, ${sub}`}</dt><dd className="num text-xl font-semibold tracking-[-0.01em]">{value}</dd></div>;
  return (
    <>
      <PageHeader title="Reports" />
      <div className="mb-2 flex flex-wrap items-end justify-between gap-x-8 gap-y-4 xl:border-b xl:border-line xl:[&>.tabs]:bg-none">
        <Views label="Period" value={RANGES.find(([, n]) => from === daysAgo(n) && to === isoDay(new Date()))?.[0]} onChange={(k) => f.set({ from: daysAgo(RANGES.find(([l]) => l === k)![1]), to: isoDay(new Date()) })} items={RANGES.map(([label]) => ({ key: label, label: `Last ${label}` }))} />
        <div className="flex flex-wrap gap-x-4 gap-y-2 pb-2">
          <label className="flex items-center gap-2 text-sm text-muted">From<DateFilter className="input !w-38" value={from} max={to} onChange={(d) => f.set({ from: d, to })} /></label>
          <label className="flex items-center gap-2 text-sm text-muted">To<DateFilter className="input !w-38" value={to} min={from} onChange={(d) => f.set({ from, to: d })} /></label>
        </div>
      </div>
      <div className="min-w-0"><Load q={q} rows={14}>{(d) => (
        <div className={cx('space-y-10', q.isPlaceholderData && 'opacity-60')}>
          {(d.tickets || d.customers) && <section aria-label="Key figures" className="divide-y divide-line border-b border-line">
          {d.tickets && <dl className="grid grid-cols-2 gap-x-6 sm:grid-cols-4">
            <Figure label="Tickets created" value={d.tickets.totals.total} /><Figure label="Tickets resolved" value={d.tickets.resolved} sub="finished in this period" /><Figure label="Average resolution time" value={fmtHours(d.tickets.avgResolutionHours)} /><Figure label="Urgent pending" value={d.urgentCount ?? d.urgentPending?.length ?? 0} sub="right now" />
          </dl>}
          {d.deadlines && <div>
            <dl className="grid grid-cols-2 gap-x-6 sm:grid-cols-4">
              <Figure label="Resolved on time" value={onTime(d.deadlines.met, d.deadlines.missed)} sub={`${d.deadlines.met} of ${d.deadlines.met + d.deadlines.missed}`} />
              <Figure label="Resolved late" value={d.deadlines.missed} sub="past the deadline" />
              <Figure label="Overdue" value={d.deadlines.overdue} sub="right now" />
            </dl>
            <p className="pb-4 text-sm text-muted">Deadlines count from {fmtDate(d.deadlines.startedAt)} for older tickets, and use the current targets in Settings. Tickets waiting on the customer still count.</p>
          </div>}
          {d.customers && <dl className="grid grid-cols-2 gap-x-6 sm:grid-cols-4"><Figure label="New customers" value={d.customers.new} sub="in this period" /><Figure label="Active customers" value={d.customers.active} /><Figure label="Total customers" value={d.customers.total} /></dl>}
          </section>}
          {d.createdPerDay && d.resolvedPerDay && <section><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h2>Tickets over time</h2><Export range={range} kind="tickets">Export tickets</Export></div><Trend created={d.createdPerDay} resolved={d.resolvedPerDay} from={from} to={to} /></section>}
          {d.tickets && <div className="grid gap-x-12 gap-y-9 md:grid-cols-2">
            <section><h2 className="mb-2">By status</h2><Bars data={d.tickets.byStatus.map((x) => ({ key: x.status, label: STATUS_LABEL[x.status], value: x.count }))} /></section>
            <section><h2 className="mb-2">By priority</h2><Bars data={[...d.tickets.byPriority].reverse().map((x) => ({ key: x.priority, label: PRIORITY_LABEL[x.priority], value: x.count, color: P_COLOR[x.priority] }))} /></section>
          </div>}
          {d.urgentPending && d.urgentPending.length > 0 && <section><h2 className="mb-3">Urgent tickets still open</h2><ul className="ledger">{d.urgentPending.map((t) => <li key={t.id} className="border-b border-line"><Link to={`/tickets/${t.number}`} className="row flex flex-wrap items-center justify-between gap-3 py-3"><span className="min-w-0"><span className="block font-medium break-words">{t.subject}</span><span className="text-sm text-muted"><span className="num">{t.number}</span> · {t.customer.name} · {t.assignee?.name ?? 'Unassigned'} · <Ago d={t.createdAt} /></span></span><StatusBadge s={t.status} /></Link></li>)}</ul></section>}
          {d.managers && <section><div className="mb-3 flex items-center justify-between"><h2>{can('tickets.view_all') ? 'Workload by manager' : 'Your workload'}</h2><Export range={range} kind="managers" /></div><ManagerTable rows={d.managers} /></section>}
          {d.byCustomer && <section>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><h2>Requests by customer</h2><span className="flex gap-2"><Export range={range} kind="customer-requests" />{can('customers.view') && <Export range={range} kind="customers">Export customers</Export>}</span></div>
            {d.byCustomer.length ? <div className="scroll-x"><table className="w-full"><thead><tr><th className="th">Customer</th>{['Requests', 'Open', 'Urgent', 'Completed', 'Resolution', 'Last request'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead><tbody>{d.byCustomer.map((c) => <tr key={c.id}><td className="td min-w-40">{c.visible ? <Link to={`/customers/${c.id}`} className="font-medium hover:underline">{c.name}</Link> : c.name}<span className="block text-sm text-muted">{c.company}</span></td>{[c.total, c.open, c.urgent, c.completed, fmtHours(c.avgHours), fmtDate(c.lastRequest)].map((v, i) => <td key={i} className="td num text-right whitespace-nowrap">{v}</td>)}</tr>)}</tbody></table></div> : <Empty icon={Inbox} title="No requests in this period" />}
          </section>}
        </div>
      )}</Load></div>
    </>
  );
}
