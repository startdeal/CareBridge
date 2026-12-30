import { useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CalendarClock, Check, CircleX, Handshake, Mail, MessageSquare, NotebookPen, Pencil, Phone, Presentation, Trash2, UserRoundCheck } from 'lucide-react';
import { LEAD_INTERACTION_LABEL, LEAD_INTERACTIONS, LEAD_KIND_LABEL, LEAD_SOURCE_LABEL, LEAD_STAGE_LABEL, LOST_REASONS, OPEN_LEAD_STAGES, type LeadInteraction, type LeadStage } from '@sscc/shared';
import { api, useAction, useGet, type Lead, type LeadMatches, type LeadRow, type Person } from '../api.ts';
import { ContactButtons, PhoneLink } from '../LeadContact.tsx';
import { useCan, useMe } from '../session.tsx';
import { Ago, Button, cx, Dialog, Empty, Field, fmtDate, fmtTime, FormDialog, LeadBadge, Load, localTimes, money, PageHeader, toast, useConfirm } from '../ui.tsx';
import { deleteWarning, FollowUp, fromLocalInput, LeadForm, toLocalInput } from './Leads.tsx';

export function LeadPage() {
  const { ref } = useParams();
  return <Load q={useGet<Lead>(`/leads/${ref}`)} rows={12}>{(l) => <Detail key={l.id} l={l} />}</Load>;
}

const Heading = ({ children, action }: { children: ReactNode; action?: ReactNode }) => <div className="mb-2 flex items-center justify-between gap-3"><h2>{children}</h2>{action}</div>;

function Detail({ l }: { l: Lead }) {
  const can = useCan(), me = useMe(), go = useNavigate(), confirm = useConfirm();
  const [dialog, setDialog] = useState<'edit' | 'convert' | 'lost' | null>(null);
  const edit = can('leads.edit');
  const converted = !!l.convertedAt;
  // One's own, unless it is converted; any for Admin. The server decides again.
  const deletable = can('leads.delete') && (me.isAdmin || (l.owner?.id === me.id && !converted));
  const remove = useAction(() => api.del(`/leads/${l.number}`), { done: 'Lead deleted', onDone: () => void go('/leads', { replace: true }) });
  const askRemove = async () => { if (await confirm({ title: 'Delete 1 lead?', body: <><strong>{l.businessName}</strong> ({l.number}) is deleted. {deleteWarning(1, converted ? 1 : 0)}</>, confirm: 'Delete lead', danger: true })) remove.mutate(); };
  const rows: [string, ReactNode][] = [
    ['Contact person', l.contactName],
    ['Email', l.email ? <a key="e" className="hover:underline" href={`mailto:${l.email}`}>{l.email}</a> : '–'],
    ['Phone', l.phone ? <PhoneLink key="p" l={l} /> : '–'],
    ['Place', l.place || '–'], ['Business type', l.businessType || '–'], ['Lead source', LEAD_SOURCE_LABEL[l.source]],
    ['Interested in', l.interestedIn || '–'], ['Expected deal value', l.expectedValue === null ? '–' : money(l.expectedValue, l.currency)],
    ...(l.kind !== 'NEW_BUSINESS' ? [['Type', LEAD_KIND_LABEL[l.kind]] as [string, ReactNode]] : []),
    ...(l.forCustomer ? [['For customer', l.forCustomer.visible ? <Link key="f" className="link" to={`/customers/${l.forCustomer.id}`}>{l.forCustomer.name}</Link> : l.forCustomer.name] as [string, ReactNode]] : []),
    ['Last contacted', l.lastContactedAt ? <span key="c">{fmtTime(l.lastContactedAt)} <span className="text-muted">(<Ago d={l.lastContactedAt} />)</span></span> : 'Not yet'],
    ['Registered', `${fmtDate(l.createdAt)}${l.createdBy ? ` by ${l.createdBy.name}` : ''}`],
  ];
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title={l.businessName}
        sub={<span className="flex flex-wrap items-center gap-2.5"><span className="num">{l.number}</span><LeadBadge s={l.stage} />{l.stage === 'LOST' && l.lostReason && <span className="text-muted">· {l.lostReason}</span>}</span>}
        actions={<>
          {deletable && <Button icon={Trash2} busy={remove.isPending} onClick={() => void askRemove()}>Delete</Button>}
          {edit && <Button icon={Pencil} onClick={() => setDialog('edit')}>Edit</Button>}
          {can('leads.convert') && !converted && l.stage !== 'LOST' && <Button kind="primary" icon={UserRoundCheck} onClick={() => setDialog('convert')}>{l.forCustomer ? 'Mark as converted' : 'Convert to customer'}</Button>}
        </>} />
      <div className="space-y-8">
        <ContactButtons l={l} labels />
        <Stages l={l} edit={edit} onLost={() => setDialog('lost')} />
        <div className="grid items-start gap-x-14 gap-y-10 xl:grid-cols-[minmax(0,1fr)_340px]">
          <div className="min-w-0 space-y-10">
            <section aria-label="Details" className="border-y border-line py-5">
              <dl className="grid grid-cols-1 gap-x-8 gap-y-4 min-[420px]:grid-cols-2 lg:grid-cols-3">{rows.map(([k, v]) => <div key={k} className="min-w-0"><dt className="text-sm text-muted">{k}</dt><dd className="break-words">{v}</dd></div>)}</dl>
              {l.requirements && <div className="mt-4"><p className="text-sm text-muted">Requirements</p><p className="max-w-[72ch] break-words whitespace-pre-wrap">{l.requirements}</p></div>}
            </section>
            {edit && <LogInteraction l={l} />}
            <History l={l} />
          </div>
          <div className="min-w-0 space-y-10">
            {l.customer && <CustomerCard l={l} />}
            <FollowUpCard l={l} edit={edit} />
            <OwnerCard l={l} />
          </div>
        </div>
      </div>
      {dialog === 'edit' && <LeadForm lead={l} onClose={() => setDialog(null)} />}
      {dialog === 'convert' && <Convert l={l} onClose={() => setDialog(null)} />}
      {dialog === 'lost' && <MarkLost l={l} onClose={() => setDialog(null)} />}
    </>
  );
}

