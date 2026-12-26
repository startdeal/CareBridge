// The dashboard a person lands on, picked by their role's type: Developer, Sales, or the standard one
// (Admin and every General role, Manager included). Every figure comes from the API, which checks permissions.
import { Link } from 'react-router';
import { AlarmClock, CalendarClock, CircleCheckBig, CircleX, Goal, HandCoins, Hourglass, Inbox, MessageSquareReply, Percent, PhoneCall, RotateCcw, Siren, Target, Timer, TimerOff, Trophy, Wrench } from 'lucide-react';
import { FOLLOW_UP_KIND_LABEL, LEAD_STAGE_LABEL, type FollowUpKind, type LeadStage } from '@sscc/shared';
import { useGet, withQuery, type Money } from '../api.ts';
import { Bars } from '../components/charts.tsx';
import { timeZone } from '../filters.ts';
import { useCan, useMe } from '../session.tsx';
import { Ago, Empty, LeadBadge, Load, localTimes, money, PageHeader, PriorityBadge, StatusBadge, sums } from '../ui.tsx';
import { Cards, Dashboard, Heading, LeadSection, Lines, SalesTable, type Data, type LineTicket } from './Dashboard.tsx';
import { TodayCard } from './Attendance.tsx';
import { FollowUp } from './Leads.tsx';
import { MyTargets, reached, type SalesTarget } from './SalesPerformance.tsx';

export function RoleDashboard() {
  const me = useMe();
  const can = useCan();
  // Each needs its own records; a role without them gets the standard dashboard, which shows only what it may see.
  if (me.roleType === 'DEVELOPER' && can('tickets.view')) return <DeveloperDashboard />;
  if (me.roleType === 'SALES' && can('leads.view')) return <SalesDashboard />;
  return <Dashboard />;
}

const hello = (name: string) => {
  const hour = new Date().getHours();
  return `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}, ${name.split(/\s+/)[0]}`;
};
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

// ---------- Developer ----------
type Line = LineTicket & { lastActivityAt: string; assignee: { name: string } | null };
interface DevData {
  counts: { open: number; urgent: number; inProgress: number; waiting: number; fixed: number; reopened: number; needsReply: number; completedWeek: number; overdue: number; dueSoon: number };
  needsReply: Line[]; recent: Line[];
  /** Only for those who may see every ticket. */
  queue: { open: number; unassigned: number; items: Line[] } | null;
}

/** Recently updated tickets, newest first, with when they last moved. */
const Updated = ({ items }: { items: Line[] }) => (
  <ul>{items.map((t) => (
    <li key={t.id} className="border-b border-line"><Link to={`/tickets/${t.number}`} className="row flex flex-wrap items-center gap-x-5 gap-y-1 py-2.5 sm:grid sm:grid-cols-[minmax(0,1fr)_76px_156px]">
      <span className="min-w-0 max-sm:w-full"><span className="block truncate font-medium">{t.subject}</span><span className="block truncate text-sm text-muted">{t.number} · {t.customer.name} · updated <Ago d={t.lastActivityAt} /></span></span>
      <PriorityBadge p={t.priority} /><StatusBadge s={t.status} />
    </Link></li>
  ))}</ul>
);

