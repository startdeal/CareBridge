import { useCallback, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Plus, Users } from 'lucide-react';
import { FOLLOW_UP_KIND_LABEL, FOLLOW_UP_KINDS } from '@sscc/shared';
import { api, useAction, useGet, withQuery, type Customer, type CustomerRow, type Page, type User } from '../api.ts';
import { phoneKeys, useContactCheck } from '../contact.ts';
import { useFilters } from '../filters.ts';
import { useCan, useMe } from '../session.tsx';
import { ActiveBadge, Avatar, Button, cx, Empty, Field, fmtDate, fmtDay, FormDialog, Load, PageHeader, Pager, RowLink, SearchBox, SortTh, useLastPage } from '../ui.tsx';

export function Customers() {
  const can = useCan();
  const me = useMe();
  const f = useFilters();
  const [adding, setAdding] = useState(false);
  const sort = f.get('sort') || 'createdAt', dir = f.get('dir') || 'desc';
  const q = useGet<Page<CustomerRow>>(withQuery('/customers', { page: f.get('page') || 1, q: f.get('q'), status: f.get('status'), plan: f.get('plan'), followUp: f.get('followUp'), sort, dir }), { keep: true });
  const setQ = useCallback((v: string) => f.set({ q: v }), [f.set]);
  const filtered = !!(f.get('q') || f.get('status') || f.get('plan') || f.get('followUp'));
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const by = { sort, dir, onSort: (sort: string, dir: string) => f.set({ sort, dir }) };
  return (
    <>
      <PageHeader title="Customers" actions={can('customers.create') && <Button kind="primary" icon={Plus} onClick={() => setAdding(true)}>Add customer</Button>} />
      <section className="min-w-0">
        <div className="filters grid grid-cols-2 gap-2 !pt-0 sm:flex">
          <SearchBox className="col-span-2 sm:flex-1" value={f.get('q')} onChange={setQ} placeholder="Search by name, company, email, phone or account ID" />
          <select aria-label="Status" className="input sm:!w-36" value={f.get('status')} onChange={(e) => f.set({ status: e.target.value })}><option value="">Any status</option><option value="ACTIVE">Active</option><option value="INACTIVE">Inactive</option></select>
          <select aria-label="Plan" className="input sm:!w-36" value={f.get('plan')} onChange={(e) => f.set({ plan: e.target.value })}><option value="">Any plan</option>{[...new Set([...me.settings.plans, f.get('plan')])].filter(Boolean).map((p) => <option key={p} value={p}>{p}</option>)}</select>
          {can('leads.edit') && <select aria-label="Follow-up" className="input max-sm:col-span-2 sm:!w-44" value={f.get('followUp')} onChange={(e) => f.set({ followUp: e.target.value })}><option value="">Any follow-up</option><option value="due">Follow-up due</option>{FOLLOW_UP_KINDS.map((k) => <option key={k} value={k}>{FOLLOW_UP_KIND_LABEL[k]} planned</option>)}</select>}
          <select aria-label="Sort" className="input max-sm:col-span-2 sm:!w-40 xl:hidden" value={`${sort}:${dir}`} onChange={(e) => { const [s, d] = e.target.value.split(':'); f.set({ sort: s!, dir: d! }); }}><option value="createdAt:desc">Newest first</option><option value="createdAt:asc">Oldest first</option><option value="name:asc">Name A to Z</option><option value="name:desc">Name Z to A</option></select>
        </div>
        <Load q={q} rows={10}>{(d) => !d.items.length ? (
          <Empty icon={Users} title={filtered ? 'No customers match' : 'No customers yet'}>{filtered ? <button className="link" onClick={() => f.set({ q: '', status: '', plan: '', followUp: '' })}>Clear filters</button> : can('customers.create') ? 'Add your first customer to start tracking their requests.' : 'Customers linked to you will appear here.'}</Empty>
        ) : (
          <div className={cx('ledger', q.isPlaceholderData && 'opacity-60')}>
            <table className="hidden w-full xl:table">
              <thead><tr><SortTh k="name" {...by}>Customer</SortTh><th className="th">Contact</th><SortTh k="plan" {...by}>Plan</SortTh><SortTh k="status" {...by}>Status</SortTh>{can('tickets.view') && <th className="th !text-right">Tickets</th>}<SortTh k="purchaseDate" {...by}>Purchased</SortTh><SortTh k="createdAt" {...by}>Added</SortTh></tr></thead>
              <tbody>{d.items.map((c) => (
                <RowLink key={c.id} to={`/customers/${c.id}`}>
                  <td className="td max-w-64"><span className="flex items-center gap-3"><Avatar name={c.name} size={32} /><span className="min-w-0"><Link to={`/customers/${c.id}`} className="block truncate font-medium">{c.name}</Link><span className="block truncate text-sm text-muted">{c.company}</span></span></span></td>
                  <td className="td max-w-56"><span className="block truncate">{c.email}</span><span className="num block text-sm text-muted">{c.phone}</span></td>
                  <td className="td">{c.plan || <span className="text-faint">–</span>}</td><td className="td"><ActiveBadge active={c.status === 'ACTIVE'} /></td>{can('tickets.view') && <td className="td num text-right">{c._count.tickets}</td>}<td className="td num whitespace-nowrap">{fmtDay(c.purchaseDate)}</td><td className="td num whitespace-nowrap text-muted">{fmtDate(c.createdAt)}</td>
                </RowLink>
              ))}</tbody>
            </table>
            <ul className="xl:hidden">{d.items.map((c) => <li key={c.id} className="border-b border-line"><Link to={`/customers/${c.id}`} className="row block py-4"><span className="flex items-center justify-between gap-2"><span className="truncate font-medium">{c.name}</span><ActiveBadge active={c.status === 'ACTIVE'} /></span><span className="block truncate text-sm text-muted">{[c.company, c.email].filter(Boolean).join(' · ')}</span><span className="text-sm text-muted">{[c.plan, can('tickets.view') && `${c._count.tickets} tickets`].filter(Boolean).join(' · ')}</span></Link></li>)}</ul>
            <Pager {...d} onPage={(p) => f.set({ page: String(p) }, true)} />
          </div>
        )}</Load>
      </section>
      {adding && <CustomerForm onClose={() => setAdding(false)} />}
    </>
  );
}

