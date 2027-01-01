import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Inbox, MessageSquare, Paperclip, Plus, SlidersHorizontal, UserPlus, X } from 'lucide-react';
import { CATEGORY_LABEL, PRIORITIES, PRIORITY_HELP, PRIORITY_LABEL, REQUEST_MODULE, REQUEST_TYPE_LABEL, REQUEST_TYPES, seesTeamTickets, STATUS_LABEL, TICKET_CATEGORIES, TICKET_STATUSES, type Priority } from '@sscc/shared';
import { api, installationName, useAction, useGet, withQuery, type Installation, type Page, type Person, type TicketRow } from '../api.ts';
import { BulkAssign } from '../components/BulkAssign.tsx';
import { CustomerPicker } from '../components/CustomerPicker.tsx';
import { FilePicker, withFiles } from '../components/Files.tsx';
import { PrioritySwitch } from '../components/PrioritySwitch.tsx';
import { dayEnd, dayStart, useFilters } from '../filters.ts';
import { useCan, useMe } from '../session.tsx';
import { Ago, Button, cx, DateFilter, DueBadge, Empty, Field, FormDialog, Load, PageHeader, Pager, PriorityBadge, RowLink, SearchBox, StatusBadge, useLastPage, Views, fmtDate } from '../ui.tsx';

interface Queues { all: number; open: number; mine: number; unassigned: number; urgent: number; waiting: number; services: number; requests: number; deleted: number; overdue: number; dueSoon: number }
const QUEUES: { key: keyof Queues; label: string; set: Record<string, string> }[] = [
  { key: 'open', label: 'Open', set: { open: '1' } },
  { key: 'mine', label: 'Assigned to me', set: { open: '1', assignee: 'me' } },
  { key: 'unassigned', label: 'Unassigned', set: { open: '1', assignee: 'none' } },
  { key: 'urgent', label: 'Urgent', set: { open: '1', priority: 'URGENT' } },
  // Ticket deadlines: open tickets past their deadline or close to it (tickets on hold are left out).
  { key: 'overdue', label: 'Overdue', set: { sla: 'overdue' } },
  { key: 'dueSoon', label: 'Due soon', set: { sla: 'due_soon' } },
  { key: 'waiting', label: 'Waiting for customer', set: { status: 'WAITING_FOR_CUSTOMER' } },
  // Requests from SocialSell: open ones, shown once there are any.
  { key: 'services', label: 'Service requests', set: { open: '1', requestType: 'SERVICE_REQUEST' } },
  { key: 'requests', label: 'Update requests', set: { open: '1', requestType: 'UPDATE_REQUEST' } },
  { key: 'all', label: 'All', set: { view: 'all' } },
  { key: 'deleted', label: 'Deleted in SocialSell', set: { deleted: '1' } },
];
const FILTER_KEYS = ['q', 'status', 'priority', 'category', 'assignee', 'customerId', 'installation', 'open', 'from', 'to', 'view', 'deleted', 'module', 'requestType', 'awaiting', 'sla'];
/** The customer's company and, for a ticket from SocialSell, which installation it was raised in. */
const origin = ({ customer: { company }, installation: i }: TicketRow) => (i ? (company && company !== i.company.name ? `${company} · ${installationName(i)}` : installationName(i)) : company);
const SLA_FILTER_LABEL: Record<string, string> = { overdue: 'Overdue', due_soon: 'Due soon' };
/** Shown only while they have something in them, or are the current view. */
const OCCASIONAL: (keyof Queues)[] = ['services', 'requests', 'deleted'];

