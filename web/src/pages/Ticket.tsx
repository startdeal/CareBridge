import { useId, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { Building2, CircleCheckBig, ClipboardPen, UserRound, FilePlus2, Lock, Mail, MessageSquare, Pencil, Phone, Play, Plus, RotateCcw, Trash2, Wrench } from 'lucide-react';
import { CATEGORY_LABEL, isFinished, nextStatuses, PRIORITY_HELP, PROPOSAL_TICKET_STATUSES, STATUS_LABEL, TICKET_CATEGORIES, type Permission, type Priority, type TicketStatus } from '@sscc/shared';
import { api, ApiError, useAction, useGet, type Note, type Person, type Reply, type ReplyDelivery, type SupportFee, type Ticket, type TicketFee } from '../api.ts';
import { Expandable } from '../components/Expandable.tsx';
import { FileList, FilePicker, withFiles } from '../components/Files.tsx';
import { PrioritySwitch } from '../components/PrioritySwitch.tsx';
import { Timeline } from '../components/Timeline.tsx';
import { useCan, useMe } from '../session.tsx';
import { Ago, Avatar, Button, CurrencySelect, cx, DueBadge, Field, fmtTime, FormDialog, Load, money, PageHeader, PriorityBadge, ProposalBadge, StatusBadge, Tabs, Tag, toast, useConfirm } from '../ui.tsx';
import { PaymentList, ProposalForm, ProposalView } from './Services.tsx';

export function TicketPage() {
  const { ref } = useParams();
  const q = useGet<Ticket>(`/tickets/${encodeURIComponent(ref!)}`, { poll: 30_000 });
  return <Load q={q} rows={12}>{(t) => <Detail key={t.id} t={t} />}</Load>;
}

/** What a deleted ticket no longer allows. The server refuses these too; internal notes stay open. */
const CLOSED_BY_DELETION = new Set<Permission>(['tickets.edit', 'tickets.reply', 'tickets.assign', 'tickets.change_priority', 'tickets.change_status', 'tickets.propose', 'services.create']);
function useTicketCan(t: Ticket) {
  const can = useCan();
  return (p: Permission) => can(p) && !(t.deletedAt && CLOSED_BY_DELETION.has(p));
}

function Detail({ t }: { t: Ticket }) {
  const can = useTicketCan(t);
  const [tab, setTab] = useState<'conversation' | 'notes' | 'history'>('conversation');
  const [editing, setEditing] = useState(false);
  const done = isFinished(t.status);
  return (
    <>
      <PageHeader back={{ to: '/tickets', label: 'Tickets' }} title={t.subject}
        sub={<span className="flex flex-wrap items-center gap-x-4 gap-y-2"><span className="num">{t.number}</span><PriorityBadge p={t.priority} /><StatusBadge s={t.status} /><span>Opened <Ago d={t.createdAt} />{t.createdBy ? ` by ${t.createdBy.name}` : t.source === 'SOCIALSELL' ? ' from SocialSell' : ''}</span></span>}
        actions={can('tickets.edit') && <Button icon={Pencil} onClick={() => setEditing(true)}>Edit</Button>} />
      {t.deletedAt && (
        <p role="status" className="mb-7 flex items-start gap-2.5 rounded-md bg-sunken px-5 py-4">
          <Trash2 size={16} className="mt-1 shrink-0 text-muted" />
          <span>Deleted in SocialSell on {fmtTime(t.deletedAt)}. The customer can no longer see it, so it is read-only. Internal notes can still be added.</span>
        </p>
      )}
      <div className="grid items-start gap-x-10 gap-y-7 xl:grid-cols-[minmax(0,1fr)_320px]">
        {/* On small screens both columns dissolve into one: request, controls, conversation, customer. */}
        <div className="contents xl:block xl:min-w-0 xl:space-y-8">
          <section className="order-1 min-w-0">
            <h2 className="sr-only">Request</h2>
            <Expandable text={t.description} lines={12} className="max-w-[70ch] leading-relaxed" />
            {t.attachments.length > 0 && <div className="mt-5"><h3 className="mb-2 text-sm font-medium text-muted">Attachments ({t.attachments.length})</h3><FileList files={t.attachments} ticketId={t.id} showSource /></div>}
          </section>
          {t.resolution && (
            <section className="order-1 min-w-0 rounded-md bg-accent-soft px-5 py-4"><h2 className="mb-1 flex items-center gap-2 !text-base"><CircleCheckBig size={16} className="text-accent" />Resolution</h2><Expandable text={t.resolution} lines={6} /></section>
          )}
          <section className="order-3 min-w-0">
            <div><Tabs value={tab} onChange={setTab} tabs={[
              { key: 'conversation', label: 'Conversation', count: t.replies.length },
              ...(t.notes ? [{ key: 'notes' as const, label: 'Internal notes', count: t.notes.length }] : []),
              { key: 'history', label: 'History', count: t.activity.length },
            ]} /></div>
            {/* The composers stay in place behind the other tabs, so nothing typed is lost by looking something up. */}
            {tab === 'conversation' && <>
              {t.replies.length ? <ol>{t.replies.map((r) => <Message key={r.id} r={r} t={t} />)}</ol> : <p className="py-6 text-muted">No messages yet.</p>}
              {can('tickets.reply') && isEnded(t) && <p className="py-6 text-muted">This ticket is {STATUS_LABEL[t.status].toLowerCase()}. Reopen it to continue the conversation.</p>}
            </>}
            {can('tickets.reply') && !isEnded(t) && <div hidden={tab !== 'conversation'}><Composer key={t.id} t={t} kind="reply" /></div>}
            {tab === 'notes' && t.notes && <>
              <p className="flex items-center gap-2 py-4 text-sm text-muted"><Lock size={14} />Only your team can see these. They are never sent to the customer.</p>
              {t.notes.length > 0 && <ol className="space-y-3 pb-3">{t.notes.map((n) => <NoteItem key={n.id} n={n} t={t} />)}</ol>}
            </>}
            {t.notes && <div hidden={tab !== 'notes'}><Composer key={t.id} t={t} kind="note" /></div>}
            {tab === 'history' && <div className="pt-5"><Timeline items={t.activity} /></div>}
          </section>
        </div>
        <aside className="contents xl:sticky xl:top-[100px] xl:block xl:divide-y xl:divide-line xl:border-l xl:border-line xl:pl-8 xl:[&>section]:py-6 xl:[&>section:first-child]:pt-0">
          <Workflow t={t} done={done} />
          <CustomerCard t={t} />
          <Estimate t={t} />
          <Fees t={t} />
          {t.proposals && <Proposals t={t} />}
        </aside>
      </div>
      {editing && <EditTicket t={t} onClose={() => setEditing(false)} />}
    </>
  );
}

// ---------- Right column ----------
function Workflow({ t, done }: { t: Ticket; done: boolean }) {
  const can = useTicketCan(t);
  const me = useMe();
  const confirm = useConfirm();
  const go = useNavigate();
  const [resolving, setResolving] = useState(false);
  const people = useGet<Person[]>(can('tickets.assign') ? '/tickets/assignees' : null).data ?? [];
  const status = useAction((s: TicketStatus) => api.put(`/tickets/${t.id}/status`, { status: s }), { done: 'Status updated' });
  const priority = useAction((p: Priority) => api.put(`/tickets/${t.id}/priority`, { priority: p }), { done: 'Priority updated' });
  const assign = useAction((id: string) => api.put(`/tickets/${t.id}/assignee`, { assigneeId: id || null }), {
    done: 'Assignment updated',
    // Giving a ticket away can end one's own access to it: back to the list, rather than a page that no longer works.
    onDone: () => void api.get(`/tickets/${t.id}`).catch((e: unknown) => { if (e instanceof ApiError && e.status === 404) void go('/tickets'); }),
  });
  const reopen = useAction(() => api.post(`/tickets/${t.id}/reopen`), { done: 'Ticket reopened' });
  const options = nextStatuses(t.status).filter((s) => (s !== 'ASSIGNED' || t.assignee) && (can('services.view') || !PROPOSAL_TICKET_STATUSES.includes(s)));

  const pick = async (s: TicketStatus) => {
    if (s === 'COMPLETED') return setResolving(true);
    if (s === 'REJECTED' && !(await confirm({ title: 'Reject this ticket?', body: 'The customer will see that the request was rejected. You can reopen it later.', confirm: 'Reject ticket', danger: true }))) return;
    if (s === 'CLOSED' && !done && !(await confirm({ title: 'Close without completing?', body: 'This ticket has not been marked as completed. You can reopen it later.', confirm: 'Close ticket' }))) return;
    status.mutate(s);
  };
  const canStatus = can('tickets.change_status');
  return (
    <section className="order-2 space-y-5 max-xl:border-y max-xl:border-line max-xl:py-6">
      <Field label="Status">{(p) => canStatus && options.length ? (
        <select {...p} className="input" value={t.status} disabled={status.isPending} onChange={(e) => void pick(e.target.value as TicketStatus)}><option value={t.status}>{STATUS_LABEL[t.status]}</option>{options.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select>
      ) : <div><StatusBadge s={t.status} /></div>}</Field>
      {canStatus && (done
        ? <Button className="w-full" icon={RotateCcw} busy={reopen.isPending} onClick={() => reopen.mutate()}>Reopen ticket</Button>
        : <div className="flex flex-wrap gap-2">
          {options.includes('IN_PROGRESS') && <Button className="flex-1" icon={Play} busy={status.isPending} onClick={() => status.mutate('IN_PROGRESS')}>Start work</Button>}
          {options.includes('FIXED') && <Button className="flex-1" icon={Wrench} busy={status.isPending} onClick={() => status.mutate('FIXED')}>Mark as fixed</Button>}
          <Button kind="primary" className="flex-1" icon={CircleCheckBig} onClick={() => setResolving(true)}>Complete ticket</Button>
        </div>)}
      <Field label="Priority">{(p) => can('tickets.change_priority') ? <PrioritySwitch id={p.id} value={t.priority} disabled={priority.isPending} onChange={(x) => priority.mutate(x)} /> : <div><PriorityBadge p={t.priority} /><p className="mt-1 text-sm text-muted">{PRIORITY_HELP[t.priority]}</p></div>}</Field>
      <Field label="Assigned to">{(p) => can('tickets.assign') && !done ? (
        <>
          <select {...p} className="input" value={t.assignee?.id ?? ''} disabled={assign.isPending} onChange={(e) => assign.mutate(e.target.value)}><option value="">Unassigned</option>{t.assignee && !people.some((x) => x.id === t.assignee!.id) && <option value={t.assignee.id}>{t.assignee.name}</option>}{people.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
          {t.assignee?.id !== me.id && people.some((x) => x.id === me.id) && <button className="link mt-1 text-sm" onClick={() => assign.mutate(me.id)}>Assign to me</button>}
        </>
      ) : t.assignee ? <span className="flex items-center gap-2"><Avatar name={t.assignee.name} size={26} />{t.assignee.name}</span> : <span className="text-muted">Unassigned</span>}</Field>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm [&_dd]:text-right [&_dd]:break-words [&_dt]:text-muted">
        <dt>Category</dt><dd>{CATEGORY_LABEL[t.category]}</dd>
        {t.module && <><dt>Module</dt><dd>{t.module}</dd></>}
        <dt>Created</dt><dd>{fmtTime(t.createdAt)}</dd>
        {t.sla && <><dt>{t.sla.state === 'met' || t.sla.state === 'missed' ? 'Deadline' : 'Due'}</dt><dd>{fmtTime(t.sla.dueAt)}<DueBadge sla={t.sla} className="block" /></dd></>}
        {t.firstResponseAt && <><dt>First response</dt><dd>{fmtTime(t.firstResponseAt)}</dd></>}
        {t.resolvedAt && <><dt>Resolved</dt><dd>{fmtTime(t.resolvedAt)}</dd></>}
        {t.closedAt && <><dt>Closed</dt><dd>{fmtTime(t.closedAt)}</dd></>}
        {t.reopenCount > 0 && <><dt>Reopened</dt><dd>{t.reopenCount} {t.reopenCount === 1 ? 'time' : 'times'}</dd></>}
        {(t.externalRef ?? t.sourceTicketId) && <><dt>SocialSell ref</dt><dd>{t.externalRef ?? t.sourceTicketId}</dd></>}
      </dl>
      {resolving && <Resolve t={t} onClose={() => setResolving(false)} />}
    </section>
  );
}

function Resolve({ t, onClose }: { t: Ticket; onClose: () => void }) {
  const [text, setText] = useState(t.resolution);
  const save = useAction(() => api.put(`/tickets/${t.id}/status`, { status: 'COMPLETED', resolution: text }), { done: 'Ticket completed', onDone: onClose, quiet: true });
  return (
    <FormDialog title="Complete ticket" onClose={onClose} onSubmit={() => save.mutate()} submit="Complete ticket" busy={save.isPending}>
      <Field label="How was this resolved?" required error={save.error?.message} hint="The customer will be able to see this.">{(p) => <textarea {...p} className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} autoFocus />}</Field>
    </FormDialog>
  );
}

function CustomerCard({ t }: { t: Ticket }) {
  const c = t.customer;
  const line = (Icon: typeof Mail, text: ReactNode) => <p className="flex items-center gap-2 text-sm break-all"><Icon size={14} className="shrink-0 text-faint" />{text}</p>;
  return (
    <section className="order-4 space-y-2 max-xl:border-t max-xl:border-line max-xl:pt-6">
      <div className="flex items-center gap-3"><Avatar name={c.name} size={32} /><div className="min-w-0">{c.visible ? <Link to={`/customers/${c.id}`} className="block truncate font-medium hover:underline">{c.name}</Link> : <p className="truncate font-medium">{c.name}</p>}<p className="flex gap-1.5">{c.plan && <Tag>{c.plan}</Tag>}{c.status === 'INACTIVE' && <Tag>Inactive</Tag>}</p></div></div>
      {c.company && line(Building2, c.company)}
      {line(Mail, <a className="hover:underline" href={`mailto:${c.email}`}>{c.email}</a>)}
      {c.phone && line(Phone, <a className="hover:underline" href={`tel:${c.phone.replace(/[^+\d]/g, '')}`}>{c.phone}</a>)}
      {c.accountManager && line(UserRound, <>Account manager: {c.accountManager.name}</>)}
      {c.socialSellAccountId && <p className="text-sm text-muted">SocialSell account {c.socialSellAccountId}</p>}
    </section>
  );
}

/** A rough figure to share before any proposal. Shown to the customer in SocialSell as indicative, never as a quote. */
function Estimate({ t }: { t: Ticket }) {
  const can = useTicketCan(t);
  const me = useMe();
  const [editing, setEditing] = useState(false);
  const has = t.estimateAmount != null;
  const price = can('tickets.edit') && can('services.create');
  if (!has && !price) return null;
  return (
    <section className="order-4 max-xl:border-t max-xl:border-line max-xl:pt-6">
      <div className="flex items-center justify-between"><h2>Cost estimate</h2>{price && <Button sm icon={Pencil} onClick={() => setEditing(true)}>{has ? 'Change' : 'Add'}</Button>}</div>
      {has ? <>
        <p className="mt-1 num text-lg font-medium">{money(t.estimateAmount, t.estimateCurrency!)} <Tag>Indicative</Tag></p>
        {t.estimateNote && <p className="mt-1 text-sm break-words whitespace-pre-wrap">{t.estimateNote}</p>}
        <p className="mt-1 text-sm text-muted">{t.sourceTicketId ? 'Shown to the customer in SocialSell. ' : ''}Never charged: the customer pays an accepted proposal or a ticket fee. {t.estimateUpdatedBy && <>Set by {t.estimateUpdatedBy} </>}{t.estimateUpdatedAt && <Ago d={t.estimateUpdatedAt} />}</p>
      </> : <p className="mt-1 text-sm text-muted">Optional. A rough, non-binding figure for the customer before a formal proposal. It is never charged.</p>}
      {editing && <EstimateForm t={t} currency={t.estimateCurrency ?? me.settings.currency} onClose={() => setEditing(false)} />}
    </section>
  );
}

function EstimateForm({ t, currency, onClose }: { t: Ticket; currency: string; onClose: () => void }) {
  const confirm = useConfirm();
  const has = t.estimateAmount != null;
  const [v, set] = useState({ amount: has ? String(Number(t.estimateAmount)) : '', currency, note: t.estimateNote });
  const save = useAction((remove: boolean) => api.put(`/tickets/${t.number}/estimate`, { amount: remove ? null : Number(v.amount), currency: v.currency, note: remove ? '' : v.note }), { done: 'Estimate saved', quiet: true, onDone: onClose });
  // Left blank, there is nothing to save: an estimate is only ever removed with the button that says so.
  const [blank, setBlank] = useState(false);
  const e: Record<string, string> = { ...save.error?.fields, ...(blank && v.amount === '' && { amount: has ? 'Enter an amount, or use Remove estimate' : 'Enter an amount' }) };
  return (
    <FormDialog title={`Cost estimate for ${t.number}`} onClose={onClose} onSubmit={() => { if (v.amount === '') setBlank(true); else save.mutate(false); }} submit="Save estimate" busy={save.isPending}>
      <p className="text-sm text-muted">Shared with the customer{t.sourceTicketId ? ' in SocialSell' : ''}, marked as indicative. It is not a quote: the price they can accept and pay is set in a proposal.</p>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,11rem)] gap-4">
        <Field label="Estimated amount" required error={e.amount}>{(p) => <input {...p} type="number" min={0} step="0.01" className="input num" value={v.amount} onChange={(x) => set({ ...v, amount: x.target.value })} />}</Field>
        <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(c) => set({ ...v, currency: c })} />}</Field>
      </div>
      <Field label="Note for the customer" hint="Optional, e.g. what the figure covers" error={e.note}>{(p) => <textarea {...p} className="input" rows={2} maxLength={1000} value={v.note} onChange={(x) => set({ ...v, note: x.target.value })} />}</Field>
      {has && <Button kind="ghost" icon={Trash2} disabled={save.isPending} onClick={async () => { if (await confirm({ title: 'Remove this estimate?', body: `The customer${t.sourceTicketId ? ' in SocialSell' : ''} will no longer see it. You can add a new one later.`, confirm: 'Remove estimate', danger: true })) save.mutate(true); }}>Remove estimate</Button>}
    </FormDialog>
  );
}

