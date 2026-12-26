import { useState } from 'react';
import { useNavigate } from 'react-router';
import { Plus, ShieldCheck, Sparkles, Trash2 } from 'lucide-react';
import { ADMIN_ROLE_KEY, ROLE_TYPE_HELP, ROLE_TYPE_LABEL, ROLE_TYPES, type RoleType } from '@sscc/shared';
import { api, ApiError, queryClient, useAction, useGet, type PermissionList, type Role, type User } from '../api.ts';
import { useMe } from '../session.tsx';
import { Button, cx, Field, FormDialog, Load, PageHeader, Tag, toast, useConfirm } from '../ui.tsx';

type Def = PermissionList['permissions'][number];
const NewTag = () => <span className="rounded-sm bg-accent-soft px-1.5 py-px text-xs font-medium whitespace-nowrap text-accent">New</span>;
const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** Permissions added since an Admin last looked. Adding them to a role is a choice; nothing is given out by itself. */
function NewPermissions({ list }: { list: Def[] }) {
  const seen = useAction(() => api.post('/roles/permissions/review', { keys: list.map((p) => p.key) }), { done: 'Marked as seen' });
  return (
    <div role="status" className="note mb-5 flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-3">
      <Sparkles size={17} className="shrink-0 text-accent" aria-hidden />
      <div className="min-w-56 flex-1">
        <p className="font-medium">{count(list.length, 'new permission')}</p>
        <p className="text-sm text-muted">{list.map((p) => `${p.label} (${p.module})`).join(', ')}. Admin has {list.length === 1 ? 'it' : 'them'} already; edit a role to add {list.length === 1 ? 'it' : 'them'}.</p>
      </div>
      <Button sm disabled={seen.isPending} onClick={() => seen.mutate()}>Mark as seen</Button>
    </div>
  );
}

export function Roles() {
  const [edit, setEdit] = useState<Role | 'new' | null>(null);
  const confirm = useConfirm();
  const me = useMe();
  const go = useNavigate();
  const list = useGet<PermissionList>('/roles/permissions');
  const all = list.data?.permissions ?? [], fresh = all.filter((p) => p.isNew);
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
      <PageHeader title="Roles" sub="A role decides what a team member can see and do." actions={<Button kind="primary" icon={Plus} disabled={!list.data} onClick={() => setEdit('new')}>New role</Button>} />
      {fresh.length > 0 && <NewPermissions list={fresh} />}
      <Load q={useGet<Role[]>('/roles')}>{(l) => (
        <ul className="ledger">{l.map((r) => (
          <li key={r.id} className="flex min-h-[74px] flex-wrap items-center gap-x-4 gap-y-2 border-b border-line py-3.5">
            <div className="min-w-64 flex-1">
              <p className="flex items-center gap-2.5 font-medium">{r.name}{r.isSystem && <Tag>Built in</Tag>}{r.key !== ADMIN_ROLE_KEY && r.type !== 'GENERAL' && <Tag>{ROLE_TYPE_LABEL[r.type]}</Tag>}</p>
              <p className="text-muted">{r.description}</p>
            </div>
            <div className="w-60">
              <p className="text-sm text-muted">{r.key === ADMIN_ROLE_KEY ? 'All permissions' : `${r.permissions.length} of ${all.filter((p) => p.roleTypes.includes(r.type)).length || '…'} permissions`} · {r._count.users} {r._count.users === 1 ? 'person' : 'people'}</p>
            </div>
            {!r.isSystem && <Button sm kind="ghost" icon={Trash2} aria-label={`Delete ${r.name}`} title="Delete role" disabled={remove.isPending} onClick={() => void ask(r).catch((x: Error) => toast.error(x.message))} />}
            {r.key === ADMIN_ROLE_KEY ? <span className="flex items-center gap-1.5 text-sm text-muted"><ShieldCheck size={15} />Cannot be changed</span> : <Button sm disabled={!list.data} onClick={() => setEdit(r)}>Edit permissions</Button>}
          </li>
        ))}</ul>
      )}</Load>
      {edit && list.data && <RoleForm role={edit === 'new' ? undefined : edit} list={list.data} onClose={() => setEdit(null)} />}
    </div>
  );
}

