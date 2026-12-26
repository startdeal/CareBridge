import { useState } from 'react';
import { Copy, CreditCard, Plus } from 'lucide-react';
import { PRIORITIES, PRIORITY_HELP, PRIORITY_LABEL, SLA_LIMITS, type AppSettings, type Priority, type SlaSettings } from '@sscc/shared';
import { api, useAction, useGet, type PaymentSettings, type SupportFee } from '../api.ts';
import { useFilters } from '../filters.ts';
import { useMe } from '../session.tsx';
import { ActiveBadge, Button, CurrencySelect, Dialog, Empty, Field, fmtDate, FormDialog, Load, money, PageHeader, Tag, toast, useConfirm, Views } from '../ui.tsx';
import { Companies, WebhookMonitor } from './Companies.tsx';

const TABS = [
  { key: 'general', label: 'General', about: 'Your company name, default currency, and the lists people pick from.' },
  { key: 'companies', label: 'Companies', about: 'Connect each company\'s SocialSell to CareBridge and manage its keys.' },
  { key: 'activity', label: 'Webhook activity', about: 'What SocialSell sends here, what is sent back, and anything that needs attention.' },
  { key: 'payments', label: 'Payments', about: 'How customers pay, and the fixed fees staff can add to tickets.' },
  { key: 'deadlines', label: 'Ticket deadlines', about: 'How long each priority has to be resolved, and when to warn that a deadline is close. Seen by staff only.' },
] as const;

/** Only the Admin role opens this page; the API checks the same on every request. */
export function Settings() {
  const f = useFilters();
  const tab = TABS.find((t) => t.key === f.get('tab')) ?? TABS[0];
  return (
    <>
      <PageHeader title="Settings" />
      <Views label="Settings" value={tab.key} onChange={(t) => f.set({ tab: t === 'general' ? '' : t, status: '' })} items={[...TABS]} />
      <div className="max-w-3xl min-w-0 pt-5">
        <p className="mb-7 text-muted">{tab.about}</p>
        {tab.key === 'general' ? <General /> : tab.key === 'companies' ? <Companies /> : tab.key === 'activity' ? <WebhookMonitor /> : tab.key === 'deadlines' ? <TicketDeadlines /> : <Payments />}
      </div>
    </>
  );
}

const toForm = (s: AppSettings) => ({ companyName: s.companyName, currency: s.currency, plans: s.plans.join('\n'), modules: s.modules.join('\n') });
const lines = (t: string) => t.split('\n').map((x) => x.trim()).filter(Boolean);
/** A problem with one line arrives as "plans.3": show it under the list, with the line it is about. */
function listError(e: Record<string, string>, key: string, list: string[]) {
  if (e[key]) return e[key];
  const at = Object.keys(e).find((k) => k.startsWith(`${key}.`));
  const line = at && list[Number(at.slice(key.length + 1))];
  return at && (line ? `"${line.length > 40 ? `${line.slice(0, 40)}…` : line}": ${e[at]}` : e[at]);
}

function General() {
  const s = useMe().settings;
  const [v, set] = useState(() => toForm(s));
  const plans = lines(v.plans), modules = lines(v.modules);
  const save = useAction(() => api.put<AppSettings>('/settings', { companyName: v.companyName, currency: v.currency, plans, modules }), { done: 'Settings saved', quiet: true, onDone: (r) => set(toForm(r)) });
  const e = save.error?.fields ?? {};
  return (
    <form noValidate className="space-y-7" onSubmit={(x) => { x.preventDefault(); save.mutate(); }}>
      {save.error && <p role="alert" className="font-medium text-urgent-text">{Object.keys(e).length ? 'Nothing was saved. Correct the fields marked below, then save again.' : `Nothing was saved. ${save.error.message}`}</p>}
      <div className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
        <Field label="Company name" required hint="Shown in the account menu" error={e.companyName}>{(p) => <input {...p} className="input" value={v.companyName} onChange={(x) => set({ ...v, companyName: x.target.value })} />}</Field>
        <Field label="Default currency" hint="For new prices only. Existing prices keep their own currency." error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => set({ ...v, currency })} />}</Field>
        <Field label="Subscription plans" hint="One per line. Offered when editing a customer." error={listError(e, 'plans', plans)}>{(p) => <textarea {...p} className="input" rows={7} value={v.plans} onChange={(x) => set({ ...v, plans: x.target.value })} />}</Field>
        <Field label="Application modules" hint="One per line. Suggested when creating tickets." error={listError(e, 'modules', modules)}>{(p) => <textarea {...p} className="input" rows={7} value={v.modules} onChange={(x) => set({ ...v, modules: x.target.value })} />}</Field>
      </div>
      <Button kind="primary" type="submit" busy={save.isPending}>Save settings</Button>
    </form>
  );
}

