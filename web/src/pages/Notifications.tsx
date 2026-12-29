import { useNavigate } from 'react-router';
import type { Permission } from '@sscc/shared';
import { Bell, Mail, MailOpen } from 'lucide-react';
import { api, useAction, useGet, withQuery, type Notice, type Page } from '../api.ts';
import { useFilters } from '../filters.ts';
import { Ago, Button, cx, Empty, Load, PageHeader, Pager, useLastPage, Views } from '../ui.tsx';
import { useLive } from '../live.ts';
import { useCan } from '../session.tsx';

// A bulk assignment of several tickets opens the person's own open tickets.
// Only pages the person can open: a notice from an earlier role stays readable but leads nowhere.
const target = (n: Notice, can: (p: Permission) => boolean) =>
  n.type === 'INTEGRATION_FAILED' && !n.proposal && can('settings.manage') ? '/settings?tab=activity'
    : (n.type === 'INTEGRATION_FAILED' || n.type === 'PAYMENT_MISMATCH') && n.proposal && can('services.view') ? `/services?proposal=${n.proposal.id}`
    : n.type === 'MESSAGE_RECEIVED' ? (n.conversation ? `/messages/${n.conversation.id}` : null)
    : n.lead && can('leads.view') ? `/leads/${n.lead.number}`
    : n.ticket && can('tickets.view') ? `/tickets/${n.ticket.number}`
      : n.type === 'TICKETS_BULK_ASSIGNED' && can('tickets.view') ? '/tickets?open=1&assignee=me'
      : n.type === 'LEADS_BULK_ASSIGNED' && can('leads.view') ? '/leads?owner=me'
        : n.type === 'LEAVE_REQUESTED' || n.type === 'LEAVE_DECIDED' ? '/attendance?tab=leave'
        : n.type === 'CHECKOUT_REQUESTED' ? '/attendance?tab=rules' : n.type === 'CHECKOUT_DECIDED' ? '/attendance'
        : n.proposal && can('services.view') ? `/services?proposal=${n.proposal.id}`
          : n.customer && can('customers.view') ? `/customers/${n.customer.id}` : null;

export function NoticeList({ items, onOpen }: { items: Notice[]; onOpen?: () => void }) {
  const go = useNavigate();
  const can = useCan();
  const about = [can('tickets.view') && 'new tickets, assignments and replies', can('leads.view') && 'leads given to you and follow-ups that are due', 'messages from your team'].filter(Boolean).join(', and ');
  const mark = useAction((x: { id: string; read: boolean }) => api.patch(`/notifications/${x.id}`, { read: x.read }));
  if (!items.length) return <Empty icon={Bell} title="Nothing here">{`You'll be told about ${about}.`}</Empty>;
  return (
    <ul>
      {items.map((n) => (
        <li key={n.id} className={cx('flex items-start border-b border-line last:border-0', n.readAt && 'text-muted')}>
          <button className="flex min-w-0 flex-1 gap-3 py-3 text-left" onClick={() => { if (!n.readAt) mark.mutate({ id: n.id, read: true }); onOpen?.(); const to = target(n, can); if (to) void go(to); }}>
            <span className={cx('mt-2 size-[7px] shrink-0 rounded-full', n.readAt ? 'bg-transparent' : n.type === 'TICKET_URGENT' || n.type === 'TICKET_OVERDUE' ? 'bg-urgent' : 'bg-primary')} />
            <span className="min-w-0"><span className={cx('block', (n.type === 'TICKET_URGENT' || n.type === 'TICKET_OVERDUE') && 'text-urgent-text', !n.readAt && 'font-medium')}>{n.title}{!n.readAt && <span className="sr-only"> (unread)</span>}</span><span className="block text-sm break-words text-muted">{n.body}</span><Ago d={n.createdAt} className="text-sm text-faint" /></span>
          </button>
          <Button kind="ghost" sm icon={n.readAt ? Mail : MailOpen} className="mt-2 -mr-2 ml-2 text-faint" aria-label={n.readAt ? 'Mark as unread' : 'Mark as read'} title={n.readAt ? 'Mark as unread' : 'Mark as read'} onClick={() => mark.mutate({ id: n.id, read: !n.readAt })} />
        </li>
      ))}
    </ul>
  );
}

export function Notifications() {
  const f = useFilters();
  const q = useGet<Page<Notice>>(withQuery('/notifications', { page: f.get('page') || 1, unread: f.get('unread') }), { keep: true, poll: useLive() ? undefined : 20_000 });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const all = useAction(() => api.post('/notifications/read-all'), { done: 'All marked as read' });
  return (
    <>
      <PageHeader title="Notifications" actions={<Button onClick={() => all.mutate()}>Mark all as read</Button>} />
      <Views label="Show" value={f.get('unread') ? 'unread' : 'all'} onChange={(k) => f.set({ unread: k === 'unread' ? '1' : '' })} items={[{ key: 'all', label: 'All' }, { key: 'unread', label: 'Unread' }]} />
      <section className="min-w-0"><Load q={q}>{(d) => <><NoticeList items={d.items} /><Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} /></>}</Load></section>
    </>
  );
}