/**
 * Fixed-price support: a fee from the admins' list, for the customer to pay in SocialSell. Custom work is priced with
 * an estimate and a proposal instead; only fees from the list can be applied here.
 */
function Fees({ t }: { t: Ticket }) {
  const can = useTicketCan(t);
  const [adding, setAdding] = useState(false);
  const canApply = can('services.create') && t.feesAllowed;
  if (!t.fees.length && !canApply) return null;
  return (
    <section className="order-5 max-xl:border-t max-xl:border-line max-xl:pt-6">
      <div className="flex items-center justify-between"><h2>Fees</h2>{canApply && <Button sm icon={Plus} onClick={() => setAdding(true)}>Apply fee</Button>}</div>
      {t.fees.length
        ? <ul className="mt-2 divide-y divide-line">{t.fees.map((f) => <FeeItem key={f.id} f={f} t={t} />)}</ul>
        : <p className="mt-1 text-sm text-muted">A fixed fee from your list, for the customer to pay in SocialSell. Custom work is priced with a proposal.</p>}
      {!t.paymentsEnabled && t.fees.some((f) => f.status === 'OPEN') && <p className="mt-1 text-sm text-muted">Online payment is not set up, so the customer cannot pay yet. An admin can see why under Settings → Payments.</p>}
      {adding && <ApplyFee t={t} onClose={() => setAdding(false)} />}
    </section>
  );
}

