// Admin: attendance settings. Punch-in time rules each start on a day and apply until a newer one starts; the server
// judges every punch-in by the rule in force and keeps the result with the day. Working hours decide from when people
// may punch out; earlier needs a request approved here. Only Admin reaches this screen and its API.
import { useState } from 'react';
import { BriefcaseBusiness, CircleCheckBig, Clock, Pencil, Plus, Trash2 } from 'lucide-react';
import { ATTENDANCE_LIMITS, ATTENDANCE_TIMING_LABEL, STANDARD_PUNCH_TIMES } from '@sscc/shared';
import { api, useAction, useGet, type AttendanceRule, type AttendanceRules as Rules, type EarlyCheckoutRequest, type WorkingHours as Hours } from '../api.ts';
import { clockTime } from '../filters.ts';
import { useLive } from '../live.ts';
import { Button, Field, fmtDay, fmtTime, FormDialog, Load, Tag, useConfirm } from '../ui.tsx';

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
/** "09:05" as the viewer writes times: "9:05 AM". */
export const timeLabel = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return timeFmt.format(new Date(2000, 0, 1, h, m)); };
type Times = Pick<AttendanceRule, 'onTimeUntil' | 'lateUntil'>;
const summary = (t: Times) => `${ATTENDANCE_TIMING_LABEL.ON_TIME} until ${timeLabel(t.onTimeUntil)} · ${ATTENDANCE_TIMING_LABEL.LATE} until ${timeLabel(t.lateUntil)} · ${ATTENDANCE_TIMING_LABEL.HALF_DAY} after that`;

export function AttendanceSettings() {
  return (
    <div className="space-y-10 pt-6">
      <section aria-labelledby="punch-in-times"><h2 id="punch-in-times" className="mb-3 font-semibold">Punch-in times</h2><TimeRules /></section>
      <section aria-labelledby="working-hours"><h2 id="working-hours" className="mb-3 font-semibold">Working hours</h2><WorkingHours /></section>
      <section aria-labelledby="early-checkout"><h2 id="early-checkout" className="mb-1 font-semibold">Early checkout requests</h2><EarlyCheckouts /></section>
    </div>
  );
}

function WorkingHours() {
  const q = useGet<Hours>('/attendance/hours');
  const [editing, setEditing] = useState(false);
  return (
    <Load q={q} rows={2}>{({ hours: h, standard }) => (
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-lg border border-line bg-surface px-4 py-4 sm:px-5">
        <div className="min-w-0 space-y-1">
          <p className="flex items-center gap-2 font-medium"><BriefcaseBusiness size={16} className="shrink-0 text-accent" />{timeLabel(h.start)} – {timeLabel(h.end)}</p>
          <p className="text-sm">Punching out is allowed from {timeLabel(h.end)}, or earlier with a request you approve.</p>
          <p className="text-sm text-muted">{h.timeZone} time, for everyone's attendance and leave. Monday to Saturday; Sunday is a weekly holiday.</p>
        </div>
        <Button icon={Pencil} onClick={() => setEditing(true)}>Edit hours</Button>
        {editing && <HoursForm h={h} standard={standard} onClose={() => setEditing(false)} />}
      </div>
    )}</Load>
  );
}

/** Every time zone the browser knows, one name for each, with the chosen one under the name it was saved by. */
function zones(chosen: string) {
  const id = (z: string) => new Intl.DateTimeFormat('en', { timeZone: z }).resolvedOptions().timeZone;
  return [chosen, ...Intl.supportedValuesOf('timeZone').filter((z) => id(z) !== id(chosen))].sort();
}