// ---------- Stage ----------
/** The way from New to Converted, which is reached only by converting the lead; Lost asks for a reason. */
function Stages({ l, edit, onLost }: { l: Lead; edit: boolean; onLost: () => void }) {
  const move = useAction((stage: LeadStage) => api.patch(`/leads/${l.number}`, { stage }), { done: 'Stage updated' });
  const order: LeadStage[] = [...OPEN_LEAD_STAGES, 'WON'];
  const at = order.indexOf(l.stage);
  const locked = !edit || !!l.convertedAt;
  return (
    <section aria-label="Lead stage">
      <ol className="flex flex-wrap gap-1.5">{order.map((s, i) => {
        const current = s === l.stage, done = at >= 0 && i < at;
        const label = <>{done && <Check size={13} aria-hidden />}{LEAD_STAGE_LABEL[s]}</>;
        const cls = cx('inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm', current ? 'border-primary bg-primary text-on-primary' : done ? 'border-line-strong text-ink' : 'border-line text-muted');
        return (
          <li key={s}>{s === 'WON' || locked || current
            ? <span className={cls} aria-current={current ? 'step' : undefined} title={s === 'WON' && !current ? 'Use Convert to finish the sale' : undefined}>{label}</span>
            : <button type="button" className={cx(cls, 'hover:border-primary hover:text-ink disabled:opacity-60')} disabled={move.isPending} onClick={() => move.mutate(s)}>{label}</button>}
          </li>
        );
      })}
        <li className="ml-auto">{l.stage === 'LOST'
          ? <span className="inline-flex items-center gap-1.5 rounded-md border border-urgent bg-urgent/10 px-3 py-1.5 text-sm text-urgent-text"><CircleX size={14} aria-hidden />Lost</span>
          : !locked && <Button sm kind="ghost" icon={CircleX} onClick={onLost}>Mark as lost</Button>}
        </li>
      </ol>
      {l.stage === 'LOST' && edit && <p className="mt-2 text-sm text-muted">Pick a stage above to reopen the lead.</p>}
    </section>
  );
}

