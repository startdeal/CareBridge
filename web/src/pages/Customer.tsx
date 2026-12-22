import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { FilePlus2, FileText, Inbox, Lock, Pencil, Plus, Power, Trash2 } from 'lucide-react';
import { CATEGORY_LABEL } from '@sscc/shared';
import { api, useAction, useGet, type ActivityItem, type Customer, type Page } from '../api.ts';
import { Timeline } from '../components/Timeline.tsx';
import { useCan } from '../session.tsx';
import { ActiveBadge, Ago, Button, Empty, fmtDate, fmtDay, Load, money, PageHeader, Pager, PriorityBadge, ProposalBadge, RowLink, StatusBadge, Tabs, useConfirm } from '../ui.tsx';
import { CustomerForm } from './Customers.tsx';
import { ProposalForm } from './Services.tsx';
import { FollowUps, Opportunities, Progress } from './CustomerSales.tsx';
import { NewTicket } from './Tickets.tsx';

export function CustomerPage() {
  const { id } = useParams();
  return <Load q={useGet<Customer>(`/customers/${id}`)} rows={12}>{(c) => <Detail key={c.id} c={c} />}</Load>;
}

type Tab = 'tickets' | 'services' | 'followups' | 'sales' | 'progress' | 'notes' | 'timeline';
function Detail({ c }: { c: Customer }) {
  const can = useCan();
  const go = useNavigate();
  const confirm = useConfirm();
  const [tab, setTab] = useState<Tab>(can('tickets.view') ? 'tickets' : c.followUps ? 'followups' : 'timeline');
  const origins = c.leads?.filter((l) => l.kind === 'NEW_BUSINESS') ?? [], further = c.leads?.filter((l) => l.kind !== 'NEW_BUSINESS') ?? [];
  const [dialog, setDialog] = useState<'edit' | 'ticket' | 'proposal' | null>(null);
  const active = c.status === 'ACTIVE';
  const toggle = useAction(() => api.patch(`/customers/${c.id}`, { status: active ? 'INACTIVE' : 'ACTIVE' }), { done: active ? 'Customer deactivated' : 'Customer activated' });
  const remove = useAction(() => api.del(`/customers/${c.id}`), { done: 'Customer deleted', onDone: () => void go('/customers', { replace: true }) });
  const askToggle = async () => { if (!active || (await confirm({ title: `Deactivate ${c.name}?`, body: 'Their tickets and history are kept. You can activate them again at any time.', confirm: 'Deactivate', danger: true }))) toggle.mutate(); };
  const askRemove = async () => { if (await confirm({ title: `Delete ${c.name}?`, body: 'This permanently removes the customer, their notes and timeline. It cannot be undone.', confirm: 'Delete customer', danger: true })) remove.mutate(); };
  const rows: [string, React.ReactNode][] = [
    ['Email', <a key="e" className="hover:underline" href={`mailto:${c.email}`}>{c.email}</a>], ['Phone', c.phone ? <a key="p" className="hover:underline" href={`tel:${c.phone.replace(/[^+\d]/g, '')}`}>{c.phone}</a> : '–'], ['SocialSell account ID', c.socialSellAccountId ?? '–'], ['Plan', c.plan || '–'], ['Purchased', fmtDay(c.purchaseDate)],
    ['Account manager', c.accountManager?.name ?? '–'], ['Added', `${fmtDate(c.createdAt)}${c.createdBy ? ` by ${c.createdBy.name}` : c.source === 'SOCIALSELL' ? ' from SocialSell' : ''}`],
    ...(c.lastSyncedAt ? [['Last synced', <Ago key="s" d={c.lastSyncedAt} />] as [string, React.ReactNode]] : []),
    ...(origins.length ? [['From lead', <span key="l">{origins.map((l, i) => <span key={l.id}>{i > 0 && ', '}<Link className="link num" to={`/leads/${l.number}`}>{l.number}</Link>{l.owner && ` (${l.owner.name})`}</span>)}</span>] as [string, React.ReactNode]] : []),
  ];
  return (
    <>
      <PageHeader back={{ to: '/customers', label: 'Customers' }} title={c.name} sub={<span className="flex flex-wrap items-center gap-2.5">{c.company && <span>{c.company}</span>}<ActiveBadge active={active} /></span>}
        actions={<>
          {can('customers.delete') && !c.tickets.length && !c.proposals.length && <Button icon={Trash2} onClick={() => void askRemove()}>Delete</Button>}
          {can('customers.edit') && <><Button icon={Power} busy={toggle.isPending} onClick={() => void askToggle()}>{active ? 'Deactivate' : 'Activate'}</Button><Button icon={Pencil} onClick={() => setDialog('edit')}>Edit</Button></>}
          {can('tickets.create') && <Button kind="primary" icon={Plus} onClick={() => setDialog('ticket')}>New ticket</Button>}
        </>} />
      <div className="space-y-6">
        <section aria-label="Details" className="border-y border-line py-5">
          <dl className="grid grid-cols-1 gap-x-8 gap-y-4 min-[420px]:grid-cols-2 lg:grid-cols-4">{rows.map(([k, v]) => <div key={k} className="min-w-0"><dt className="text-sm text-muted">{k}</dt><dd className="break-words">{v}</dd></div>)}</dl>
          {c.notes && <div className="mt-4"><p className="text-sm text-muted">Notes</p><p className="max-w-[72ch] break-words whitespace-pre-wrap">{c.notes}</p></div>}
        </section>
        <section className="min-w-0">
          <div><Tabs value={tab} onChange={setTab} tabs={[
            ...(can('tickets.view') ? [{ key: 'tickets' as const, label: 'Requests', count: c.tickets.length }] : []), ...(can('services.view') ? [{ key: 'services' as const, label: 'Services offered', count: c.proposals.length }] : []),
            ...(c.followUps ? [{ key: 'followups' as const, label: 'Follow-ups', count: c.followUps.filter((x) => !x.completedAt).length }] : []), ...(can('leads.view') ? [{ key: 'sales' as const, label: 'Further sales', count: further.length }] : []),
            ...(c.progress ? [{ key: 'progress' as const, label: 'Requests and proposals', count: c.progress.requests.length + c.progress.proposals.length }] : []),
            ...(can('customers.internal_notes') ? [{ key: 'notes' as const, label: 'Internal notes' }] : []), { key: 'timeline', label: 'Timeline' },
          ]} /></div>
          {tab === 'tickets' && (c.tickets.length ? (
            <div className="scroll-x"><table className="w-full"><thead><tr><th className="th">Ticket</th><th className="th">Priority</th><th className="th">Status</th><th className="th">Assigned to</th><th className="th">Created</th></tr></thead><tbody>{c.tickets.map((t) => (
              <RowLink key={t.id} to={`/tickets/${t.number}`}><td className="td min-w-52"><Link to={`/tickets/${t.number}`} className="block font-medium break-words">{t.subject}</Link><span className="num text-sm text-muted">{t.number} · {CATEGORY_LABEL[t.category]}</span></td><td className="td"><PriorityBadge p={t.priority} /></td><td className="td"><StatusBadge s={t.status} /></td><td className="td whitespace-nowrap">{t.assignee?.name ?? <span className="text-faint">Unassigned</span>}</td><td className="td whitespace-nowrap text-muted">{fmtDate(t.createdAt)}</td></RowLink>
            ))}</tbody></table></div>
          ) : <Empty icon={Inbox} title="No requests yet" />)}
          {tab === 'services' && <>
            {can('services.create') && <div className="flex justify-end py-3"><Button sm icon={FilePlus2} onClick={() => setDialog('proposal')}>Offer a service</Button></div>}
            {c.proposals.length ? <ul>{c.proposals.map((p) => <li key={p.id} className="border-b border-line"><Link to={`/services?proposal=${p.id}`} className="row flex flex-wrap items-center justify-between gap-3 py-3"><span className="min-w-0"><span className="block font-medium break-words">{p.title}</span><span className="num text-sm text-muted">{p.number} · {money(p.estimatedPrice, p.currency)}{p.estimatedDays ? ` · ${p.estimatedDays} days` : ''}</span></span><ProposalBadge s={p.status} /></Link></li>)}</ul> : <Empty icon={FileText} title="No services offered yet" />}
          </>}
          {tab === 'followups' && c.followUps && <FollowUps c={c} items={c.followUps} />}
          {tab === 'sales' && <Opportunities c={c} items={further} />}
          {tab === 'progress' && c.progress && <Progress p={c.progress} />}
          {tab === 'notes' && <Notes id={c.id} />}
          {tab === 'timeline' && <History id={c.id} />}
        </section>
      </div>
      {dialog === 'edit' && <CustomerForm customer={c} onClose={() => setDialog(null)} />}
      {dialog === 'ticket' && <NewTicket customer={c} onClose={() => setDialog(null)} />}
      {dialog === 'proposal' && <ProposalForm customer={c} onClose={() => setDialog(null)} />}
    </>
  );
}

