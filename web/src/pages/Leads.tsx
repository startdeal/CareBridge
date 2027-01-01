import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ChartNoAxesColumn, CheckCircle2, CircleAlert, FileSpreadsheet, Goal, ListChecks, Plus, Target, Trash2, UserPlus } from 'lucide-react';
import { LEAD_KIND_LABEL, LEAD_KINDS, LEAD_SOURCE_LABEL, LEAD_SOURCES, LEAD_STAGE_LABEL, LEAD_STAGES, OPEN_LEAD_STAGES, type LeadKind, type LeadSource, type LeadStage } from '@sscc/shared';
import { api, useAction, useGet, withQuery, type Lead, type LeadRow, type Page, type Person } from '../api.ts';
import { phoneKeys, useContactCheck } from '../contact.ts';
import { monthBounds, monthLabel, useFilters } from '../filters.ts';
import { ContactButtons } from '../LeadContact.tsx';
import { useCan, useMe, useTargetRights } from '../session.tsx';
import { Ago, Avatar, Button, CurrencySelect, cx, Dialog, Empty, Field, fmtDate, fmtTime, FormDialog, LeadBadge, Load, money, PageHeader, Pager, RowLink, SearchBox, SortTh, toast, useConfirm, useLastPage, Views } from '../ui.tsx';
import { LeadBoard, type BoardData } from './LeadBoard.tsx';

/** "2026-12-20T10:30" for a datetime-local input, in the viewer's time zone. */
export const toLocalInput = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : '');
const timeFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/** When the next follow-up is, marked as overdue once its time has passed. */
export function FollowUp({ at, closed }: { at: string | null; closed?: boolean }) {
  if (!at) return <span className="text-faint">–</span>;
  const due = !closed && new Date(at).getTime() <= Date.now();
  return <time dateTime={at} className={cx('whitespace-nowrap', due && 'font-medium text-urgent-text')}>{timeFmt.format(new Date(at))}{due && ' · Overdue'}</time>;
}

/** When the lead was last contacted, on the viewer's own clock. */
const LastContact = ({ l }: { l: LeadRow }) => l.lastContactedAt && <span className="num block text-sm text-muted">Last contact <time dateTime={l.lastContactedAt} title={fmtTime(l.lastContactedAt)} className="whitespace-nowrap">{timeFmt.format(new Date(l.lastContactedAt))}</time></span>;

/** What deleting leads does, for the question asked first. */
export const deleteWarning = (n: number, converted: number) => <>
  {n === 1 ? 'Its' : 'Their'} notes, calls and follow-ups go too. This cannot be undone.
  {converted > 0 && <span className="mt-2 block text-ink">{n === 1 ? 'It is converted: the customer stays' : `${converted} of them ${converted === 1 ? 'is' : 'are'} converted: the customers stay`}, but the conversion and the revenue credited to its sales person leave the sales reports.</span>}
</>;