/** Ticket deadlines (SLA): hours per priority. Deadlines are worked out when needed, so a change applies to every ticket. */
const slaForm = (s: SlaSettings) => ({ ...Object.fromEntries(PRIORITIES.map((p) => [p, String(s.targets[p])])), dueSoonHours: String(s.dueSoonHours) }) as Record<Priority | 'dueSoonHours', string>;
const asHours = (v: string) => (v.trim() === '' ? null : Number(v));
const inDays = (v: string) => { const h = Number(v); return Number.isInteger(h) && h >= 24 ? `${Math.round((h / 24) * 10) / 10} ${h === 24 ? 'day' : 'days'}` : ''; };
function TicketDeadlines() {
  const s = useMe().settings.sla;
  const [v, set] = useState(() => slaForm(s));
  const save = useAction(() => api.put<AppSettings>('/settings/sla', { targets: Object.fromEntries(PRIORITIES.map((p) => [p, asHours(v[p])])), dueSoonHours: asHours(v.dueSoonHours) }),
    { done: 'Deadlines saved', quiet: true, onDone: (r) => set(slaForm(r.sla)) });
  const e = save.error?.fields ?? {};
  const hours = (key: Priority | 'dueSoonHours', max: number) => (p: { id: string }) => (
    <span className="flex items-center gap-2"><input {...p} type="number" inputMode="numeric" min={1} max={max} step={1} className="input !w-28" value={v[key]} onChange={(x) => set({ ...v, [key]: x.target.value })} /><span className="text-muted">hours</span></span>
  );
  return (
    <form noValidate className="space-y-7" onSubmit={(x) => { x.preventDefault(); save.mutate(); }}>
      {save.error && <p role="alert" className="font-medium text-urgent-text">{Object.keys(e).length ? 'Nothing was saved. Correct the fields marked below, then save again.' : `Nothing was saved. ${save.error.message}`}</p>}
      <section>
        <h2 className="mb-4">Time to resolve</h2>
        <div className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
          {[...PRIORITIES].reverse().map((p) => <Field key={p} label={PRIORITY_LABEL[p]} hint={[inDays(v[p]), PRIORITY_HELP[p]].filter(Boolean).join('. ')} error={e[`targets.${p}`]}>{hours(p, SLA_LIMITS.maxTargetHours)}</Field>)}
        </div>
      </section>
      <Field label="Due soon" hint="A ticket shows as due soon this many hours before its deadline, and its assignee is reminded once." error={e.dueSoonHours}>{hours('dueSoonHours', SLA_LIMITS.maxDueSoonHours)}</Field>
      <div className="note space-y-1.5 px-3 py-2 text-sm">
        <p>A ticket's clock starts when it is created, or when it is reopened. Tickets created before {fmtDate(s.startedAt)}, when deadlines started, count from that day.</p>
        <p>Changing a target changes the deadline of every ticket, past ones included, and the figures in Reports.</p>
        <p>Tickets waiting on the customer (Waiting for Customer, Proposal Sent, Awaiting Approval, Fixed) show as on hold and get no reminders, but their clock keeps running.</p>
        <p>When a ticket becomes overdue, its assignee and everyone who assigns tickets are told once.</p>
      </div>
      <Button kind="primary" type="submit" busy={save.isPending}>Save deadlines</Button>
    </form>
  );
}

/**
 * Admins: the payment provider and mode in use and whether they are ready. Read-only: the provider, mode and keys are
 * set in the server's environment (docs/PAYMENTS.md), so secrets are never typed into or shown by the browser.
 */
