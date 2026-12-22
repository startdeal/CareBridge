import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { ADMIN_ROLE_KEY, allowedForRoleType, PERMISSION_REQUIRES, PERMISSIONS, ROLE_TYPE_HELP, ROLE_TYPE_LABEL, ROLE_TYPES, type Permission, type RoleType } from '@sscc/shared';
import { api, useAction, useGet, type Role, type User } from '../api.ts';
import { useMe } from '../session.tsx';
import { Button, cx, Field, FormDialog, Load, PageHeader, Tag, useConfirm } from '../ui.tsx';

const GROUPS = [...new Set(PERMISSIONS.map((p) => p.group))];

export function Roles() {
  const [edit, setEdit] = useState<Role | 'new' | null>(null);
  const confirm = useConfirm();
  const me = useMe();
  const go = useNavigate();
  const remove = useAction((r: Role) => api.del(`/roles/${r.id}`), { done: 'Role deleted' });
  /** The server makes the same checks; this only explains them before anything is tried. */
  const ask = async (r: Role) => {
    // Fresh figures: someone may have been given the role since the list loaded.
    const count = (await api.get<Role[]>('/roles')).find((x) => x.id === r.id)?._count.users ?? r._count.users;
    if (count > 0) {
      const people = me.permissions.includes('users.view') ? (await api.get<User[]>('/users')).filter((u) => u.role.id === r.id) : [];
      const inactive = people.filter((u) => !u.isActive).length;
      const body = (
        <div className="space-y-3">
          <p>{count} {count === 1 ? 'person has' : 'people have'} this role{inactive ? `, ${inactive} of them deactivated` : ''}. Give {count === 1 ? 'them' : 'each of them'} another role on the Team page first; their own access is never changed automatically.</p>
          {people.length > 0 && <ul className="list-disc pl-5">{people.map((u) => <li key={u.id}>{u.name}{!u.isActive && <span className="text-muted"> (deactivated)</span>}</li>)}</ul>}
        </div>
      );
      if (await confirm({ title: `${r.name} cannot be deleted yet`, body, confirm: 'Go to Team' })) void go('/users');
      return;
    }
    const n = r.permissions.length;
    const body = `No one has this role, so nobody loses access. Its ${n} ${n === 1 ? 'permission is' : 'permissions are'} removed with it; people, tickets and other records are not affected. This cannot be undone.`;
    if (await confirm({ title: `Delete the ${r.name} role?`, body, confirm: 'Delete role', danger: true })) remove.mutate(r);
  };
  return (
    <div>
      <PageHeader title="Roles" sub="A role decides what a team member can see and do." actions={<Button kind="primary" icon={Plus} onClick={() => setEdit('new')}>New role</Button>} />
      <Load q={useGet<Role[]>('/roles')}>{(l) => (
        <ul className="ledger">{l.map((r) => (
          <li key={r.id} className="flex min-h-[74px] flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-3.5">
            <div className="min-w-64 flex-1">
              <p className="flex items-center gap-2.5 font-medium">{r.name}{r.isSystem && <Tag>Built in</Tag>}{r.key !== ADMIN_ROLE_KEY && r.type !== 'GENERAL' && <Tag>{ROLE_TYPE_LABEL[r.type]}</Tag>}</p>
              <p className="text-muted">{r.description}</p>
            </div>
            <div className="w-60">
              <p className="text-sm text-muted">{r.key === ADMIN_ROLE_KEY ? 'All permissions' : `${r.permissions.length} of ${PERMISSIONS.length} permissions`} · {r._count.users} {r._count.users === 1 ? 'person' : 'people'}</p>
            </div>
            {!r.isSystem && <Button sm kind="ghost" icon={Trash2} aria-label={`Delete ${r.name}`} title="Delete role" disabled={remove.isPending} onClick={() => void ask(r)} />}
            {r.key === ADMIN_ROLE_KEY ? <span className="flex items-center gap-1.5 text-sm text-muted"><ShieldCheck size={15} />Cannot be changed</span> : <Button sm onClick={() => setEdit(r)}>Edit permissions</Button>}
          </li>
        ))}</ul>
      )}</Load>
      {edit && <RoleForm role={edit === 'new' ? undefined : edit} onClose={() => setEdit(null)} />}
    </div>
  );
}

