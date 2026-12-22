// The sales side of a customer: onboarding, renewals and satisfaction checks, further sales, and (for a Sales role,
// which does not open tickets or proposals) where requests and proposals stand.
import { useState } from 'react';
import { Link } from 'react-router';
import { CalendarCheck, CalendarPlus, Inbox, Plus, Target } from 'lucide-react';
import { FOLLOW_UP_KIND_LABEL, FOLLOW_UP_KINDS, LEAD_KIND_LABEL, type FollowUpKind } from '@sscc/shared';
import { api, useAction, type Customer, type CustomerFollowUp } from '../api.ts';
import { useCan } from '../session.tsx';
import { Ago, Button, Empty, Field, fmtDate, FormDialog, LeadBadge, money, ProposalBadge, StatusBadge } from '../ui.tsx';
import { FollowUp, fromLocalInput, LeadForm, toLocalInput } from './Leads.tsx';

export function FollowUps({ c, items }: { c: Customer; items: CustomerFollowUp[] }) {
  const [dialog, setDialog] = useState<{ what: 'plan' } | { what: 'change' | 'done'; f: CustomerFollowUp } | null>(null);
  const open = items.filter((f) => !f.completedAt), done = items.filter((f) => f.completedAt);
  return (
    <div className="py-3">
      <div className="flex justify-end"><Button sm icon={CalendarPlus} onClick={() => setDialog({ what: 'plan' })}>Plan a follow-up</Button></div>
      {!items.length && <Empty icon={CalendarCheck} title="No follow-ups yet">Plan onboarding, a renewal or a satisfaction check. {c.accountManager ? c.accountManager.name : 'You'} will be reminded when it is due.</Empty>}
      {open.length > 0 && <ul>{open.map((f) => (
        <li key={f.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
          <span className="min-w-0"><span className="block font-medium">{FOLLOW_UP_KIND_LABEL[f.kind]}</span><span className="block text-sm"><FollowUp at={f.dueAt} /></span>{f.note && <span className="block break-words whitespace-pre-wrap text-muted">{f.note}</span>}</span>
          <span className="flex gap-2"><Button sm onClick={() => setDialog({ what: 'change', f })}>Reschedule</Button><Button sm kind="primary" onClick={() => setDialog({ what: 'done', f })}>Complete</Button></span>
        </li>
      ))}</ul>}
      {done.length > 0 && <><h3 className="mt-6 mb-1 text-sm text-muted">Completed</h3><ul>{done.map((f) => (
        <li key={f.id} className="border-b border-line py-3"><span className="font-medium">{FOLLOW_UP_KIND_LABEL[f.kind]}</span> <span className="text-sm text-muted">· {f.completedBy} · <Ago d={f.completedAt!} /></span>{f.outcome && <span className="block break-words whitespace-pre-wrap text-muted">{f.outcome}</span>}</li>
      ))}</ul></>}
      {dialog?.what === 'plan' && <Plan c={c} onClose={() => setDialog(null)} />}
      {dialog?.what === 'change' && <Plan c={c} f={dialog.f} onClose={() => setDialog(null)} />}
      {dialog?.what === 'done' && <Complete c={c} f={dialog.f} onClose={() => setDialog(null)} />}
    </div>
  );
}

function Plan({ c, f, onClose }: { c: Customer; f?: CustomerFollowUp; onClose: () => void }) {
  const [v, set] = useState({ kind: (f?.kind ?? 'ONBOARDING') as FollowUpKind, at: toLocalInput(f?.dueAt), note: f?.note ?? '' });
  const save = useAction(() => {
    const body = { dueAt: fromLocalInput(v.at), note: v.note };
    return f ? api.patch(`/customers/${c.id}/follow-ups/${f.id}`, body) : api.post(`/customers/${c.id}/follow-ups`, { kind: v.kind, ...body });
  }, { done: f ? 'Follow-up rescheduled' : 'Follow-up planned', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={f ? `Reschedule: ${FOLLOW_UP_KIND_LABEL[f.kind]}` : 'Plan a follow-up'} onClose={onClose} onSubmit={() => save.mutate()} submit="Save" busy={save.isPending} disabled={!v.at}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      {!f && <Field label="What for" error={e.kind}>{(p) => <select {...p} className="input" value={v.kind} onChange={(x) => set({ ...v, kind: x.target.value as FollowUpKind })}>{FOLLOW_UP_KINDS.map((k) => <option key={k} value={k}>{FOLLOW_UP_KIND_LABEL[k]}</option>)}</select>}</Field>}
      <Field label="When" required error={e.dueAt}>{(p) => <input {...p} type="datetime-local" className="input" value={v.at} onChange={(x) => set({ ...v, at: x.target.value })} />}</Field>
      <Field label="Note" error={e.note}>{(p) => <input {...p} className="input" value={v.note} onChange={(x) => set({ ...v, note: x.target.value })} placeholder="What to do then" />}</Field>
    </FormDialog>
  );
}

function Complete({ c, f, onClose }: { c: Customer; f: CustomerFollowUp; onClose: () => void }) {
  const [outcome, setOutcome] = useState('');
  const save = useAction(() => api.patch(`/customers/${c.id}/follow-ups/${f.id}`, { done: true, outcome }), { done: 'Follow-up completed', quiet: true, onDone: onClose });
  return (
    <FormDialog title={`Complete: ${FOLLOW_UP_KIND_LABEL[f.kind]}`} onClose={onClose} onSubmit={() => save.mutate()} submit="Complete" busy={save.isPending}>
      <Field label="What came of it" error={save.error?.fields.outcome ?? save.error?.message}>{(p) => <textarea {...p} className="input" rows={3} value={outcome} onChange={(e) => setOutcome(e.target.value)} placeholder={f.kind === 'SATISFACTION' ? 'How happy are they, and what would help' : f.kind === 'RENEWAL' ? 'Renewed, thinking about it, or leaving' : 'What was done or agreed'} autoFocus />}</Field>
    </FormDialog>
  );
}

/** Additional services and custom development: leads for a customer the team already has. */
export function Opportunities({ c, items }: { c: Customer; items: NonNullable<Customer['leads']> }) {
  const can = useCan();
  const [adding, setAdding] = useState(false);
  return (
    <div className="py-3">
      {can('leads.create') && <div className="flex justify-end"><Button sm icon={Plus} onClick={() => setAdding(true)}>Add opportunity</Button></div>}
      {items.length ? <ul>{items.map((l) => (
        <li key={l.id} className="border-b border-line"><Link to={`/leads/${l.number}`} className="row flex flex-wrap items-center justify-between gap-3 py-3">
          <span className="min-w-0"><span className="block font-medium break-words">{l.interestedIn || LEAD_KIND_LABEL[l.kind]}</span><span className="block text-sm text-muted">{[l.number, LEAD_KIND_LABEL[l.kind], l.expectedValue !== null && money(l.expectedValue, l.currency), l.owner?.name].filter(Boolean).join(' · ')}</span></span>
          <LeadBadge s={l.stage} />
        </Link></li>
      ))}</ul> : <Empty icon={Target} title="No further sales yet">Track interest in additional services or custom development here.</Empty>}
      {adding && <LeadForm customer={c} onClose={() => setAdding(false)} />}
    </div>
  );
}

export function Progress({ p }: { p: NonNullable<Customer['progress']> }) {
  if (!p.requests.length && !p.proposals.length) return <Empty icon={Inbox} title="No requests or proposals yet" />;
  return (
    <div className="space-y-6 py-4">
      {p.requests.length > 0 && <section><h3 className="mb-1 text-sm text-muted">Requests</h3><ul>{p.requests.map((t) => (
        <li key={t.number} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5"><span className="min-w-0"><span className="block font-medium break-words">{t.subject}</span><span className="num block text-sm text-muted">{t.number} · raised {fmtDate(t.createdAt)} · updated <Ago d={t.lastActivityAt} /></span></span><StatusBadge s={t.status} /></li>
      ))}</ul></section>}
      {p.proposals.length > 0 && <section><h3 className="mb-1 text-sm text-muted">Proposals</h3><ul>{p.proposals.map((x) => (
        <li key={x.number} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-2.5"><span className="min-w-0"><span className="block font-medium break-words">{x.title}</span><span className="num block text-sm text-muted">{x.number}{x.sentAt && ` · sent ${fmtDate(x.sentAt)}`}</span></span><ProposalBadge s={x.status} /></li>
      ))}</ul></section>}
    </div>
  );
}
