import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Archive, Blocks, CreditCard, Download, FilePlus2, FileText, Lock, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { PROPOSAL_LABEL, PROPOSAL_STATUSES, type ProposalStatus } from '@sscc/shared';
import { api, useAction, useGet, withQuery, type Customer, type Page, type PaymentInfo, type PaymentRow, type Proposal, type Service, type TicketCharge } from '../api.ts';
import { CustomerPicker } from '../components/CustomerPicker.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { dayEnd, dayStart, timeZone, useFilters } from '../filters.ts';
import { useCan, useMe } from '../session.tsx';
import { ActiveBadge, Ago, Button, cx, CurrencySelect, DateFilter, Dialog, Empty, Field, fmtDate, FormDialog, Load, money, PageHeader, Pager, PaymentBadge, ProposalBadge, SearchBox, Tag, toast, useConfirm, useLastPage, Views } from '../ui.tsx';

export function Services() {
  const can = useCan();
  const me = useMe();
  const f = useFilters();
  const seesPayments = me.isAdmin || can('services.manage');
  const tab = f.get('tab') === 'catalogue' ? 'catalogue' : f.get('tab') === 'payments' && seesPayments ? 'payments' : 'proposals';
  const [adding, setAdding] = useState<'proposal' | 'service' | null>(null);
  return (
    <>
      <PageHeader title="Services & extensions" actions={<>{tab === 'catalogue' ? can('services.manage') && <Button kind="primary" icon={Plus} onClick={() => setAdding('service')}>Add service</Button> : can('services.create') && can('customers.view') && <Button kind="primary" icon={FilePlus2} onClick={() => setAdding('proposal')}>New proposal</Button>}</>} />
      <Views label="Services" value={tab} onChange={(t) => f.set({ tab: t === 'proposals' ? '' : t, q: '', status: '', page: '' })} items={[{ key: 'proposals', label: 'Proposals' }, ...(seesPayments ? [{ key: 'payments' as const, label: 'Payments' }] : []), { key: 'catalogue', label: 'Service catalogue' }]} />
      <section className="min-w-0">{tab === 'proposals' ? <Proposals /> : tab === 'payments' ? <Payments /> : <Catalogue />}</section>
      {adding === 'proposal' && <ProposalForm onClose={() => setAdding(null)} onCreated={(id) => f.set({ proposal: id }, true)} />}
      {adding === 'service' && <ServiceForm onClose={() => setAdding(null)} />}
      {f.get('proposal') && <ProposalView id={f.get('proposal')} onClose={() => f.set({ proposal: '' }, true)} />}
    </>
  );
}