function Payments() {
  const q = useGet<PaymentSettings>('/payments/settings');
  const set = (ok: boolean) => <ActiveBadge active={ok} label={ok ? 'Set' : 'Not set'} />;
  return (
    <Load q={q}>{(d) => (
      <div className="space-y-8">
        <section>
          <h2 className="mb-1 flex items-center gap-2"><CreditCard size={18} />Payment provider</h2>
          <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-3">
            <div><dt className="text-sm text-muted">Provider</dt><dd className="font-medium">{d.provider === 'none' ? 'None (payment off)' : d.providers.find((p) => p.name === d.provider)?.label}</dd></div>
            <div><dt className="text-sm text-muted">Mode</dt><dd className="font-medium">{d.provider === 'mock' ? 'Mock (test, no money moves)' : d.mode === 'live' ? 'Live (real money)' : 'Test'}</dd></div>
            <div><dt className="text-sm text-muted">Status</dt><dd><ActiveBadge active={d.ready} label={d.ready ? 'Ready' : 'Off'} /></dd></div>
          </dl>
          {d.problems.length > 0 && <div role="alert" className="mt-4 rounded-md border border-urgent-text/40 px-3 py-2 text-sm"><p className="font-medium text-urgent-text">Payment is off until this is fixed:</p><ul className="mt-1 list-disc pl-5">{d.problems.map((p) => <li key={p}>{p}</li>)}</ul></div>}
          {d.warnings.length > 0 && <div className="note mt-3 px-3 py-2 text-sm"><ul className="list-disc pl-5">{d.warnings.map((w) => <li key={w}>{w}</li>)}</ul></div>}
          <p className="mt-4 text-sm"><span className="text-muted">Checkout offers, in this order:</span> {d.methods.map((m) => METHOD_LABEL[m] ?? m).join(', ')}. <span className="text-muted">The customer picks one (and the bank, for net banking) in the checkout; Razorpay shows only the methods the account is approved for.</span></p>
        </section>
        <Fees />
        <details className="border-y border-line py-3">
          <summary className="cursor-pointer font-medium">Provider set-up details</summary>
          <div className="space-y-6 pt-4">
          <ul className="divide-y divide-line">{d.providers.map((p) => (
            <li key={p.name} className="py-3">
              <p className="flex flex-wrap items-center gap-2 font-medium">{p.label}{p.selected && <Tag>in use</Tag>}<span className="text-sm font-normal text-muted">modes: {p.modes.join(', ')}</span></p>
              {p.name === 'mock'
                ? <p className="mt-1 text-sm text-muted">Simulated checkout with successful and failed payments, always labelled TEST PAYMENT; refunds from the payment lists. {p.allowedHere ? 'Allowed on this server.' : 'Refused on this server (production).'}</p>
                : <dl className="mt-2 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[180px_minmax(0,1fr)]">
                    <dt className="text-muted">Key ID</dt><dd className="num">{p.keyId ?? 'Not set'}{p.keyKind && <> · {p.keyKind} key</>}</dd>
                    <dt className="text-muted">Key secret</dt><dd>{set(p.keySecretSet)}</dd>
                    <dt className="text-muted">Webhook secret</dt><dd>{set(p.webhookSecretSet)}</dd>
                    <dt className="text-muted">Webhook URL</dt><dd className="num break-all">{window.location.origin}{p.webhookPath}</dd>
                    <dt className="text-muted">Webhook events</dt><dd className="flex flex-wrap gap-1">{p.webhookEvents.map((e) => <Tag key={e}>{e}</Tag>)}</dd>
                  </dl>}
            </li>
          ))}</ul>
        <div className="text-sm text-muted">
          <h2 className="mb-2 text-base text-ink">Changing the provider or mode</h2>
          <p>Set <span className="num">PAYMENT_PROVIDER</span> (none, mock or razorpay), <span className="num">PAYMENT_MODE</span> (test or live), <span className="num">PAYMENT_METHODS</span> and the Razorpay keys in the server's environment (<span className="num">server/.env</span>), then restart the API. Live mode is refused until live keys and the webhook secret are set. Secrets are never shown here.</p>
          <p className="mt-2">Payments so far: {(['SUCCESSFUL', 'PENDING', 'FAILED', 'REFUNDED'] as const).map((s) => `${d.counts[s] ?? 0} ${{ SUCCESSFUL: 'paid', PENDING: 'pending', FAILED: 'failed', REFUNDED: 'refunded' }[s]}`).join(' · ')}. The full history is under Services → Payments.</p>
        </div>
          </div>
        </details>
      </div>
    )}</Load>
  );
}

const METHOD_LABEL: Record<string, string> = { upi: 'UPI (QR code and UPI apps)', card: 'Credit and debit cards', netbanking: 'Net banking', wallet: 'Wallets' };