function FeeItem({ f, t }: { f: TicketFee; t: Ticket }) {
  const can = useTicketCan(t);
  const me = useMe();
  const confirm = useConfirm();
  const cancel = useAction(() => api.post(`/tickets/${t.number}/fees/${f.id}/cancel`, {}), { done: 'Fee cancelled' });
  const paid = f.payments.some((p) => p.status === 'SUCCESSFUL' || p.status === 'REFUNDED');
  const refunded = !f.payments.some((p) => p.status === 'SUCCESSFUL') && f.payments.some((p) => p.status === 'REFUNDED');
  const state = f.status === 'CANCELLED' ? `Cancelled${f.cancelledBy ? ` by ${f.cancelledBy}` : ''}` : refunded ? 'Refunded' : paid ? 'Paid' : f.payments.length ? 'Not paid yet' : 'Waiting for the customer to pay';
  const mayCancel = f.status === 'OPEN' && !paid && (can('services.manage') || (can('services.create') && f.createdById === me.id));
  return (
    <li className="py-2">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3"><span className="font-medium break-words">{f.name}</span><span className="num font-medium">{money(f.amount, f.currency)}</span></p>
      <p className="text-sm text-muted"><span className="num">{f.number}</span> · {state} · applied by {f.createdByName} <Ago d={f.createdAt} /></p>
      {f.payments.length > 0 && <PaymentList items={f.payments} admin={me.permissions.includes('payments.refund')} />}
      {mayCancel && <Button sm kind="ghost" icon={Trash2} busy={cancel.isPending} onClick={async () => { if (await confirm({ title: `Cancel ${f.number}?`, body: <>The customer will no longer be asked to pay {money(f.amount, f.currency)} for {f.name}.{f.payments.some((p) => p.status === 'PENDING') && ' The payment they started is closed.'}</>, confirm: 'Cancel fee', danger: true })) cancel.mutate(); }}>Cancel fee</Button>}
    </li>
  );
}