export function Tickets() {
  const can = useCan();
  const me = useMe();
  // Bulk assignment: Admins for any ticket, Developers for the tickets assigned to them (the API refuses everything else).
  const bulk = can('tickets.assign') && (me.isAdmin || me.roleType === 'DEVELOPER');
  const pickable = (t: TicketRow) => me.isAdmin || t.assignee?.id === me.id;
  // Someone who only ever has their own tickets gets no "Unassigned" queue and no assignee filter.
  const team = seesTeamTickets(can);
  const create = can('tickets.create') && can('customers.view'); // a ticket is raised for a customer
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [assigning, setAssigning] = useState(false);
  const [sp, setSp] = useSearchParams();
  // Arriving without any filter shows the open queue.
  const bare = !FILTER_KEYS.some((k) => sp.get(k));
  const f = useFilters();
  const [creating, setCreating] = useState(false);
  // "New ticket" in the header links here, including while this page is already open.
  const asked = sp.get('new') === '1';
  useEffect(() => { if (asked) { setCreating(true); f.set({ new: '' }, true); } }, [asked, f.set]);
  const [more, setMore] = useState(false);
  const people = useGet<Person[]>(team ? '/tickets/assignees' : null).data ?? [];
  const installations = useGet<Installation[]>('/tickets/installations').data ?? [];
  const queues = useGet<Queues>('/tickets/queues', { poll: 30_000 }).data;
  const open = bare ? '1' : f.get('open');
  const page = Number(f.get('page') || 1);
  const q = useGet<Page<TicketRow>>(withQuery('/tickets', { page, pageSize: 25, q: f.get('q'), status: f.get('status'), priority: f.get('priority'), category: f.get('category'), assignee: f.get('assignee'), customerId: f.get('customerId'), installation: f.get('installation'), open, awaiting: f.get('awaiting'), module: f.get('module'), requestType: f.get('requestType'), sla: f.get('sla'), deleted: f.get('deleted'), from: dayStart(f.get('from')), to: dayEnd(f.get('to')), sort: f.get('sort') || 'newest' }), { keep: true, poll: 30_000 });
  useLastPage(q.data, (p) => f.set({ page: String(p), ...(bare && { open: '1' }) }, true));
  const setQ = useCallback((v: string) => f.set({ q: v }), [f.set]);
  // Only tickets on screen stay selected: a new page or filter starts again.
  const listUrl = sp.toString();
  useEffect(() => setPicked(new Set()), [listUrl]);
  const toggle = (ids: string[], on: boolean) => setPicked((s) => { const n = new Set(s); for (const id of ids) if (on) n.add(id); else n.delete(id); return n; });

  const current = useMemo(() => {
    if (bare) return 'open';
    const on = Object.fromEntries(['open', 'assignee', 'priority', 'status', 'view', 'deleted', 'module', 'requestType', 'sla'].map((k) => [k, sp.get(k) ?? '']).filter(([, v]) => v));
    return QUEUES.find((x) => JSON.stringify(Object.entries(x.set).sort()) === JSON.stringify(Object.entries(on).sort()))?.key;
  }, [sp, bare]);
  const pickQueue = (set: Record<string, string>) => setSp({ ...set, ...(sp.get('q') && { q: sp.get('q')! }), ...(sp.get('sort') && { sort: sp.get('sort')! }) });
  const clear = () => setSp({ view: 'all' });
  const filtered = ['q', 'status', 'priority', 'category', 'assignee', 'customerId', 'installation', 'from', 'to', 'awaiting', 'requestType', 'sla'].some((k) => f.get(k));
  const extra = ['category', 'requestType', 'installation', 'from', 'to'].filter((k) => f.get(k)).length;
  // Choosing an explicit status leaves the "open only" view, so finished statuses can be found.
  const setStatus = (v: string) => f.set({ status: v, open: '', view: v ? '' : 'all' });

  return (
    <>
      <PageHeader title="Tickets" actions={create && <Button kind="primary" icon={Plus} onClick={() => setCreating(true)}>New ticket</Button>} />
      <Views label="Queues" value={current} onChange={(k) => pickQueue(QUEUES.find((x) => x.key === k)!.set)} items={QUEUES.filter((x) => team || x.key !== 'unassigned').filter((x) => !OCCASIONAL.includes(x.key) || current === x.key || !!queues?.[x.key]).map((x) => ({ key: x.key, label: x.label, count: queues?.[x.key], alert: x.key === 'urgent' || x.key === 'overdue' }))} />
      <section className="min-w-0">
        <div className="filters grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          <SearchBox className="col-span-2 sm:w-auto sm:min-w-52 sm:flex-1" value={f.get('q')} onChange={setQ} placeholder="Search by ticket ID, subject or customer" />
          <select aria-label="Priority" className="input sm:!w-34" value={f.get('priority')} onChange={(e) => f.set({ priority: e.target.value, ...(bare && { open: '1' }) })}><option value="">Any priority</option>{[...PRIORITIES].reverse().map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}</select>
          <select aria-label="Status" className="input sm:!w-40" value={f.get('status')} onChange={(e) => setStatus(e.target.value)}><option value="">{open === '1' ? 'Open statuses' : 'Any status'}</option>{f.get('status').includes(',') && <option value={f.get('status')}>{f.get('status').split(',').map((s) => STATUS_LABEL[s as keyof typeof STATUS_LABEL] ?? s).join(', ')}</option>}{TICKET_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select>
          {team && <select aria-label="Assigned to" className="input sm:!w-36" value={f.get('assignee')} onChange={(e) => f.set({ assignee: e.target.value, ...(bare && { open: '1' }) })}><option value="">Anyone</option><option value="me">Me</option><option value="none">Unassigned</option>{people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
          <select aria-label="Sort" className="input sm:!w-38" value={f.get('sort') || 'newest'} onChange={(e) => f.set({ sort: e.target.value, ...(bare && { open: '1' }) })}><option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="priority">Highest priority</option><option value="activity">Latest activity</option></select>
          <Button icon={SlidersHorizontal} aria-expanded={more} onClick={() => setMore(!more)}>More{extra ? ` (${extra})` : ''}</Button>
          {f.get('awaiting') === 'reply' && <Button kind="ghost" icon={X} className="!px-2.5" onClick={() => f.set({ awaiting: '' })} aria-label="Show all, not only those waiting for a reply">Waiting for a reply</Button>}
          {SLA_FILTER_LABEL[f.get('sla')] && current !== 'overdue' && current !== 'dueSoon' && <Button kind="ghost" icon={X} className="!px-2.5" onClick={() => f.set({ sla: '' })} aria-label={`Show all, not only ${SLA_FILTER_LABEL[f.get('sla')]!.toLowerCase()} tickets`}>{SLA_FILTER_LABEL[f.get('sla')]}</Button>}
          {filtered && <Button kind="ghost" icon={X} className="!px-2.5" onClick={clear}>Clear</Button>}
          {(more || extra > 0) && (
            <div className="col-span-2 flex w-full flex-wrap items-center gap-2">
              <select aria-label="Type" className="input sm:!w-48" value={f.get('requestType')} onChange={(e) => f.set({ requestType: e.target.value, ...(bare && { open: '1' }) })}><option value="">Any type</option>{REQUEST_TYPES.map((t) => <option key={t} value={t}>{REQUEST_TYPE_LABEL[t]}</option>)}</select>
              <select aria-label="Category" className="input sm:!w-48" value={f.get('category')} onChange={(e) => f.set({ category: e.target.value, ...(bare && { open: '1' }) })}><option value="">Any category</option>{TICKET_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}</select>
              {(installations.length > 1 || f.get('installation')) && <select aria-label="Raised in" className="input sm:!w-56" value={f.get('installation')} onChange={(e) => f.set({ installation: e.target.value, ...(bare && { open: '1' }) })}><option value="">Any SocialSell</option>{installations.map((i) => <option key={i.id} value={i.id}>{installationName(i)}</option>)}</select>}
              <label className="flex items-center gap-2 text-muted">Created from<DateFilter className="input !w-40" value={f.get('from')} max={f.get('to') || undefined} onChange={(from) => f.set({ from, ...(bare && { open: '1' }) })} /></label>
              <label className="flex items-center gap-2 text-muted">to<DateFilter className="input !w-40" value={f.get('to')} min={f.get('from') || undefined} onChange={(to) => f.set({ to, ...(bare && { open: '1' }) })} /></label>
            </div>
          )}
        </div>
        <Load q={q} rows={10}>{(d) => !d.items.length ? (
          <Empty icon={Inbox} title={filtered ? 'No tickets match these filters' : 'No tickets here'}>{filtered ? <button className="link" onClick={clear}>Clear filters</button> : create ? 'New requests will appear here. You can also raise one on behalf of a customer.' : 'Tickets assigned to you will appear here.'}</Empty>
        ) : (
          <>
            {bulk && picked.size > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-3 rounded-md border border-line-strong bg-surface px-4 py-2.5" role="region" aria-label="Selected tickets">
                <span className="font-medium">{picked.size} selected</span>
                <Button kind="primary" sm icon={UserPlus} onClick={() => setAssigning(true)}>Bulk assign</Button>
                <Button kind="ghost" sm onClick={() => setPicked(new Set())}>Clear selection</Button>
              </div>
            )}
            <div className={cx('ledger transition-opacity', q.isPlaceholderData && 'opacity-60')}>
              <table className="hidden w-full xl:table">
                <thead><tr>{bulk && <th className="th w-10"><input type="checkbox" className="size-4" aria-label="Select all tickets on this page" disabled={!d.items.some(pickable)} checked={d.items.some(pickable) && d.items.filter(pickable).every((t) => picked.has(t.id))} onChange={(e) => toggle(d.items.filter(pickable).map((t) => t.id), e.target.checked)} /></th>}<th className="th">Ticket</th><th className="th">Customer</th><th className="th">Priority</th><th className="th">Status</th><th className="th">Due</th><th className="th">Assigned to</th><th className="th">Created</th></tr></thead>
                <tbody>{d.items.map((t) => (
                  <RowLink key={t.id} to={`/tickets/${t.number}`}>
                    {bulk && <td className="td w-10">{pickable(t) && <input type="checkbox" className="size-4" aria-label={`Select ${t.number}`} checked={picked.has(t.id)} onChange={(e) => toggle([t.id], e.target.checked)} />}</td>}
                    <td className="td max-w-0 w-[42%]"><Link to={`/tickets/${t.number}`} className="block truncate font-medium">{t.subject}</Link><span className="flex items-center gap-2.5 text-sm text-muted"><span className="num shrink-0">{t.number}</span><span className="truncate">{t.requestType !== 'TECHNICAL_SUPPORT' && `${REQUEST_TYPE_LABEL[t.requestType]} · `}{CATEGORY_LABEL[t.category]}{t.module && t.module !== REQUEST_MODULE && ` · ${t.module}`}</span><Counts t={t} /></span></td>
                    <td className="td max-w-44"><span className="block truncate">{t.customer.name}</span><span className="block truncate text-sm text-muted" title={origin(t)}>{origin(t)}</span></td>
                    <td className="td"><PriorityBadge p={t.priority} /></td>
                    <td className="td"><StatusBadge s={t.status} /></td>
                    <td className="td"><DueBadge sla={t.sla} /></td>
                    <td className="td whitespace-nowrap">{t.assignee?.name ?? <span className="text-faint">Unassigned</span>}</td>
                    <td className="td whitespace-nowrap text-muted" title={fmtDate(t.createdAt)}><Ago d={t.createdAt} /></td>
                  </RowLink>
                ))}</tbody>
              </table>
              <ul className="xl:hidden">{d.items.map((t) => (
                <li key={t.id} className="flex items-start gap-3 border-b border-line">
                  {bulk && pickable(t) && <input type="checkbox" className="mt-5 size-4 shrink-0" aria-label={`Select ${t.number}`} checked={picked.has(t.id)} onChange={(e) => toggle([t.id], e.target.checked)} />}
                  <Link to={`/tickets/${t.number}`} className="row block min-w-0 flex-1 py-4">
                    <span className="flex items-center justify-between gap-2"><span className="num text-sm text-muted">{t.number}</span><Ago d={t.createdAt} className="text-sm text-muted" /></span>
                    <span className="my-0.5 block leading-snug font-medium break-words">{t.subject}</span>
                    <span className="mb-2 block truncate text-sm text-muted">{t.customer.name}{origin(t) && ` · ${origin(t)}`}</span>
                    <span className="flex flex-wrap items-center gap-x-4 gap-y-1"><PriorityBadge p={t.priority} /><StatusBadge s={t.status} /><DueBadge sla={t.sla} /><span className="text-sm text-muted">{t.assignee?.name ?? 'Unassigned'}</span></span>
                  </Link>
                </li>
              ))}</ul>
            </div>
            <Pager {...d} onPage={(p) => f.set({ page: String(p), ...(bare && { open: '1' }) }, true)} />
          </>
        )}</Load>
      </section>
      {creating && create && <NewTicket onClose={() => setCreating(false)} />}
      {assigning && <BulkAssign ticketIds={[...picked]} onClose={() => setAssigning(false)} onDone={() => setPicked(new Set())} />}
    </>
  );
}

const Counts = ({ t }: { t: TicketRow }) => (
  <>
    {t._count.replies > 0 && <span className="num inline-flex items-center gap-1" title={`${t._count.replies} messages`}><MessageSquare size={13} />{t._count.replies}</span>}
    {t._count.attachments > 0 && <span className="num inline-flex items-center gap-1" title={`${t._count.attachments} files`}><Paperclip size={13} />{t._count.attachments}</span>}
  </>
);

export function NewTicket({ onClose, customer }: { onClose: () => void; customer?: { id: string; name: string } }) {
  const me = useMe();
  const can = useCan();
  const go = useNavigate();
  const [v, set] = useState({ customerId: customer?.id ?? '', subject: '', description: '', category: 'SUPPORT', priority: 'NORMAL' as Priority, module: '', assigneeId: '' });
  const [files, setFiles] = useState<File[]>([]);
  const [requestId] = useState(() => crypto.randomUUID?.() ?? undefined); // one per form, so a double click cannot create two tickets
  const people = useGet<Person[]>(can('tickets.assign') ? '/tickets/assignees' : null).data ?? [];
  const save = useAction(() => api.post<{ number: string }>('/tickets', withFiles({ ...v, clientRequestId: requestId }, files)), { done: 'Ticket created', onDone: (r) => { onClose(); void go(`/tickets/${r.number}`); }, quiet: true });
  const e = save.error?.fields ?? {};
  const badFile = save.error?.code === 'UPLOAD' ? save.error.message : undefined;
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  const modules = useId();
  return (
    <FormDialog title="New ticket" wide onClose={onClose} onSubmit={() => save.mutate()} submit="Create ticket" busy={save.isPending}>
      {save.error && !badFile && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Customer" required error={e.customerId && 'Choose a customer'}>{(p) => customer ? <input {...p} className="input" value={customer.name} disabled /> : <CustomerPicker {...p} value={v.customerId} onChange={(id) => set({ ...v, customerId: id })} />}</Field>
      <Field label="Subject" required error={e.subject}>{(p) => <input {...p} className="input" maxLength={200} value={v.subject} onChange={on('subject')} />}</Field>
      <Field label="Description" required error={e.description}>{(p) => <textarea {...p} className="input" rows={5} value={v.description} onChange={on('description')} />}</Field>
      <Field label="Priority" hint={PRIORITY_HELP[v.priority]} error={e.priority}>{(p) => <PrioritySwitch id={p.id} value={v.priority} onChange={(x) => set({ ...v, priority: x })} />}</Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Category" error={e.category}>{(p) => <select {...p} className="input" value={v.category} onChange={on('category')}>{TICKET_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>)}</select>}</Field>
        <Field label="Application module" error={e.module}>{(p) => <><input {...p} className="input" list={modules} value={v.module} onChange={on('module')} placeholder="Which part of SocialSell?" /><datalist id={modules}>{me.settings.modules.map((m) => <option key={m} value={m} />)}</datalist></>}</Field>
        {can('tickets.assign') && <Field label="Assign to" error={e.assigneeId}>{(p) => <select {...p} className="input" value={v.assigneeId} onChange={on('assigneeId')}><option value="">Leave unassigned</option>{people.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}</Field>}
      </div>
      <FilePicker files={files} onChange={(f) => { setFiles(f); if (badFile) save.reset(); }} error={badFile} />
    </FormDialog>
  );
}