function DeveloperDashboard() {
  const me = useMe();
  const q = useGet<DevData>('/dashboard/developer', { poll: 30_000 });
  return (
    <Load q={q} rows={12}>{(d) => {
      const c = d.counts;
      const mine = (extra = '') => `/tickets?assignee=me${extra}`;
      return (
        <div className="space-y-9">
          <PageHeader title={hello(me.name)} sub={<>Developer dashboard · {c.open ? <><Link className="link" to={mine('&open=1')}>{plural(c.open, 'open ticket')}</Link> assigned to you{c.needsReply ? <>, {plural(c.needsReply, 'waiting', 'waiting')} for your reply</> : ''}.</> : 'Nothing open is assigned to you.'}</>} />
          {!me.isAdmin && <TodayCard compact />}
          <section aria-label="My tickets" className="space-y-4">
            <Heading to={mine('&open=1')} more="My open tickets">My tickets</Heading>
            <Cards cards={[
              { label: 'Open', value: c.open, hint: 'Assigned to you, not finished', to: mine('&open=1'), icon: Inbox },
              { label: 'Urgent', value: c.urgent, hint: 'Open and urgent', to: mine('&open=1&priority=URGENT'), icon: Siren, tone: c.urgent ? 'text-urgent-text' : undefined },
              { label: 'Overdue', value: c.overdue, hint: 'Past the deadline', to: mine('&sla=overdue'), icon: TimerOff, tone: c.overdue ? 'text-urgent-text' : undefined },
              { label: 'Due soon', value: c.dueSoon, hint: `Deadline within ${me.settings.sla.dueSoonHours} hours`, to: mine('&sla=due_soon'), icon: Timer, tone: c.dueSoon ? 'text-wait' : undefined },
              { label: 'Needs your reply', value: c.needsReply, hint: 'The requester wrote last', to: mine('&open=1&awaiting=reply'), icon: MessageSquareReply, tone: c.needsReply ? 'text-wait' : undefined },
              { label: 'In progress', value: c.inProgress, hint: 'Being worked on', to: mine('&status=IN_PROGRESS'), icon: Hourglass },
              { label: 'Reopened', value: c.reopened, hint: 'Came back after being finished', to: mine('&status=REOPENED'), icon: RotateCcw, tone: c.reopened ? 'text-urgent-text' : undefined },
              { label: 'Waiting for customer', value: c.waiting, hint: 'Their answer is needed', to: mine('&status=WAITING_FOR_CUSTOMER'), icon: AlarmClock },
              { label: 'Fixed', value: c.fixed, hint: 'Fixed, not yet completed', to: mine('&status=FIXED'), icon: Wrench, tone: 'text-good' },
              { label: 'Completed this week', value: c.completedWeek, hint: 'Resolved in the last 7 days', to: mine('&status=COMPLETED,CLOSED&sort=activity'), icon: CircleCheckBig, tone: 'text-good' },
            ]} />
          </section>
          <div className="grid items-start gap-x-14 gap-y-10 xl:grid-cols-2">
            <section className="min-w-0"><Heading to={mine('&open=1&awaiting=reply')} more="See all">Needs your reply</Heading>
              {d.needsReply.length ? <Updated items={d.needsReply} /> : <p className="py-3 text-muted">No requester is waiting on you.</p>}
            </section>
            <section className="min-w-0"><Heading to={mine()} more="All mine">Recent updates</Heading>
              {d.recent.length ? <Updated items={d.recent} /> : <Empty icon={Inbox} title="No tickets assigned to you yet" />}
            </section>
          </div>
          {d.queue && (
            <section className="min-w-0">
              <Heading to="/tickets?open=1&assignee=none" more={`All ${d.queue.unassigned.toLocaleString()} unassigned`}>Raised tickets nobody has</Heading>
              <p className="mb-2 text-sm text-muted"><Link className="link" to="/tickets?open=1">{plural(d.queue.open, 'open ticket')}</Link> in total, {d.queue.unassigned.toLocaleString()} unassigned. Most urgent first.</p>
              {d.queue.items.length ? <Lines items={d.queue.items} /> : <p className="py-3 text-muted">Every open ticket has someone on it.</p>}
            </section>
          )}
        </div>
      );
    }}</Load>
  );
}

// ---------- Sales ----------
interface SalesData {
  leads: NonNullable<Data['leads']>;
  /** This month, one's own even when every lead can be opened. Revenue is payments received, less refunds. */
  money: { month: string; from: string; to: string; revenue: Money[]; target: Money[]; includesTest: boolean; /** Always the person's own. */ mine: { target: SalesTarget | null; revenue: Money[]; customers: number } };
  /** Null for those who do not see customers. */
  customers: { active: number; due: number; next: { id: string; kind: FollowUpKind; dueAt: string; note: string; customer: { id: string; name: string; company: string } }[] } | null;
  performance: { wonThisMonth: number; lostThisMonth: number; interactionsThisWeek: number; winRate: number | null };
  upcoming: { id: string; number: string; businessName: string; contactName: string; stage: LeadStage; nextFollowUpAt: string; followUpNote: string; owner: { name: string } | null }[];
  activity: { id: string; type: string; summary: string; actorName: string; createdAt: string; lead: { number: string; businessName: string } }[];
  team: NonNullable<Data['sales']> | null;
}