/**
 * The fees to choose from, one row each: name and description on the left, the amount on the right. Radio buttons in
 * the dialog itself (a native select's list opens outside it, at its own width), so long names and amounts stay
 * readable on small screens. The dialog scrolls when the list is long; its buttons stay in view.
 */
function FeePicker({ fees, value, error, onChange }: { fees: SupportFee[]; value: string; error?: string; onChange: (id: string) => void }) {
  const id = useId();
  return (
    <fieldset aria-describedby={error ? `${id}-e` : undefined} aria-invalid={!!error}>
      <legend className="mb-1.5 text-sm font-medium">Fee<span className="text-urgent-text"> *</span></legend>
      <div className={cx('divide-y divide-line overflow-hidden rounded-lg border', error ? 'border-urgent' : 'border-line-strong')}>
        {fees.map((f) => (
          <label key={f.id} className="flex cursor-pointer items-start gap-3 px-3.5 py-3 transition-colors hover:bg-hover has-[:checked]:bg-accent-soft has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-primary">
            <input type="radio" name={`${id}-fee`} value={f.id} checked={value === f.id} onChange={() => onChange(f.id)} className="mt-[3px] size-4 shrink-0 accent-[var(--primary)]" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium break-words">{f.name}</span>
              {f.description && <span className="mt-0.5 block text-sm break-words text-muted">{f.description}</span>}
            </span>
            <span className="num shrink-0 font-semibold whitespace-nowrap">{money(f.amount, f.currency)}</span>
          </label>
        ))}
      </div>
      {error && <p id={`${id}-e`} className="mt-1.5 text-sm text-urgent-text">{error}</p>}
    </fieldset>
  );
}