function History({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  return <Load q={useGet<Page<ActivityItem>>(`/customers/${id}/timeline?page=${page}`, { keep: true })}>{(d) => <div className="pt-5"><Timeline items={d.items} /><Pager {...d} onPage={setPage} /></div>}</Load>;
}

function Notes({ id }: { id: string }) {
  const q = useGet<{ id: string; body: string; createdAt: string; author: { name: string } }[]>(`/customers/${id}/notes`);
  const [body, setBody] = useState('');
  const add = useAction(() => api.post(`/customers/${id}/notes`, { body }), { done: 'Note added', onDone: () => setBody('') });
  return (
    <div className="max-w-3xl py-5">
      <p className="mb-3 flex items-center gap-2 text-sm text-muted"><Lock size={14} />Only your team can see these. They are never sent to the customer.</p>
      <form className="mb-4" onSubmit={(e) => { e.preventDefault(); if (body.trim()) add.mutate(); }}><textarea aria-label="Internal note" className="input note" rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Write a note for your team" /><div className="mt-2 flex justify-end"><Button kind="primary" type="submit" busy={add.isPending} disabled={!body.trim()}>Add note</Button></div></form>
      <Load q={q} rows={3}>{(l) => <ol className="space-y-3">{l.map((n) => <li key={n.id} className="note px-4 py-3"><p className="text-sm"><span className="font-medium">{n.author.name}</span> <span className="text-muted">· <Ago d={n.createdAt} /></span></p><p className="break-words whitespace-pre-wrap">{n.body}</p></li>)}</ol>}</Load>
    </div>
  );
}
