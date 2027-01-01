// Sales performance for Admin and roles that manage targets: add, update and delete each Sales Executive's monthly
// targets, and watch how the team is doing.
import { useState } from 'react';
import { Link } from 'react-router';
import { Goal, Pencil, Target, Trash2, Users } from 'lucide-react';
import { api, useAction, useGet, withQuery } from '../api.ts';
import { monthKey, monthLabel, timeZone } from '../filters.ts';
import { useMe, useTargetRights } from '../session.tsx';
import { Button, CurrencySelect, cx, Empty, Field, FormDialog, Load, money, PageHeader, sums, useConfirm } from '../ui.tsx';
import { Breakdown, monthsToPick, Progress, rate, share, usePerformance, type PerformanceData, type Row } from './SalesPerformance.tsx';

/** What was reached, and how far that is towards the target. */
function Achieved({ label, value, target }: { label: string; value: string; target: { text: string; pct: number | null } | null }) {
  return (
    <td className="td w-48 min-w-44">
      <span className="num flex items-baseline justify-between gap-3 whitespace-nowrap"><span>{value}{target && <span className="text-muted"> of {target.text}</span>}</span>{target?.pct != null && <span className={cx('text-sm font-medium', target.pct >= 100 && 'text-good')}>{target.pct}%</span>}</span>
      {target?.pct != null ? <Progress label={label} text={`${value} of ${target.text}`} pct={target.pct} /> : <span className="block text-sm text-faint">No target</span>}
    </td>
  );
}

export function ManageTargets() {
  const me = useMe();
  const { month, setMonth, q, controls } = usePerformance();
  const rights = useTargetRights();
  const confirm = useConfirm();
  const [dialog, setDialog] = useState<{ who: string } | 'all' | null>(null);
  const remove = useAction((x: { id: string; month: string }) => api.put(`/leads/targets/${x.id}`, { month: x.month, revenue: null }), { done: 'Target deleted' });
  const askRemove = async (p: Row, of: string) => {
    if (await confirm({ title: 'Delete this target?', body: <>{p.name}'s target for <strong>{monthLabel(of)}</strong> ({targetText(p.target!)}) will be deleted. Other months stay as they are, and you can't undo this.</>, confirm: 'Delete target', danger: true })) remove.mutate({ id: p.id!, month: of });
  };
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title="Manage sales targets" sub="Set monthly targets for each Sales Executive and follow their results"
        actions={<>{controls}{(rights.add || rights.change) && <Button icon={Users} onClick={() => setDialog('all')}>Select All Sales Executives</Button>}{rights.add && <Button kind="primary" icon={Goal} onClick={() => setDialog({ who: '' })}>Set target</Button>}</>} />
      <Load q={q} rows={10}>{(d) => (
        <div className={cx('space-y-10', q.isPlaceholderData && 'opacity-60')}>
          <section className="min-w-0">
            <h2 className="mb-2">Sales Executives, {monthLabel(d.month)}</h2>
            {d.people.length ? <div className="scroll-x"><table className="w-full">
              <thead><tr><th className="th">Sales Executive</th><th className="th">Revenue received</th><th className="th">Customers converted</th>{['Added', 'Open', 'Converted', 'Lost', 'Win rate', 'Proposals'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead>
              <tbody>{d.people.map((p) => <Person key={p.id ?? 'none'} p={p} currency={me.settings.currency} busy={remove.isPending} onSet={() => setDialog({ who: p.id! })} onDelete={() => void askRemove(p, d.month)} />)}</tbody>
            </table></div> : <Empty icon={Target} title="No Sales Executives yet">Add someone with a Sales role under Team to set targets for them.</Empty>}
            <p className="mt-2 text-sm text-muted">Revenue is payments received, less refunds. Customers converted leaves out further sales to existing customers, which are in Converted.{d.includesTest && ' This is not the live system, so test payments are included.'}</p>
          </section>
          <Breakdown d={d} />
        </div>
      )}</Load>
      {dialog === 'all' && <TargetForAll month={month} onClose={() => setDialog(null)} onSaved={(m) => { setMonth(m); setDialog(null); }} />}
      {dialog && dialog !== 'all' && <TargetForm who={dialog.who} month={month} onClose={() => setDialog(null)} onSaved={(m) => { setMonth(m); setDialog(null); }} />}
    </>
  );
}

const targetText = (t: NonNullable<Row['target']>) => [Number(t.revenue) > 0 && money(t.revenue, t.currency), t.conversions && `${t.conversions} ${t.conversions === 1 ? 'customer' : 'customers'}`].filter(Boolean).join(', ') || money(0, t.currency);

function Person({ p, currency, busy, onSet, onDelete }: { p: Row; currency: string; busy: boolean; onSet: () => void; onDelete: () => void }) {
  const rights = useTargetRights();
  const t = p.target, unit = t?.currency ?? currency;
  const got = p.revenue.find((r) => r.currency === unit)?.amount ?? 0, rest = p.revenue.filter((r) => r.currency !== unit);
  return (
    <tr>
      <td className="td font-medium whitespace-nowrap"><Link className="hover:underline" to={`/leads?owner=${p.id ?? 'none'}`}>{p.name}</Link>{!p.isActive && <span className="font-normal text-faint"> (inactive)</span>}
        <span className="mt-0.5 flex flex-wrap gap-x-3 text-sm font-normal">
          {p.salesExecutive && (t ? rights.change : rights.add) && <button className="link inline-flex items-center gap-1" aria-label={`${t ? 'Update' : 'Set'} the target for ${p.name}`} onClick={onSet}>{t ? <><Pencil size={13} />Update</> : 'Set target'}</button>}
          {t && rights.remove && <button className="link inline-flex items-center gap-1 !text-urgent-text" disabled={busy} aria-label={`Delete the target for ${p.name}`} onClick={onDelete}><Trash2 size={13} />Delete</button>}
        </span></td>
      <Achieved label={`Revenue of ${p.name}`} value={[money(got, unit), rest.length && `+ ${sums(rest)}`].filter(Boolean).join(' ')} target={t && Number(t.revenue) ? { text: money(t.revenue, t.currency), pct: share(Number(got), Number(t.revenue)) } : null} />
      <Achieved label={`Customers converted by ${p.name}`} value={String(p.customers)} target={t?.conversions ? { text: String(t.conversions), pct: share(p.customers, t.conversions) } : null} />
      <td className="td num text-right">{p.added}</td><td className="td num text-right">{p.open}</td><td className="td num text-right">{p.won}</td><td className="td num text-right">{p.lost}</td><td className="td num text-right">{rate(p.won, p.lost)}</td>
      <td className="td num text-right" title={`${p.proposals.accepted} accepted, ${p.proposals.rejected} rejected`}>{p.proposals.sent}</td>
    </tr>
  );
}

interface TargetValues { revenue: string; currency: string; conversions: string }
function TargetFields({ v, errors: e, onChange }: { v: TargetValues; errors: Record<string, string>; onChange: (v: Partial<TargetValues>) => void }) {
  return (
    <>
      <Field label="Revenue target" hint="Payments received, less refunds. Enter 0 to set only a customer target" required error={e.revenue}>{(p) => <input {...p} type="number" min="0" step="any" inputMode="decimal" className="input" value={v.revenue} onChange={(x) => onChange({ revenue: x.target.value })} />}</Field>
      <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => onChange({ currency })} />}</Field>
      <Field label="Customer conversion target" hint="Optional. New customers won; further sales to existing ones do not count" error={e.conversions}>{(p) => <input {...p} type="number" min="0" step="1" inputMode="numeric" className="input" value={v.conversions} onChange={(x) => onChange({ conversions: x.target.value })} />}</Field>
    </>
  );
}