function ApplyFee({ t, onClose }: { t: Ticket; onClose: () => void }) {
  const me = useMe();
  const q = useGet<SupportFee[]>('/payments/fees');
  const [feeId, setFeeId] = useState('');
  const [missing, setMissing] = useState(false);
  const apply = useAction(() => api.post(`/tickets/${t.number}/fees`, { supportFeeId: feeId }), { done: 'Fee applied; the customer can pay it in SocialSell', quiet: true, onDone: onClose });
  const fees = (q.data ?? []).filter((f) => f.isActive);
  const chosen = fees.find((f) => f.id === feeId);
  // Only fees from the admins' list can be applied. With none in the list there is nothing to apply, so the dialog
  // says so instead of offering an Apply button that cannot do anything.
  const empty = q.isSuccess && !fees.length;
  return (
    <FormDialog title={`Apply a fee to ${t.number}`} onClose={onClose} onSubmit={() => { if (!chosen) { setMissing(true); return; } apply.mutate(); }} submit="Apply fee" busy={apply.isPending} disabled={!q.isSuccess || empty}>
      <p className="text-sm text-muted">The customer sees the fee on this ticket in SocialSell and can pay it there. For custom work, add an estimate and send a proposal instead.</p>
      {apply.error && <p role="alert" className="font-medium text-urgent-text">{apply.error.message}</p>}
      <Load q={q} rows={2}>{() => fees.length
        ? <FeePicker fees={fees} value={feeId} error={missing && !chosen ? 'Choose a fee to apply' : undefined} onChange={(id) => { setFeeId(id); setMissing(false); }} />
        : <p role="status" className="text-sm">There are no active fees in the fee list yet, so there is nothing to apply. {me.isAdmin
          ? <>Add one under <Link to="/settings?tab=payments" className="link">Settings → Payments → Ticket fees</Link>, then apply it here.</>
          : 'Ask an admin to add one under Settings → Payments → Ticket fees.'}</p>}</Load>
      {chosen && <p className="rounded-md bg-sunken px-3.5 py-2.5 text-sm">The customer will be asked to pay <span className="num font-semibold">{money(chosen.amount, chosen.currency)}</span> for {chosen.name} in SocialSell.</p>}
    </FormDialog>
  );
}

