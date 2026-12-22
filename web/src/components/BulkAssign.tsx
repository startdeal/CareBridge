// An Admin assigns the selected tickets to one person, or shares them among the people in a role.
// A Developer gives their own tickets to another Developer. The server checks both on every call.
import { useState } from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import { api, useAction, useGet } from '../api.ts';
import { useMe } from '../session.tsx';
import { Button, Dialog, Field, FormDialog, Load, toast, useConfirm } from '../ui.tsx';

interface Options { people: { id: string; name: string; role: string }[]; roles: { id: string; name: string; people: number }[]; max: number }
interface Result { assigned: number; unchanged: number; failed: number; results: { ticketId: string; number: string | null; outcome: 'assigned' | 'unchanged' | 'failed'; assignee?: string; error?: string }[] }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function BulkAssign({ ticketIds, onClose, onDone }: { ticketIds: string[]; onClose: () => void; onDone: () => void }) {
  const admin = useMe().isAdmin;
  const person = admin ? 'person' : 'Developer';
  const q = useGet<Options>('/tickets/bulk-assign/options');
  const confirm = useConfirm();
  const [mode, setMode] = useState<'person' | 'role'>('person');
  const [userId, setUserId] = useState('');
  const [roleId, setRoleId] = useState('');
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<Result>();
  const run = useAction((body: { userId?: string; roleId?: string }) => api.post<Result>('/tickets/bulk-assign', { ticketIds, ...body }), {
    onDone: (r) => {
      setResult(r);
      onDone();
      const msg = `${plural(r.assigned, 'ticket')} assigned${r.unchanged ? `, ${r.unchanged} already there` : ''}${r.failed ? `, ${r.failed} failed` : ''}`;
      if (r.failed) toast.error(msg); else toast.success(msg);
    },
  });
  const tickets = plural(ticketIds.length, 'ticket');

  if (result) return (
    <Dialog title="Bulk assignment done" onClose={onClose} footer={<footer className="flex justify-end px-6 pb-5"><Button kind="primary" onClick={onClose} autoFocus>Close</Button></footer>}>
      <div className="space-y-3 px-6 pt-2 pb-6">
        <p className="flex items-center gap-2"><CheckCircle2 size={18} className="text-good shrink-0" /><span><strong>{plural(result.assigned, 'ticket')}</strong> assigned{result.unchanged ? <>, {result.unchanged} already with that person</> : null}.</span></p>
        {result.failed > 0 && (
          <div>
            <p className="flex items-center gap-2"><CircleAlert size={18} className="text-urgent-text shrink-0" /><strong>{plural(result.failed, 'ticket')} could not be assigned</strong></p>
            <ul className="mt-2 space-y-1 text-sm text-muted">{result.results.filter((r) => r.outcome === 'failed').map((r) => <li key={r.ticketId}><span className="num">{r.number ?? 'Unknown ticket'}</span>: {r.error}</li>)}</ul>
          </div>
        )}
        {result.assigned > 0 && (
          <ul className="space-y-1 text-sm text-muted">{result.results.filter((r) => r.outcome === 'assigned').map((r) => <li key={r.ticketId}><span className="num">{r.number}</span> → {r.assignee}</li>)}</ul>
        )}
      </div>
    </Dialog>
  );

  return (
    <FormDialog title={`Assign ${tickets}`} submit="Assign" busy={run.isPending} disabled={q.data?.people.length === 0} onClose={onClose} onSubmit={async () => {
      const d = q.data;
      if (!d) return;
      if (mode === 'person') {
        const p = d.people.find((x) => x.id === userId);
        if (!p) return setError(`Choose a ${person}`);
        setError(undefined);
        if (await confirm({ title: 'Assign tickets?', body: <>Assign {tickets} to <strong>{p.name}</strong>? {admin ? 'Tickets already with someone else are reassigned, and each person concerned is notified.' : `They are no longer assigned to you, and ${p.name} is notified.`}</>, confirm: `Assign ${tickets}` })) run.mutate({ userId });
      } else {
        const r = d.roles.find((x) => x.id === roleId);
        if (!r) return setError('Choose a role');
        setError(undefined);
        if (await confirm({ title: 'Assign tickets?', body: <>Share {tickets} among the {plural(r.people, 'person', 'people')} in <strong>{r.name}</strong>? Each goes to whoever has the fewest open tickets; a ticket already with someone in this role stays with them.</>, confirm: `Assign ${tickets}` })) run.mutate({ roleId });
      }
    }}>
      <Load q={q} rows={3}>{(d) => (
        <>
          {admin && <fieldset className="flex gap-5">
            <legend className="mb-1.5 text-sm font-medium">Assign to</legend>
            <label className="flex items-center gap-2"><input type="radio" name="bulk-mode" className="size-4" checked={mode === 'person'} onChange={() => { setMode('person'); setError(undefined); }} />A person</label>
            <label className="flex items-center gap-2"><input type="radio" name="bulk-mode" className="size-4" checked={mode === 'role'} onChange={() => { setMode('role'); setError(undefined); }} />A role</label>
          </fieldset>}
          {!d.people.length ? <p className="text-muted">There is no other active Developer to give tickets to. An Admin can add one.</p> : mode === 'person' ? (
            <Field label={admin ? 'Person' : 'Developer'} error={error} required>{(p) => (
              <select {...p} className="input" value={userId} onChange={(e) => setUserId(e.target.value)}>
                <option value="">Choose a {person}</option>
                {d.people.map((x) => <option key={x.id} value={x.id}>{x.name} · {x.role}</option>)}
              </select>
            )}</Field>
          ) : (
            <Field label="Role" error={error} required hint="The tickets are shared evenly among the active people in the role.">{(p) => (
              <select {...p} className="input" value={roleId} onChange={(e) => setRoleId(e.target.value)}>
                <option value="">Choose a role</option>
                {d.roles.map((x) => <option key={x.id} value={x.id} disabled={!x.people}>{x.name} ({x.people ? plural(x.people, 'person', 'people') : 'nobody can be assigned'})</option>)}
              </select>
            )}</Field>
          )}
          {ticketIds.length > d.max && <p className="text-sm text-urgent-text">Choose at most {d.max} tickets at a time.</p>}
        </>
      )}</Load>
    </FormDialog>
  );
}