function Proposals() {
  const f = useFilters();
  const me = useMe();
  const deleted = f.get('status') === 'deleted';
  const q = useGet<Page<Proposal> & { counts: Partial<Record<ProposalStatus, number>> }>(withQuery('/proposals', { page: f.get('page') || 1, q: f.get('q'), status: deleted ? '' : f.get('status'), payment: f.get('payment'), deleted: deleted ? 'true' : '' }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const setQ = useCallback((v: string) => f.set({ q: v }), [f.set]);
  return (
    <>
      <div className="filters flex flex-wrap gap-2">
        <SearchBox className="w-full sm:w-auto sm:flex-1" value={f.get('q')} onChange={setQ} placeholder="Search by number, title or customer" />
        <select aria-label="Status" className="input sm:!w-48" value={f.get('status')} onChange={(e) => f.set({ status: e.target.value })}><option value="">Any status</option>{PROPOSAL_STATUSES.map((s) => <option key={s} value={s}>{PROPOSAL_LABEL[s]}{q.data && !deleted ? ` (${q.data.counts[s] ?? 0})` : ''}</option>)}<option value="deleted">Deleted</option></select>
        <select aria-label="Payment" className="input sm:!w-48" value={f.get('payment')} onChange={(e) => f.set({ payment: e.target.value })}><option value="">Any payment</option><option value="paid">Paid (verified)</option><option value="unpaid">Unpaid (accepted, not paid)</option></select>
        {me.permissions.includes('services.sync') && <SyncToSocialSell />}
      </div>
      <Load q={q}>{(d) => !d.items.length ? <Empty icon={FileText} title={f.get('q') || f.get('status') || f.get('payment') ? 'No proposals match' : 'No proposals yet'}>{!(f.get('q') || f.get('status') || f.get('payment')) && 'Offer a customer an integration, automation or custom feature.'}</Empty> : (
        <>
          <ul className="ledger">{d.items.map((p) => (
            <li key={p.id} className="border-b border-line"><button className="row grid w-full items-center gap-x-6 gap-y-1.5 py-3 text-left sm:grid-cols-[minmax(0,1fr)_150px_140px]" onClick={() => f.set({ proposal: p.id }, true)}>
              <span className="min-w-0"><span className="block truncate font-medium">{p.title}</span><span className="block truncate text-sm text-muted"><span className="num">{p.number}</span> · {p.customer.name}{p.ticket && ` · ${p.ticket.number}`}</span></span>
              <span className="num"><span className="block">{money(p.estimatedPrice, p.currency)}</span><span className="text-sm text-muted">{p.estimatedDays ? `${p.estimatedDays} days` : fmtDate(p.createdAt)}</span></span>
              <span>{p.deletedAt ? <span className="inline-flex items-center gap-2 text-sm text-muted"><Archive size={12} />Deleted</span> : <ProposalBadge s={p.status} />}</span>
            </button></li>
          ))}</ul>
          <Pager {...d} onPage={(n) => f.set({ page: String(n) }, true)} />
        </>
      )}</Load>
    </>
  );
}

const ACTION: Record<ProposalStatus, string> = { DRAFT: 'Move back to draft', SENT: 'Mark as sent', ACCEPTED: 'Mark as accepted', REJECTED: 'Mark as rejected', IN_PROGRESS: 'Start work', DELIVERED: 'Mark as delivered', CANCELLED: 'Cancel proposal' };

export function ProposalView({ id: given, onClose }: { id: string; onClose: () => void }) {
  // Making a new version of a decided proposal carries on with that version.
  const [next, setNext] = useState<{ after: string; id: string } | null>(null);
  const id = next?.after === given ? next.id : given;
  const q = useGet<Proposal>(`/proposals/${id}`);
  const me = useMe();
  const confirm = useConfirm();
  const can = useCan();
  const [editing, setEditing] = useState(false);
  const move = useAction((status: ProposalStatus) => api.put<{ id: string; number: string; created: boolean }>(`/proposals/${id}/status`, { status }), { onDone: (r) => {
    if (r.id === id) { toast.success('Proposal updated'); return; }
    toast.success(r.created ? `${r.number} created as a new draft` : `${r.number} is the draft already made from this proposal`);
    setNext({ after: given, id: r.id });
  } });
  const go = async (s: ProposalStatus, p: Proposal) => {
    const inSocialSell = p.socialSell.connected;
    if (s === 'DRAFT' && p.socialSell.decided && !(await confirm({ title: `Make a new version of ${p.number}?`, body: <>{p.number} was already {p.status === 'REJECTED' ? 'rejected' : 'decided'}, and SocialSell keeps that decision. A new draft with the same details is made for you to change and send. {p.number} stays as it is.</>, confirm: 'Make a new version' }))) return;
    // An answer or a delivery is final for the customer, so it is not recorded on a single click.
    if (s === 'ACCEPTED' && !(await confirm({ title: `Record that the customer accepted ${p.number}?`, body: <>Do this only if they told you so{inSocialSell ? ' outside SocialSell' : ''}. It is recorded as their answer, entered by you{p.estimatedPrice ? <>, and the price of {money(p.estimatedPrice, p.currency)} becomes payable</> : null}. It cannot be undone.</>, confirm: 'Mark as accepted' }))) return;
    if (s === 'REJECTED' && !(await confirm({ title: `Record that the customer rejected ${p.number}?`, body: <>Do this only if they told you so{inSocialSell ? ' outside SocialSell' : ''}. It is recorded as their answer, entered by you.{inSocialSell ? ' To make another offer afterwards, a new version is created.' : ''}</>, confirm: 'Mark as rejected' }))) return;
    if (s === 'DELIVERED' && !(await confirm({ title: `Mark ${p.number} as delivered?`, body: 'Do this once all of the work is finished. It cannot be undone.', confirm: 'Mark as delivered' }))) return;
    if (s === 'CANCELLED' && !(await confirm({ title: 'Cancel this proposal?', body: 'It stays in the list as Cancelled. If it was already sent, the customer will see it as cancelled.', confirm: 'Cancel proposal', danger: true }))) return;
    // Sending reaches the customer in SocialSell at once, so it is checked first.
    if (s === 'SENT' && inSocialSell && !(await confirm({ title: `Send ${p.number} to the customer?`, body: <>The customer sees it in SocialSell straight away, with the price of {money(p.estimatedPrice, p.currency)}. Check the details first; you can still cancel it later.</>, confirm: 'Send to customer' }))) return;
    move.mutate(s);
  };
  const remove = useAction(() => api.del(`/proposals/${id}`, { confirm: true }), { done: 'Proposal deleted' });
  const del = async (p: Proposal) => {
    const paid = p.payments?.some((x) => x.status === 'SUCCESSFUL');
    if (paid) { await confirm({ title: 'This proposal cannot be deleted', body: 'It has a completed payment. Refund the payment first, or cancel the proposal instead.', confirm: 'OK' }); return; }
    const pending = p.payments?.some((x) => x.status === 'PENDING');
    if (await confirm({
      title: `Delete ${p.number}?`,
      body: <>It will be removed from proposal lists{p.sentAt ? ' and the customer will no longer see it in SocialSell' : ''}. Its history and audit record are kept, and admins can still find it under Deleted. This is not the same as cancelling.{pending ? ' Its unfinished payment will no longer be offered.' : ''}</>,
      confirm: 'Delete proposal', danger: true,
    })) remove.mutate();
  };
  if (editing && q.data) return <ProposalForm proposal={q.data} ticket={can('services.create') ? undefined : q.data.ticket ?? undefined} onClose={() => setEditing(false)} />;
  return (
    <Dialog side title={q.data?.number ?? 'Proposal'} onClose={onClose}>
      <Load q={q}>{(p) => (
        <div className="space-y-7 p-6">
          <div><h3 className="mb-2 text-xl leading-snug font-semibold tracking-[-0.01em] break-words">{p.title}</h3><ProposalBadge s={p.status} /></div>
          {p.deletedAt && <p role="status" className="note flex items-center gap-2 px-3 py-2 text-sm"><Archive size={14} />Deleted by {p.deletedByName ?? 'someone'} <Ago d={p.deletedAt} />. Kept for the record; the customer no longer sees it.</p>}
          {(p.next.length > 0 || p.deletable) && <div className="flex flex-wrap gap-2">{p.next.map((s, i) => <Button key={s} sm kind={i === 0 && s !== 'DRAFT' ? 'primary' : undefined} disabled={move.isPending} onClick={() => void go(s, p)}>{s === 'SENT' && p.socialSell.connected ? 'Send to customer' : s === 'DRAFT' && p.socialSell.decided ? 'Make a new version' : ACTION[s]}</Button>)}{p.editable && p.status === 'DRAFT' && <Button sm icon={Pencil} onClick={() => setEditing(true)}>Edit</Button>}{p.deletable && <Button sm kind="ghost" icon={Trash2} busy={remove.isPending} onClick={() => void del(p)}>Delete</Button>}</div>}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 [&_dt]:text-sm [&_dt]:text-muted">
            <div><dt>Final price</dt><dd className="num font-medium">{money(p.estimatedPrice, p.currency)}</dd>{p.includedFees.length > 0 && <dd className="text-sm text-muted">Includes {p.includedFees.map((x) => `${x.name} (${money(x.amount, x.currency)})`).join(', ')}</dd>}</div>
            <div><dt>Delivery time</dt><dd className="num font-medium">{p.estimatedDays != null ? `${p.estimatedDays} days` : 'Not set'}</dd></div>
            <div><dt>Customer</dt><dd>{can('customers.view') ? <Link className="link" to={`/customers/${p.customer.id}`}>{p.customer.name}</Link> : p.customer.name}</dd></div>
            <div><dt>Ticket</dt><dd>{p.ticket ? can('tickets.view') ? <Link className="link" to={`/tickets/${p.ticket.number}`}>{p.ticket.number}</Link> : p.ticket.number : '–'}</dd></div>
            <div><dt>Service</dt><dd className="break-words">{p.service?.name ?? (p.customServiceName ? <>{p.customServiceName} <Tag>Custom</Tag></> : '–')}</dd></div>
            <div><dt>Created by</dt><dd>{p.createdBy.name}</dd></div>
          </dl>
          {p.description && <div><h4 className="mb-1 font-medium">Description</h4><p className="break-words whitespace-pre-wrap">{p.description}</p></div>}
          <Payments_ p={p} admin={me.permissions.includes('payments.refund')} />
          {!p.deletedAt && <SocialSellStatus p={p} />}
          <InternalNotes key={p.id} p={p} />
          <div><h4 className="mb-3 font-medium">History</h4><div><Timeline items={p.activity} /></div></div>
        </div>
      )}</Load>
    </Dialog>
  );
}

const UPDATE: Record<string, string> = { 'proposal.sent': 'Proposal sent', 'proposal.withdrawn': 'Withdrawn', 'proposal.status.updated': 'Status update', 'proposal.deleted': 'Deleted', 'proposal.payment.updated': 'Payment update' };

/** Payments for this proposal. The amount is the proposal's own; payments are made by the customer in SocialSell. */
function Payments_({ p, admin }: { p: Proposal; admin: boolean }) {
  const payable = p.status === 'ACCEPTED' || p.status === 'IN_PROGRESS' || p.status === 'DELIVERED';
  if (!p.payments || (!p.payments.length && !payable)) return null;
  return (
    <div><h4 className="mb-1 flex items-center gap-1.5 font-medium"><CreditCard size={14} />Payment</h4>
      {!p.payments.length
        ? <p className="text-sm text-muted">{!p.paymentsEnabled ? 'Online payment is not set up. An admin can see why under Settings → Payments.' : p.socialSell.connected ? 'Not paid yet. The customer can pay this accepted proposal in SocialSell.' : 'Not paid yet. This customer was added in CareBridge, so they cannot pay online.'}</p>
        : <PaymentList items={p.payments} admin={admin} />}
    </div>
  );
}

/**
 * Admins: refund a completed payment in full through the provider it was made with. Live Razorpay payments return
 * real money, so the confirmation says so.
 */
function RefundButton({ x }: { x: PaymentInfo }) {
  const confirm = useConfirm();
  const refund = useAction(() => api.post<{ status: 'processed' | 'pending' }>(`/payments/${x.id}/refund`, {}), { onDone: (r) => toast.success(r.status === 'processed' ? 'Refund recorded' : 'Refund requested; Razorpay will confirm it') });
  const left = (Number(x.amount) - Number(x.refundedAmount)).toFixed(2);
  const body = x.provider === 'mock'
    ? <>The mock provider refunds {money(left, x.currency)}. This is a simulated test payment: no money moves. The payment becomes Refunded here and in SocialSell.</>
    : x.mode === 'test'
      ? <>Razorpay refunds {money(left, x.currency)} in test mode (no real money). The payment becomes Refunded here and in SocialSell once Razorpay confirms it.</>
      : <><strong>This returns {money(left, x.currency)} of real money to the customer</strong> through Razorpay. It cannot be undone. The payment becomes Refunded here and in SocialSell once Razorpay confirms it.</>;
  return <Button sm kind={x.mode === 'live' ? 'danger' : undefined} busy={refund.isPending} onClick={async () => { if (await confirm({ title: `Refund ${money(left, x.currency)}?`, body, confirm: 'Refund', danger: x.mode === 'live' })) refund.mutate(); }}>Refund</Button>;
}
/** Test payments are always labelled as such; a simulated (mock) one never looks like a Razorpay payment. */
export const ProviderTag = ({ x }: { x: PaymentInfo }) => (
  x.provider === 'mock' ? <Tag>TEST PAYMENT · simulated</Tag>
  : x.mode === 'test' ? <Tag>TEST PAYMENT · {x.providerLabel} test mode</Tag>
  : <Tag>{x.providerLabel} · live</Tag>
);
const METHOD: Record<string, string> = { upi: 'UPI', card: 'Card', netbanking: 'Net banking', wallet: 'Wallet', emi: 'EMI', paylater: 'Pay later' };
export const paidWith = (x: Pick<PaymentInfo, 'method' | 'bank'>) => (x.method ? `${METHOD[x.method] ?? x.method}${x.bank ? ` (${x.bank})` : ''}` : null);

export function PaymentList({ items, admin }: { items: PaymentInfo[]; admin: boolean }) {
  return (
    <ul className="divide-y divide-line text-sm">{items.map((x) => (
      <li key={x.id} className="grid gap-x-3 gap-y-0.5 py-2 sm:grid-cols-[minmax(0,1fr)_auto]">
        <span className="num font-medium">{money(x.amount, x.currency)}{Number(x.refundedAmount) > 0 && x.status !== 'REFUNDED' && <span className="text-muted"> · {money(x.refundedAmount, x.currency)} refunded</span>}</span>
        <PaymentBadge s={x.status} />
        <span className="text-muted sm:col-span-2"><ProviderTag x={x} />{x.combined && <> <Tag>Paid with other charges</Tag></>} Order <span className="num">{x.orderId}</span>{x.paymentId && <> · Payment <span className="num">{x.paymentId}</span></>}{paidWith(x) && <> · {paidWith(x)}</>} · started <Ago d={x.createdAt} />{x.paidAt && <> · paid <Ago d={x.paidAt} /></>}</span>
        {x.failureReason && <span className="text-urgent-text sm:col-span-2">{x.failureReason}</span>}
        {admin && x.status === 'SUCCESSFUL' && <span className="sm:col-span-2"><RefundButton x={x} /></span>}
      </li>
    ))}</ul>
  );
}

/** Admins and people who manage proposals: every payment, newest first. */
type PaymentTotal = { currency: string; mode: 'test' | 'live'; collected: string; refunded: string; net: string; successful: number; refundedPayments: number };
function Payments() {
  const f = useFilters();
  const me = useMe();
  const from = f.get('from'), to = f.get('to');
  const filters = { status: f.get('status'), provider: f.get('provider'), kind: f.get('kind'), from: dayStart(from), to: dayEnd(to) };
  const q = useGet<Page<PaymentRow> & { enabled: boolean; summary?: PaymentTotal[] | null }>(withQuery('/payments', { page: f.get('page') || 1, ...filters }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const navigate = useNavigate();
  const dated = !!(from || to);
  return (
    <>
      <div className="filters flex flex-wrap gap-2">
        <select aria-label="Payment status" className="input sm:!w-48" value={f.get('status')} onChange={(e) => f.set({ status: e.target.value })}><option value="">Any status</option><option value="PAID">Paid</option><option value="PARTIALLY_REFUNDED">Partially refunded</option><option value="REFUNDED">Refunded</option><option value="PENDING">Pending</option><option value="FAILED">Failed</option>{f.get('status') === 'SUCCESSFUL' && <option value="SUCCESSFUL">Paid or partly refunded</option>}</select>
        <select aria-label="Payment type" className="input sm:!w-48" value={f.get('kind')} onChange={(e) => f.set({ kind: e.target.value })}><option value="">Any payment type</option><option value="proposal">Proposals</option><option value="fee">Ticket fees</option></select>
        <select aria-label="Payment provider" className="input sm:!w-48" value={f.get('provider')} onChange={(e) => f.set({ provider: e.target.value })}><option value="">Any provider</option><option value="mock">Mock payments</option><option value="razorpay">Razorpay</option></select>
        <label className="flex items-center gap-2 text-sm text-muted">From<DateFilter aria-label="From" className="input !w-38" value={from} max={to || undefined} onChange={(d) => f.set({ from: d })} /></label>
        <label className="flex items-center gap-2 text-sm text-muted">To<DateFilter aria-label="To" className="input !w-38" value={to} min={from || undefined} onChange={(d) => f.set({ to: d })} /></label>
      </div>
      {/* Below the filters, at the right edge of the list (full width on phones, like the filters). */}
      {(me.permissions.includes('payments.export') || me.permissions.includes('services.sync')) && <div className="mb-4 flex flex-wrap justify-end gap-2">{me.permissions.includes('services.sync') && <SyncPayments />}{me.permissions.includes('payments.export') && <a className="btn max-sm:w-full" href={withQuery('/api/payments/export', { ...filters, tz: timeZone() })} download><Download size={16} />Export CSV</a>}</div>}
      {me.isAdmin && q.data && <PaymentSummary totals={q.data.summary ?? null} dated={dated} />}
      <Load q={q}>{(d) => (
        <>
          {!d.enabled && <p className="note mb-3 px-3 py-2 text-sm">Online payment is off. An admin can see why under Settings → Payments.</p>}
          {!d.items.length ? (Object.values(filters).some(Boolean) ? <Empty icon={CreditCard} title="No payments match these filters" /> : <Empty icon={CreditCard} title="No payments yet">Customers pay accepted proposals and ticket fees from SocialSell.</Empty>) : (
            <>
              <ul className="ledger">{d.items.map((x) => (
                <li key={x.id} className="border-b border-line"><button className="row grid w-full items-center gap-x-6 gap-y-1.5 py-3 text-left sm:grid-cols-[minmax(0,1fr)_150px_140px]" onClick={() => (x.proposal ? f.set({ proposal: x.proposal.id }, true) : x.ticket && navigate(`/tickets/${x.ticket.number}`))}>
                  {x.proposal
                    ? <span className="min-w-0"><span className="block truncate font-medium">{x.proposal.title}</span><span className="block truncate text-sm text-muted"><span className="num">{x.proposal.number}</span> · {x.customer.name} · <span className="num">{x.paymentId ?? x.orderId}</span>{x.proposal.deleted && ' · proposal deleted'}</span><span className="mt-1 block"><ProviderTag x={x} /></span></span>
                    : <span className="min-w-0"><span className="block truncate font-medium">{x.fee?.name} <span className="font-normal text-muted">· ticket fee</span></span><span className="block truncate text-sm text-muted"><span className="num">{x.fee?.number}</span>{x.ticket && <> · <span className="num">{x.ticket.number}</span></>} · {x.customer.name} · <span className="num">{x.paymentId ?? x.orderId}</span></span><span className="mt-1 block"><ProviderTag x={x} /></span></span>}
                  <span className="num"><span className="block">{money(x.amount, x.currency)}</span><span className="text-sm text-muted">{fmtDate(x.paidAt ?? x.createdAt)}</span></span>
                  <span><PaymentBadge s={x.status} />{x.status === 'SUCCESSFUL' && Number(x.refundedAmount) > 0 && <span className="block text-sm text-muted">{money(x.refundedAmount, x.currency)} refunded</span>}</span>
                </button></li>
              ))}</ul>
              <Pager {...d} onPage={(n) => f.set({ page: String(n) }, true)} />
            </>
          )}
        </>
      )}</Load>
    </>
  );
}

/** Admins: sends SocialSell the records of completed payments again. Nothing is ordered or charged. Shows what first. */
function SyncPayments() {
  const confirm = useConfirm();
  type R = { checked: number; queued: { number: string; status: string; amount: string; currency: string }[]; waiting: string[]; skipped: { number: string; reason: string }[] };
  const n = (x: number) => `${x} payment record${x === 1 ? '' : 's'}`;
  const check = useAction(() => api.post<R>('/payments/sync-socialsell', { dryRun: true }));
  const apply = useAction(() => api.post<R>('/payments/sync-socialsell', { dryRun: false }), { onDone: (r) => { if (r.queued.length) toast.success(`${n(r.queued.length)} on the way to SocialSell`); else toast.warn('Nothing was sent: everything is already on its way'); } });
  const run = async () => {
    const r = await check.mutateAsync().catch(() => null); // useAction says what went wrong
    if (!r) return;
    const skipped = !!r.skipped.length && <p className="mt-2">Skipped: {r.skipped.map((x) => `${x.number} (${x.reason})`).join('; ')}.</p>;
    if (!r.queued.length) { await confirm({ notice: true, confirm: 'Close', title: r.waiting.length ? 'Already on the way' : 'Nothing to send', body: <>{r.waiting.length ? `${n(r.waiting.length)} will reach SocialSell by themselves.` : 'No SocialSell customer has completed a payment yet.'}{skipped}</> }); return; }
    if (await confirm({ title: `Send ${n(r.queued.length)} to SocialSell?`, body: <><ul className="mb-2">{r.queued.map((x, i) => <li key={i}><span className="num">{x.number}</span> · {money(x.amount, x.currency)} · {x.status === 'REFUNDED' ? 'Refunded' : 'Paid'}</li>)}</ul>SocialSell updates its own record of each payment. Nobody is charged, no order is made, and the payments here do not change. The customer may be notified about a payment SocialSell did not know.{skipped}</>, confirm: 'Send records' })) apply.mutate();
  };
  return <Button className="max-sm:w-full" icon={RefreshCw} busy={check.isPending || apply.isPending} onClick={() => void run()}>Sync to SocialSell</Button>;
}

/**
 * Admins: what was collected and refunded for the filters. Collections count on their payment date, refunds on their
 * own date; pending and failed payments never count. One line per currency, test money apart from live money.
 */
function PaymentSummary({ totals, dated }: { totals: PaymentTotal[] | null; dated: boolean }) {
  if (!totals) return <p className="note mb-3 px-3 py-2 text-sm">Too many payments to total. Choose a period to see the totals.</p>;
  const Figure = ({ label, value, sub }: { label: string; value: string | number; sub?: string }) => <div className="py-3"><dt className="text-sm text-muted">{label}{sub && `, ${sub}`}</dt><dd className="num text-lg font-semibold tracking-[-0.01em]">{value}</dd></div>;
  const rows = totals.length ? totals : [null];
  return (
    <section aria-label="Payment totals" className="mb-4 divide-y divide-line border-b border-line">
      {rows.map((t) => (
        <div key={t ? `${t.currency}:${t.mode}` : 'none'}>
          {t && (totals.length > 1 || t.mode === 'test') && <p className="pt-3 text-sm font-medium">{t.currency}{t.mode === 'test' && <> <Tag>test</Tag></>}</p>}
          <dl className="grid grid-cols-2 gap-x-6 sm:grid-cols-4 lg:grid-cols-6">
            <Figure label="Total collected" sub={dated ? 'paid in this period' : undefined} value={t ? money(t.collected, t.currency) : '0'} />
            <Figure label="Total refunded" sub={dated ? 'refunded in this period' : undefined} value={t ? money(t.refunded, t.currency) : '0'} />
            <Figure label="Net" sub="collected less refunded" value={t ? money(t.net, t.currency) : '0'} />
            <Figure label="Successful payments" value={t?.successful ?? 0} />
            <Figure label="Refunded payments" sub="fully or partly" value={t?.refundedPayments ?? 0} />
          </dl>
        </div>
      ))}
    </section>
  );
}

/** Admins: sends SocialSell the sent proposals it does not have (or whose latest status it missed). Shows what first. */
function SyncToSocialSell() {
  const confirm = useConfirm();
  type R = { checked: number; queued: { number: string; sent: boolean; status: boolean }[]; waiting: string[]; skipped: { number: string; reason: string }[] };
  const n = (x: number) => `${x} proposal${x === 1 ? '' : 's'}`;
  const check = useAction(() => api.post<R>('/proposals/sync-socialsell', { dryRun: true }));
  const apply = useAction(() => api.post<R>('/proposals/sync-socialsell', { dryRun: false }), { onDone: (r) => {
    // Checked again when sending: what it says is what was really queued.
    if (r.queued.length) toast.success(`${n(r.queued.length)} on the way to SocialSell`);
    else toast.warn('Nothing was sent: nothing needs sending any more');
  } });
  const run = async () => {
    const r = await check.mutateAsync().catch(() => null); // useAction says what went wrong
    if (!r) return;
    const skipped = r.skipped.length ? <p className="mt-2">Skipped: {r.skipped.map((x) => `${x.number} (${x.reason})`).join('; ')}.</p> : null;
    if (!r.queued.length) {
      const there = r.checked - r.waiting.length - r.skipped.length;
      await confirm({ notice: true, confirm: 'Close', title: r.skipped.length ? 'Nothing could be sent' : r.waiting.length ? 'Already on the way' : 'SocialSell is up to date', body: <>
        {!r.checked ? 'No proposal has been sent to a SocialSell customer yet.' : <>Checked {n(r.checked)} sent to SocialSell customers. {there > 0 && <>SocialSell has already received {there === r.checked ? (there === 1 ? 'it' : `all ${there}`) : there}. </>}{r.waiting.length > 0 && <>On the way, delivered automatically: {r.waiting.join(', ')}. </>}{!r.skipped.length && 'Nothing needs to be sent.'}</>}{skipped}
      </> });
      return;
    }
    if (await confirm({ title: `Send ${r.queued.length} proposal${r.queued.length === 1 ? '' : 's'} to SocialSell?`, body: <>{r.queued.map((x) => x.number).join(', ')} {r.queued.length === 1 ? 'is' : 'are'} missing or out of date in SocialSell. Each goes only to its own customer's installation; nothing is duplicated and internal notes are never sent.{skipped}</>, confirm: 'Send' })) apply.mutate();
  };
  return <Button icon={RefreshCw} busy={check.isPending || apply.isPending} onClick={() => void run()}>Sync to SocialSell</Button>;
}

/** Delivery through SocialSell and the customer's response. Staff decisions stay available either way. */
function SocialSellStatus({ p }: { p: Proposal }) {
  const s = p.socialSell;
  const waiting = p.status === 'SENT';
  const records = p.next.includes('ACCEPTED');
  if (!s.connected) {
    return (
      <div><h4 className="mb-1 font-medium">Customer response</h4>
        <p className="text-sm text-muted">This customer was added in CareBridge, not SocialSell, so proposals cannot be delivered to them there. Share it another way{!waiting ? '' : records ? ', then record their answer with Mark as accepted or Mark as rejected' : '; an admin records their answer'}.</p>
      </div>
    );
  }
  const d = s.decision;
  // The newest copy of the proposal itself, to offer sending it again when it did not arrive (or was never sent).
  const latest = s.deliveries.find((x) => x.type === 'proposal.sent');
  const canResend = p.editable && waiting && !!s.installation?.canReceive && (latest?.status !== 'DELIVERED' || s.notShown);
  return (
    <div className="space-y-3">
      <h4 className="font-medium">SocialSell</h4>
      <dl className="grid gap-y-2 text-sm [&_dt]:text-muted sm:grid-cols-[140px_minmax(0,1fr)]">
        <dt>Customer response</dt>
        <dd>{d && p.status !== 'SENT' && p.status !== 'DRAFT'
          ? <>{d.status === 'ACCEPTED' ? 'Accepted' : 'Rejected'} {d.by === 'customer' ? 'by the customer in SocialSell' : <>· recorded by {d.name}</>} · <Ago d={d.at} /></>
          : s.viewedAt ? <>Viewed in SocialSell <Ago d={s.viewedAt} />{waiting && ', no decision yet'}</>
          : waiting ? 'Not opened yet' : p.status === 'DRAFT' ? 'Not sent yet' : '–'}</dd>
        {s.installation && !s.installation.canReceive && <><dt>Delivery</dt><dd className="text-urgent-text">{s.installation.name} cannot receive updates right now (no update address, or the connection is turned off). Nothing is sent until it can.</dd></>}
      </dl>
      {records && <p className="text-sm text-muted">If the customer answers some other way, record it with Mark as accepted or Mark as rejected.</p>}
      {canResend && <ResendToSocialSell id={p.id} hint={s.notShown ? 'It was sent without a ticket before SocialSell supported that, so the customer may not see it.' : latest ? 'It has not reached SocialSell yet.' : 'It was marked as sent before proposals were delivered to SocialSell.'} />}
      {s.deliveries.length > 0 && (
        <ul className="divide-y divide-line text-sm">
          {s.deliveries.map((x, i) => (
            <li key={i} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5">
              <span>{UPDATE[x.type] ?? x.type} <Ago d={x.createdAt} className="text-faint" /></span>
              <span className={x.status === 'DELIVERED' ? 'text-good' : x.status === 'FAILED' ? 'text-urgent-text' : 'text-muted'}>
                {x.status === 'DELIVERED' ? <>Delivered {x.deliveredAt && <Ago d={x.deliveredAt} />}</> : x.status === 'FAILED' ? `Not delivered: ${x.lastError ?? 'gave up after retries'}` : x.attempts ? `Retrying (attempt ${x.attempts})${x.lastError ? `: ${x.lastError}` : ''}` : 'Waiting to be delivered'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Queues a fresh copy; SocialSell keeps one proposal per ID, so it never shows twice. */
function ResendToSocialSell({ id, hint }: { id: string; hint: string }) {
  const resend = useAction(() => api.post(`/proposals/${id}/resend`, {}), { done: 'Proposal queued for SocialSell' });
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="text-muted">{hint}</span>
      <Button sm busy={resend.isPending} onClick={() => resend.mutate()}>Send again to SocialSell</Button>
    </div>
  );
}

function InternalNotes({ p }: { p: Proposal }) {
  const [text, setText] = useState(p.internalNotes);
  const save = useAction(() => api.patch(`/proposals/${p.id}`, { internalNotes: text }), { done: 'Notes saved' });
  if (!p.editable && !p.internalNotes) return null;
  return (
    <div><h4 className="mb-1 flex items-center gap-1.5 font-medium"><Lock size={14} />Internal notes</h4>
      {p.editable ? <><textarea aria-label="Internal notes" className="input note" rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Never shown to the customer" />{text !== p.internalNotes && <Button sm className="mt-2" busy={save.isPending} onClick={() => save.mutate()}>Save notes</Button>}</> : <p className="note px-3 py-2 break-words whitespace-pre-wrap">{p.internalNotes}</p>}
    </div>
  );
}

/** What the ticket's customer asked for in SocialSell, to start the proposal from. */
interface Requested { service: { id: string; isActive: boolean } | null; customServiceName: string; customServiceDescription: string }
/** What a catalogue service fills in. A custom service fills in nothing: its price is always entered here. */
const fromService = (s?: Service, /** Its fixed price is charged on the ticket already, so it is not filled in again. */ charged = false) => ({ title: s?.name ?? '', description: s?.description ?? '', estimatedPrice: s?.basePrice && !charged ? String(Number(s.basePrice)) : '', estimatedDays: s?.estimatedDays != null ? String(s.estimatedDays) : '' });

export function ProposalForm({ onClose, onCreated, proposal, customer, ticket, requested }: { onClose: () => void; /** Called with the new draft's ID, to check and send it. */ onCreated?: (id: string) => void; proposal?: Proposal; customer?: { id: string; name: string }; ticket?: { id: string; number: string }; requested?: Requested }) {
  const me = useMe();
  const can = useCan();
  const [v, set] = useState({
    customerId: proposal?.customerId ?? customer?.id ?? '', ticketId: proposal?.ticketId ?? ticket?.id ?? '', serviceId: proposal?.serviceId ?? '', customServiceName: proposal?.customServiceName ?? requested?.customServiceName ?? '',
    title: proposal?.title ?? requested?.customServiceName ?? '', description: proposal?.description ?? requested?.customServiceDescription ?? '',
    estimatedPrice: proposal?.estimatedPrice ? String(Number(proposal.estimatedPrice)) : '', estimatedDays: proposal?.estimatedDays != null ? String(proposal.estimatedDays) : '', currency: proposal?.currency ?? me.settings.currency, internalNotes: proposal?.internalNotes ?? '',
  });
  const services = useGet<Service[]>('/services').data ?? [];
  // What the ticket charges beside this price. A fee is counted once: by itself, or as part of the price when ticked.
  const charges = useGet<TicketCharge[]>(v.ticketId ? `/proposals/fees?ticketId=${v.ticketId}` : null);
  const fees = v.ticketId ? charges.data ?? [] : [];
  const [picked, setPicked] = useState<{ ticketId: string; ids: string[] } | null>(null); // null: not touched
  const included = picked?.ticketId === v.ticketId ? picked.ids : proposal?.ticketId === v.ticketId ? proposal?.includedFees.map((f) => f.id) ?? [] : [];
  const fixed = (serviceId: string) => fees.some((f) => f.kind === 'FIXED_PRICE' && f.serviceId === serviceId);
  const owner = useGet<Customer>(!ticket && v.customerId && can('customers.view') ? `/customers/${v.customerId}` : null).data;
  const save = useAction(() => {
    const { customerId, ...rest } = v;
    // A custom service is named after the proposal unless it was given its own name.
    const body = { ...rest, customServiceName: v.serviceId ? '' : v.customServiceName.trim() || v.title.trim().slice(0, 160), estimatedPrice: v.estimatedPrice === '' ? null : v.estimatedPrice, estimatedDays: v.estimatedDays === '' ? null : v.estimatedDays, ...(picked?.ticketId === v.ticketId && { includedFeeIds: picked.ids }) };
    return proposal ? api.patch<{ id?: string }>(`/proposals/${proposal.id}`, body) : api.post<{ id?: string }>('/proposals', { customerId, ...body });
  }, { done: proposal ? 'Proposal updated' : 'Draft proposal created', quiet: true, onDone: (r) => { onClose(); if (!proposal && r.id) onCreated?.(r.id); } });
  const e = save.error?.fields ?? {};
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  // Choosing a service fills in whatever has not been typed: what is empty, or still as the service before filled it in.
  // So a catalogue price never stays behind on another service, or on a custom one.
  const pickService = (id: string) => set((o) => {
    const s = services.find((x) => x.id === id), was = fromService(services.find((x) => x.id === o.serviceId)), next = fromService(s, fixed(id));
    const fill = (k: keyof typeof was) => (!o[k] || o[k] === was[k] ? next[k] : o[k]);
    const estimatedPrice = fill('estimatedPrice');
    return { ...o, serviceId: id, title: fill('title'), description: fill('description'), estimatedDays: fill('estimatedDays'), estimatedPrice, ...(s && estimatedPrice && estimatedPrice === next.estimatedPrice && { currency: s.currency }) };
  });
  // The catalogue service the customer asked for is chosen once the catalogue has loaded, unless something was chosen before.
  const wanted = !proposal && requested?.service?.isActive ? requested.service.id : '';
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !wanted || !services.some((s) => s.id === wanted) || (v.ticketId && charges.isPending)) return;
    started.current = true;
    pickService(wanted);
  });
  return (
    <FormDialog title={proposal ? `Edit ${proposal.number}` : 'New proposal'} wide onClose={onClose} onSubmit={() => save.mutate()} submit={proposal ? 'Save changes' : 'Create draft'} busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Customer" required error={e.customerId && 'Choose a customer'}>{(p) => proposal || customer ? <input {...p} className="input" disabled value={(proposal?.customer ?? customer)!.name} /> : <CustomerPicker {...p} value={v.customerId} onChange={(id) => set((o) => ({ ...o, customerId: id, ticketId: '' }))} />}</Field>
        <Field label="Related ticket" error={e.ticketId}>{(p) => ticket ? <input {...p} className="input" disabled value={ticket.number} /> : <select {...p} className="input" value={v.ticketId} onChange={on('ticketId')}><option value="">None</option>{v.ticketId && !owner?.tickets.some((t) => t.id === v.ticketId) && <option value={v.ticketId}>{proposal?.ticket?.number}</option>}{owner?.tickets.map((t) => <option key={t.id} value={t.id}>{t.number} – {t.subject}</option>)}</select>}</Field>
        <Field label="Service" error={e.serviceId}>{(p) => <select {...p} className="input" value={v.serviceId} onChange={(x) => { started.current = true; pickService(x.target.value); }}><option value="">Other / Custom service</option>{services.filter((s) => s.isActive || s.id === v.serviceId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}</Field>
        {!v.serviceId && <Field label="Custom service name" hint="Leave empty to use the title" error={e.customServiceName}>{(p) => <input {...p} className="input" maxLength={160} value={v.customServiceName} onChange={on('customServiceName')} />}</Field>}
        <Field label="Title" required error={e.title}>{(p) => <input {...p} className="input" value={v.title} onChange={on('title')} />}</Field>
      </div>
      <Field label="Description and scope" hint="Shown to the customer" error={e.description}>{(p) => <textarea {...p} className="input" rows={5} value={v.description} onChange={on('description')} />}</Field>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Field label="Final price" hint={v.serviceId ? undefined : 'Custom services have no set price'} error={e.estimatedPrice}>{(p) => <input {...p} type="number" min={0} step="0.01" className="input num" value={v.estimatedPrice} onChange={on('estimatedPrice')} />}</Field>
        <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(c) => set({ ...v, currency: c })} />}</Field>
        <Field label="Delivery (days)" error={e.estimatedDays}>{(p) => <input {...p} type="number" min={0} className="input num" value={v.estimatedDays} onChange={on('estimatedDays')} />}</Field>
      </div>
      {fees.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium">Already on this ticket</legend>
          <p className="mb-2 text-sm text-muted">These are charged beside this price, in one payment. Tick one only if the final price above already contains it, so it is not charged twice.</p>
          <ul className="divide-y divide-line rounded-lg border border-line-strong">{fees.map((f) => {
            const elsewhere = f.includedIn && f.includedIn.id !== proposal?.id ? f.includedIn : null, fixedHere = f.paid || !!elsewhere;
            return (
              <li key={f.id}><label className={cx('flex items-start gap-3 px-3.5 py-2.5', !fixedHere && 'cursor-pointer')}>
                <input type="checkbox" className="mt-[3px] size-4 shrink-0" disabled={fixedHere} checked={!fixedHere && included.includes(f.id)} onChange={(x) => setPicked({ ticketId: v.ticketId, ids: x.target.checked ? [...included, f.id] : included.filter((id) => id !== f.id) })} />
                <span className="min-w-0 flex-1 break-words"><span className="font-medium">{f.name}</span><span className="block text-sm text-muted">{f.kind === 'FIXED_PRICE' ? 'Fixed price' : 'Additional fee'} · {f.paid ? 'already paid; enter only what is still to pay' : elsewhere ? `part of ${elsewhere.number}` : included.includes(f.id) ? 'included in the final price' : 'charged separately'}</span></span>
                <span className="num shrink-0 font-medium">{money(f.amount, f.currency)}</span>
              </label></li>
            );
          })}</ul>
          {e.includedFeeIds && <p className="mt-1.5 text-sm text-urgent-text">{e.includedFeeIds}</p>}
        </fieldset>
      )}
      <Field label="Internal notes" hint="Never shown to the customer" error={e.internalNotes}>{(p) => <textarea {...p} className="input note" rows={2} value={v.internalNotes} onChange={on('internalNotes')} />}</Field>
    </FormDialog>
  );
}

// ---------- Catalogue ----------
function Catalogue() {
  const can = useCan();
  const manage = can('services.manage');
  const confirm = useConfirm();
  const [edit, setEdit] = useState<Service | null>(null);
  const remove = useAction((s: Service) => api.del(`/services/${s.id}`), { done: 'Service deleted' });
  const ask = async (s: Service) => { if (await confirm({ title: `Delete "${s.name}"?`, body: 'It will no longer be available for new proposals, or in SocialSell.', confirm: 'Delete service', danger: true })) remove.mutate(s); };
  const me = useMe();
  const q = useGet<Service[]>('/services');
  return (<>
    {me.permissions.includes('services.sync') && !!q.data?.length && <div className="mt-4 mb-1 flex flex-wrap items-center justify-end gap-x-4 gap-y-2 [&>:first-child]:mr-auto"><CatalogueInSocialSell /><SyncCatalogue count={q.data.length} /></div>}
    <Load q={q}>{(l) => !l.length ? <Empty icon={Blocks} title="No services yet" /> : (
      <ul>{l.map((s) => (
        // Fixed columns (details | price | actions) so prices and icons line up in every row; on phones the details take the full width.
        <li key={s.id} className={cx('grid items-start gap-x-5 gap-y-2 border-b border-line py-4', manage ? 'grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_9rem_auto]' : 'grid-cols-1 sm:grid-cols-[minmax(0,1fr)_9rem]')}>
          <div className="col-span-full min-w-0 sm:col-span-1"><p className="flex flex-wrap items-center gap-2.5 font-medium">{s.name}{s.category && <Tag>{s.category}</Tag>}{!s.isActive && <ActiveBadge active={false} />}</p>{s.description && <p className="max-w-2xl text-muted">{s.description}</p>}</div>
          <p className="num min-w-0 break-words sm:text-right"><span className="block">{money(s.basePrice, s.currency)}</span><span className="block text-sm text-muted">{s.estimatedDays != null ? `${s.estimatedDays} days` : 'No delivery time'}</span></p>
          {manage && <div className="flex gap-1 justify-self-end"><Button sm kind="ghost" icon={Pencil} aria-label={`Edit ${s.name}`} onClick={() => setEdit(s)} />{!s._count?.proposals && !s._count?.tickets ? <Button sm kind="ghost" icon={Trash2} aria-label={`Delete ${s.name}`} onClick={() => void ask(s)} /> : <span aria-hidden className="btn btn-sm btn-icon invisible" />}</div>}
        </li>
      ))}{edit && <ServiceForm service={edit} onClose={() => setEdit(null)} />}</ul>
    )}</Load>
  </>);
}

/** Admins: how many of the current services each installation has confirmed. */
function CatalogueInSocialSell() {
  type I = { id: string; name: string; confirmed: number; waiting: number; failed: { name: string; error: string | null }[]; notSent: number };
  const q = useGet<{ services: number; installations: I[] }>('/services/sync-socialsell', { poll: 10_000 });
  // Those with something missing first; a long list is cut short.
  const list = (q.data?.installations ?? []).toSorted((a, b) => a.confirmed - b.confirmed);
  return <div className="min-w-0 text-sm text-muted">{list.slice(0, 3).map((i) => (
    <p key={i.id} className="break-words">{list.length > 1 && `${i.name}: `}SocialSell confirmed <span className="num">{i.confirmed} of {q.data!.services}</span> services{!!i.waiting && ` · ${i.waiting} on the way`}{!!i.notSent && ` · ${i.notSent} not confirmed`}{!!i.failed.length && <span className="text-urgent-text"> · {i.failed.length} failed: {i.failed.slice(0, 3).map((x) => x.name).join(', ')}{i.failed.length > 3 && '…'} ({i.failed[0]!.error})</span>}</p>
  ))}{list.length > 3 && <p>and {list.length - 3} more</p>}</div>;
}

/** Admins: SocialSell gets every change by itself; this sends all services again, e.g. after SocialSell was updated. */
function SyncCatalogue({ count }: { count: number }) {
  const confirm = useConfirm();
  const sync = useAction(() => api.post<{ services: number; installations: number; queued: number }>('/services/sync-socialsell'), { onDone: (r) => {
    if (!r.installations) toast.error('No SocialSell installation has an update URL yet. Add one under Settings → Companies.');
    else toast.success(r.queued ? 'The catalogue is on its way to SocialSell' : 'Every service is already on its way to SocialSell');
  } });
  return <Button icon={RefreshCw} busy={sync.isPending} onClick={async () => { if (await confirm({ title: 'Send the catalogue to SocialSell?', body: `Changes are sent by themselves. This sends all ${count} services again as they are now, active or not, to every connected SocialSell installation. Nothing is duplicated.`, confirm: 'Send catalogue' })) sync.mutate(); }}>Sync to SocialSell</Button>;
}

function ServiceForm({ service, onClose }: { service?: Service; onClose: () => void }) {
  const me = useMe();
  const [v, set] = useState({ name: service?.name ?? '', category: service?.category ?? '', description: service?.description ?? '', basePrice: service?.basePrice ? String(Number(service.basePrice)) : '', currency: service?.currency ?? me.settings.currency, estimatedDays: service?.estimatedDays != null ? String(service.estimatedDays) : '', isActive: service?.isActive ?? true });
  const save = useAction(() => { const body = { ...v, basePrice: v.basePrice === '' ? null : v.basePrice, estimatedDays: v.estimatedDays === '' ? null : v.estimatedDays }; return service ? api.patch(`/services/${service.id}`, body) : api.post('/services', body); }, { done: 'Service saved', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  return (
    <FormDialog title={service ? 'Edit service' : 'Add service'} onClose={onClose} onSubmit={() => save.mutate()} submit="Save service" busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Name" required error={e.name}>{(p) => <input {...p} className="input" value={v.name} onChange={on('name')} />}</Field>
      <Field label="Category" error={e.category}>{(p) => <input {...p} className="input" value={v.category} onChange={on('category')} placeholder="Integration, Automation, Development" />}</Field>
      <Field label="Description" error={e.description}>{(p) => <textarea {...p} className="input" rows={3} value={v.description} onChange={on('description')} />}</Field>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3"><Field label="Fixed price" error={e.basePrice}>{(p) => <input {...p} type="number" min={0} step="0.01" className="input num" value={v.basePrice} onChange={on('basePrice')} />}</Field><Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => set({ ...v, currency })} />}</Field><Field label="Delivery (days)" error={e.estimatedDays}>{(p) => <input {...p} type="number" min={0} className="input num" value={v.estimatedDays} onChange={on('estimatedDays')} />}</Field></div>
      <label className="flex items-center gap-2"><input type="checkbox" className="size-4" checked={v.isActive} onChange={(x) => set({ ...v, isActive: x.target.checked })} />Active: offered in new proposals and in SocialSell</label>
    </FormDialog>
  );
}