function HoursForm({ h, standard, onClose }: { h: Hours['hours']; standard: Hours['standard']; onClose: () => void }) {
  const [v, set] = useState(h);
  const [names] = useState(() => zones(h.timeZone));
  const save = useAction(() => api.put('/attendance/hours', { start: v.start, end: v.end, tz: v.timeZone }), { done: 'Working hours saved', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title="Edit working hours" onClose={onClose} onSubmit={() => save.mutate()} submit="Save hours" busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <div className="grid grid-cols-2 gap-4">
        <Field label="Start time" required error={e.start}>{(p) => <input {...p} type="time" className="input num" value={v.start} onChange={(x) => set({ ...v, start: x.target.value })} />}</Field>
        <Field label="End time" required error={e.end}>{(p) => <input {...p} type="time" className="input num" value={v.end} onChange={(x) => set({ ...v, end: x.target.value })} />}</Field>
      </div>
      <Field label="Company time zone" required error={e.tz} hint="Decides the day, lateness and punch-out times for everyone, whatever their device says.">
        {(p) => <select {...p} className="input" value={v.timeZone} onChange={(x) => set({ ...v, timeZone: x.target.value })}>{names.map((z) => <option key={z}>{z}</option>)}</select>}
      </Field>
      {v.timeZone !== h.timeZone && <p className="text-sm text-muted">Today's punch-ins are judged again in the new time zone when you save. Earlier days keep their results.</p>}
      <p className="text-sm text-muted">The new end time applies at once to everyone who has not punched out yet. On time, late and half day are set separately, under Punch-in times.</p>
      {(v.start !== standard.start || v.end !== standard.end) && <Button sm onClick={() => set({ ...v, start: standard.start, end: standard.end })}>Use {timeLabel(standard.start)} and {timeLabel(standard.end)}</Button>}
    </FormDialog>
  );
}

function EarlyCheckouts() {
  const q = useGet<EarlyCheckoutRequest[]>('/attendance/early-checkouts', { poll: useLive() ? undefined : 20_000 });
  const [deciding, setDeciding] = useState<{ r: EarlyCheckoutRequest; d: 'APPROVED' | 'REJECTED' } | null>(null);
  return (
    <>
      <p className="mb-3 text-sm text-muted">From people at work now. Decided requests stay with the day in Attendance records.</p>
      <Load q={q} rows={2}>{(items) => !items.length ? <p className="flex items-center gap-2 text-sm text-muted"><CircleCheckBig size={16} />No requests waiting</p> : (
        <ul aria-label="Early checkout requests" className="ledger">{items.map((r) => (
          <li key={r.id} className="grid gap-x-6 gap-y-2 border-b border-line py-4 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="min-w-0 space-y-1">
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="font-medium">{r.user.name}</span><span className="text-sm text-muted">{r.user.role.name}</span><span>Leaving at {clockTime(r.leaveAt, r.timeZone)}</span><span className="text-sm text-muted">{fmtDay(r.date)} · In {clockTime(r.punchInAt, r.timeZone)}</span></p>
              <p className="break-words whitespace-pre-line">{r.reason}</p>
              <p className="text-sm text-muted">Asked {fmtTime(r.createdAt, r.timeZone)}</p>
            </div>
            <div className="flex gap-2 sm:justify-end"><Button sm kind="primary" onClick={() => setDeciding({ r, d: 'APPROVED' })}>Approve</Button><Button sm onClick={() => setDeciding({ r, d: 'REJECTED' })}>Reject</Button></div>
          </li>
        ))}</ul>
      )}</Load>
      {deciding && <EarlyDecision {...deciding} onClose={() => setDeciding(null)} />}
    </>
  );
}

function EarlyDecision({ r, d, onClose }: { r: EarlyCheckoutRequest; d: 'APPROVED' | 'REJECTED'; onClose: () => void }) {
  const [comment, setComment] = useState('');
  const yes = d === 'APPROVED';
  const save = useAction(() => api.post(`/attendance/early-checkouts/${r.id}/decision`, { decision: d, comment }), { done: yes ? 'Early checkout approved' : 'Early checkout rejected', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={`${yes ? 'Approve' : 'Reject'} early checkout for ${r.user.name}?`} onClose={onClose} onSubmit={() => save.mutate()} submit={yes ? 'Approve request' : 'Reject request'} busy={save.isPending}>
      <p>{yes ? `${r.user.name} can punch out from ${clockTime(r.leaveAt, r.timeZone)} today.` : `${r.user.name} can punch out only when the working hours end, and cannot ask again today.`}</p>
      <p className="text-muted break-words whitespace-pre-line">{r.reason}</p>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Comment" required={!yes} hint={`${r.user.name} will see it.`} error={e.comment}>{(p) => <textarea {...p} className="input" rows={3} maxLength={ATTENDANCE_LIMITS.commentMax} value={comment} onChange={(x) => setComment(x.target.value)} />}</Field>
    </FormDialog>
  );
}

function TimeRules() {
  const q = useGet<Rules>('/attendance/rules');
  const confirm = useConfirm();
  const [form, setForm] = useState<AttendanceRule | 'new' | null>(null);
  const remove = useAction((id: string) => api.del(`/attendance/rules/${id}`), { done: 'Time rule deleted' });
  return (
    <Load q={q} rows={3}>{(d) => {
      const current = d.rules.find((r) => r.state === 'in_force');
      const del = async (r: AttendanceRule) => {
        const next = d.rules.find((x) => x.state === 'ended') ?? d.standard;
        if (await confirm({
          title: `Delete the rule from ${fmtDay(r.startDate)}?`, confirm: 'Delete rule', danger: true,
          body: r.state === 'in_force' ? `Today's attendance is worked out again with the times that apply without it: on time until ${timeLabel(next.onTimeUntil)}, late until ${timeLabel(next.lateUntil)}. Earlier days keep their results.` : 'Days already recorded keep their results.',
        })) remove.mutate(r.id);
      };
      return (
        <div className="space-y-6">
          <section aria-label="Times in force" className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 rounded-lg border border-line bg-surface px-4 py-4 sm:px-5">
            <div className="min-w-0 space-y-1">
              <p className="flex items-center gap-2 font-medium"><Clock size={16} className="shrink-0 text-accent" />{current ? 'Punch-in times in force today' : 'Standard punch-in times are in force'}</p>
              <p className="text-sm">{summary(current ?? d.standard)}</p>
              <p className="text-sm text-muted">{current ? `Since ${fmtDay(current.startDate)} · ${d.timeZone} time` : `Used until you add a rule · ${d.timeZone} time`}</p>
            </div>
            <Button kind="primary" icon={Plus} onClick={() => setForm('new')}>Add rule</Button>
          </section>
          {d.rules.length > 0 && (
            <ul aria-label="Time rules" className="ledger">{d.rules.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-line py-4">
                <div className="min-w-0 space-y-1">
                  <p className="flex flex-wrap items-center gap-2"><span className="font-medium">From {fmtDay(r.startDate)}</span><Tag>{{ in_force: 'In force', upcoming: 'Upcoming', ended: 'Ended' }[r.state]}</Tag></p>
                  <p className="text-sm text-muted">{summary(r)}</p>
                </div>
                <div className="flex gap-2">
                  {r.state !== 'ended' && <Button sm icon={Pencil} onClick={() => setForm(r)}>Edit</Button>}
                  <Button sm kind="ghost" icon={Trash2} disabled={remove.isPending} onClick={() => void del(r)}>Delete</Button>
                </div>
              </li>
            ))}</ul>
          )}
          <p className="text-sm text-muted">A change applies to today's attendance at once and to later days. Earlier days keep the result they were given.</p>
          {form && <RuleForm rule={form === 'new' ? null : form} start={current ?? d.standard} today={d.today} tz={d.timeZone} onClose={() => setForm(null)} />}
        </div>
      );
    }}</Load>
  );
}

function RuleForm({ rule, start, today, tz, onClose }: { rule: AttendanceRule | null; start: Times; today: string; tz: string; onClose: () => void }) {
  const started = rule?.state === 'in_force';
  const from = rule ?? start;
  const [v, set] = useState({ startDate: rule?.startDate ?? today, onTimeUntil: from.onTimeUntil, lateUntil: from.lateUntil });
  const save = useAction(() => (rule ? api.put(`/attendance/rules/${rule.id}`, v) : api.post('/attendance/rules', v)), { done: rule ? 'Time rule saved' : 'Time rule added', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={rule ? 'Edit time rule' : 'Add time rule'} onClose={onClose} onSubmit={() => save.mutate()} submit={rule ? 'Save changes' : 'Add rule'} busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Starts on" required error={e.startDate} hint={started ? 'Already started. To change the times from another day, add a new rule.' : 'Applies until a newer rule starts.'}>
        {(p) => <input {...p} type="date" className="input" min={today} disabled={started} value={v.startDate} onChange={(x) => set({ ...v, startDate: x.target.value })} />}
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="On time until" required error={e.onTimeUntil}>{(p) => <input {...p} type="time" className="input num" value={v.onTimeUntil} onChange={(x) => set({ ...v, onTimeUntil: x.target.value })} />}</Field>
        <Field label="Late until" required error={e.lateUntil}>{(p) => <input {...p} type="time" className="input num" value={v.lateUntil} onChange={(x) => set({ ...v, lateUntil: x.target.value })} />}</Field>
      </div>
      {v.onTimeUntil && v.lateUntil > v.onTimeUntil && <p className="text-sm text-muted">{summary(v)}. Times are in {tz} time.</p>}
      {(started || v.startDate === today) && <p className="text-sm text-muted">Today's attendance is worked out again when you save.</p>}
      {(v.onTimeUntil !== STANDARD_PUNCH_TIMES.onTimeUntil || v.lateUntil !== STANDARD_PUNCH_TIMES.lateUntil) && <Button sm onClick={() => set({ ...v, ...STANDARD_PUNCH_TIMES })}>Use {timeLabel(STANDARD_PUNCH_TIMES.onTimeUntil)} and {timeLabel(STANDARD_PUNCH_TIMES.lateUntil)}</Button>}
    </FormDialog>
  );
}
