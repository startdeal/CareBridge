import { useState, type ReactNode } from 'react';
import { api, queryClient, useAction } from '../api.ts';
import { Logo, ThemeToggle } from '../Layout.tsx';
import { useMe, useSignOut } from '../session.tsx';
import { Button, Field, PageHeader, PasswordInput } from '../ui.tsx';

const Gate = ({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) => (
  <div className="flex min-h-dvh flex-col">
    <div className="flex items-center justify-between px-5 pt-5 sm:px-10 sm:pt-8"><Logo /><ThemeToggle /></div>
    <main className="mx-auto flex w-full max-w-[400px] flex-1 flex-col justify-center px-5 pt-8 pb-[14vh]"><h1>{title}</h1><p className="mt-1.5 mb-7 text-balance text-muted">{sub ?? 'Customer care, from the first message to the last reply.'}</p>{children}</main>
  </div>
);

export function Login() {
  const [v, set] = useState({ email: '', password: '' });
  const login = useAction(() => api.post('/auth/login', v), { quiet: true, onDone: () => queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== '/auth/me' }) });
  return (
    <Gate title="Sign in">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); login.mutate(); }}>
        {login.error && <p role="alert" className="rounded-md bg-[color-mix(in_srgb,var(--urgent)_10%,transparent)] px-3 py-2.5 text-urgent-text">{login.error.message}</p>}
        <Field label="Email">{(p) => <input {...p} type="email" className="input" autoComplete="username" autoFocus required value={v.email} onChange={(e) => set({ ...v, email: e.target.value })} />}</Field>
        <Field label="Password">{(p) => <PasswordInput {...p} autoComplete="current-password" required value={v.password} onChange={(e) => set({ ...v, password: e.target.value })} />}</Field>
        <Button kind="primary" type="submit" className="w-full" busy={login.isPending}>Sign in</Button>
      </form>
    </Gate>
  );
}

function PasswordForm({ onDone }: { onDone?: () => void }) {
  const [v, set] = useState({ currentPassword: '', newPassword: '', again: '' });
  const save = useAction(() => api.post('/auth/change-password', { currentPassword: v.currentPassword, newPassword: v.newPassword }), { done: 'Password changed', quiet: true, onDone: () => { set({ currentPassword: '', newPassword: '', again: '' }); onDone?.(); } });
  const mismatch = !!v.again && v.again !== v.newPassword;
  const e = save.error?.fields ?? {};
  const on = (k: keyof typeof v) => (x: { target: { value: string } }) => set({ ...v, [k]: x.target.value });
  return (
    <form className="space-y-4" onSubmit={(x) => { x.preventDefault(); if (!mismatch) save.mutate(); }}>
      {save.error && !e.newPassword && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Current password">{(p) => <PasswordInput {...p} required autoComplete="current-password" value={v.currentPassword} onChange={on('currentPassword')} />}</Field>
      <Field label="New password" hint="At least 10 characters" error={e.newPassword}>{(p) => <PasswordInput {...p} required autoComplete="new-password" value={v.newPassword} onChange={on('newPassword')} />}</Field>
      <Field label="Repeat new password" error={mismatch ? 'The passwords do not match' : undefined}>{(p) => <PasswordInput {...p} required autoComplete="new-password" value={v.again} onChange={on('again')} />}</Field>
      <Button kind="primary" type="submit" busy={save.isPending}>Change password</Button>
    </form>
  );
}

export function ChangePassword() {
  const out = useSignOut();
  return <Gate title="Choose a new password" sub="You signed in with a temporary password. Set your own to continue."><PasswordForm /><button className="link mt-4 text-sm" onClick={() => out.mutate()}>Sign out</button></Gate>;
}

export function Account() {
  const me = useMe();
  const [name, setName] = useState(me.name);
  const save = useAction(() => api.patch('/auth/me', { name }), { done: 'Name updated' });
  return (
    <div>
      <PageHeader title="Your account" sub={`${me.email}, ${me.role}`} />
      <div className="max-w-xl space-y-10">
      <section><h2 className="mb-4">Your name</h2><form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); save.mutate(); }}><Field label="Name" className="flex-1">{(p) => <input {...p} className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field><Button type="submit" busy={save.isPending} disabled={!name.trim() || name === me.name}>Save</Button></form></section>
      <section className="ledger pt-8"><h2 className="mb-1">Change password</h2><p className="mb-4 text-muted">You will be signed out on your other devices.</p><PasswordForm /></section>
      </div>
    </div>
  );
}