export function Leads() {
  const targets = useTargetRights();
  const can = useCan(), me = useMe();
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const all = can('leads.view_all');
  const owners = useGet<Person[]>(all || can('leads.assign') ? '/leads/owners' : null).data;
  const sort = f.get('sort') || 'createdAt', dir = f.get('dir') || 'desc';
  const stage = f.get('stage');
  const board = f.get('view') === 'board';
  const closed = monthBounds(f.get('closed'));
  const filters = {
    q: f.get('q'), stage: stage === 'open' ? OPEN_LEAD_STAGES.join(',') : stage, source: f.get('source'), kind: f.get('kind'), owner: f.get('owner'), followUp: f.get('followUp'), closedFrom: closed.from, closedTo: closed.to,
  };
  const q = useGet<Page<LeadRow>>(board ? null : withQuery('/leads', { page: f.get('page') || 1, ...filters, sort, dir }), { keep: true });
  const b = useGet<BoardData>(board ? withQuery('/leads/board', filters) : null, { keep: true });
  const setQ = useCallback((v: string) => f.set({ q: v }), [f.set]);
  // Select leads on the list, to delete them (one's own; any for Admin) or, for Admins, to give them to one sales person.
  // Only leads on screen stay selected: a new page, sort or filter starts again. After Select all, which reaches every
  // page, only a filter does. Selected leads are kept with whether they are converted: those keep their owner.
  const bulk = me.permissions.includes('leads.bulk_assign') && !board && !!owners;
  const deletes = can('leads.delete') && !board;
  const [picked, setPicked] = useState<Map<string, boolean>>(new Map());
  const [assigning, setAssigning] = useState(false);
  const everyPage = useRef(false);
  const filterKey = JSON.stringify([filters, board]), filterNow = useRef(filterKey);
  filterNow.current = filterKey;
  const unpick = () => { everyPage.current = false; setPicked(new Map()); };
  useEffect(unpick, [filterKey]);
  useEffect(() => { if (!everyPage.current) unpick(); }, [f.get('page'), sort, dir]);
  const isConverted = (l: LeadRow) => l.stage === 'WON' || !!l.customer || !!l.convertedAt;
  const toggle = (leads: LeadRow[], on: boolean) => setPicked((x) => { const n = new Map(x); for (const l of leads) if (on) n.set(l.id, isConverted(l)); else n.delete(l.id); return n; });
  const selectable = (l: LeadRow) => (isConverted(l) ? deletes && me.isAdmin : bulk || (deletes && (me.isAdmin || l.owner?.id === me.id)));
  /** Converted leads are only ever selected one by one. */
  const selects = bulk || deletes;
  const pickable = (l: LeadRow) => selectable(l) && !isConverted(l);
  const assignable = [...picked].filter(([, converted]) => !converted).map(([id]) => id);
  const confirm = useConfirm();
  const selectAll = useAction(async () => ({ key: filterKey, ...(await api.get<{ ids: string[]; total: number }>(withQuery('/leads/deletable', filters))) }), { onDone: (r) => {
    if (r.key !== filterNow.current) return; // the filters have changed since
    everyPage.current = true;
    setPicked(new Map(r.ids.map((id) => [id, false])));
    if (!r.total) toast.warn('There are no leads to select. Converted leads are not included.');
    else if (r.total > r.ids.length) toast.warn(`The newest ${r.ids.length.toLocaleString()} of ${r.total.toLocaleString()} leads are selected: that is the most at a time.`);
  } });
  const remove = useAction((leadIds: string[]) => api.post<{ deleted: number; kept: { reason: string }[] }>('/leads/bulk-delete', { leadIds }), { onDone: (r) => {
    unpick();
    const msg = `${plural(r.deleted, 'lead')} deleted`;
    if (r.kept.length) toast.warn(`${msg}, ${r.kept.length} not: ${[...new Set(r.kept.map((k) => k.reason))].join(' ')}`); else toast.success(msg);
  } });
  const askRemove = async () => {
    const ids = [...picked.keys()], leads = plural(ids.length, 'lead');
    if (await confirm({ title: `Delete ${leads}?`, body: <>You selected <strong>{leads}</strong>. {deleteWarning(ids.length, ids.length - assignable.length)}</>, confirm: `Delete ${leads}`, danger: true })) remove.mutate(ids);
  };
  const filtered = !!(f.get('q') || stage || f.get('source') || f.get('owner') || f.get('followUp') || f.get('kind') || closed.from);
  const clear = () => f.set({ q: '', stage: '', source: '', owner: '', followUp: '', kind: '', closed: '' });
  const listUrl = (s: LeadStage) => withQuery('/leads', { stage: s, q: f.get('q'), source: f.get('source'), kind: f.get('kind'), owner: f.get('owner'), followUp: f.get('followUp'), closed: f.get('closed') });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const by = { sort, dir, onSort: (sort: string, dir: string) => f.set({ sort, dir }) };
  return (
    <>
      <PageHeader title="Leads" sub={all ? 'Every lead, across the sales team' : 'Your leads'} actions={<>
        <Link className="btn" to="/leads/performance">{targets.any ? <><Goal size={16} />Manage sales targets</> : <><ChartNoAxesColumn size={16} />Performance</>}</Link>
        {can('leads.import') && <Link className="btn" to="/leads/import"><FileSpreadsheet size={16} />Import leads</Link>}
        {can('leads.create') && <Button kind="primary" icon={Plus} onClick={() => setAdding(true)}>Add lead</Button>}
      </>} />
      <section className="min-w-0">
        <div className="mb-4"><Views label="Show leads as" value={board ? 'board' : 'list'} onChange={(v) => f.set({ view: v === 'board' ? 'board' : '' })} items={[{ key: 'list', label: 'List' }, { key: 'board', label: 'Board' }]} /></div>
        <div className="filters grid grid-cols-2 gap-2 !pt-0 lg:flex lg:flex-wrap">
          <SearchBox className="col-span-2 lg:min-w-64 lg:flex-1" value={f.get('q')} onChange={setQ} placeholder="Search by business, contact, email, phone, interest or number" />
          <select aria-label="Stage" className="input lg:!w-40" value={stage} onChange={(e) => f.set({ stage: e.target.value })}><option value="">Any stage</option><option value="open">Open (not converted or lost)</option>{stage === 'WON,LOST' && <option value={stage}>Converted or lost</option>}{LEAD_STAGES.map((s) => <option key={s} value={s}>{LEAD_STAGE_LABEL[s]}</option>)}</select>
          <select aria-label="Follow-up" className="input lg:!w-40" value={f.get('followUp')} onChange={(e) => f.set({ followUp: e.target.value })}><option value="">Any follow-up</option><option value="due">Follow-up due</option><option value="upcoming">Next 7 days</option><option value="none">None planned</option></select>
          <select aria-label="Source" className="input lg:!w-36" value={f.get('source')} onChange={(e) => f.set({ source: e.target.value })}><option value="">Any source</option>{LEAD_SOURCES.map((s) => <option key={s} value={s}>{LEAD_SOURCE_LABEL[s]}</option>)}</select>
          <select aria-label="Type" className="input lg:!w-40" value={f.get('kind')} onChange={(e) => f.set({ kind: e.target.value })}><option value="">Any type</option>{LEAD_KINDS.map((k) => <option key={k} value={k}>{LEAD_KIND_LABEL[k]}</option>)}</select>
          {owners && <select aria-label="Sales person" className="input lg:!w-40" value={f.get('owner')} onChange={(e) => f.set({ owner: e.target.value })}><option value="">Anyone</option><option value="me">Me</option><option value="none">Unassigned</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>}
          {!board && <select aria-label="Sort" className="input lg:!w-44 2xl:hidden" value={`${sort}:${dir}`} onChange={(e) => { const [k, d] = e.target.value.split(':'); f.set({ sort: k!, dir: d! }); }}>{([['createdAt:desc', 'Newest first'], ['createdAt:asc', 'Oldest first'], ['nextFollowUpAt:asc', 'Next follow-up first'], ['businessName:asc', 'Business name A–Z'], ['stage:asc', 'By stage']] as const).map(([v, label]) => <option key={v} value={v}>{label}</option>)}{!['createdAt:desc', 'createdAt:asc', 'nextFollowUpAt:asc', 'businessName:asc', 'stage:asc'].includes(`${sort}:${dir}`) && <option value={`${sort}:${dir}`}>Sorted by the table</option>}</select>}
        </div>
        {closed.from && <p className="mb-3 text-sm text-muted">Only leads converted or lost in {monthLabel(f.get('closed'))}. <button className="link" onClick={() => f.set({ closed: '' })}>Show any month</button></p>}
        {board ? <Load q={b} rows={10}>{(d) => <LeadBoard d={d} dim={b.isPlaceholderData} listUrl={listUrl} />}</Load> : <Load q={q} rows={10}>{(d) => !d.items.length ? (
          <Empty icon={Target} title={filtered ? 'No leads match' : 'No leads yet'}>{filtered ? <button className="link" onClick={clear}>Clear filters</button> : can('leads.create') ? 'Add a lead to start tracking a prospective customer.' : 'Leads given to you will appear here.'}</Empty>
        ) : (
          <>
          {(deletes || picked.size > 0) && (
            <div className={cx('mb-3 flex flex-wrap items-center gap-3', picked.size > 0 && 'rounded-md border border-line-strong bg-surface px-4 py-2.5')} role="region" aria-label="Selected leads">
              {picked.size > 0 && <span className="font-medium" aria-live="polite">{picked.size.toLocaleString()} selected</span>}
              {bulk && picked.size > 0 && <Button kind="primary" sm icon={UserPlus} disabled={!assignable.length || assignable.length > ASSIGN_MAX} title={assignable.length > ASSIGN_MAX ? `Assign up to ${ASSIGN_MAX} leads at a time` : !assignable.length ? 'Converted leads keep their sales person' : undefined} onClick={() => setAssigning(true)}>Assign to sales person</Button>}
              {deletes && picked.size > 0 && <Button kind="danger" sm icon={Trash2} busy={remove.isPending} onClick={() => void askRemove()}>Delete</Button>}
              {deletes && <Button sm kind={picked.size ? 'ghost' : undefined} icon={ListChecks} busy={selectAll.isPending} onClick={() => selectAll.mutate()}>{`Select all${me.isAdmin ? '' : ' your'}${filtered ? ' matching' : ''} leads`}</Button>}
              {picked.size > 0 && <Button kind="ghost" sm onClick={unpick}>Clear selection</Button>}
            </div>
          )}
          <div className={cx('ledger', q.isPlaceholderData && 'opacity-60')}>
            {/* Set widths, so long names are cut short instead of pushing the table past the screen. */}
            <table className="hidden w-full table-fixed xl:table">
              <thead><tr>{selects && <th className="th w-10"><input type="checkbox" className="size-4" aria-label="Select all leads on this page" disabled={!d.items.some(pickable)} checked={d.items.some(pickable) && d.items.filter(pickable).every((l) => picked.has(l.id))} onChange={(e) => toggle(d.items.filter(pickable), e.target.checked)} /></th>}<SortTh k="businessName" {...by}>Lead</SortTh><th className="th">Contact</th><th className="th w-32"><span className="sr-only">Call, WhatsApp or copy the number</span></th><SortTh k="stage" className="w-36" {...by}>Stage</SortTh><th className="th hidden min-[1366px]:table-cell">Interested in</th><th className="th w-40">Sales person</th><SortTh k="nextFollowUpAt" className="w-54" {...by}>Next follow-up</SortTh><SortTh k="createdAt" className="hidden w-28 2xl:table-cell" {...by}>Added</SortTh></tr></thead>
              <tbody>{d.items.map((l) => (
                <RowLink key={l.id} to={`/leads/${l.number}`}>
                  {selects && <td className="td w-10">{selectable(l) ? <input type="checkbox" className="size-4" aria-label={`Select ${l.number}`} checked={picked.has(l.id)} onChange={(e) => toggle([l], e.target.checked)} /> : <span className="sr-only">{isConverted(l) ? 'Converted leads cannot be selected' : 'Not your lead'}</span>}</td>}
                  <td className="td"><Link to={`/leads/${l.number}`} className="block truncate font-medium">{l.businessName}</Link><span className="num block truncate text-sm text-muted">{l.number}{l.businessType && ` · ${l.businessType}`}</span></td>
                  <td className="td"><span className="block truncate">{l.contactName}</span><span className="block truncate text-sm text-muted">{l.email || l.phone}</span></td>
                  <td className="td px-1"><ContactButtons l={l} /></td>
                  <td className="td"><LeadBadge s={l.stage} /></td>
                  <td className="td hidden min-[1366px]:table-cell"><span className="block truncate">{l.interestedIn || <span className="text-faint">–</span>}</span>{l.expectedValue !== null && <span className="num block text-sm text-muted">{money(l.expectedValue, l.currency)}</span>}</td>
                  <td className="td whitespace-nowrap">{l.owner ? <span className="flex items-center gap-2"><Avatar name={l.owner.name} size={22} /><span className="truncate" title={l.owner.name}>{l.owner.name}</span></span> : <span className="text-faint">Unassigned</span>}</td>
                  <td className="td num"><FollowUp at={l.nextFollowUpAt} closed={l.stage === 'LOST'} /><LastContact l={l} /></td>
                  <td className="td num hidden text-muted 2xl:table-cell"><span className="block whitespace-nowrap">{fmtDate(l.createdAt)}</span><span className="block truncate text-sm">{LEAD_SOURCE_LABEL[l.source]}</span></td>
                </RowLink>
              ))}</tbody>
            </table>
            <ul className="xl:hidden">{d.items.map((l) => (
              <li key={l.id} className="flex items-start gap-2 border-b border-line">{selects && <span className="mt-5 size-4 shrink-0">{selectable(l) && <input type="checkbox" className="size-4" aria-label={`Select ${l.number}`} checked={picked.has(l.id)} onChange={(e) => toggle([l], e.target.checked)} />}</span>}<div className="min-w-0 flex-1"><Link to={`/leads/${l.number}`} className="row block py-4">
                <span className="flex items-center justify-between gap-2"><span className="truncate font-medium">{l.businessName}</span><LeadBadge s={l.stage} /></span>
                <span className="block truncate text-sm text-muted">{[l.contactName, l.email || l.phone].filter(Boolean).join(' · ')}</span>
                <span className="flex flex-wrap gap-x-2 text-sm text-muted"><span className="num">{l.number}</span>{l.owner ? <span>· {l.owner.name}</span> : all && <span className="text-faint">· Unassigned</span>}{l.nextFollowUpAt && l.stage !== 'LOST' && <span>· Follow up <FollowUp at={l.nextFollowUpAt} /></span>}{!l.nextFollowUpAt && <span>· Added <Ago d={l.createdAt} /></span>}</span>
                <LastContact l={l} />
              </Link>{l.phone && <div className="pb-3"><ContactButtons l={l} labels="short" /></div>}</div></li>
            ))}</ul>
            <Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} />
          </div>
          </>
        )}</Load>}
      </section>
      {adding && <LeadForm onClose={() => setAdding(false)} />}
      {assigning && owners && <BulkAssignLeads leadIds={assignable} owners={owners} onClose={() => setAssigning(false)} onDone={unpick} />}
    </>
  );
}