export function MarkLost({ l, onClose }: { l: LeadRow; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const save = useAction(() => api.patch(`/leads/${l.number}`, { stage: 'LOST', lostReason: reason }), { done: 'Lead marked as lost', quiet: true, onDone: onClose });
  return (
    <FormDialog title="Mark as lost" onClose={onClose} onSubmit={() => save.mutate()} submit="Mark as lost" busy={save.isPending} disabled={!reason.trim()}>
      <Field label="Why was it lost?" required error={save.error?.fields.lostReason ?? save.error?.message}>{(p) => <><input {...p} list="lost-reasons" className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Pick a reason or write your own" autoFocus /><datalist id="lost-reasons">{LOST_REASONS.map((r) => <option key={r} value={r} />)}</datalist></>}</Field>
    </FormDialog>
  );
}

// ---------- Interactions and history ----------
const KIND_ICON = { CALL: Phone, EMAIL: Mail, MEETING: Presentation, MESSAGE: MessageSquare, NOTE: NotebookPen } as const;

function LogInteraction({ l }: { l: Lead }) {
  const blank = { kind: 'CALL' as LeadInteraction, body: '', next: '', note: '', stage: '', done: null as boolean | null };
  const [v, set] = useState(blank);
  // Once a follow-up is due, recording what happened normally finishes it.
  const due = !!l.nextFollowUpAt && new Date(l.nextFollowUpAt).getTime() <= Date.now();
  const done = !!l.nextFollowUpAt && (v.done ?? (due && v.kind !== 'NOTE'));
  const save = useAction(() => api.post(`/leads/${l.number}/interactions`, {
    kind: v.kind, body: v.body, ...(v.next && { nextFollowUpAt: fromLocalInput(v.next), followUpNote: v.note }), ...(v.stage && { stage: v.stage }), ...(done && { followUpDone: true }),
  }), { done: 'Interaction recorded', onDone: () => set(blank) });
  const stages = l.convertedAt ? [] : OPEN_LEAD_STAGES.filter((s) => s !== l.stage);
  return (
    <section>
      <Heading>Record an interaction</Heading>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (v.body.trim()) save.mutate(); }}>
        <div role="radiogroup" aria-label="Kind of interaction" className="flex flex-wrap gap-1.5">{LEAD_INTERACTIONS.map((k) => {
          const Icon = KIND_ICON[k];
          return <button key={k} type="button" role="radio" aria-checked={v.kind === k} onClick={() => set({ ...v, kind: k })} className={cx('inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm', v.kind === k ? 'border-primary bg-hover text-ink' : 'border-line text-muted hover:text-ink')}><Icon size={14} aria-hidden />{LEAD_INTERACTION_LABEL[k]}</button>;
        })}</div>
        <textarea aria-label="What happened" className="input" rows={3} value={v.body} onChange={(e) => set({ ...v, body: e.target.value })} placeholder={v.kind === 'NOTE' ? 'Write a note' : 'What was said or agreed'} />
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Next follow-up">{(p) => <input {...p} type="datetime-local" className="input" value={v.next} onChange={(e) => set({ ...v, next: e.target.value })} />}</Field>
          {v.next ? <Field label="Follow-up note">{(p) => <input {...p} className="input" value={v.note} onChange={(e) => set({ ...v, note: e.target.value })} placeholder="What to do then" />}</Field> : <div className="max-sm:hidden" />}
          {stages.length > 0 && <Field label="Move to stage">{(p) => <select {...p} className="input" value={v.stage} onChange={(e) => set({ ...v, stage: e.target.value })}><option value="">{l.stage === 'NEW' && v.kind !== 'NOTE' ? 'Contacted (automatic)' : 'Keep the stage'}</option>{stages.map((s) => <option key={s} value={s}>{LEAD_STAGE_LABEL[s]}</option>)}</select>}</Field>}
        </div>
        {l.nextFollowUpAt && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={done} onChange={(e) => set({ ...v, done: e.target.checked })} /><span>This completes the follow-up planned for <FollowUp at={l.nextFollowUpAt} /></span></label>}
        <div className="flex justify-end"><Button kind="primary" type="submit" busy={save.isPending} disabled={!v.body.trim()}>Record {LEAD_INTERACTION_LABEL[v.kind].toLowerCase()}</Button></div>
      </form>
    </section>
  );
}

function History({ l }: { l: Lead }) {
  return (
    <section>
      <Heading>History</Heading>
      {l.history.length ? <ol className="border-t border-line">{l.history.map((h) => {
        const Icon = KIND_ICON[h.type as LeadInteraction];
        return (
          <li key={h.id} className="flex gap-3 border-b border-line py-3">
            <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-sunken text-muted">{Icon ? <Icon size={14} aria-hidden /> : h.type === 'CONVERTED' ? <UserRoundCheck size={14} aria-hidden /> : h.type === 'FOLLOW_UP_DONE' ? <Check size={14} aria-hidden /> : h.type === 'FOLLOW_UP' ? <CalendarClock size={14} aria-hidden /> : <Handshake size={14} aria-hidden />}</span>
            <span className="min-w-0">
              <span className="block"><span className="font-medium">{localTimes(h.summary)}</span> <span className="text-sm text-muted">· {h.actorName} · <Ago d={h.createdAt} /></span></span>
              {h.body && <span className="block break-words whitespace-pre-wrap text-muted">{h.body}</span>}
            </span>
          </li>
        );
      })}</ol> : <Empty icon={Handshake} title="Nothing recorded yet" />}
    </section>
  );
}

