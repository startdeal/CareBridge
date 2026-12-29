// Settings tabs for the shared SocialSell webhook: the companies connected to it, and how it is running.
import { useState } from 'react';
import { Building2, Plus, RotateCw, Send } from 'lucide-react';
import { api, useAction, useGet, withQuery, type Page } from '../api.ts';
import { useFilters } from '../filters.ts';
import { ActiveBadge, Ago, Button, cx, Empty, Field, fmtTime, FormDialog, Load, Pager, toast, useConfirm, useLastPage, Views } from '../ui.tsx';
import { SecretsDialog, type Secrets } from './Settings.tsx';

interface Credential { id: string; keyId: string; expiresAt: string | null; revokedAt: string | null; lastUsedAt: string | null; createdAt: string }
interface Installation { id: string; name: string; isActive: boolean; ratePerMinute: number; outboundUrl: string | null; credentials: Credential[] }
interface Company { id: string; name: string; isActive: boolean; installations: Installation[]; _count: { customers: number; tickets: number } }
interface NewKey { keyId: string; key: string; signingSecret: string }

const isLive = (c: Credential) => !c.revokedAt && (!c.expiresAt || new Date(c.expiresAt) > new Date());
const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

type Open = { kind: 'company'; company?: Company } | { kind: 'installation'; company: Company; installation?: Installation } | { kind: 'regenerate'; company: Company; installation: Installation };