function Proposals({ t }: { t: Ticket }) {
  const can = useTicketCan(t);
  const me = useMe();
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState('');
  // Developers have no Services page, so theirs open here.
  const services = can('services.view');
  const technical = !can('services.create') && can('tickets.propose') && t.assignee?.id === me.id;
  const row = 'block w-full py-2 text-left hover:underline';
  return (
    <section className="order-5 max-xl:border-t max-xl:border-line max-xl:pt-6">
      <div className="flex flex-wrap items-center justify-between gap-2"><h2>{services ? 'Service proposals' : 'Proposals'}</h2>{(can('services.create') || technical) && <Button sm icon={FilePlus2} onClick={() => setAdding(true)}>{technical ? 'Create proposal' : 'Offer'}</Button>}</div>
      {t.proposals!.length ? <ul className="mt-2 divide-y divide-line">{t.proposals!.map((p) => {
        const body = <><span className="block font-medium break-words">{p.title}</span><span className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted"><ProposalBadge s={p.status} />{money(p.estimatedPrice, p.currency)}</span></>;
        return <li key={p.id}>{services ? <Link to={`/services?proposal=${p.id}`} className={row}>{body}</Link> : <button className={row} onClick={() => setOpen(p.id)}>{body}</button>}</li>;
      })}</ul> : <p className="mt-1 text-sm text-muted">{services ? 'Nothing offered on this ticket yet.' : 'You have not made a proposal for this ticket yet.'}</p>}
      {open && <ProposalView id={open} onClose={() => setOpen('')} />}
      {adding && <ProposalForm onClose={() => setAdding(false)} customer={t.customer} ticket={t} />}
    </section>
  );
}