// ---------- Side cards ----------
function FollowUpCard({ l, edit }: { l: Lead; edit: boolean }) {
  const [open, setOpen] = useState(false);
  const [v, set] = useState({ at: toLocalInput(l.nextFollowUpAt), note: l.followUpNote });
  const save = useAction((clear: boolean) => api.patch(`/leads/${l.number}`, clear ? { nextFollowUpAt: null, followUpNote: '' } : { nextFollowUpAt: fromLocalInput(v.at) || null, followUpNote: v.note }), { done: 'Follow-up saved', onDone: () => setOpen(false) });
  return (
    <section>
      <Heading action={edit && !open && <button className="link text-sm" onClick={() => { set({ at: toLocalInput(l.nextFollowUpAt), note: l.followUpNote }); setOpen(true); }}>{l.nextFollowUpAt ? 'Reschedule' : 'Plan one'}</button>}>Next follow-up</Heading>
      {open ? (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); save.mutate(false); }}>
          <Field label="When">{(p) => <input {...p} type="datetime-local" className="input" value={v.at} onChange={(e) => set({ ...v, at: e.target.value })} autoFocus />}</Field>
          <Field label="Note">{(p) => <input {...p} className="input" value={v.note} onChange={(e) => set({ ...v, note: e.target.value })} placeholder="What to do then" />}</Field>
          <div className="flex justify-end gap-2">{l.nextFollowUpAt && <Button kind="ghost" sm onClick={() => save.mutate(true)}>Clear</Button>}<Button kind="ghost" sm onClick={() => setOpen(false)}>Cancel</Button><Button kind="primary" sm type="submit" busy={save.isPending} disabled={!v.at}>Save</Button></div>
        </form>
      ) : l.nextFollowUpAt ? (
        <div className="border-y border-line py-3"><p className="text-lg"><FollowUp at={l.nextFollowUpAt} closed={l.stage === 'LOST'} /></p>{l.followUpNote && <p className="text-muted">{l.followUpNote}</p>}<p className="mt-1 text-sm text-faint">{l.owner ? `${l.owner.name} is reminded when it is due.` : 'Nobody is reminded: the lead has no sales person.'}</p></div>
      ) : <p className="border-y border-line py-3 text-muted">No follow-up planned.</p>}
      <LastFollowUp l={l} />
    </section>
  );
}

/** The last follow-up that was completed, or failing that the last contact. */
function LastFollowUp({ l }: { l: Lead }) {
  const h = l.history.find((x) => x.type === 'FOLLOW_UP_DONE');
  if (!h && !l.lastContactedAt) return null;
  return <p className="mt-2 text-sm text-muted">{h ? <>Last follow-up done <Ago d={h.createdAt} /> by {h.actorName}</> : <>Last contact <Ago d={l.lastContactedAt!} /></>}</p>;
}

