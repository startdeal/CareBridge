import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { AlarmClock, CalendarClock, CircleCheckBig, CircleX, FileText, Hourglass, Inbox, RefreshCw, Send, Siren, Sparkles, Target, ThumbsUp, UserRoundCheck, type LucideIcon } from 'lucide-react';
import { LEAD_STAGE_LABEL, PRIORITY_LABEL, STATUS_LABEL, type LeadStage, type TicketSla, type TicketStatus } from '@sscc/shared';
import { useGet, withQuery, type ActivityItem, type Breakdown, type ManagerStat, type Page, type Ticket, type TicketRow } from '../api.ts';
import { Bars } from '../components/charts.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { useCan, useMe, useTargetRights } from '../session.tsx';
import { Ago, cx, DueBadge, Empty, fmtDate, fmtHours, LeadBadge, Load, Loading, P_COLOR, PageHeader, PriorityBadge, StatusBadge, Views } from '../ui.tsx';
import { AttendanceSummary } from './Attendance.tsx';
import { FollowUp } from './Leads.tsx';

export interface Data {
  tickets: Breakdown | null; customers: { total: number; active: number; inactive: number } | null; activity: ActivityItem[]; managers: ManagerStat[] | null;
  /** Counted from the records: sent = waiting for the customer; paid and unpaid only from payment records. */
  proposals: { total: number; sent: number; paid: number; unpaid: number; fees: { paid: number; unpaid: number } } | null;
  recent: (Pick<Ticket, 'id' | 'number' | 'subject' | 'priority' | 'status' | 'createdAt' | 'assignee'> & { customer: { name: string; company: string } })[] | null;
  /** Tickets assigned to the person; only for those who do not see every ticket. */
  mine: { assigned: number; open: number; urgent: number; updated: number; recent: (LineTicket & { lastActivityAt: string })[] } | null;
  /** Lead figures over the leads the person can open (all of them when `all`). */
  leads: {
    all: boolean; total: number; open: number; new: number; interested: number; followUpsDue: number; followUp: number; converted: number; lost: number; unassigned: number | null;
    byStage: { stage: LeadStage; count: number }[];
    due: { id: string; number: string; businessName: string; contactName: string; stage: LeadStage; nextFollowUpAt: string; followUpNote: string; owner: { name: string } | null }[];
    conversions: { id: string; number: string; businessName: string; convertedAt: string; customer: { id: string; name: string | null; visible: boolean } | null; owner: { name: string } | null }[];
  } | null;
  sales: { id: string; name: string; isActive: boolean; leads: number; open: number; won: number; lost: number; due: number }[] | null;
}
interface Queues { open: number; mine: number; unassigned: number; urgent: number; waiting: number; overdue: number; dueSoon: number }