// ---------- Conversation ----------
/** What happened to a staff reply after it was saved. Delivered means SocialSell has it, not that the customer read it. */
const DELIVERY: Record<ReplyDelivery, { text: string; className: string }> = {
  QUEUED: { text: 'Queued for SocialSell', className: 'text-muted' },
  DELIVERED: { text: 'Delivered to SocialSell', className: 'text-good' },
  FAILED: { text: 'Could not be delivered to SocialSell. The customer has not received it.', className: 'text-urgent-text' },
  NOT_SENT: { text: 'Saved in CareBridge only. The customer was not notified.', className: 'text-wait' },
};

function Message({ r, t }: { r: Reply; t: Ticket }) {
  const customer = r.authorType === 'CUSTOMER';
  return (
    <li className="border-b border-line py-5">
      <p className="mb-1.5 flex flex-wrap items-baseline gap-x-2">{r.recordedBy
        ? <><span className="font-medium break-words"><ClipboardPen size={15} className="mr-1.5 inline align-[-2px] text-muted" aria-hidden />Recorded by {r.recordedBy.name}</span><span className="text-sm break-words text-muted">Customer message from {r.authorName}</span></>
        : <><span className="font-medium break-words">{r.authorName}</span><span className={cx('text-sm', customer ? 'text-muted' : 'text-accent')}>{customer ? 'Customer' : 'Support'}</span></>}<Ago d={r.createdAt} className="ml-auto text-sm text-muted" /></p>
      <div className="min-w-0">
        <Expandable text={r.body} className="max-w-[70ch] leading-relaxed" />
        {r.attachments.length > 0 && <div className="mt-3"><FileList files={r.attachments} ticketId={t.id} /></div>}
        {r.delivery && <p className={cx('mt-2 text-sm', DELIVERY[r.delivery].className)}>{DELIVERY[r.delivery].text}</p>}
      </div>
    </li>
  );
}
const NoteItem = ({ n, t }: { n: Note; t: Ticket }) => (
  <li className="note px-4 py-3">
    <p className="mb-1 text-sm"><span className="font-medium">{n.author.name}</span> <span className="text-muted">· <Ago d={n.createdAt} /></span></p>
    <Expandable text={n.body} className="leading-relaxed" />
    {n.attachments.length > 0 && <div className="mt-3"><FileList files={n.attachments} ticketId={t.id} /></div>}
  </li>
);

/** What recording a customer's message does besides adding it, said before it is done (addReply in the API). */
const recordingEffect = (t: Ticket) => `The message will show as recorded by you and is not sent to ${t.customer.name}. ${
  t.status === 'COMPLETED' ? 'This ticket is completed: recording the message reopens it.'
    : t.status === 'WAITING_FOR_CUSTOMER' ? `The ticket stops waiting for the customer and moves to ${STATUS_LABEL[t.assignee ? 'IN_PROGRESS' : 'UNDER_REVIEW']}.`
      : 'The ticket status stays as it is.'}${t.sourceTicketId && (t.status === 'COMPLETED' || t.status === 'WAITING_FOR_CUSTOMER') ? ' SocialSell gets the new status if this ticket sends updates there.' : ''} Others following the ticket are notified.`;

/** Closed or rejected: the conversation continues only after reopening it. */
const isEnded = (t: Ticket) => t.status === 'CLOSED' || t.status === 'REJECTED';