export function Companies() {
  const confirm = useConfirm();
  const q = useGet<Company[]>('/companies');
  const [open, setOpen] = useState<Open | null>(null);
  const [secrets, setSecrets] = useState<Secrets | null>(null);
  const close = () => setOpen(null);
  const show = (title: string, k: NewKey) => setSecrets({ title, items: [['Installation key', k.key], ['Signing secret', k.signingSecret]] });
  const revoke = useAction((x: { i: string; c: string }) => api.post(`/installations/${x.i}/credentials/${x.c}/revoke`), { done: 'Key revoked' });
  const test = useAction((id: string) => api.post<{ ok: boolean; status: number | null; error: string | null }>(`/installations/${id}/updates-test`), {
    onDone: (r) => (r.ok ? toast.success(`Test update accepted (HTTP ${r.status})`) : toast.error(`Test update not accepted: ${r.error}`)),
  });
  const toggle = useAction((x: { url: string; isActive: boolean }) => api.patch(x.url, { isActive: x.isActive }), { done: 'Saved' });
  const askRevoke = async (i: Installation, c: Credential) => { if (await confirm({ title: 'Revoke this key?', body: `${i.name} can no longer send anything with ${c.keyId}. This cannot be undone.`, confirm: 'Revoke key', danger: true })) revoke.mutate({ i: i.id, c: c.id }); };
  const askToggle = async (url: string, name: string, isActive: boolean) => { if (isActive || await confirm({ title: `Disable ${name}?`, body: 'Its requests will be refused until you enable it again. Existing tickets are kept.', confirm: 'Disable', danger: true })) toggle.mutate({ url, isActive }); };
  return (
    <section>
      <div className="mb-4 flex items-start justify-between gap-6 max-sm:flex-col max-sm:gap-3">
        <div><h2>Connected companies</h2><p className="text-muted">Each SocialSell installation has its own key. The key decides which company a request belongs to.</p></div>
        <Button className="shrink-0" icon={Plus} onClick={() => setOpen({ kind: 'company' })}>Add company</Button>
      </div>
      <Load q={q} rows={3}>{(l) => l.length ? <ul className="ledger">{l.map((c) => (
        <li key={c.id} className="border-b border-line py-5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
            <div className="min-w-56 flex-1">
              <p className="flex flex-wrap items-center gap-2.5 font-medium">{c.name}{!c.isActive && <ActiveBadge active={false} label="Disabled" />}</p>
              <p className="text-sm text-muted">{plural(c._count.customers, 'customer')} · {plural(c._count.tickets, 'ticket')}</p>
            </div>
            <Button sm kind="ghost" onClick={() => void askToggle(`/companies/${c.id}`, c.name, !c.isActive)}>{c.isActive ? 'Disable' : 'Enable'}</Button>
            <Button sm kind="ghost" onClick={() => setOpen({ kind: 'company', company: c })}>Rename</Button>
            <Button sm onClick={() => setOpen({ kind: 'installation', company: c })}>Add installation</Button>
          </div>
          {c.installations.length > 0 && <ul className="mt-4 space-y-5 border-l border-line pl-5">{c.installations.map((i) => {
            const live = i.credentials.filter(isLive);
            const old = i.credentials.length - live.length;
            return (
              <li key={i.id}>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
                  <div className="min-w-48 flex-1">
                    <p className="flex flex-wrap items-center gap-2.5">{i.name}<ActiveBadge active={i.isActive && live.length > 0} label={!i.isActive ? 'Disabled' : live.length ? 'Active' : 'No working key'} /></p>
                    <p className="text-sm text-muted">Up to {plural(i.ratePerMinute, 'request')} a minute</p>
                    <p className="text-sm text-muted">{i.outboundUrl ? <>Updates go to <span className="break-all">{i.outboundUrl}</span> <button className="link" disabled={test.isPending} onClick={() => test.mutate(i.id)}>Send test</button></> : 'Updates are not sent back. Edit to add an update URL.'}</p>
                  </div>
                  <Button sm kind="ghost" onClick={() => void askToggle(`/installations/${i.id}`, i.name, !i.isActive)}>{i.isActive ? 'Disable' : 'Enable'}</Button>
                  <Button sm kind="ghost" onClick={() => setOpen({ kind: 'installation', company: c, installation: i })}>Edit</Button>
                  <Button sm onClick={() => setOpen({ kind: 'regenerate', company: c, installation: i })}>New key</Button>
                </div>
                <ul className="mt-2 space-y-1">{live.map((k) => (
                  <li key={k.id} className="flex flex-wrap items-center gap-x-3 text-sm text-muted">
                    <code>{k.keyId}</code><span>{k.lastUsedAt ? <>last used <Ago d={k.lastUsedAt} /></> : 'never used'}{k.expiresAt && `, stops ${fmtTime(k.expiresAt)}`}</span>
                    <button className="link" onClick={() => void askRevoke(i, k)}>Revoke</button>
                  </li>
                ))}{old > 0 && <li className="text-sm text-faint">{plural(old, 'older key')} no longer working</li>}</ul>
              </li>
            );
          })}</ul>}
        </li>
      ))}</ul> : <div className="ledger"><Empty icon={Building2} title="No companies yet">Add a company, then an installation, to get a key for its SocialSell.</Empty></div>}</Load>
      {open?.kind === 'company' && <CompanyForm company={open.company} onClose={close} />}
      {open?.kind === 'installation' && <InstallationForm company={open.company} installation={open.installation} onClose={close} onMade={(k) => show(`${open.company.name} is ready to connect`, k)} />}
      {open?.kind === 'regenerate' && <Regenerate company={open.company} installation={open.installation} onClose={close} onMade={(k) => show('New key created', k)} />}
      {secrets && <SecretsDialog s={secrets} onClose={() => setSecrets(null)} />}
    </section>
  );
}

function CompanyForm({ company, onClose }: { company?: Company; onClose: () => void }) {
  const [name, setName] = useState(company?.name ?? '');
  const save = useAction(() => (company ? api.patch(`/companies/${company.id}`, { name }) : api.post('/companies', { name })), { quiet: true, done: company ? 'Company renamed' : 'Company added', onDone: onClose });
  return (
    <FormDialog title={company ? 'Rename company' : 'Add company'} onClose={onClose} onSubmit={() => save.mutate()} submit="Save" busy={save.isPending}>
      <Field label="Company name" required error={save.error?.fields.name ?? save.error?.message}>{(p) => <input {...p} className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />}</Field>
    </FormDialog>
  );
}