function OwnerCard({ l }: { l: Lead }) {
  const can = useCan();
  const owners = useGet<Person[]>(can('leads.assign') && can('leads.edit') ? '/leads/owners' : null).data;
  const assign = useAction((ownerId: string) => api.patch(`/leads/${l.number}`, { ownerId: ownerId || null }), { done: 'Sales person updated' });
  return (
    <section>
      <Heading>Sales person</Heading>
      {owners && !l.customer && !l.convertedAt ? (
        <select aria-label="Sales person" className="input" value={l.owner?.id ?? ''} disabled={assign.isPending} onChange={(e) => assign.mutate(e.target.value)}>
          <option value="">Unassigned</option>{[...owners, ...(l.owner && !owners.some((o) => o.id === l.owner!.id) ? [l.owner] : [])].map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
      ) : <p className="border-y border-line py-3">{l.owner?.name ?? <span className="text-muted">Unassigned</span>}{owners && <span className="block text-sm text-muted">Converted leads stay with the sales person who converted them.</span>}</p>}
    </section>
  );
}

function CustomerCard({ l }: { l: Lead }) {
  const can = useCan();
  const c = l.customer!;
  const stats = ([['Requests', c.tickets, c.openTickets ? `${c.openTickets} open` : ''], ['Proposals', c.proposals, ''], ['Payments received', c.payments, '']] as [string, number | null, string][]).filter(([, n]) => n !== null);
  return (
    <section>
      <Heading>Customer</Heading>
      <div className="rounded-lg border border-line bg-surface p-4">
        <p className="font-medium">{c.visible ? <Link className="hover:underline" to={`/customers/${c.id}`}>{c.name}</Link> : c.name ?? 'An existing customer'}</p>
        <p className="text-sm text-muted">{[c.company, c.email].filter(Boolean).join(' · ')}</p>
        <p className="mt-1 text-sm text-muted">Converted {fmtDate(l.convertedAt)}{l.convertedBy && ` by ${l.convertedBy.name}`}{c.accountManager && ` · Account manager: ${c.accountManager.name}`}</p>
        {c.visible ? stats.length > 0 && (
          <ul className="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3">{stats.map(([label, n, hint]) => <li key={label}><span className="num block text-xl font-semibold">{n}</span><span className="block text-xs text-muted">{label}{hint && ` (${hint})`}</span></li>)}</ul>
        ) : <p className="mt-3 border-t border-line pt-3 text-sm text-muted">{can('customers.view') ? 'This customer is managed by someone else, so you cannot open it. An administrator can change who manages it.' : 'Your role cannot open customer records.'}</p>}
      </div>
    </section>
  );
}

// ---------- Conversion ----------
export function Convert({ l, onClose }: { l: LeadRow; onClose: () => void }) {
  const go = useNavigate();
  const can = useCan();
  const m = useGet<LeadMatches>(l.forCustomer ? null : `/leads/${l.number}/matches`);
  const [choice, setChoice] = useState('');
  const save = useAction(() => api.post<{ customerId: string; customerName: string | null; reused: boolean; visible: boolean }>(`/leads/${l.number}/convert`, choice ? { customerId: choice } : {}), {
    quiet: true,
    onDone: (r) => { toast.success(r.reused ? (r.customerName ? `Lead linked to ${r.customerName}` : 'Lead linked to an existing customer') : `Customer ${r.customerName} created`); onClose(); if (r.visible) void go(`/customers/${r.customerId}`); },
  });
  return (
    <Dialog title={l.forCustomer ? 'Mark as converted' : 'Convert to customer'} onClose={onClose} footer={<footer className="flex shrink-0 justify-end gap-2 border-t border-line px-6 py-4"><Button kind="ghost" onClick={onClose}>Cancel</Button><Button kind="primary" busy={save.isPending} disabled={!l.forCustomer && (!m.data || (!l.email && !choice))} onClick={() => save.mutate()}>Convert</Button></footer>}>
      <div className="space-y-4 p-6">
        {l.forCustomer ? <p className="text-muted">This sale to <strong>{l.forCustomer.name}</strong> is marked as converted. No new customer is created.</p> : <>
        <p className="text-muted">{l.businessName} becomes a customer and the lead is marked as converted. Its history and sales person are kept{l.owner && can('customers.view') ? `. A new customer gets ${l.owner.name} as account manager; an existing customer keeps its own (only an administrator changes it)` : ''}.</p>
        <Load q={m} rows={2}>{(d) => d.email ? (
          <p className="rounded-md border border-line bg-surface p-3">{d.email.visible
            ? <>A customer with this email already exists: <strong>{d.email.name}</strong>{d.email.company && ` (${d.email.company})`}. The lead will be linked to it; no new customer is created.</>
            : <>A customer with this email address already exists. The lead will be linked to that record; no new customer is created.</>}</p>
        ) : (
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm text-muted">{d.others.length ? 'These customers look similar. Link the lead to one of them, or create a new customer.' : 'No customer with this email exists yet.'}</legend>
            <label className="flex items-start gap-2"><input type="radio" name="customer" checked={!choice} onChange={() => setChoice('')} className="mt-1" /><span>Create a new customer: {l.contactName}, {l.businessName}{l.email ? `, ${l.email}` : ''}</span></label>
            {d.others.map((c) => <label key={c.id} className="flex items-start gap-2"><input type="radio" name="customer" checked={choice === c.id} onChange={() => setChoice(c.id)} className="mt-1" /><span>Link to {c.name}{c.company && `, ${c.company}`} <span className="text-muted">({c.email}{c.phone && ` · ${c.phone}`})</span></span></label>)}
            {!l.email && !choice && <p className="text-sm text-urgent-text">Add the contact's email address first (Edit): every customer needs one.</p>}
          </fieldset>
        )}</Load></>}
        {save.error && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      </div>
    </Dialog>
  );
}