function SalesDashboard() {
  const me = useMe();
  const q = useGet<SalesData>(withQuery('/dashboard/sales', { tz: timeZone() }), { poll: 30_000 });
  return (
    <Load q={q} rows={12}>{(d) => {
      const l = d.leads, p = d.performance, m = d.money, pct = reached(m.revenue, m.target);
      return (
        <div className="space-y-9">
          <PageHeader title={hello(me.name)} sub={<>Sales dashboard · <Link className="link" to="/leads?stage=open">{plural(l.open, 'open lead')}</Link>{l.followUpsDue ? <>, <Link className="link !text-urgent-text" to="/leads?followUp=due&sort=nextFollowUpAt&dir=asc">{plural(l.followUpsDue, 'follow-up')} due</Link></> : ''}.</>}
            actions={<Link className="btn btn-primary" to="/leads"><Target size={16} />Go to leads</Link>} />
          {!me.isAdmin && <TodayCard compact />}
          <LeadSection l={l} />
          <section aria-label="My targets"><Heading to="/leads/performance" more="Full report">My targets this month</Heading><MyTargets month={m.month} from={m.from} to={m.to} {...m.mine} /></section>
          <section aria-label="Sales performance" className="space-y-4">
            <Heading>{l.all ? 'Sales performance' : 'My performance'}</Heading>
            <Cards cols="lg:grid-cols-3" cards={[
              { label: 'My monthly target', value: sums(m.target, 'Not set'), hint: pct !== null ? `${pct}% reached` : 'An administrator sets it', to: '/leads/performance', icon: Goal },
              { label: 'My actual revenue', value: sums(m.revenue, money(0, me.settings.currency)), hint: `Payments received this month${m.includesTest ? ', test payments included' : ''}`, to: '/leads/performance', icon: HandCoins, tone: m.revenue.length ? 'text-good' : undefined },
              { label: 'Converted this month', value: p.wonThisMonth, hint: l.all ? 'All leads, the whole team' : 'Became customers', to: `/leads?stage=WON&closed=${m.month}`, icon: Trophy, tone: 'text-good' },
              { label: 'Lost this month', value: p.lostThisMonth, hint: l.all ? 'All leads, the whole team' : 'Closed without a sale', to: `/leads?stage=LOST&closed=${m.month}`, icon: CircleX },
              { label: 'Win rate', value: p.winRate === null ? '–' : `${p.winRate}%`, hint: 'Converted out of every converted or lost lead', to: '/leads?stage=WON,LOST', icon: Percent },
              { label: 'Your interactions', value: p.interactionsThisWeek, hint: 'Calls, emails, meetings and notes you logged in 7 days', to: '/leads/performance', icon: PhoneCall },
            ]} />
          </section>
          <div className="grid items-start gap-x-14 gap-y-10 xl:grid-cols-[minmax(0,1fr)_320px]">
            <div className="min-w-0 space-y-10">
              <section><Heading to="/leads?followUp=upcoming&sort=nextFollowUpAt&dir=asc" more="Next 7 days">Upcoming follow-ups</Heading>
                {d.upcoming.length ? <ul>{d.upcoming.map((x) => (
                  <li key={x.id} className="border-b border-line"><Link to={`/leads/${x.number}`} className="row flex items-center justify-between gap-3 py-2.5">
                    <span className="min-w-0"><span className="block truncate font-medium">{x.businessName}</span><span className="block truncate text-sm text-muted">{[x.contactName, x.followUpNote, l.all && x.owner?.name].filter(Boolean).join(' · ')}</span></span>
                    <span className="shrink-0 text-right text-sm"><FollowUp at={x.nextFollowUpAt} /><span className="block"><LeadBadge s={x.stage} /></span></span>
                  </Link></li>
                ))}</ul> : <p className="py-3 text-muted"><CalendarClock size={15} className="mr-1.5 inline align-[-2px]" />Nothing planned for the next 7 days.</p>}
              </section>
              {d.customers && <section><Heading to="/customers?status=ACTIVE" more={plural(d.customers.active, 'active customer')}>Customer follow-ups</Heading>
                {d.customers.due > 0 && <p className="mb-1 text-sm"><Link className="link !text-urgent-text" to="/customers?followUp=due">{plural(d.customers.due, 'customer')} waiting for a follow-up that is due</Link></p>}
                {d.customers.next.length ? <ul>{d.customers.next.map((x) => (
                  <li key={x.id} className="border-b border-line"><Link to={`/customers/${x.customer.id}`} className="row flex items-center justify-between gap-3 py-2.5">
                    <span className="min-w-0"><span className="block truncate font-medium">{x.customer.name}</span><span className="block truncate text-sm text-muted">{[FOLLOW_UP_KIND_LABEL[x.kind], x.note].filter(Boolean).join(' · ')}</span></span>
                    <span className="shrink-0 text-sm"><FollowUp at={x.dueAt} /></span>
                  </Link></li>
                ))}</ul> : <p className="py-3 text-muted">No onboarding, renewals or satisfaction checks planned for the next 30 days.</p>}
              </section>}
              <section><Heading to="/leads?sort=updatedAt" more="All leads">Recent lead activity</Heading>
                {d.activity.length ? <ul>{d.activity.map((x) => (
                  <li key={x.id} className="border-b border-line"><Link to={`/leads/${x.lead.number}`} className="row flex items-start justify-between gap-3 py-2.5">
                    <span className="min-w-0"><span className="block truncate">{localTimes(x.summary)}</span><span className="block truncate text-sm text-muted">{x.lead.businessName} · {x.actorName}</span></span>
                    <Ago d={x.createdAt} className="shrink-0 text-sm text-muted" />
                  </Link></li>
                ))}</ul> : <p className="py-3 text-muted">No activity on your leads yet.</p>}
              </section>
              {d.team && <section className="min-w-0"><Heading to="/leads" more="All leads">Sales team</Heading><SalesTable rows={d.team} /></section>}
            </div>
            <div className="min-w-0">
              {l.total > 0 && <section><Heading to="/leads?stage=open" more="Open leads">Pipeline</Heading><Bars data={l.byStage.map((x) => ({ key: x.stage, label: LEAD_STAGE_LABEL[x.stage], value: x.count, color: x.stage === 'WON' ? 'var(--good)' : x.stage === 'LOST' ? 'var(--low)' : 'var(--primary)', to: `/leads?stage=${x.stage}` }))} /></section>}
            </div>
          </div>
        </div>
      );
    }}</Load>
  );
}