const names = (people: Row[], max = 5) => people.slice(0, max).map((p) => p.name).join(', ') + (people.length > max ? ` and ${people.length - max} more` : '');
/** One common target for every Sales Executive. Each gets it as their own, so it can be changed per person afterwards. */
function TargetForAll({ month: firstMonth, onClose, onSaved }: { month: string; onClose: () => void; onSaved: (month: string) => void }) {
  const me = useMe();
  const confirm = useConfirm();
  const [month, setMonth] = useState(firstMonth);
  const [v, set] = useState<TargetValues>({ revenue: '', currency: me.settings.currency, conversions: '' });
  const q = useGet<PerformanceData>(withQuery('/leads/performance', { month, tz: timeZone() }));
  const people = (q.data?.people ?? []).filter((p) => p.salesExecutive).sort((a, b) => a.name.localeCompare(b.name));
  const rights = useTargetRights();
  const had = people.filter((p) => p.target);
  const refused = had.length && !rights.change ? 'Your role cannot update targets that are already set.' : had.length < people.length && !rights.add ? 'Your role cannot add targets for people who have none.' : '';
  const count = `${people.length} Sales ${people.length === 1 ? 'Executive' : 'Executives'}`;
  const save = useAction(() => api.put<{ updated: number }>('/leads/targets', { month, ...v }), { done: 'Target saved for all Sales Executives', quiet: true, onDone: () => onSaved(month) });
  const e = save.error?.fields ?? {};
  const apply = async () => {
    if (await confirm({
      title: `Set this target for all ${count}?`, confirm: 'Apply to all',
      body: <>
        <span className="block"><strong>{monthLabel(month)}</strong>: revenue <strong>{money(v.revenue, v.currency)}</strong>, {Number(v.conversions) ? <><strong>{v.conversions}</strong> {Number(v.conversions) === 1 ? 'customer' : 'customers'} to convert</> : 'no customer conversion target'}, for each of {names(people)}.</span>
        {had.length > 0 && <span className="mt-2 block">This replaces the target already set for that month for {names(had)}.</span>}
        {month < monthKey() && <span className="mt-2 block">This month is over, so its reports will be measured against the new target.</span>}
        <span className="mt-2 block">You can still change each person's target afterwards.</span>
      </>,
    })) save.mutate();
  };
  return (
    <FormDialog title="Set one target for all Sales Executives" onClose={onClose} onSubmit={() => void apply()} submit="Apply to all" busy={save.isPending} disabled={!q.data || !people.length || !!refused || !v.revenue.trim() || !(Number(v.revenue) >= 0)}>
      {(save.error && !Object.keys(e).length || q.error) && <p role="alert" className="font-medium text-urgent-text">{(save.error ?? q.error)!.message}</p>}
      <Field label="Month" required error={e.month}>{(p) => <select {...p} className="input" value={month} onChange={(x) => { setMonth(x.target.value); save.reset(); }}>{monthsToPick(month).map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select>}</Field>
      {q.data && <p className="text-sm text-muted">{people.length ? `${count} selected: ${names(people)}. ${had.length ? `${had.length} already ${had.length === 1 ? 'has' : 'have'} a target for this month, which will be replaced.` : 'Nobody has a target for this month yet.'}` : 'Nobody has a Sales role yet. Add someone under Team.'}{refused && <strong className="block font-medium text-urgent-text">{refused}</strong>}</p>}
      <TargetFields v={v} errors={e} onChange={(x) => set({ ...v, ...x })} />
    </FormDialog>
  );
}

/** One person's target for one month. Choosing another person or month shows what is set there. */
function TargetForm({ who: first, month: firstMonth, onClose, onSaved }: { who: string; month: string; onClose: () => void; onSaved: (month: string) => void }) {
  const me = useMe();
  const confirm = useConfirm();
  const rights = useTargetRights();
  const [who, setWho] = useState(first);
  const [month, setMonth] = useState(firstMonth);
  const [typed, setTyped] = useState<{ revenue?: string; currency?: string; conversions?: string }>({});
  const q = useGet<PerformanceData>(withQuery('/leads/performance', { month, tz: timeZone() }));
  const people = (q.data?.people ?? []).filter((p) => p.salesExecutive).sort((a, b) => a.name.localeCompare(b.name));
  const t = people.find((p) => p.id === who)?.target ?? null;
  const allowed = t ? rights.change : rights.add;
  const v = { revenue: t?.revenue.replace(/\.00$/, '') ?? '', currency: t?.currency ?? me.settings.currency, conversions: String(t?.conversions ?? ''), ...typed };
  const save = useAction((body: object) => api.put(`/leads/targets/${who}`, { month, ...body }), { done: 'Target saved', quiet: true, onDone: () => onSaved(month) });
  const e = save.error?.fields ?? {};
  const change = (f: () => void) => { f(); setTyped({}); save.reset(); };
  return (
    <FormDialog title={t ? 'Update a sales target' : 'Set a sales target'} onClose={onClose} onSubmit={() => save.mutate(v)} submit={t ? 'Update target' : 'Save target'} busy={save.isPending} disabled={!who || !q.data || !allowed || !v.revenue.trim()}>
      {(save.error && !Object.keys(e).length || q.error) && <p role="alert" className="font-medium text-urgent-text">{(save.error ?? q.error)!.message}</p>}
      <Field label="Sales Executive" required hint={q.data && !people.length ? 'Nobody has a Sales role yet. Add someone under Team.' : undefined}>{(p) => <select {...p} className="input" value={who} onChange={(x) => change(() => setWho(x.target.value))}><option value="">Choose a person</option>{people.map((x) => <option key={x.id} value={x.id!}>{x.name}</option>)}</select>}</Field>
      <Field label="Month" required error={e.month}>{(p) => <select {...p} className="input" value={month} onChange={(x) => change(() => setMonth(x.target.value))}>{monthsToPick(month).map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select>}</Field>
      {who && q.data && <p className="text-sm text-muted">{t ? `A target is set for this month. ${allowed ? 'Saving changes it.' : 'Your role cannot update it.'}` : `No target is set for this month yet.${allowed ? '' : ' Your role cannot add one.'}`}</p>}
      <TargetFields v={v} errors={e} onChange={(x) => setTyped({ ...typed, ...x })} />
      {t && rights.remove && <Button kind="ghost" sm busy={save.isPending} onClick={async () => { if (await confirm({ title: 'Delete this target?', body: `${people.find((p) => p.id === who)?.name ?? 'This person'} will have no target for this month. You can set one again later.`, confirm: 'Delete target', danger: true })) save.mutate({ revenue: null }); }}>Delete this target</Button>}
    </FormDialog>
  );
}
