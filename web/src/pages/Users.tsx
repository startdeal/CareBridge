import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { KeyRound, Pencil, Plus, Power, Users as UsersIcon } from 'lucide-react';
import { ADMIN_ROLE_KEY, ROLE_TYPE_LABEL } from '@sscc/shared';
import { api, useAction, useGet, type Page, type Role, type User } from '../api.ts';
import { useContactCheck } from '../contact.ts';
import { useCan, useMe } from '../session.tsx';
import { ActiveBadge, Ago, Avatar, Button, Empty, Field, fmtDate, FormDialog, Load, PageHeader, Pager, PasswordInput, RowLink, SearchBox, useConfirm } from '../ui.tsx';
import { actionLabel } from './Audit.tsx';

export function Users() {
  const can = useCan();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const list = useGet<User[]>(`/users?q=${encodeURIComponent(q)}`, { keep: true });
  return (
    <>
      <PageHeader title="Team" actions={can('users.create') && <Button kind="primary" icon={Plus} onClick={() => setAdding(true)}>Add user</Button>} />
      <section>
        <div className="filters max-w-xl !pt-0"><SearchBox value={q} onChange={setQ} placeholder="Search by name or email" /></div>
        <Load q={list}>{(l) => !l.length ? <Empty icon={UsersIcon} title="No one found" /> : (
          <div className="scroll-x"><table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Role</th><th className="th">Status</th><th className="th hidden sm:table-cell">Last sign-in</th></tr></thead>
            <tbody>{l.map((u) => (
              <RowLink key={u.id} to={`/users/${u.id}`}>
                <td className="td"><span className="flex items-center gap-3"><Avatar name={u.name} size={32} /><span className="min-w-0"><Link to={`/users/${u.id}`} className="block font-medium">{u.name}</Link><span className="block text-sm break-all text-muted">{u.email}</span></span></span></td>
                <td className="td whitespace-nowrap">{u.role.name}{(u.bulkMessaging || u.role.bulkMessaging) && u.role.key !== ADMIN_ROLE_KEY && <span className="block text-sm text-muted">Bulk messaging</span>}</td>
                <td className="td"><ActiveBadge active={u.isActive} /></td>
                <td className="td hidden whitespace-nowrap text-muted sm:table-cell">{u.lastLoginAt ? <Ago d={u.lastLoginAt} /> : 'Never'}</td>
              </RowLink>
            ))}</tbody>
          </table></div>
        )}</Load>
      </section>
      {adding && <UserForm onClose={() => setAdding(false)} />}
    </>
  );
}

/** Random, readable, and safe to type: no look-alike characters. */
function makePassword() {
  const set = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint32Array(14))].map((n) => set[n % set.length]).join('');
}
/** A password to pass on to someone: readable at first so it can be copied, as a browser will not copy hidden text. */
function TemporaryPassword({ p, value, onChange }: { p: { id: string }; value: string; onChange: (v: string) => void }) {
  return <div className="flex gap-2"><PasswordInput {...p} visible autoComplete="new-password" value={value} onChange={(e) => onChange(e.target.value)} /><Button onClick={() => onChange(makePassword())}>Generate</Button></div>;
}

function UserForm({ user, onClose }: { user?: User; onClose: () => void }) {
  const me = useMe();
  const [v, set] = useState({ name: user?.name ?? '', email: user?.email ?? '', roleId: user?.role.id ?? '', password: '' });
  const roles = useGet<Role[]>('/roles').data ?? [];
  const self = user?.id === me.id;
  const save = useAction(() => (user ? api.patch(`/users/${user.id}`, { name: v.name, email: v.email, ...(!self && { roleId: v.roleId }) }) : api.post('/users', v)), { done: user ? 'User updated' : 'User added', quiet: true, onDone: onClose });
  const check = useContactCheck({ email: v.email });
  const e = { ...save.error?.fields, ...check.errors };
  if (save.error?.code === 'DUPLICATE_EMAIL' && !e.email) e.email = save.error.message;
  return (
    <FormDialog title={user ? 'Edit user' : 'Add user'} onClose={onClose} onSubmit={() => check.submit(() => save.mutate())} submit={user ? 'Save changes' : 'Add user'} busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Name" required error={e.name}>{(p) => <input {...p} className="input" value={v.name} onChange={(x) => set({ ...v, name: x.target.value })} autoFocus />}</Field>
      <Field label="Email" required error={e.email}>{(p) => <input {...p} type="email" className="input" value={v.email} onChange={(x) => set({ ...v, email: x.target.value })} />}</Field>
      <Field label="Role" required error={e.roleId && 'Choose a role'} hint={self ? 'Another administrator can change your role' : roles.find((r) => r.id === v.roleId)?.description}>{(p) => (
        <select {...p} className="input" disabled={self} value={v.roleId} onChange={(x) => set({ ...v, roleId: x.target.value })}><option value="" disabled>Choose a role</option>{roles.map((r) => <option key={r.id} value={r.id} disabled={!r.assignable && r.id !== user?.role.id}>{r.name}{r.type !== 'GENERAL' ? ` (${ROLE_TYPE_LABEL[r.type]})` : ''}</option>)}</select>
      )}</Field>
      {!user && <Field label="Temporary password" required error={e.password} hint="Share this privately. They will choose their own when they sign in.">{(p) => <TemporaryPassword p={p} value={v.password} onChange={(password) => set({ ...v, password })} />}</Field>}
    </FormDialog>
  );
}

