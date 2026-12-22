// The Admin's side of sales performance: set each Sales Executive's monthly targets and watch how the team is doing.
import { useState } from 'react';
import { Link } from 'react-router';
import { Goal, Target } from 'lucide-react';
import { api, useAction, useGet, withQuery } from '../api.ts';
import { monthLabel, timeZone } from '../filters.ts';
import { useMe } from '../session.tsx';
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
  const [dialog, setDialog] = useState<{ who: string } | null>(null);
  return (
    <>
      <PageHeader back={{ to: '/leads', label: 'Leads' }} title="Manage sales targets" sub="Set monthly targets for each Sales Executive and follow their results"
        actions={<>{controls}<Button kind="primary" icon={Goal} onClick={() => setDialog({ who: '' })}>Set target</Button></>} />
      <Load q={q} rows={10}>{(d) => (
        <div className={cx('space-y-10', q.isPlaceholderData && 'opacity-60')}>
          <section className="min-w-0">
            <h2 className="mb-2">Sales Executives, {monthLabel(d.month)}</h2>
            {d.people.length ? <div className="scroll-x"><table className="w-full">
              <thead><tr><th className="th">Sales Executive</th><th className="th">Revenue received</th><th className="th">Customers converted</th>{['Added', 'Open', 'Converted', 'Lost', 'Win rate', 'Proposals'].map((h) => <th key={h} className="th !text-right">{h}</th>)}</tr></thead>
              <tbody>{d.people.map((p) => <Person key={p.id ?? 'none'} p={p} currency={me.settings.currency} onSet={() => setDialog({ who: p.id! })} />)}</tbody>
            </table></div> : <Empty icon={Target} title="No Sales Executives yet">Add someone with a Sales role under Team to set targets for them.</Empty>}
            <p className="mt-2 text-sm text-muted">Revenue is payments received, less refunds. Customers converted leaves out further sales to existing customers, which are in Converted.{d.includesTest && ' This is not the live system, so test payments are included.'}</p>
          </section>
          <Breakdown d={d} />
        </div>
      )}</Load>
      {dialog && <TargetForm who={dialog.who} month={month} onClose={() => setDialog(null)} onSaved={(m) => { setMonth(m); setDialog(null); }} />}
    </>
  );
}

function Person({ p, currency, onSet }: { p: Row; currency: string; onSet: () => void }) {
  const t = p.target, unit = t?.currency ?? currency;
  const got = p.revenue.find((r) => r.currency === unit)?.amount ?? 0, rest = p.revenue.filter((r) => r.currency !== unit);
  return (
    <tr>
      <td className="td font-medium whitespace-nowrap"><Link className="hover:underline" to={`/leads?owner=${p.id ?? 'none'}`}>{p.name}</Link>{!p.isActive && <span className="font-normal text-faint"> (inactive)</span>}
        {p.salesExecutive && <button className="link block text-sm font-normal" aria-label={`${t ? 'Change' : 'Set'} the target for ${p.name}`} onClick={onSet}>{t ? 'Change target' : 'Set target'}</button>}</td>
      <Achieved label={`Revenue of ${p.name}`} value={[money(got, unit), rest.length && `+ ${sums(rest)}`].filter(Boolean).join(' ')} target={t && Number(t.revenue) ? { text: money(t.revenue, t.currency), pct: share(Number(got), Number(t.revenue)) } : null} />
      <Achieved label={`Customers converted by ${p.name}`} value={String(p.customers)} target={t?.conversions ? { text: String(t.conversions), pct: share(p.customers, t.conversions) } : null} />
      <td className="td num text-right">{p.added}</td><td className="td num text-right">{p.open}</td><td className="td num text-right">{p.won}</td><td className="td num text-right">{p.lost}</td><td className="td num text-right">{rate(p.won, p.lost)}</td>
      <td className="td num text-right" title={`${p.proposals.accepted} accepted, ${p.proposals.rejected} rejected`}>{p.proposals.sent}</td>
    </tr>
  );
}

/** One person's target for one month. Choosing another person or month shows what is set there. */
function TargetForm({ who: first, month: firstMonth, onClose, onSaved }: { who: string; month: string; onClose: () => void; onSaved: (month: string) => void }) {
  const me = useMe();
  const confirm = useConfirm();
  const [who, setWho] = useState(first);
  const [month, setMonth] = useState(firstMonth);
  const [typed, setTyped] = useState<{ revenue?: string; currency?: string; conversions?: string }>({});
  const q = useGet<PerformanceData>(withQuery('/leads/performance', { month, tz: timeZone() }));
  const people = (q.data?.people ?? []).filter((p) => p.salesExecutive).sort((a, b) => a.name.localeCompare(b.name));
  const t = people.find((p) => p.id === who)?.target ?? null;
  const v = { revenue: t?.revenue.replace(/\.00$/, '') ?? '', currency: t?.currency ?? me.settings.currency, conversions: String(t?.conversions ?? ''), ...typed };
  const save = useAction((body: object) => api.put(`/leads/targets/${who}`, { month, ...body }), { done: 'Target saved', quiet: true, onDone: () => onSaved(month) });
  const e = save.error?.fields ?? {};
  const change = (f: () => void) => { f(); setTyped({}); save.reset(); };
  return (
    <FormDialog title="Set a sales target" onClose={onClose} onSubmit={() => save.mutate(v)} submit="Save target" busy={save.isPending} disabled={!who || !q.data || !v.revenue.trim()}>
      {(save.error && !Object.keys(e).length || q.error) && <p role="alert" className="font-medium text-urgent-text">{(save.error ?? q.error)!.message}</p>}
      <Field label="Sales Executive" required hint={q.data && !people.length ? 'Nobody has a Sales role yet. Add someone under Team.' : undefined}>{(p) => <select {...p} className="input" value={who} onChange={(x) => change(() => setWho(x.target.value))}><option value="">Choose a person</option>{people.map((x) => <option key={x.id} value={x.id!}>{x.name}</option>)}</select>}</Field>
      <Field label="Month" required error={e.month}>{(p) => <select {...p} className="input" value={month} onChange={(x) => change(() => setMonth(x.target.value))}>{monthsToPick(month).map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}</select>}</Field>
      {who && q.data && <p className="text-sm text-muted">{t ? 'A target is set for this month. Saving changes it.' : 'No target is set for this month yet.'}</p>}
      <Field label="Revenue target" hint="Payments received, less refunds. Enter 0 to set only a customer target" required error={e.revenue}>{(p) => <input {...p} type="number" min="0" step="any" inputMode="decimal" className="input" value={v.revenue} onChange={(x) => setTyped({ ...typed, revenue: x.target.value })} />}</Field>
      <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => setTyped({ ...typed, currency })} />}</Field>
      <Field label="Customer conversion target" hint="Optional. New customers won; further sales to existing ones do not count" error={e.conversions}>{(p) => <input {...p} type="number" min="0" step="1" inputMode="numeric" className="input" value={v.conversions} onChange={(x) => setTyped({ ...typed, conversions: x.target.value })} />}</Field>
      {t && <Button kind="ghost" sm busy={save.isPending} onClick={async () => { if (await confirm({ title: 'Remove this target?', body: `${people.find((p) => p.id === who)?.name ?? 'This person'} will have no target for this month. You can set one again later.`, confirm: 'Remove target', danger: true })) save.mutate({ revenue: null }); }}>Remove this target</Button>}
    </FormDialog>
  );
}