function RoleForm({ role, list, onClose }: { role?: Role; list: PermissionList; onClose: () => void }) {
  const me = useMe();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState(new Set<string>(role?.permissions));
  const [type, setType] = useState<RoleType>(role?.type ?? 'GENERAL');
  /** A Developer or Sales role holds only its own kind of permissions; the server refuses anything else too. */
  const usable = list.permissions.filter((p) => p.roleTypes.includes(type)), others = list.permissions.filter((p) => !p.roleTypes.includes(type));
  const pickType = (t: RoleType) => { setType(t); setPerms(new Set([...perms].filter((k) => list.permissions.some((p) => p.key === k && p.roleTypes.includes(t))))); };
  const save = useAction(() => {
    const body = { name, description, ...(!role?.isSystem && { type }), permissions: [...perms] };
    return role ? api.patch(`/roles/${role.id}`, { ...body, seen: role.updatedAt }).catch((x) => { if (x instanceof ApiError && x.status === 409) void queryClient.invalidateQueries({ queryKey: ['/roles'] }); throw x; }) : api.post('/roles', body);
  }, { done: role ? 'Role updated' : 'Role created', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  /** Adding one adds what it needs; taking one away takes away what needs it. */
  const toggle = (keys: string[], on: boolean) => {
    const n = new Set(perms);
    const add = (k: string) => { n.add(k); const r = list.permissions.find((p) => p.key === k)?.requires; if (r && !n.has(r)) add(r); };
    const drop = (k: string) => { n.delete(k); for (const p of list.permissions) if (p.requires === k && n.has(p.key)) drop(p.key); };
    keys.forEach(on ? add : drop);
    setPerms(n);
  };
  const mine = (l: Def[]) => l.filter((p) => (me.permissions as string[]).includes(p.key)).map((p) => p.key);
  const has = (keys: string[]) => keys.length > 0 && keys.every((k) => perms.has(k));
  const everything = mine(usable);
  const label = (k: string) => list.permissions.find((p) => p.key === k)?.label ?? list.retired.find((p) => p.key === k)?.label ?? k;
  return (
    <FormDialog title={role ? `Edit ${role.name}` : 'New role'} wide onClose={onClose} onSubmit={() => save.mutate()} submit={role ? 'Save role' : 'Create role'} busy={save.isPending}>
      {save.error && !e.name && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" required error={e.name} hint={role?.isSystem ? 'Built-in roles keep their name' : undefined}>{(p) => <input {...p} className="input" disabled={role?.isSystem} value={name} onChange={(x) => setName(x.target.value)} placeholder="Support agent" />}</Field>
        <Field label="Description" error={e.description}>{(p) => <input {...p} className="input" value={description} onChange={(x) => setDescription(x.target.value)} />}</Field>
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
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="num text-sm text-muted" aria-live="polite">{perms.size} of {usable.length} permissions selected</p>
        <button type="button" className="link text-sm" onClick={() => toggle(everything, !has(everything))}>{has(everything) ? 'Clear all permissions' : 'Select all permissions'}</button>
      </div>
      {[...new Set(usable.map((p) => p.module))].map((g) => {
        const group = usable.filter((p) => p.module === g), keys = mine(group), features = [...new Set(group.map((p) => p.feature))];
        return (
          <fieldset key={g}>
            <legend className="sr-only">{g}</legend>
            <div className="flex items-center justify-between border-b border-line py-2.5"><span className="flex items-center gap-2 font-medium">{g}{group.some((p) => p.isNew) && <NewTag />}</span><button type="button" className="link text-sm" aria-label={`${has(keys) ? 'Clear all' : 'Select all'} in ${g}`} onClick={() => toggle(keys, !has(keys))}>{has(keys) ? 'Clear all' : 'Select all'}</button></div>
            {features.map((f) => (
              <div key={f}>
                {features.length > 1 && <p className="pt-3 text-sm text-muted">{f}</p>}
                <div className="grid sm:grid-cols-2">{group.filter((p) => p.feature === f).map((p) => {
                  const off = !keys.includes(p.key);
                  return (
                    <label key={p.key} className={cx('flex items-start gap-3 py-2 pr-3', off ? 'opacity-50' : 'cursor-pointer')}>
                      <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={perms.has(p.key)} disabled={off} onChange={(x) => toggle([p.key], x.target.checked)} />
                      <span><span className="flex flex-wrap items-center gap-2">{p.label}<Tag>{p.action}</Tag>{p.isNew && <NewTag />}</span><span className="block text-sm text-muted">{p.description}</span></span>
                    </label>
                  );
                })}</div>
              </div>
            ))}
          </fieldset>
        );
      })}
      {others.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-muted">{count(others.length, 'other permission')} this role cannot have</summary>
          <ul className="mt-2 grid gap-x-3 sm:grid-cols-2">{others.map((p) => (
            <li key={p.key} className="py-1.5 pr-3 text-sm"><span className="flex flex-wrap items-center gap-2">{p.label}<Tag>{p.adminOnly ? 'Admin only' : `Not for ${ROLE_TYPE_LABEL[type]} roles`}</Tag>{p.isNew && <NewTag />}</span><span className="block text-muted">{p.description}</span></li>
          ))}</ul>
        </details>
      )}
      {!!role?.kept.length && <p className="text-sm text-muted">Also stored for this role, without effect now: {role.kept.map(label).join(', ')}. Saving keeps {role.kept.length === 1 ? 'it' : 'them'}.</p>}
    </FormDialog>
  );
}