function ResetPassword({ user, onClose }: { user: User; onClose: () => void }) {
  const [password, setPassword] = useState(makePassword);
  const save = useAction(() => api.post(`/users/${user.id}/reset-password`, { password }), { done: 'Password reset', quiet: true, onDone: onClose });
  return (
    <FormDialog title={`Reset password for ${user.name}`} onClose={onClose} onSubmit={() => save.mutate()} submit="Reset password" busy={save.isPending}>
      <Field label="Temporary password" error={save.error?.fields.password ?? save.error?.message} hint="Copy it before saving. They will be signed out everywhere and must choose a new password.">{(p) => <TemporaryPassword p={p} value={password} onChange={setPassword} />}</Field>
    </FormDialog>
  );
}

/** The person's own permission. Their role may give the same one: either is enough, and neither takes the other away. */
function BulkMessaging({ u }: { u: User }) {
  const always = u.role.key === ADMIN_ROLE_KEY;
  const byRole = !always && u.role.bulkMessaging;
  const save = useAction((allowed: boolean) => api.put(`/users/${u.id}/bulk-messaging`, { allowed }), { done: !u.bulkMessaging ? 'Bulk messaging allowed' : byRole ? `Turned off here; still allowed by the ${u.role.name} role` : 'Bulk messaging turned off' });
  return (
    <section className="mb-10 max-w-[70ch]">
      <h2 className="mb-3">Bulk messaging permission</h2>
      <label className="flex items-start gap-3 border-y border-line py-3">
        <input type="checkbox" className="mt-1 size-4 shrink-0" checked={always || u.bulkMessaging} disabled={always || save.isPending} onChange={(e) => save.mutate(e.target.checked)} />
        <span><span className="font-medium">Allow groups and bulk messages</span><span className="block text-sm text-muted">{always ? 'Admins can always do this.' : `Lets ${u.name} create and manage message groups, and message all Developers, all Sales Executives or everyone at once. Direct messages need no permission.`}</span></span>
      </label>
      {byRole && <p className="mt-3 text-sm">{u.name} {u.bulkMessaging ? 'also has this' : 'already has this'} from the {u.role.name} role. <span className="text-muted">{u.bulkMessaging ? 'Unticking the box does not take away what the role gives; to do that, edit the role.' : 'Tick the box only if they should keep it when the role changes. To take it away, edit the role.'}</span></p>}
    </section>
  );
}

export function UserPage() {
  const { id } = useParams();
  const can = useCan();
  const me = useMe();
  const confirm = useConfirm();
  const [dialog, setDialog] = useState<'edit' | 'reset' | null>(null);
  const [page, setPage] = useState(1);
  const q = useGet<User>(`/users/${id}`);
  const log = useGet<Page<{ id: string; action: string; entityName: string; createdAt: string; summary: string | null }>>(`/users/${id}/activity?page=${page}`, { keep: true });
  const toggle = useAction((on: boolean) => api.patch(`/users/${id}`, { isActive: on }), { done: 'User updated' });
  const ask = async (u: User) => {
    if (!u.isActive || (await confirm({ title: `Deactivate ${u.name}?`, body: 'They will be signed out immediately and cannot sign in. Tickets assigned to them stay assigned until you move them.', confirm: 'Deactivate', danger: true }))) toggle.mutate(!u.isActive);
  };
  return (
    <Load q={q}>{(u) => (
      <div>
        <PageHeader back={{ to: '/users', label: 'Team' }} title={u.name} sub={<span className="flex flex-wrap items-center gap-2.5"><span>{u.email}</span><span>{u.role.name}</span><ActiveBadge active={u.isActive} /></span>}
          actions={u.editable && <>
            {u.id !== me.id && <><Button icon={Power} busy={toggle.isPending} onClick={() => void ask(u)}>{u.isActive ? 'Deactivate' : 'Activate'}</Button><Button icon={KeyRound} onClick={() => setDialog('reset')}>Reset password</Button></>}
            <Button icon={Pencil} onClick={() => setDialog('edit')}>Edit</Button>
          </>} />
        <p className="mb-8 text-muted">Joined {fmtDate(u.createdAt)} · {u.lastLoginAt ? <>Last signed in <Ago d={u.lastLoginAt} /></> : 'Never signed in'} · {can('tickets.view') ? <Link className="link" to={`/tickets?view=all&assignee=${u.id}`}>{u._count.assignedTickets} assigned tickets</Link> : `${u._count.assignedTickets} assigned tickets`}</p>
        {can('roles.manage') && <BulkMessaging key={String(u.bulkMessaging)} u={u} />}
        <section>
          <h2 className="mb-3">Activity</h2>
          <Load q={log}>{(d) => d.items.length ? <>
            <ul className="ledger">{d.items.map((x) => <li key={x.id} className="flex justify-between gap-4 border-b border-line py-3"><span>{x.summary ?? <>{actionLabel(x.action)} {x.entityName && <span className="text-muted">{x.entityName}</span>}</>}</span><Ago d={x.createdAt} className="shrink-0 text-muted" /></li>)}</ul>
            <Pager {...d} onPage={setPage} />
          </> : <Empty icon={UsersIcon} title="No activity yet" />}</Load>
        </section>
        {dialog === 'edit' && <UserForm user={u} onClose={() => setDialog(null)} />}
        {dialog === 'reset' && <ResetPassword user={u} onClose={() => setDialog(null)} />}
      </div>
    )}</Load>
  );
}