/** The server's limit for one bulk assignment. */
const ASSIGN_MAX = 100;
type BulkResult = { owner: Person; assigned: number; unchanged: number; skipped: number; failed: number; results: { leadId: string; number: string | null; outcome: 'assigned' | 'unchanged' | 'skipped' | 'failed'; from?: string | null; error?: string }[] };
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Admins: gives the selected leads to one sales person. The server checks the person and every lead again. */
function BulkAssignLeads({ leadIds, owners, onClose, onDone }: { leadIds: string[]; owners: Person[]; onClose: () => void; onDone: () => void }) {
  const confirm = useConfirm();
  const [ownerId, setOwnerId] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<BulkResult>();
  const run = useAction(() => api.post<BulkResult>('/leads/bulk-assign', { leadIds, ownerId }), {
    onDone: (r) => {
      setResult(r);
      onDone();
      const msg = `${plural(r.assigned, 'lead')} assigned to ${r.owner.name}${r.unchanged ? `, ${r.unchanged} already theirs` : ''}${r.skipped ? `, ${r.skipped} converted left as they are` : ''}${r.failed ? `, ${r.failed} failed` : ''}`;
      if (r.failed) toast.error(msg); else toast.success(msg);
    },
  });
  const leads = plural(leadIds.length, 'lead');
  if (result) return (
    <Dialog title="Leads assigned" onClose={onClose} footer={<footer className="flex justify-end px-6 pb-5"><Button kind="primary" onClick={onClose} autoFocus>Close</Button></footer>}>
      <div className="space-y-3 px-6 pt-2 pb-6">
        <p className="flex items-center gap-2"><CheckCircle2 size={18} className="text-good shrink-0" /><span><strong>{plural(result.assigned, 'lead')}</strong> assigned to {result.owner.name}{result.unchanged ? <>, {result.unchanged} already theirs</> : null}.</span></p>
        {result.assigned > 0 && <ul className="space-y-1 text-sm text-muted">{result.results.filter((r) => r.outcome === 'assigned').map((r) => <li key={r.leadId}><span className="num">{r.number}</span>: {r.from ?? 'Unassigned'} → {result.owner.name}</li>)}</ul>}
        {result.skipped + result.failed > 0 && (
          <div>
            <p className="flex items-center gap-2"><CircleAlert size={18} className="text-urgent-text shrink-0" /><strong>{plural(result.skipped + result.failed, 'lead')} not assigned</strong></p>
            <ul className="mt-2 space-y-1 text-sm text-muted">{result.results.filter((r) => r.outcome === 'skipped' || r.outcome === 'failed').map((r) => <li key={r.leadId}><span className="num">{r.number ?? 'Unknown lead'}</span>: {r.error}</li>)}</ul>
          </div>
        )}
      </div>
    </Dialog>
  );
  return (
    <FormDialog title={`Assign ${leads}`} submit="Assign" busy={run.isPending} disabled={!owners.length} onClose={onClose} onSubmit={async () => {
      const p = owners.find((x) => x.id === ownerId);
      if (!p) return setError('Choose a sales person');
      setError(undefined);
      if (await confirm({ title: 'Assign leads?', body: <>Give {leads} to <strong>{p.name}</strong>? Leads that belong to someone else are reassigned. {p.name} gets one notification, and each change is recorded in the lead's history and the audit log.</>, confirm: 'Assign' })) run.mutate();
    }}>
      <Field label="Sales person" error={error} required>{(p) => (
        <select {...p} className="input" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
          <option value="">Choose a sales person</option>
          {owners.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
        </select>
      )}</Field>
    </FormDialog>
  );
}

/**
 * Add a lead, or edit one's details. Stage, owner and follow-ups are changed on the lead's page. With `customer` it
 * is a further sale to them: an additional service or custom development.
 */
export function LeadForm({ lead, customer, onClose }: { lead?: Lead; customer?: { id: string; name: string; company: string; email: string; phone: string }; onClose: () => void }) {
  const can = useCan();
  const me = useMe();
  const go = useNavigate();
  const owners = useGet<Person[]>(!lead && can('leads.assign') ? '/leads/owners' : null).data;
  const services = useGet<string[]>('/leads/interests').data;
  const [v, set] = useState({
    businessName: lead?.businessName ?? (customer ? customer.company || customer.name : ''), contactName: lead?.contactName ?? customer?.name ?? '', email: lead?.email ?? customer?.email ?? '', phone: lead?.phone ?? customer?.phone ?? '',
    kind: 'ADDITIONAL_SERVICE' as LeadKind, interestedIn: lead?.interestedIn ?? '', expectedValue: lead?.expectedValue?.replace(/\.00$/, '') ?? '', currency: lead?.expectedValue ? lead.currency : me.settings.currency, businessType: lead?.businessType ?? '', place: lead?.place ?? '',
    source: (lead?.source ?? 'OTHER') as LeadSource, requirements: lead?.requirements ?? '', ownerId: me.id, nextFollowUpAt: '', followUpNote: '',
  });
  // A number saved before the 10-digit rule may stay as it is: it is neither checked nor sent until someone changes it.
  const phone = lead && v.phone === lead.phone ? undefined : v.phone;
  const check = useContactCheck({ email: v.email, phone });
  const save = useAction(() => {
    const { ownerId, nextFollowUpAt, followUpNote, kind, ...details } = { ...v, phone };
    if (lead) return api.patch<{ number?: string }>(`/leads/${lead.number}`, details);
    return api.post<{ number: string }>('/leads', { ...details, ...(customer && { customerId: customer.id, kind }), ...(owners && { ownerId }), ...(nextFollowUpAt && { nextFollowUpAt: fromLocalInput(nextFollowUpAt), followUpNote }) });
  }, { done: lead ? 'Lead updated' : 'Lead added', quiet: true, onDone: (r) => { onClose(); if (r.number) void go(`/leads/${r.number}`); } });
  const e = { ...save.error?.fields, ...check.errors };
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  return (
    <FormDialog title={lead ? 'Edit lead' : customer ? `Add opportunity for ${customer.name}` : 'Add lead'} wide onClose={onClose} onSubmit={() => check.submit(() => save.mutate())} submit={lead ? 'Save changes' : customer ? 'Add opportunity' : 'Add lead'} busy={save.isPending}>
      {save.error && (save.error.code === 'DUPLICATE_LEAD' || !Object.keys(e).length) && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        {customer && <Field label="Type" className="sm:col-span-2" error={e.kind}>{(p) => <select {...p} className="input" value={v.kind} onChange={on('kind')}>{LEAD_KINDS.filter((k) => k !== 'NEW_BUSINESS').map((k) => <option key={k} value={k}>{LEAD_KIND_LABEL[k]}</option>)}</select>}</Field>}
        <Field label="Business name" required error={e.businessName}>{(p) => <input {...p} className="input" value={v.businessName} onChange={on('businessName')} autoFocus />}</Field>
        <Field label="Contact person" required error={e.contactName}>{(p) => <input {...p} className="input" value={v.contactName} onChange={on('contactName')} />}</Field>
        <Field label="Email" hint="Email or phone is required" error={e.email}>{(p) => <input {...p} type="email" className="input" value={v.email} onChange={on('email')} />}</Field>
        <Field label="Phone" error={e.phone}>{(p) => <input {...p} type="tel" className="input" value={v.phone} onBeforeInput={phoneKeys} onChange={(x) => set({ ...v, phone: check.phone(v.phone, x) })} />}</Field>
        <Field label="Business type" hint="For example: Bakery, Salon, Clothing store" error={e.businessType}>{(p) => <input {...p} className="input" value={v.businessType} onChange={on('businessType')} />}</Field>
        <Field label="Place" hint="City or area" error={e.place}>{(p) => <input {...p} className="input" value={v.place} onChange={on('place')} />}</Field>
        <Field label="Lead source" error={e.source}>{(p) => <select {...p} className="input" value={v.source} onChange={on('source')}>{LEAD_SOURCES.map((s) => <option key={s} value={s}>{LEAD_SOURCE_LABEL[s]}</option>)}</select>}</Field>
        <Field label="Interested in" hint="A plan or service; pick one or type your own" error={e.interestedIn}>{(p) => <><input {...p} list="interests" className="input" value={v.interestedIn} onChange={on('interestedIn')} /><datalist id="interests">{[...me.settings.plans.map((x) => `${x} plan`), ...(services ?? [])].map((x) => <option key={x} value={x} />)}</datalist></>}</Field>
        <Field label="Expected deal value" hint="Your estimate; not counted as revenue" error={e.expectedValue}>{(p) => <input {...p} type="number" min="0" step="any" inputMode="decimal" className="input" value={v.expectedValue} onChange={on('expectedValue')} />}</Field>
        <Field label="Currency" error={e.currency}>{(p) => <CurrencySelect {...p} value={v.currency} onChange={(currency) => set({ ...v, currency })} />}</Field>
        {owners && <Field label="Sales person" hint="Leave as yourself, or give the lead to someone" error={e.ownerId}>{(p) => <select {...p} className="input" value={v.ownerId} onChange={on('ownerId')}><option value="">Unassigned</option>{owners.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select>}</Field>}
        {!lead && <Field label="First follow-up" error={e.nextFollowUpAt}>{(p) => <input {...p} type="datetime-local" className="input" value={v.nextFollowUpAt} onChange={on('nextFollowUpAt')} />}</Field>}
      </div>
      {!lead && v.nextFollowUpAt && <Field label="Follow-up note" error={e.followUpNote}>{(p) => <input {...p} className="input" value={v.followUpNote} onChange={on('followUpNote')} placeholder="What to do then" />}</Field>}
      <Field label="Requirements" hint="What they are looking for" error={e.requirements}>{(p) => <textarea {...p} className="input" rows={3} value={v.requirements} onChange={on('requirements')} />}</Field>
    </FormDialog>
  );
}