function RoleForm({ role, onClose }: { role?: Role; onClose: () => void }) {
  const me = useMe();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState(new Set<Permission>(role?.permissions));
  const [type, setType] = useState<RoleType>(role?.type ?? 'GENERAL');
  /** A Developer or Sales role holds only its own kind of permissions; the server refuses anything else too. */
  const fits = (k: Permission) => allowedForRoleType(type, k);
  const pickType = (t: RoleType) => { setType(t); setPerms(new Set([...perms].filter((k) => allowedForRoleType(t, k)))); };
  const save = useAction(() => {
    const body = { name, description, ...(!role?.isSystem && { type }), permissions: [...perms] };
    return role ? api.patch(`/roles/${role.id}`, body) : api.post('/roles', body);
  }, { done: role ? 'Role updated' : 'Role created', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  const toggle = (keys: Permission[], on: boolean) => {
    const n = new Set(perms);
    for (const k of keys) {
      if (on) { n.add(k); const r = PERMISSION_REQUIRES[k]; if (r) n.add(r); }
      else { n.delete(k); for (const [x, r] of Object.entries(PERMISSION_REQUIRES)) if (r === k) n.delete(x as Permission); }
    }
    setPerms(n);
  };
  return (
    <FormDialog title={role ? `Edit ${role.name}` : 'New role'} wide onClose={onClose} onSubmit={() => save.mutate()} submit={role ? 'Save role' : 'Create role'} busy={save.isPending}>
      {save.error && !e.name && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" required error={e.name} hint={role?.isSystem ? 'Built-in roles keep their name' : undefined}>{(p) => <input {...p} className="input" disabled={role?.isSystem} value={name} onChange={(x) => setName(x.target.value)} placeholder="Support agent" />}</Field>
        <Field label="Description">{(p) => <input {...p} className="input" value={description} onChange={(x) => setDescription(x.target.value)} />}</Field>
      </div>
      {!role?.isSystem && (
        <fieldset>
          <legend className="mb-2 font-medium">Role type</legend>
          <div className="grid gap-2 sm:grid-cols-3">{ROLE_TYPES.map((t) => (
            <label key={t} className={cx('flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5', type === t ? 'border-primary bg-accent-soft' : 'border-line hover:bg-hover')}>
              <input type="radio" name="role-type" className="mt-1 shrink-0" checked={type === t} onChange={() => pickType(t)} />
              <span><span className="block font-medium">{ROLE_TYPE_LABEL[t]}</span><span className="block text-sm text-muted">{ROLE_TYPE_HELP[t]}</span></span>
            </label>
          ))}</div>
          {e.permissions && <p role="alert" className="mt-2 text-sm font-medium text-urgent-text">{e.permissions}</p>}
        </fieldset>
      )}
      <p className="num text-sm text-muted" aria-live="polite">{perms.size} of {PERMISSIONS.length} permissions selected</p>
      {GROUPS.map((g) => {
        const list = PERMISSIONS.filter((p) => p.group === g);
        if (!list.some((p) => fits(p.key as Permission))) return null;
        const grantable = list.map((p) => p.key as Permission).filter((k) => me.permissions.includes(k) && fits(k));
        const all = grantable.length > 0 && grantable.every((k) => perms.has(k));
        return (
          <fieldset key={g}>
            <legend className="sr-only">{g}</legend>
            <div className="flex items-center justify-between border-b border-line py-2.5"><span className="font-medium">{g}</span><button type="button" className="link text-sm" onClick={() => toggle(grantable, !all)}>{all ? 'Clear all' : 'Select all'}</button></div>
            <div className="grid sm:grid-cols-2">{list.map((p) => {
              const key = p.key as Permission;
              if (!fits(key)) return null;
              const off = !me.permissions.includes(key);
              return (
                <label key={key} className={cx('flex items-start gap-3 py-2 pr-3', off ? 'opacity-50' : 'cursor-pointer')}>
                  <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={perms.has(key)} disabled={off} onChange={(x) => toggle([key], x.target.checked)} />
                  <span><span className="flex flex-wrap items-center gap-2">{p.label}<Tag>{p.action}</Tag></span><span className="block text-sm text-muted">{p.description}</span></span>
                </label>
              );
            })}</div>
          </fieldset>
        );
      })}
    </FormDialog>
  );
}