function InstallationForm({ company, installation, onClose, onMade }: { company: Company; installation?: Installation; onClose: () => void; onMade: (k: NewKey) => void }) {
  const [v, set] = useState({ name: installation?.name ?? 'SocialSell', ratePerMinute: String(installation?.ratePerMinute ?? 300), outboundUrl: installation?.outboundUrl ?? '' });
  // One request: if anything is refused, nothing was created and no key was issued.
  const save = useAction(() => (installation ? api.patch<Partial<NewKey>>(`/installations/${installation.id}`, v) : api.post<NewKey>(`/companies/${company.id}/installations`, v)), {
    quiet: true, done: installation ? 'Installation saved' : undefined, onDone: (r) => { onClose(); if (!installation) onMade(r as NewKey); },
  });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={installation ? 'Edit installation' : `Add an installation for ${company.name}`} onClose={onClose} onSubmit={() => save.mutate()} submit={installation ? 'Save' : 'Create key'} busy={save.isPending}>
      <Field label="Name" required error={e.name ?? (Object.keys(e).length ? undefined : save.error?.message)} hint="For your own reference, such as a branch or environment">{(p) => <input {...p} className="input" value={v.name} onChange={(x) => set({ ...v, name: x.target.value })} />}</Field>
      <Field label="Update URL" error={e.outboundUrl} hint="Where CareBridge sends replies, status changes, proposals, fees and the service catalogue for this installation. Leave empty to send nothing">{(p) => <input {...p} type="url" inputMode="url" className="input" placeholder="https://" value={v.outboundUrl} onChange={(x) => set({ ...v, outboundUrl: x.target.value })} />}</Field>
      <Field label="Requests a minute" error={e.ratePerMinute} hint="Anything above this is refused and SocialSell tries again later">{(p) => <input {...p} type="number" min={1} max={60000} className="input" value={v.ratePerMinute} onChange={(x) => set({ ...v, ratePerMinute: x.target.value })} />}</Field>
    </FormDialog>
  );
}

function Regenerate({ company, installation, onClose, onMade }: { company: Company; installation: Installation; onClose: () => void; onMade: (k: NewKey) => void }) {
  const [hours, setHours] = useState('24');
  const save = useAction(() => api.post<NewKey>(`/installations/${installation.id}/credentials`, { keepOldHours: Number(hours) }), { onDone: (k) => { onClose(); onMade(k); } });
  return (
    <FormDialog title={`New key for ${company.name}`} onClose={onClose} onSubmit={() => save.mutate()} submit="Create new key" busy={save.isPending}>
      <Field label="The current key" hint={hours === '0' ? 'Choose this if the key has leaked. Requests fail until SocialSell has the new key.' : 'Gives you time to put the new key into SocialSell.'}>{(p) => (
        <select {...p} className="input" value={hours} onChange={(e) => setHours(e.target.value)}><option value="24">Keeps working for 24 hours</option><option value="168">Keeps working for 7 days</option><option value="0">Stops working now</option></select>
      )}</Field>
    </FormDialog>
  );
}