function Composer({ t, kind }: { t: Ticket; kind: 'reply' | 'note' }) {
  const [body, setBody] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [fromCustomer, setFromCustomer] = useState(false);
  const id = useId();
  const note = kind === 'note';
  // Files on replies reach no one in SocialSell, so SocialSell tickets take them only on internal notes. Manual tickets
  // keep them: staff log files the customer sent by email.
  const filesAllowed = note || !t.sourceTicketId;
  const send = useAction(() => api.post<{ delivery?: ReplyDelivery | null }>(`/tickets/${t.id}/${note ? 'notes' : 'replies'}`, withFiles({ body, ...(!note && { fromCustomer: String(fromCustomer) }) }, files)), {
    done: note ? 'Note added' : fromCustomer ? (t.status === 'COMPLETED' ? 'Customer message recorded and ticket reopened' : 'Customer message recorded') : undefined,
    onDone: ({ delivery }) => {
      setBody(''); setFiles([]); setFromCustomer(false);
      // The server says whether the reply is on its way to SocialSell, or only saved here with nobody to receive it.
      if (delivery === 'NOT_SENT') toast.warn('Reply saved in CareBridge only. The customer was not notified, because this ticket has no SocialSell address to send it to.');
      else if (delivery) toast.success('Reply queued for SocialSell');
    },
  });
  const ready = !!body.trim() && !send.isPending;
  return (
    <form className="pt-5" onSubmit={(e) => { e.preventDefault(); if (ready) send.mutate(); }}>
      <label htmlFor={id} className="sr-only">{note ? 'Internal note' : 'Message'}</label>
      <textarea id={id} rows={4} value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && ready) send.mutate(); }} className={cx('input mb-2', note && 'note')} placeholder={note ? 'Write a note for your team' : fromCustomer ? `What did ${t.customer.name} say?` : `Reply to ${t.customer.name}`} />
      <MaybeFiles allowed={filesAllowed} files={files} onChange={setFiles}>
        <div className="flex flex-wrap items-center gap-3">
          {!note && <label className="flex items-center gap-2 text-sm text-muted"><input type="checkbox" className="size-4" checked={fromCustomer} onChange={(e) => setFromCustomer(e.target.checked)} aria-describedby={fromCustomer ? `${id}-effect` : undefined} />Log customer message</label>}
          <Button kind="primary" type="submit" icon={note ? Lock : MessageSquare} busy={send.isPending} disabled={!body.trim()}>{note ? 'Add note' : fromCustomer ? 'Log message' : 'Send reply'}</Button>
        </div>
        {!note && fromCustomer && <p id={`${id}-effect`} className="mt-2 max-w-[70ch] text-sm text-muted">{recordingEffect(t)}</p>}
      </MaybeFiles>
    </form>
  );
}

const MaybeFiles = ({ allowed, children, ...p }: { allowed: boolean; files: File[]; onChange: (f: File[]) => void; children: ReactNode }) =>
  allowed ? <FilePicker {...p}>{children}</FilePicker> : <div className="flex justify-end">{children}</div>;

function EditTicket({ t, onClose }: { t: Ticket; onClose: () => void }) {
  const me = useMe();
  const [v, set] = useState({ subject: t.subject, description: t.description, category: t.category as string, module: t.module, resolution: t.resolution });
  const save = useAction(() => api.patch(`/tickets/${t.id}`, v), { done: 'Ticket updated', onDone: onClose, quiet: true });
  const e = save.error?.fields ?? {};
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  const modules = useId();
  return (
    <FormDialog title={`Edit ${t.number}`} wide onClose={onClose} onSubmit={() => save.mutate()} submit="Save changes" busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Subject" required error={e.subject}>{(p) => <input {...p} className="input" maxLength={200} value={v.subject} onChange={on('subject')} />}</Field>
      <Field label="Description" required error={e.description}>{(p) => <textarea {...p} className="input" rows={7} value={v.description} onChange={on('description')} />}</Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Category" error={e.category}>{(p) => <select {...p} className="input" value={v.category} onChange={on('category')}>{TICKET_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}</select>}</Field>
        <Field label="Application module" error={e.module}>{(p) => <><input {...p} className="input" list={modules} value={v.module} onChange={on('module')} /><datalist id={modules}>{me.settings.modules.map((m) => <option key={m} value={m} />)}</datalist></>}</Field>
      </div>
      <Field label="Resolution" hint={isFinished(t.status) ? 'The customer sees this. A change is sent to them.' : 'The customer will be able to see this.'} error={e.resolution}>{(p) => <textarea {...p} className="input" rows={3} value={v.resolution} onChange={on('resolution')} />}</Field>
      {t.attachments.length > 0 && <div><h3 className="mb-2 text-sm font-medium text-muted">Attachments ({t.attachments.length})</h3><FileList files={t.attachments} ticketId={t.id} showSource /></div>}
    </FormDialog>
  );
}