/** Share of resolved tickets that met their deadline. */
export const onTime = (met: number, missed: number) => (met + missed ? `${Math.round((met * 100) / (met + missed))}%` : '–');
export function ManagerTable({ rows }: { rows: ManagerStat[] }) {
  if (!rows.length) return <Empty icon={Inbox} title="No tickets assigned yet" />;
  return (
    <div className="scroll-x"><table className="w-full">
      <thead><tr><th className="th">Name</th>{['Open', 'Urgent', 'Overdue', 'Completed', 'On time', 'First response', 'Resolution'].map((h) => <th key={h} className="th !text-right" title={h === 'On time' ? 'Resolved tickets that met their deadline' : undefined}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((m) => (
        <tr key={m.id}>
          <td className="td font-medium whitespace-nowrap"><Link className="hover:underline" to={`/tickets?view=all&assignee=${m.id}`}>{m.name}</Link>{!m.isActive && <span className="font-normal text-faint"> (inactive)</span>}</td>
          <td className="td num text-right">{m.open}</td><td className={cx('td num text-right', m.urgent > 0 && 'font-medium text-urgent-text')}>{m.urgent}</td>
          <td className={cx('td num text-right', m.overdue > 0 && 'font-medium text-urgent-text')}>{m.overdue > 0 ? <Link className="hover:underline" to={`/tickets?sla=overdue&assignee=${m.id}`}>{m.overdue}</Link> : 0}</td>
          <td className="td num text-right">{m.completed}</td>
          <td className="td num text-right whitespace-nowrap" title={`${m.slaMet} on time, ${m.slaMissed} late`}>{onTime(m.slaMet, m.slaMissed)}</td>
          <td className="td num text-right whitespace-nowrap">{fmtHours(m.avgFirstResponseHours)}</td><td className="td num text-right whitespace-nowrap">{fmtHours(m.avgHours)}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

export const Heading = ({ children, to, more }: { children: ReactNode; to?: string; more?: string }) => (
  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4"><h2>{children}</h2>{to && <Link to={to} className="link text-sm">{more}</Link>}</div>
);

/** One ticket on one line: what it is, how much it matters, where it stands. */
export type LineTicket = Pick<Ticket, 'id' | 'number' | 'subject' | 'priority' | 'status' | 'createdAt'> & { customer: { name: string }; sla?: TicketSla | null };
export const Lines = ({ items }: { items: LineTicket[] }) => (
  <ul>{items.map((t) => (
    <li key={t.id} className="border-b border-line"><Link to={`/tickets/${t.number}`} className="row flex flex-wrap items-center gap-x-5 gap-y-1 py-2.5 sm:grid sm:grid-cols-[minmax(0,1fr)_76px_156px]">
      <span className="min-w-0 max-sm:w-full"><span className="block truncate font-medium">{t.subject}</span><span className="block truncate text-sm text-muted">{t.customer.name}, <Ago d={t.createdAt} />{(t.sla?.state === 'overdue' || t.sla?.state === 'due_soon') && <> · <DueBadge sla={t.sla} /></>}</span></span>
      <PriorityBadge p={t.priority} /><StatusBadge s={t.status} />
    </Link></li>
  ))}</ul>
);

// ---------- The day in a sentence ----------
function Summary({ q }: { q: Queues }) {
  // The most important open ticket.
  const first = useGet<Page<TicketRow>>(withQuery('/tickets', { open: '1', sort: 'priority', pageSize: 1 }), { poll: 30_000 }).data?.items[0];
  if (!q.open) return <>All clear. No requests are open.</>;
  const parts = [
    q.urgent > 0 && <Link key="u" className="link !text-urgent-text" to="/tickets?open=1&priority=URGENT">{q.urgent} urgent</Link>,
    q.overdue > 0 && <Link key="o" className="link !text-urgent-text" to="/tickets?sla=overdue">{q.overdue} overdue</Link>,
    q.unassigned > 0 && <Link key="n" className="link" to="/tickets?open=1&assignee=none">{q.unassigned} unassigned</Link>,
    q.waiting > 0 && <Link key="w" className="link" to="/tickets?status=WAITING_FOR_CUSTOMER">{q.waiting} waiting for a customer</Link>,
  ].filter((x) => x !== false);
  return (
    <>
      <Link className="link" to="/tickets?open=1">{q.open} open {q.open === 1 ? 'request' : 'requests'}</Link>{parts.length ? ': ' : ''}{parts.map((x, i) => <span key={i}>{i > 0 && (i === parts.length - 1 ? ' and ' : ', ')}{x}</span>)}.
      {first && <> Start with <Link className="link" to={`/tickets/${first.number}`}>{first.subject}</Link>.</>}
    </>
  );
}

// ---------- Where every request stands ----------
const STAGES: { label: string; statuses: TicketStatus[] }[] = [
  { label: 'New', statuses: ['NEW'] },
  { label: 'In review', statuses: ['UNDER_REVIEW', 'ASSIGNED'] },
  { label: 'In progress', statuses: ['IN_PROGRESS', 'REOPENED'] },
  { label: 'With customer', statuses: ['WAITING_FOR_CUSTOMER', 'PROPOSAL_SENT', 'AWAITING_APPROVAL', 'FIXED'] },
  { label: 'Finished', statuses: ['COMPLETED', 'REJECTED', 'CLOSED'] },
];
function Stages({ t }: { t: Breakdown }) {
  const count = (s: TicketStatus) => t.byStatus.find((x) => x.status === s)?.count ?? 0;
  return (
    <section aria-label="Where requests stand">
      <ul className="border-y border-line max-md:divide-y max-md:divide-line md:grid md:grid-cols-5 md:divide-x md:divide-line">{STAGES.map((s) => (
        <li key={s.label} className="md:px-5 md:first:pl-0"><Link to={`/tickets?status=${s.statuses.join(',')}`} title={s.statuses.filter(count).map((x) => `${count(x)} ${STATUS_LABEL[x].toLowerCase()}`).join(', ')} className="group flex items-baseline justify-between gap-3 py-2.5 md:block md:py-4">
          <span className="text-muted group-hover:text-accent md:block md:text-sm">{s.label}</span>
          <span className="num font-semibold md:text-2xl md:tracking-[-0.015em]">{s.statuses.reduce((sum, x) => sum + count(x), 0).toLocaleString()}</span>
        </Link></li>
      ))}</ul>
    </section>
  );
}

// ---------- Proposals and payments ----------
/**
 * Proposal status and payment status side by side, never mixed: "Sent" is proposals waiting for the customer's
 * decision; "Paid" has a verified payment; "Unpaid" is accepted and not paid (payment pending, failed or not started).
 */
function ProposalCards({ p }: { p: NonNullable<Data['proposals']> }) {
  const me = useMe(), can = useCan();
  const fees = p.fees.paid + p.fees.unpaid > 0;
  const seesPayments = me.isAdmin || can('services.manage'); // the Payments tab is theirs only
  const cards: { label: string; value: number; hint: string; to: string; icon: LucideIcon; tone?: string }[] = [
    { label: 'Total proposals', value: p.total, hint: 'All proposals, drafts included', to: '/services', icon: FileText },
    { label: 'Proposals sent', value: p.sent, hint: 'Waiting for the customer to decide', to: '/services?status=SENT', icon: Send },
    { label: 'Paid', value: p.paid, hint: 'Payment verified', to: '/services?payment=paid', icon: CircleCheckBig, tone: 'text-good' },
    { label: 'Unpaid', value: p.unpaid, hint: 'Accepted; payment pending, failed or not started', to: '/services?payment=unpaid', icon: Hourglass, tone: 'text-wait' },
  ];
  return (
    <section aria-label="Proposals and payments">
      <Heading to="/services" more="Services">Proposals and payments</Heading>
      <ul className="grid grid-cols-2 gap-3 lg:grid-cols-4">{cards.map((c) => (
        <li key={c.label} className="min-w-0"><Link to={c.to} className="group flex h-full flex-col gap-1 rounded-lg border border-line bg-surface px-4 py-3.5 transition-colors hover:border-line-strong hover:bg-hover focus-visible:border-primary">
          <span className="flex items-center justify-between gap-2 text-sm text-muted group-hover:text-accent"><span className="truncate">{c.label}</span><c.icon size={16} aria-hidden className={cx('shrink-0', c.tone ?? 'text-faint')} /></span>
          <span className="num text-2xl font-semibold tracking-[-0.015em]">{c.value.toLocaleString()}</span>
          <span className="text-xs leading-snug text-faint">{c.hint}</span>
        </Link></li>
      ))}</ul>
      {fees && <p className="mt-2 text-sm text-muted">Ticket fees: {seesPayments ? <Link className="link" to="/services?tab=payments&kind=fee&status=SUCCESSFUL">{p.fees.paid.toLocaleString()} paid</Link> : `${p.fees.paid.toLocaleString()} paid`} · {p.fees.unpaid.toLocaleString()} waiting to be paid</p>}
    </section>
  );
}

// ---------- Figure cards ----------
export interface Card { label: string; value: number | string; hint: string; to: string; icon: LucideIcon; tone?: string }
export const Cards = ({ cards, cols = 'lg:grid-cols-4' }: { cards: Card[]; cols?: string }) => (
  <ul className={cx('grid grid-cols-2 gap-3 sm:grid-cols-3', cols)}>{cards.map((c) => (
    <li key={c.label} className="min-w-0"><Link to={c.to} className="group flex h-full flex-col gap-1 rounded-lg border border-line bg-surface px-4 py-3.5 transition-colors hover:border-line-strong hover:bg-hover focus-visible:border-primary">
      <span className="flex items-center justify-between gap-2 text-sm text-muted group-hover:text-accent"><span className="truncate">{c.label}</span><c.icon size={16} aria-hidden className={cx('shrink-0', c.tone ?? 'text-faint')} /></span>
      <span className="num text-2xl font-semibold tracking-[-0.015em]">{c.value.toLocaleString()}</span>
      <span className="text-xs leading-snug text-faint">{c.hint}</span>
    </Link></li>
  ))}</ul>
);

// ---------- My tickets (Developer) ----------
function MyTickets({ m }: { m: NonNullable<Data['mine']> }) {
  return (
    <section aria-label="My tickets" className="space-y-4">
      <Heading to="/tickets?open=1&assignee=me" more="My open tickets">My tickets</Heading>
      <Cards cards={[
        { label: 'Assigned to me', value: m.assigned, hint: 'Every ticket given to you', to: '/tickets?assignee=me', icon: Inbox },
        { label: 'Open', value: m.open, hint: 'Still to finish', to: '/tickets?open=1&assignee=me', icon: Hourglass, tone: 'text-wait' },
        { label: 'Urgent', value: m.urgent, hint: 'Open and urgent', to: '/tickets?open=1&assignee=me&priority=URGENT', icon: Siren, tone: m.urgent ? 'text-urgent-text' : undefined },
        { label: 'Updated today', value: m.updated, hint: 'Activity in the last 24 hours', to: '/tickets?assignee=me', icon: RefreshCw },
      ]} />
      {m.recent.length > 0 && <div><h3 className="mb-1 text-sm text-muted">Recent updates</h3><ul>{m.recent.map((t) => (
        <li key={t.id} className="border-b border-line"><Link to={`/tickets/${t.number}`} className="row flex flex-wrap items-center gap-x-5 gap-y-1 py-2.5 sm:grid sm:grid-cols-[minmax(0,1fr)_76px_156px]">
          <span className="min-w-0 max-sm:w-full"><span className="block truncate font-medium">{t.subject}</span><span className="block truncate text-sm text-muted">{t.number} · {t.customer.name} · updated <Ago d={t.lastActivityAt} /></span></span>
          <PriorityBadge p={t.priority} /><StatusBadge s={t.status} />
        </Link></li>
      ))}</ul></div>}
    </section>
  );
}

// ---------- Leads (Sales Executive, Admin) ----------
export function LeadSection({ l }: { l: NonNullable<Data['leads']> }) {
  return (
    <section aria-label="Leads" className="space-y-4">
      <Heading to="/leads" more={l.all ? 'All leads' : 'My leads'}>{l.all ? 'Leads' : 'My leads'}</Heading>
      <Cards cols="lg:grid-cols-4 2xl:grid-cols-7" cards={[
        { label: l.all ? 'All leads' : 'My leads', value: l.total, hint: `${l.open.toLocaleString()} open${l.unassigned ? `, ${l.unassigned.toLocaleString()} unassigned` : ''}`, to: '/leads', icon: Target },
        { label: 'New leads', value: l.new, hint: 'Not contacted yet', to: `/leads?stage=NEW`, icon: Sparkles },
        { label: 'Follow-ups due', value: l.followUpsDue, hint: 'Date reached', to: '/leads?followUp=due&sort=nextFollowUpAt&dir=asc', icon: AlarmClock, tone: l.followUpsDue ? 'text-urgent-text' : undefined },
        { label: 'Interested', value: l.interested, hint: 'Leads at Interested', to: '/leads?stage=INTERESTED', icon: ThumbsUp },
        { label: 'Follow-up', value: l.followUp, hint: 'Leads at Follow-up', to: '/leads?stage=FOLLOW_UP', icon: CalendarClock, tone: 'text-wait' },
        { label: 'Converted', value: l.converted, hint: 'Became customers', to: '/leads?stage=WON', icon: UserRoundCheck, tone: 'text-good' },
        { label: 'Lost', value: l.lost, hint: 'Closed without a sale', to: '/leads?stage=LOST', icon: CircleX },
      ]} />
      <div className="grid gap-x-14 gap-y-8 lg:grid-cols-2">
        <div className="min-w-0">
          <h3 className="mb-1 text-sm text-muted">Follow-ups due</h3>
          {l.due.length ? <ul>{l.due.map((d) => (
            <li key={d.id} className="border-b border-line"><Link to={`/leads/${d.number}`} className="row flex items-center justify-between gap-3 py-2.5">
              <span className="min-w-0"><span className="block truncate font-medium">{d.businessName}</span><span className="block truncate text-sm text-muted">{[d.contactName, d.followUpNote, l.all && d.owner?.name].filter(Boolean).join(' · ')}</span></span>
              <span className="shrink-0 text-right text-sm"><FollowUp at={d.nextFollowUpAt} /><span className="block"><LeadBadge s={d.stage} /></span></span>
            </Link></li>
          ))}</ul> : <p className="py-3 text-muted">No follow-ups are due.</p>}
        </div>
        <div className="min-w-0">
          <h3 className="mb-1 text-sm text-muted">Recently converted</h3>
          {l.conversions.length ? <ul>{l.conversions.map((c) => (
            <li key={c.id} className="border-b border-line"><Link to={c.customer?.visible ? `/customers/${c.customer.id}` : `/leads/${c.number}`} className="row flex items-center justify-between gap-3 py-2.5">
              <span className="min-w-0"><span className="block truncate font-medium">{c.customer?.name ?? c.businessName}</span><span className="block truncate text-sm text-muted">{[c.businessName, c.number, l.all && c.owner?.name].filter(Boolean).join(' · ')}</span></span>
              <span className="shrink-0 text-sm text-muted">{fmtDate(c.convertedAt)}</span>
            </Link></li>
          ))}</ul> : <p className="py-3 text-muted">No leads converted yet.</p>}
        </div>
      </div>
    </section>
  );
}

export function SalesTable({ rows }: { rows: NonNullable<Data['sales']> }) {
  if (!rows.length) return <Empty icon={Target} title="No leads assigned yet" />;
  return (
    <div className="scroll-x"><table className="w-full">
      <thead><tr><th className="th">Sales person</th>{['Leads', 'Open', 'Follow-ups due', 'Converted', 'Lost', 'Win rate'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.id}>
          <td className="td font-medium whitespace-nowrap"><Link className="hover:underline" to={`/leads?owner=${r.id}`}>{r.name}</Link>{!r.isActive && <span className="font-normal text-faint"> (inactive)</span>}</td>
          <td className="td num text-right">{r.leads}</td><td className="td num text-right">{r.open}</td><td className={cx('td num text-right', r.due > 0 && 'font-medium text-urgent-text')}>{r.due}</td>
          <td className="td num text-right">{r.won}</td><td className="td num text-right">{r.lost}</td>
          <td className="td num text-right" title="Converted out of converted and lost">{r.won + r.lost ? `${Math.round((r.won / (r.won + r.lost)) * 100)}%` : '–'}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

// ---------- Pending work ----------
const WORK = [
  { key: 'mine', label: 'Assigned to me', filter: { open: '1', assignee: 'me' } as Record<string, string>, none: 'Nothing is assigned to you right now.' },
  { key: 'unassigned', label: 'Unassigned', filter: { open: '1', assignee: 'none' }, none: 'Every open request has an owner.' },
  { key: 'urgent', label: 'Urgent', filter: { open: '1', priority: 'URGENT' }, none: 'No urgent requests are open.' },
  { key: 'overdue', label: 'Overdue', filter: { sla: 'overdue' }, none: 'No open request is past its deadline.' },
  { key: 'dueSoon', label: 'Due soon', filter: { sla: 'due_soon' }, none: 'No deadline is close.' },
] as const;
function Pending({ q }: { q: Queues }) {
  const [picked, pick] = useState<(typeof WORK)[number]['key'] | null>(null);
  // Starts on the first list that has something in it.
  const now = WORK.find((w) => (picked ? w.key === picked : q[w.key] > 0)) ?? WORK[0];
  const list = useGet<Page<TicketRow>>(withQuery('/tickets', { ...now.filter, sort: 'priority', pageSize: 5 }), { poll: 30_000 });
  return (
    <section className="min-w-0">
      <Heading to={withQuery('/tickets', now.filter)} more="See in tickets">Pending work</Heading>
      <Views label="Pending work" value={now.key} onChange={pick} items={WORK.map((w) => ({ key: w.key, label: w.label, count: q[w.key] }))} />
      <Load q={list} rows={4}>{(d) => d.items.length ? <Lines items={d.items} /> : <p className="py-5 text-muted">{now.none}</p>}</Load>
    </section>
  );
}

export function Dashboard() {
  const targets = useTargetRights();
  const me = useMe();
  const can = useCan();
  const q = useGet<Data>('/dashboard', { poll: 30_000 });
  const queues = useGet<Queues>(can('tickets.view') ? '/tickets/queues' : null, { poll: 30_000 });
  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  return (
    <Load q={q} rows={14}>{(d) => (
      <div className="space-y-9">
        <PageHeader title={`${hello}, ${me.name.split(/\s+/)[0]}`} sub={d.tickets && queues.data ? <Summary q={queues.data} /> : new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} />
        {d.mine && <MyTickets m={d.mine} />}
        {d.leads && !d.leads.all && <LeadSection l={d.leads} />}
        {d.tickets && <Stages t={d.tickets} />}
        {d.proposals && <ProposalCards p={d.proposals} />}
        {d.leads && d.leads.all && <LeadSection l={d.leads} />}
        {me.isAdmin && <AttendanceSummary />}
        <div className="grid items-start gap-x-14 gap-y-10 xl:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-w-0 space-y-10">
            {d.tickets && (queues.data ? <Pending q={queues.data} /> : !queues.error && <Loading rows={5} />)}
            {d.recent && <section><Heading to="/tickets?view=all" more={d.tickets ? `All ${d.tickets.totals.total.toLocaleString()} requests` : 'All requests'}>Recent requests</Heading><div className="ledger">{d.recent.length ? <Lines items={d.recent} /> : <Empty icon={Inbox} title="No requests yet" />}</div></section>}
            {d.managers && <section className="min-w-0"><Heading to="/reports" more="Full report">{can('tickets.view_all') ? 'Team performance' : 'Your performance'}</Heading><ManagerTable rows={d.managers} /></section>}
            {d.sales && <section className="min-w-0"><Heading to="/leads/performance" more={targets.any ? 'Manage sales targets' : 'Sales performance and targets'}>Sales team</Heading><SalesTable rows={d.sales} /></section>}
          </div>
          <div className="min-w-0 space-y-10">
            <section><Heading>Latest activity</Heading><Timeline items={d.activity.slice(0, 7)} showCustomer /></section>
            {d.leads && d.leads.total > 0 && <section><Heading to="/leads?stage=open" more="Open leads">Leads by stage</Heading><Bars data={d.leads.byStage.map((x) => ({ key: x.stage, label: LEAD_STAGE_LABEL[x.stage], value: x.count, color: x.stage === 'WON' ? 'var(--good)' : x.stage === 'LOST' ? 'var(--low)' : 'var(--primary)', to: `/leads?stage=${x.stage}` }))} /></section>}
            {d.tickets && d.tickets.totals.total > 0 && <section><Heading>By priority</Heading><Bars data={[...d.tickets.byPriority].reverse().map((x) => ({ key: x.priority, label: PRIORITY_LABEL[x.priority], value: x.count, color: P_COLOR[x.priority], to: `/tickets?view=all&priority=${x.priority}` }))} /></section>}
            {d.customers && (
              <section><Heading to="/customers" more="See all">Customers</Heading>
                <ul className="ledger">{([['Active', d.customers.active, '?status=ACTIVE'], ['Inactive', d.customers.inactive, '?status=INACTIVE'], ['Total', d.customers.total, '']] as const).map(([label, n, query]) => <li key={label} className="border-b border-line"><Link to={`/customers${query}`} className="row flex justify-between py-2"><span className="text-muted">{label}</span><span className="num font-medium">{n.toLocaleString()}</span></Link></li>)}</ul>
              </section>
            )}
          </div>
        </div>
      </div>
    )}</Load>
  );
}