/** Fixed fees staff can apply to tickets (fixed-price support). Never deleted, so tickets keep their history. */
function Fees() {
  const q = useGet<SupportFee[]>('/payments/fees');
  const [editing, setEditing] = useState<SupportFee | 'new' | null>(null);
  return (
    <section>
      <div className="mb-1 flex items-center justify-between gap-3"><h2>Ticket fees</h2><Button sm icon={Plus} onClick={() => setEditing('new')}>Add fee</Button></div>
      <p className="mb-3 text-sm text-muted">Fixed support or service fees. Staff who can create proposals apply them to tickets raised in SocialSell, where the customer pays. Changing a fee does not change fees already applied. Custom work is priced with a proposal, not a fee.</p>
      <Load q={q} rows={3}>{(fees) => fees.length ? (
        <ul className="divide-y divide-line border-y border-line">{fees.map((f) => (
          <li key={f.id}><button className="row grid w-full items-center gap-x-6 gap-y-1 py-3 text-left sm:grid-cols-[minmax(0,1fr)_140px_90px]" onClick={() => setEditing(f)}>
            <span className="min-w-0"><span className="block font-medium break-words">{f.name}</span>{f.description && <span className="block truncate text-sm text-muted">{f.description}</span>}</span>
            <span className="num">{money(f.amount, f.currency)}<span className="block text-sm text-muted">applied {f._count?.ticketFees ?? 0}×</span></span>
            <ActiveBadge active={f.isActive} />
          </button></li>
        ))}</ul>
      ) : <Empty icon={CreditCard} title="No fees yet">Add a fixed fee, such as a support fee, for staff to apply to tickets.</Empty>}</Load>
      {editing && <FeeForm fee={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

function FeeForm({ fee, onClose }: { fee?: SupportFee; onClose: () => void }) {
  const me = useMe();
  const [v, set] = useState({ name: fee?.name ?? '', description: fee?.description ?? '', amount: fee ? String(Number(fee.amount)) : '', currency: fee?.currency ?? me.settings.currency, isActive: fee?.isActive ?? true });
  const save = useAction(() => { const body = { ...v, amount: Number(v.amount) }; return fee ? api.patch(`/payments/fees/${fee.id}`, body) : api.post('/payments/fees', body); }, { done: 'Fee saved', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={fee ? `Edit ${fee.name}` : 'Add a fee'} onClose={onClose} onSubmit={() => save.mutate()} submit="Save fee" busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Name" required error={e.name}>{(p) => <input {...p} className="input" maxLength={120} value={v.name} onChange={(x) => set({ ...v, name: x.target.value })} />}</Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Amount" required error={e.amount}>{(p) => <input {...p} type="number" min={0.01} step="0.01" className="input num" value={v.amount} onChange={(x) => set({ ...v, amount: x.target.value })} />}</Field>
        <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => set({ ...v, currency })} />}</Field>
      </div>
      <Field label="Description for the customer" hint="Optional, e.g. what the fee covers" error={e.description}>{(p) => <textarea {...p} className="input" rows={2} maxLength={1000} value={v.description} onChange={(x) => set({ ...v, description: x.target.value })} />}</Field>
      <label className="flex items-center gap-2"><input type="checkbox" checked={v.isActive} onChange={(x) => set({ ...v, isActive: x.target.checked })} />Staff can apply this fee</label>
    </FormDialog>
  );
}

export type Secrets = { title: string; items: [string, string][] };

export function SecretsDialog({ s, onClose }: { s: Secrets; onClose: () => void }) {
  const confirm = useConfirm();
  const copy = (v: string) => void navigator.clipboard.writeText(v).then(() => toast.success('Copied'), () => toast.error('Could not copy. Select the text instead.'));
  // They are shown only once, so a stray Escape must not lose them.
  const leave = async () => { if (await confirm({ title: 'Have you saved these?', body: 'They cannot be shown again. If they are lost, a new key has to be made.', confirm: 'I have saved them' })) onClose(); };
  return (
    <Dialog title={s.title} onClose={() => void leave()} wide footer={<footer className="flex justify-end border-t border-line px-6 py-4"><Button kind="primary" onClick={onClose}>I have saved these</Button></footer>}>
      <div className="space-y-5 p-6">
        <p className="note px-3 py-2.5">Copy these now. For your security they will not be shown again.</p>
        {s.items.map(([k, v]) => <div key={k}><p className="mb-1 text-sm font-medium">{k}</p><div className="flex gap-2"><code className="input flex !h-auto min-h-9 items-center text-sm break-all">{v}</code><Button icon={Copy} aria-label={`Copy ${k}`} onClick={() => copy(v)} /></div></div>)}
      </div>
    </Dialog>
  );
}