export function CustomerForm({ customer, onClose }: { customer?: Customer; onClose: () => void }) {
  const me = useMe();
  const can = useCan();
  const go = useNavigate();
  const [v, set] = useState({
    name: customer?.name ?? '', company: customer?.company ?? '', email: customer?.email ?? '', phone: customer?.phone ?? '', socialSellAccountId: customer?.socialSellAccountId ?? '',
    purchaseDate: customer?.purchaseDate?.slice(0, 10) ?? '', plan: customer?.plan ?? '', status: customer?.status ?? 'ACTIVE', notes: customer?.notes ?? '', accountManagerId: customer?.accountManager?.id ?? '',
  });
  // Only an Admin chooses who manages a customer (the server refuses anyone else); the choices are people who can be one.
  const users = useGet<{ id: string; name: string }[]>(me.permissions.includes('customers.assign_manager') ? '/customers/managers' : null).data;
  // A number saved before the 10-digit rule may stay as it is: it is neither checked nor sent until someone changes it.
  const phone = customer && v.phone === customer.phone ? undefined : v.phone;
  const check = useContactCheck({ email: v.email, phone });
  const save = useAction(() => {
    const { accountManagerId, ...rest } = { ...v, phone };
    const body = users ? { ...rest, accountManagerId } : rest; // without the team list, leave the account manager as it is
    return customer ? api.patch<{ id?: string }>(`/customers/${customer.id}`, body) : api.post<{ id?: string }>('/customers', body);
  }, { done: customer ? 'Customer updated' : 'Customer added', quiet: true, onDone: (r) => { onClose(); if (r.id) void go(`/customers/${r.id}`); } });
  const e = { ...save.error?.fields, ...check.errors };
  if (save.error?.code === 'DUPLICATE_EMAIL' && !e.email) e.email = save.error.message;
  if (save.error?.code === 'DUPLICATE_ACCOUNT_ID') e.socialSellAccountId = save.error.message;
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  const plans = [...new Set([...me.settings.plans, v.plan])].filter(Boolean);
  return (
    <FormDialog title={customer ? 'Edit customer' : 'Add customer'} wide onClose={onClose} onSubmit={() => check.submit(() => save.mutate())} submit={customer ? 'Save changes' : 'Add customer'} busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Customer name" required error={e.name}>{(p) => <input {...p} className="input" value={v.name} onChange={on('name')} autoFocus />}</Field>
        <Field label="Company" error={e.company}>{(p) => <input {...p} className="input" value={v.company} onChange={on('company')} />}</Field>
        <Field label="Email" required error={e.email}>{(p) => <input {...p} type="email" className="input" value={v.email} onChange={on('email')} />}</Field>
        <Field label="Phone" error={e.phone}>{(p) => <input {...p} type="tel" className="input" value={v.phone} onBeforeInput={phoneKeys} onChange={(x) => set({ ...v, phone: check.phone(v.phone, x) })} />}</Field>
        <Field label="SocialSell account ID" error={e.socialSellAccountId}>{(p) => <input {...p} className="input" value={v.socialSellAccountId} onChange={on('socialSellAccountId')} />}</Field>
        <Field label="Plan" error={e.plan}>{(p) => <select {...p} className="input" value={v.plan} onChange={on('plan')}><option value="">No plan</option>{plans.map((x) => <option key={x}>{x}</option>)}</select>}</Field>
        <Field label="Purchase date" error={e.purchaseDate}>{(p) => <input {...p} type="date" className="input" value={v.purchaseDate} onChange={on('purchaseDate')} />}</Field>
        <Field label="Account status">{(p) => <select {...p} className="input" value={v.status} onChange={on('status')}><option value="ACTIVE">Active</option><option value="INACTIVE">Inactive</option></select>}</Field>
        {users && <Field label="Account manager" hint="Can always see this customer and their tickets" error={e.accountManagerId}>{(p) => <select {...p} className="input" value={v.accountManagerId} onChange={on('accountManagerId')}><option value="">None</option>{customer?.accountManager && !users.some((u) => u.id === customer.accountManager!.id) && <option value={customer.accountManager.id}>{customer.accountManager.name} (no longer available)</option>}{users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}</Field>}
      </div>
      <Field label="Notes" error={e.notes}>{(p) => <textarea {...p} className="input" rows={3} value={v.notes} onChange={on('notes')} />}</Field>
    </FormDialog>
  );
}