// ---------- Monitoring ----------
interface Figures { accepted: number; rejected: number; avgMs: number | null; maxMs: number | null }
interface Monitor {
  lastHour: Figures; lastDay: Figures; outcomes: { outcome: string; count: number; refused: boolean }[];
  queue: { waiting: number; retrying: number; processing: number; failed: number; oldestSeconds: number | null };
  processing: { done: number; avgMs: number | null; p95Ms: number | null; waitP95Ms: number | null };
  workers: { id: string; host: string; startedAt: string; processed: number; failed: number }[];
  byInstallation: { installationId: string; name: string; accepted: number; rejected: number }[];
  outbound: { pending: number; retrying: number; delivered: number; failed: number };
}
interface Delivery {
  id: string; status: 'PENDING' | 'DELIVERED' | 'FAILED'; attempts: number; responseStatus: number | null; lastError: string | null; nextAttemptAt: string; deliveredAt: string | null; createdAt: string;
  /** A newer copy took this failed one's place: kept as history, never sent again. */ superseded: boolean; /** SocialSell said it saved the service. */ confirmed: boolean;
  event: { id: string; type: string; ticket: { id: string; number: string } | null; /** Ticket or proposal number, or the service's name. */ about: string | null }; installation: { name: string; company: { name: string } };
}
const DELIVERY_STATUS = { PENDING: 'Waiting', DELIVERED: 'Delivered', FAILED: 'Failed' };
interface Event { id: string; eventId: string; type: string; status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED'; attempts: number; lastError: string | null; receivedAt: string; nextAttemptAt: string | null; installation: { name: string; company: { name: string } } }

const OUTCOME: Record<string, string> = {
  invalid_key: 'Unknown key', revoked_key: 'Revoked or expired key', bad_signature: 'Wrong signature', stale_timestamp: 'Timestamp too old or too new', installation_disabled: 'Installation disabled',
  rate_limited: 'Over the rate limit', validation: 'Invalid content', invalid_json: 'Not valid JSON', unknown_event: 'Unknown event type', event_id_reused: 'Event ID reused', too_large: 'Too large',
  unsupported_media_type: 'Wrong content type', unavailable: 'Could not be stored', internal: 'Server error', aborted: 'Connection dropped', not_found: 'Wrong address', bad_request: 'Unreadable request',
};
const ms = (v: number | null) => (v == null ? '–' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`);
const age = (s: number | null) => (s == null ? '' : s < 60 ? `oldest ${Math.round(s)} s` : s < 3600 ? `oldest ${Math.round(s / 60)} min` : `oldest ${Math.round(s / 3600)} h`);
const EVENT_STATUS = { PENDING: 'Waiting', PROCESSING: 'Processing', DONE: 'Done', FAILED: 'Failed' };

function Figure({ label, value, note, alert }: { label: string; value: string | number; note?: string; alert?: boolean }) {
  return <div className="min-w-0"><dt className="text-sm text-muted">{label}</dt><dd className={`num text-xl font-semibold ${alert ? 'text-urgent-text' : ''}`}>{typeof value === 'number' ? value.toLocaleString() : value}</dd><dd className="text-sm text-faint">{note}</dd></div>;
}

export function WebhookMonitor() {
  const f = useFilters();
  const status = f.get('status') === 'all' ? '' : 'FAILED';
  const q = useGet<Monitor>('/webhook-monitor', { poll: 10_000 });
  const events = useGet<Page<Event>>(withQuery('/webhook-monitor/events', { status, page: f.get('page') || 1, pageSize: 25 }), { poll: 10_000, keep: true });
  useLastPage(events.data, (p) => f.set({ page: String(p) }, true));
  const retry = useAction((id: string) => api.post(`/webhook-monitor/events/${id}/retry`), { done: 'Queued again' });
  const retryAll = useAction(() => api.post('/webhook-monitor/events/retry-failed'), { done: 'Queued again' });
  return (
    <div className="space-y-12">
      <Load q={q} rows={4}>{(m) => {
        const refused = m.outcomes.filter((o) => o.refused);
        return (
          <section>
            <h2 className="mb-4">Overview</h2>
            {!m.workers.length && <p role="alert" className="note mb-5 px-3 py-2.5">No worker is running. Requests are still being stored, and will be processed once one starts.</p>}
            <dl className="grid grid-cols-2 gap-x-6 gap-y-6 sm:grid-cols-4">
              <Figure label="Accepted" value={m.lastHour.accepted} note={`${m.lastDay.accepted.toLocaleString()} in 24 hours`} />
              <Figure label="Refused" value={m.lastHour.rejected} note={`${m.lastDay.rejected.toLocaleString()} in 24 hours`} alert={m.lastHour.rejected > 0} />
              <Figure label="Response time" value={ms(m.lastHour.avgMs)} note={m.lastHour.maxMs == null ? 'average' : `average, longest ${ms(m.lastHour.maxMs)}`} />
              <Figure label="Processing time" value={ms(m.processing.avgMs)} note={m.processing.p95Ms == null ? 'average' : `average, 95% under ${ms(m.processing.p95Ms)}`} />
              <Figure label="Waiting" value={m.queue.waiting + m.queue.processing} note={age(m.queue.oldestSeconds)} alert={(m.queue.oldestSeconds ?? 0) > 300} />
              <Figure label="Being retried" value={m.queue.retrying} />
              <Figure label="Failed" value={m.queue.failed} note={m.queue.failed ? 'needs attention' : ''} alert={m.queue.failed > 0} />
              <Figure label="Workers" value={m.workers.length} alert={!m.workers.length} />
            </dl>
            <p className="mt-4 text-sm text-faint">Figures cover the last hour unless stated. Accepted counts events, payment calls and files from SocialSell.</p>
            {(refused.length > 0 || m.byInstallation.length > 0) && <div className="mt-8 grid gap-x-12 gap-y-8 sm:grid-cols-2">
              {m.byInstallation.length > 0 && <div><h3 className="mb-2 font-medium">By installation, 24 hours</h3><ul className="ledger">{m.byInstallation.slice(0, 10).map((x) => <li key={x.installationId} className="flex justify-between gap-4 border-b border-line py-2"><span className="min-w-0 truncate">{x.name}</span><span className="num shrink-0 text-muted">{x.accepted.toLocaleString()}{x.rejected > 0 && `, ${x.rejected.toLocaleString()} refused`}</span></li>)}</ul></div>}
              {refused.length > 0 && <div><h3 className="mb-2 font-medium">Why requests were refused, 24 hours</h3><ul className="ledger">{refused.map((o) => <li key={o.outcome} className="flex justify-between gap-4 border-b border-line py-2"><span>{OUTCOME[o.outcome] ?? o.outcome}</span><span className="num text-muted">{o.count.toLocaleString()}</span></li>)}</ul></div>}
            </div>}
          </section>
        );
      }}</Load>
      <section>
        <div className="flex flex-wrap items-center justify-between gap-3"><h2>Events from SocialSell</h2>{!!q.data?.queue.failed && <Button sm icon={RotateCw} busy={retryAll.isPending} onClick={() => retryAll.mutate()}>Retry all failed</Button>}</div>
        <Views label="Events" value={status ? 'failed' : 'all'} onChange={(k) => f.set({ status: k === 'all' ? 'all' : '' })} items={[{ key: 'failed', label: 'Failed', count: q.data?.queue.failed, alert: true }, { key: 'all', label: 'All' }]} />
        <Load q={events} rows={3}>{(d) => d.items.length ? <>
          <ul>{d.items.map((e) => (
            <li key={e.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
              <span className="min-w-0"><span className="font-medium">{e.type}</span> <span className="text-muted">from {e.installation.company.name} · {e.installation.name} · <Ago d={e.receivedAt} /></span>
                <span className="block text-sm break-all text-faint">{e.eventId}</span>
                {e.lastError && <span className="block text-sm text-urgent-text">{e.lastError} ({plural(e.attempts, 'attempt')})</span>}</span>
              <span className="flex items-center gap-2"><ActiveBadge active={e.status === 'DONE'} label={EVENT_STATUS[e.status]} />{e.status === 'FAILED' && <Button sm kind="ghost" icon={RotateCw} aria-label="Try again now" onClick={() => retry.mutate(e.id)} />}</span>
            </li>
          ))}</ul>
          <Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} />
        </> : <p className="py-6 text-muted">{status ? 'Nothing has failed.' : 'No events yet.'}</p>}</Load>
      </section>
      <Updates failed={q.data?.outbound.failed} pending={q.data?.outbound.pending} retrying={q.data?.outbound.retrying} />
    </div>
  );
}

/** Ticket updates sent back to each installation. */
function Updates({ failed, pending, retrying }: { failed?: number; pending?: number; retrying?: number }) {
  const f = useFilters();
  const view = ['all', 'retrying'].includes(f.get('updates')) ? f.get('updates') : 'failed';
  const status = { all: '', retrying: 'RETRYING', failed: 'FAILED' }[view]!;
  const list = useGet<Page<Delivery>>(withQuery('/webhook-monitor/deliveries', { status, page: f.get('updatesPage') || 1, pageSize: 25 }), { poll: 10_000, keep: true });
  useLastPage(list.data, (p) => f.set({ updatesPage: String(p) }, true));
  const retry = useAction((id: string) => api.post(`/webhook-monitor/deliveries/${id}/retry`), { done: 'Queued again' });
  const retryAll = useAction(() => api.post('/webhook-monitor/deliveries/retry-failed'), { done: 'Queued again' });
  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2>Updates sent to SocialSell</h2><p className="text-muted">Replies, status changes, proposals, payments and the service catalogue.{pending ? ` ${plural(pending, 'update')} waiting.` : ''}</p></div>{!!failed && <Button sm icon={RotateCw} busy={retryAll.isPending} onClick={() => retryAll.mutate()}>Retry all failed</Button>}</div>
      <Views label="Updates" value={view} onChange={(k) => f.set({ updates: k === 'failed' ? '' : k, updatesPage: '' })} items={[{ key: 'failed', label: 'Failed', count: failed, alert: true }, { key: 'retrying', label: 'Retrying', count: retrying }, { key: 'all', label: 'All' }]} />
      <Load q={list} rows={3}>{(d) => d.items.length ? <>
        <ul>{d.items.map((x) => (
          <li key={x.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line py-3">
            <span className="min-w-0 flex-1 basis-64"><span className="font-medium">{x.event.type}</span> <span className="text-muted">{x.event.about ? `for ${x.event.about} ` : ''}to {x.installation.company.name} · {x.installation.name} · <Ago d={x.createdAt} /></span>
              <span className="block text-sm break-all text-faint">{x.event.id}</span>
              {x.status === 'DELIVERED' && <span className="block text-sm text-faint">{x.confirmed ? 'Saved by SocialSell' : `Accepted with HTTP ${x.responseStatus}`} {x.deliveredAt && <Ago d={x.deliveredAt} />}{x.attempts > 1 && ` after ${plural(x.attempts, 'attempt')}`}</span>}
              {x.lastError && <span className={cx('block text-sm', x.superseded ? 'text-faint' : 'text-urgent-text')}>{x.lastError} ({plural(x.attempts, 'attempt')}{x.status === 'PENDING' ? `, next try ${fmtTime(x.nextAttemptAt)}` : ''})</span>}</span>
            <span className="flex shrink-0 items-center gap-2"><ActiveBadge active={x.status === 'DELIVERED'} label={x.superseded ? 'Replaced' : x.status === 'PENDING' && x.lastError ? 'Retrying' : DELIVERY_STATUS[x.status]} />{(x.status === 'FAILED' ? !x.superseded : x.status === 'PENDING' && !!x.lastError) && <Button sm kind="ghost" icon={Send} aria-label="Send again now" onClick={() => retry.mutate(x.id)} />}</span>
          </li>
        ))}</ul>
        <Pager {...d} onPage={(p) => f.set({ updatesPage: String(p) }, true)} />
      </> : <p className="py-6 text-muted">{{ failed: 'Nothing has failed.', retrying: 'Nothing is being retried.', all: 'No updates sent yet.' }[view]}</p>}</Load>
    </section>
  );
}
