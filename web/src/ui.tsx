// Reusable building blocks shared by every page.
import { Component, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router';
import { ArrowDown, ArrowUp, CircleAlert, CircleCheck, ChevronLeft, ChevronRight, Eye, EyeOff, LoaderCircle, Search, X, type LucideIcon } from 'lucide-react';
import { ATTENDANCE_STATE_LABEL, ATTENDANCE_TIMING_LABEL, CURRENCIES, LEAD_STAGE_LABEL, LEAVE_STATUS_LABEL, PRIORITIES, PRIORITY_LABEL, PROPOSAL_LABEL, STATUS_LABEL, type AttendanceState, type AttendanceTiming, type LeadStage, type LeaveStatus, type Priority, type ProposalStatus, type TicketSla, type TicketStatus } from '@sscc/shared';
import type { Money, Page, PaymentStatus } from './api.ts';
import { validDay } from './filters.ts';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

// ---------- Formatting ----------
const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
export const fmtDate = (d: string | null | undefined) => (d ? dateFmt.format(new Date(d)) : '–');
/** For calendar dates with no time of day, such as a purchase date. */
export const fmtDay = (d: string | null | undefined) => (d ? dateFmt.format(new Date(`${d.slice(0, 10)}T00:00:00`)) : '–');
/** In the viewer's time zone, or in `tz`. */
export const fmtTime = (d: string, tz?: string) => (tz ? new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz }) : timeFmt).format(new Date(d));
/** History entries name times as "2026-12-23 05:00 UTC"; people read them on their own clock. */
export const localTimes = (s: string) => s.replace(/\b(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\b/g, (all, day: string, time: string) => { const d = `${day}T${time}:00Z`; return Number.isNaN(Date.parse(d)) ? all : fmtTime(d); });
export function ago(d: string) {
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return fmtDate(d);
}
export const Ago = ({ d, className }: { d: string; className?: string }) => <time dateTime={d} title={fmtTime(d)} className={className}>{ago(d)}</time>;
export function money(v: string | number | null | undefined, currency: string) {
  if (v === null || v === undefined || v === '') return 'Not priced';
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: Number(v) % 1 ? 2 : 0 }).format(Number(v)); } catch { return `${currency} ${v}`; }
}
/** Sums per currency on one line; `none` when there is nothing. */
export const sums = (m: Money[], none = '–') => m.map((x) => money(x.amount, x.currency)).join(' + ') || none;
export const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${Math.round(b / 1024)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
export const fmtHours = (h: number | null | undefined) => (h == null ? '–' : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${Math.round(h * 10) / 10} h` : `${Math.round((h / 24) * 10) / 10} days`);

// ---------- Badges ----------
/** A length of time in its largest unit that reads well: 45m, 5h, 3d. */
const span = (ms: number) => { const m = Math.max(1, Math.round(Math.abs(ms) / 60_000)); return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`; };
const DUE: Record<TicketSla['state'], (left: number) => [string, string]> = {
  overdue: (l) => [`Overdue ${span(l)}`, 'font-medium text-urgent-text'],
  due_soon: (l) => [`Due in ${span(l)}`, 'font-medium text-wait'],
  on_track: (l) => [`Due in ${span(l)}`, 'text-muted'],
  on_hold: () => ['On hold', 'text-muted'],
  met: () => ['Deadline met', 'text-good'],
  missed: () => ['Deadline missed', 'text-urgent-text'],
};
/** A ticket's deadline, in words (not only colour); the exact time on hover. Staff only. */
export function DueBadge({ sla, className }: { sla: TicketSla | null | undefined; className?: string }) {
  if (!sla) return null;
  const [text, tone] = DUE[sla.state](Date.parse(sla.dueAt) - Date.now());
  const hint = sla.state === 'on_hold' ? 'On hold: waiting on the customer. The clock keeps running' : sla.state === 'met' || sla.state === 'missed' ? 'Deadline' : 'Due';
  return <time dateTime={sla.dueAt} title={`${hint}: ${fmtTime(sla.dueAt)}`} className={cx('text-sm whitespace-nowrap', tone, className)}>{text}</time>;
}


export const P_COLOR: Record<Priority, string> = { LOW: 'var(--low)', NORMAL: 'var(--normal)', HIGH: 'var(--high)', URGENT: 'var(--urgent)' };

/** Three bars that fill as it matters more: the level reads from shape as well as colour. */
export function PriorityIcon({ p, color = P_COLOR[p] }: { p: Priority; color?: string }) {
  const level = Math.min(PRIORITIES.indexOf(p), 2);
  return (
    <svg width="13" height="12" viewBox="0 0 13 12" aria-hidden className="shrink-0">
      {[0, 1, 2].map((i) => <rect key={i} x={i * 5} y={8 - i * 4} width="3" height={4 + i * 4} rx="1" fill={color} opacity={i <= level ? 1 : 0.28} />)}
    </svg>
  );
}
export const PriorityBadge = ({ p }: { p: Priority }) => (
  <span className={cx('inline-flex items-center gap-2 text-sm whitespace-nowrap', p === 'URGENT' && 'font-medium text-urgent-text', p === 'LOW' && 'text-muted')}><PriorityIcon p={p} color={p === 'LOW' ? 'var(--faint)' : p === 'NORMAL' ? 'var(--muted)' : undefined} />{PRIORITY_LABEL[p]}</span>
);

type Tone = 'plain' | 'active' | 'wait' | 'good' | 'bad' | 'off';
const TONE: Record<Tone, string> = { plain: 'var(--faint)', active: 'var(--primary)', wait: 'var(--wait)', good: 'var(--good)', bad: 'var(--urgent)', off: 'var(--low)' };
const STATUS_TONE: Record<TicketStatus, Tone> = { NEW: 'plain', REOPENED: 'active', FIXED: 'good', UNDER_REVIEW: 'plain', ASSIGNED: 'active', IN_PROGRESS: 'active', WAITING_FOR_CUSTOMER: 'wait', PROPOSAL_SENT: 'wait', AWAITING_APPROVAL: 'wait', COMPLETED: 'good', REJECTED: 'bad', CLOSED: 'off' };
const PROPOSAL_TONE: Record<ProposalStatus, Tone> = { DRAFT: 'plain', SENT: 'wait', ACCEPTED: 'good', REJECTED: 'bad', IN_PROGRESS: 'active', DELIVERED: 'good', CANCELLED: 'off' };
/** Hollow before work starts, half while it waits on someone, a tick once done, otherwise solid. */
function Status({ label, tone }: { label: string; tone: Tone }) {
  const c = TONE[tone];
  return (
    <span className="inline-flex items-center gap-2 text-sm whitespace-nowrap">
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden className="shrink-0" fill="none" stroke={c} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {tone === 'good' ? <path d="m1.5 6.5 3 3 6-7" /> : tone === 'bad' ? <path d="m2.5 2.5 7 7m0-7-7 7" /> : <circle cx="6" cy="6" r="4" fill={tone === 'plain' || tone === 'wait' ? 'none' : c} />}
        {tone === 'wait' && <path d="M6 2a4 4 0 0 0 0 8z" fill={c} stroke="none" />}
      </svg>
      {label}
    </span>
  );
}
export const StatusBadge = ({ s }: { s: TicketStatus }) => <Status label={STATUS_LABEL[s]} tone={STATUS_TONE[s]} />;
export const ProposalBadge = ({ s }: { s: ProposalStatus }) => <Status label={s === 'SENT' ? 'Sent · pending' : PROPOSAL_LABEL[s]} tone={PROPOSAL_TONE[s]} />;
const LEAD_TONE: Record<LeadStage, Tone> = { NEW: 'plain', CONTACTED: 'active', INTERESTED: 'active', MEETING: 'active', PROPOSAL_SENT: 'wait', NEGOTIATION: 'wait', WON: 'good', LOST: 'bad' };
export const LeadBadge = ({ s }: { s: LeadStage }) => <Status label={LEAD_STAGE_LABEL[s]} tone={LEAD_TONE[s]} />;
const PAYMENT: Record<PaymentStatus, [string, 'good' | 'bad' | 'wait' | 'plain']> = { PENDING: ['Payment pending', 'wait'], SUCCESSFUL: ['Paid', 'good'], FAILED: ['Payment failed', 'bad'], REFUNDED: ['Refunded', 'plain'] };
const ATTENDANCE_TONE: Record<AttendanceState, Tone> = { not_started: 'plain', working: 'active', completed: 'good', incomplete: 'bad', on_leave: 'off', weekly_holiday: 'off' };
export const AttendanceBadge = ({ s }: { s: AttendanceState }) => <Status label={ATTENDANCE_STATE_LABEL[s]} tone={ATTENDANCE_TONE[s]} />;
const TIMING_TONE: Record<AttendanceTiming, Tone> = { ON_TIME: 'good', LATE: 'wait', HALF_DAY: 'bad' };
export const TimingBadge = ({ t }: { t: AttendanceTiming }) => <Status label={ATTENDANCE_TIMING_LABEL[t]} tone={TIMING_TONE[t]} />;
const LEAVE_TONE: Record<LeaveStatus, Tone> = { PENDING: 'wait', APPROVED: 'good', REJECTED: 'bad', WITHDRAWN: 'off', CANCELLED: 'off' };
export const LeaveBadge = ({ s }: { s: LeaveStatus }) => <Status label={LEAVE_STATUS_LABEL[s]} tone={LEAVE_TONE[s]} />;
export const PaymentBadge = ({ s }: { s: PaymentStatus }) => <Status label={PAYMENT[s][0]} tone={PAYMENT[s][1]} />;
export const ActiveBadge = ({ active, label }: { active: boolean; label?: string }) => (
  <span className="inline-flex items-center gap-2 text-sm font-normal whitespace-nowrap"><span aria-hidden className={cx('size-[7px] rounded-full', active ? 'bg-good' : 'bg-line-strong')} />{label ?? (active ? 'Active' : 'Inactive')}</span>
);
export const Tag = ({ children }: { children: ReactNode }) => <span className="rounded-sm bg-sunken px-1.5 py-px text-xs font-normal text-muted whitespace-nowrap">{children}</span>;

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  const initials = name.split(/\s+/).filter(Boolean).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return <span aria-hidden className="inline-flex shrink-0 items-center justify-center rounded-full bg-accent-soft font-medium text-accent" style={{ width: size, height: size, fontSize: Math.max(10, size * 0.37) }}>{initials}</span>;
}

// ---------- Buttons & fields ----------
export function Button({ kind, sm, busy, icon: Icon, children, className, ...p }: ComponentProps<'button'> & { kind?: 'primary' | 'danger' | 'ghost'; sm?: boolean; busy?: boolean; icon?: LucideIcon }) {
  return (
    <button type="button" {...p} disabled={p.disabled || busy} className={cx('btn', kind && `btn-${kind}`, sm && 'btn-sm', !children && 'btn-icon', className)}>
      {busy ? <LoaderCircle size={16} className="animate-spin" /> : Icon && <Icon size={16} />}{children}
    </button>
  );
}

export function Field({ label, hint, error, required, children, className }: { label: string; hint?: ReactNode; error?: string; required?: boolean; children: (p: { id: string; 'aria-invalid': boolean; 'aria-describedby'?: string }) => ReactNode; className?: string }) {
  const id = useId();
  const msg = error ?? hint;
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium">{label}{required && <span className="text-urgent-text"> *</span>}</label>
      {children({ id, 'aria-invalid': !!error, 'aria-describedby': msg ? `${id}-m` : undefined })}
      {msg && <p id={`${id}-m`} className={cx('mt-1.5 text-sm', error ? 'text-urgent-text' : 'text-muted')}>{msg}</p>}
    </div>
  );
}

const currencyNames = new Intl.DisplayNames(undefined, { type: 'currency' });
const CURRENCY_OPTIONS = CURRENCIES.map((c) => <option key={c} value={c}>{c} – {currencyNames.of(c)}</option>);
/** Every currency in use, so a code that does not exist cannot be typed. */
export function CurrencySelect({ value, onChange, ...p }: { value: string; onChange: (code: string) => void } & Omit<ComponentProps<'select'>, 'value' | 'onChange' | 'className'>) {
  return <select {...p} className="input" value={value} onChange={(e) => onChange(e.target.value)}>{!CURRENCIES.includes(value) && <option value={value}>{value || 'Choose a currency'}</option>}{CURRENCY_OPTIONS}</select>;
}

/** Every password field: the text box with one eye button inside it that shows or hides what is typed. */
export function PasswordInput({ visible = false, ...p }: Omit<ComponentProps<'input'>, 'type' | 'className'> & { /** Start readable, for a password to copy and pass on. */ visible?: boolean }) {
  const [show, setShow] = useState(visible);
  const Icon = show ? EyeOff : Eye, label = show ? 'Hide password' : 'Show password';
  return (
    <div className="relative min-w-0 flex-1">
      <input {...p} type={show ? 'text' : 'password'} className="input" style={{ paddingRight: 40 }} spellCheck={false} autoCapitalize="none" />
      {/* Pressing it keeps the cursor in the field. */}
      <button type="button" aria-label={label} title={label} aria-controls={p.id} onMouseDown={(e) => e.preventDefault()} onClick={() => setShow(!show)} className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-md text-muted hover:text-ink"><Icon size={17} aria-hidden /></button>
    </div>
  );
}

export function SearchBox({ value, onChange, placeholder, className }: { value: string; onChange: (v: string) => void; placeholder: string; className?: string }) {
  const [text, setText] = useState(value);
  const sent = useRef(value);
  useEffect(() => { if (value !== sent.current) { sent.current = value; setText(value); } }, [value]);
  useEffect(() => {
    if (text === sent.current) return;
    const t = setTimeout(() => { sent.current = text; onChange(text); }, 300);
    return () => clearTimeout(t);
  }, [text, onChange]);
  return (
    <div className={cx('relative', className)}>
      <Search size={16} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint" />
      <input type="search" className="input" style={{ paddingLeft: 36 }} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
    </div>
  );
}

/**
 * A date that filters a list. It keeps what is being typed to itself and passes on only whole, sensible dates: the
 * browser reports "0002" while a year is typed, and nothing at all while a date is half filled in.
 */
export function DateFilter({ value, onChange, max = '2199-12-31', ...p }: { value: string; onChange: (day: string) => void; max?: string; min?: string; className?: string; 'aria-label'?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  // Emptying the parts one by one is reported only by the first of them, so an empty box is looked for after each key.
  const cleared = (el: HTMLInputElement) => { if (value && !el.value && !el.validity.badInput) onChange(''); };
  return <input {...p} type="date" max={max} value={text} onKeyUp={(e) => cleared(e.currentTarget)} onBlur={() => { if (!validDay(text)) setText(value); }}
    onChange={(e) => { const v = e.target.value; setText(v); if (v !== value && (validDay(v) || (!v && !e.target.validity.badInput))) onChange(v); }} />;
}

// ---------- Dialog ----------
/** Short questions sit in the middle of the screen; long forms and records (`wide`, `side`) open along the right edge. */
export function Dialog({ title, onClose, children, footer, wide, side }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; side?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const drawer = wide || side;
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  // Closed before it is removed, so the keyboard returns to where it was. It may open over another dialog.
  useLayoutEffect(() => { const d = ref.current!, was = document.body.style.overflow; if (!d.open) d.showModal(); document.body.style.overflow = 'hidden'; return () => { document.body.style.overflow = was; d.close(); }; }, []);
  // Escape is handled here, for the dialog on top: the browser closes one on a second Escape without asking anyone.
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || [...document.querySelectorAll('dialog[open]')].at(-1) !== ref.current) return; e.preventDefault(); close.current(); };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);
  return createPortal(
    <dialog ref={ref} aria-labelledby={id}
      onCancel={(e) => { if (e.target !== e.currentTarget) return; /* Escape in a dialog opened from this one */ e.preventDefault(); onClose(); }}
      className={cx('flex-col overflow-hidden bg-bg p-0 text-ink open:flex', drawer ? 'm-0 ml-auto h-dvh max-h-none w-full max-w-[600px] border-l border-line' : 'm-auto max-h-[92dvh] w-[calc(100vw-24px)] max-w-md rounded-lg border border-line-strong')}>
      <header className={cx('flex shrink-0 items-center justify-between gap-4 pr-4 pl-6', drawer ? 'h-16 border-b border-line' : 'pt-4')}>
        <h2 id={id}>{title}</h2>
        <Button kind="ghost" sm icon={X} aria-label="Close" onClick={onClose} />
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
      {footer}
    </dialog>, document.body);
}
/** A dialog containing a form; Enter submits, and the footer stays in view. Escape and × ask before dropping what was filled in; Cancel does not. */
export function FormDialog({ onSubmit, submit, dismiss = 'Cancel', busy, disabled, children, ...d }: { title: string; onClose: () => void; onSubmit: () => void; submit: string; /** The button that closes it, where "Cancel" could be misread. */ dismiss?: string; busy?: boolean; disabled?: boolean; children: ReactNode; wide?: boolean; side?: boolean }) {
  const form = useId();
  const confirm = useConfirm();
  const changed = useRef(false);
  const leave = async () => {
    if (busy) return; // it is being saved
    if (!changed.current || (await confirm({ title: 'Discard what you entered?', body: 'It has not been saved.', confirm: 'Discard', danger: true }))) d.onClose();
  };
  return (
    <Dialog {...d} onClose={() => void leave()} footer={<footer className="flex shrink-0 justify-end gap-2 border-t border-line px-6 py-4"><Button kind="ghost" onClick={d.onClose}>{dismiss}</Button><Button kind="primary" type="submit" form={form} busy={busy} disabled={disabled}>{submit}</Button></footer>}>
      <form id={form} noValidate className="space-y-5 p-6" onInput={() => { changed.current = true; }} onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); onSubmit(); }}>{children}</form>
    </Dialog>
  );
}

interface Ask { title: string; body: ReactNode; confirm: string; danger?: boolean; /** Only tells something: one button, nothing to cancel. */ notice?: boolean }
const ConfirmCtx = createContext<(a: Ask) => Promise<boolean>>(async () => false);
export const useConfirm = () => useContext(ConfirmCtx);
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [ask, setAsk] = useState<(Ask & { done: (v: boolean) => void }) | null>(null);
  const open = useCallback((a: Ask) => new Promise<boolean>((done) => setAsk({ ...a, done })), []);
  const answer = (v: boolean) => { ask?.done(v); setAsk(null); };
  return (
    <ConfirmCtx value={open}>
      {children}
      {ask && (
        <Dialog title={ask.title} onClose={() => answer(false)} footer={<footer className="flex justify-end gap-2 px-6 pb-5">{!ask.notice && <Button onClick={() => answer(false)} autoFocus>Cancel</Button>}<Button kind={ask.danger ? 'danger' : 'primary'} autoFocus={ask.notice} onClick={() => answer(true)}>{ask.confirm}</Button></footer>}>
          <div className="px-6 pt-2 pb-6 text-muted">{ask.body}</div>
        </Dialog>
      )}
    </ConfirmCtx>
  );
}

// ---------- Toasts ----------
interface Toast { id: number; kind: 'success' | 'error' | 'warn'; text: string }
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const setToasts = (l: Toast[]) => { toasts = l; listeners.forEach((f) => f()); };
const push = (kind: Toast['kind'], text: string) => {
  const id = nextId++;
  setToasts([...toasts.slice(-3), { id, kind, text }]);
  setTimeout(() => setToasts(toasts.filter((t) => t.id !== id)), kind === 'success' ? 3500 : 7000);
};
export const toast = { success: (t: string) => push('success', t), error: (t: string) => push('error', t), /** Done, but with something the person must know. */ warn: (t: string) => push('warn', t) };
export function Toaster() {
  const list = useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f); }, () => toasts);
  const ref = useRef<HTMLDivElement>(null);
  // The popover layer keeps toasts above open dialogs.
  useEffect(() => { const el = ref.current; if (!el?.showPopover) return; if (el.matches(':popover-open')) el.hidePopover(); if (list.length) el.showPopover(); }, [list]);
  return (
    <div ref={ref} popover="manual" role="status" aria-live="polite" className="fixed inset-auto right-4 bottom-20 m-0 lg:bottom-4 w-[min(380px,calc(100vw-32px))] space-y-2 border-0 bg-transparent p-1">
      {list.map((t) => (
        <div key={t.id} className="menu flex items-start gap-2.5 px-4 py-3 text-ink">
          {t.kind === 'success' ? <CircleCheck size={18} className="mt-px shrink-0 text-good" /> : <CircleAlert size={18} className={cx('mt-px shrink-0', t.kind === 'warn' ? 'text-wait' : 'text-urgent')} />}
          <p className="min-w-0 flex-1 break-words">{t.text}</p>
          <button aria-label="Dismiss" className="text-faint hover:text-ink" onClick={() => setToasts(toasts.filter((x) => x.id !== t.id))}><X size={16} /></button>
        </div>
      ))}
    </div>
  );
}

// ---------- Page states ----------
export function PageHeader({ title, sub, actions, back }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; back?: { to: string; label: string } }) {
  return (
    <header className="mb-6">
      {back && <Link to={back.to} className="mb-2 inline-flex items-center gap-1 text-sm text-muted hover:text-ink"><ChevronLeft size={15} />{back.label}</Link>}
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="max-w-[760px] min-w-0"><h1 className="break-words">{title}</h1>{sub && <div className="mt-1.5 text-muted">{sub}</div>}</div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
    </header>
  );
}
export const Empty = ({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) => (
  <div className="flex flex-col items-center px-6 py-12 text-center"><Icon size={22} className="mb-3 text-faint" strokeWidth={1.5} /><p className="font-medium">{title}</p>{children && <div className="mt-1 max-w-sm text-muted">{children}</div>}</div>
);
export const ErrorState = ({ error, retry }: { error: Error; retry?: () => void }) => (
  <div role="alert" className="flex flex-col items-center px-6 py-12 text-center"><CircleAlert size={22} className="mb-3 text-urgent" strokeWidth={1.5} /><p className="font-medium">This could not be loaded</p><p className="mt-1 mb-4 max-w-sm text-muted">{error.message}</p>{retry && <Button sm onClick={retry}>Try again</Button>}</div>
);
/** Keeps the menu usable when a page fails to draw: says so instead of leaving the whole screen blank. Going to another page clears it. */
export class PageBoundary extends Component<{ at: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidUpdate(was: { at: string }) { if (this.state.failed && was.at !== this.props.at) this.setState({ failed: false }); }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <div role="alert"><Empty icon={CircleAlert} title="This page could not be shown">Something in it went wrong. Your data is safe.<Button className="mt-4" onClick={() => window.location.assign(window.location.pathname)}>Open it again</Button></Empty></div>;
  }
}
export const Loading = ({ rows = 6 }: { rows?: number }) => <div aria-busy aria-label="Loading" className="space-y-3 py-4">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton h-5" style={{ width: `${95 - ((i * 17) % 40)}%` }} />)}</div>;

/** Shows loading, error or content for a query. */
export function Load<T>({ q, children, rows }: { q: { data: T | undefined; error: Error | null; refetch: () => unknown }; children: (d: T) => ReactNode; rows?: number }) {
  if (q.data !== undefined) return <>{children(q.data)}</>;
  if (q.error) return <ErrorState error={q.error} retry={() => void q.refetch()} />;
  return <Loading rows={rows} />;
}

/** A list whose last page became shorter (or a link to a page that is gone) goes to the last page there is, not to an empty list. */
export function useLastPage(d: Page<unknown> | undefined, onPage: (p: number) => void) {
  const last = d && !d.items.length && d.total > 0 && d.page > 1 ? Math.ceil(d.total / d.pageSize) : 0;
  const go = useRef(onPage);
  useEffect(() => { go.current = onPage; });
  useEffect(() => { if (last) go.current(last); }, [last, d]);
}

/** A column heading that sorts the list; pressing it again turns the order around. */
export function SortTh({ k, sort, dir, onSort, children, className }: { k: string; sort: string; dir: string; onSort: (sort: string, dir: string) => void; children: string; className?: string }) {
  return (
    <th className={cx('th', className)} aria-sort={sort === k ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}><button className="inline-flex items-center gap-1 hover:text-ink" onClick={() => onSort(k, sort === k && dir === 'asc' ? 'desc' : 'asc')}>{children}{sort === k && (dir === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}</button></th>
  );
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  if (!total) return null;
  const pages = Math.ceil(total / pageSize);
  return (
    <nav aria-label="Pages" className="flex items-center justify-between gap-3 py-4 text-sm text-muted">
      <span className="num">{((page - 1) * pageSize + 1).toLocaleString()}–{Math.min(page * pageSize, total).toLocaleString()} of {total.toLocaleString()}</span>
      {pages > 1 && <span className="flex items-center gap-1"><Button sm kind="ghost" icon={ChevronLeft} aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)} /><span className="num px-1">Page {page} of {pages}</span><Button sm kind="ghost" icon={ChevronRight} aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)} /></span>}
    </nav>
  );
}

export function Tabs<K extends string>({ tabs, value, onChange }: { tabs: { key: K; label: string; count?: number }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div role="tablist" className="tabs">
      {tabs.map((t) => <button key={t.key} role="tab" aria-selected={t.key === value} onClick={() => onChange(t.key)} className="tab">{t.label}{t.count !== undefined && <span className="num text-sm text-faint">{t.count}</span>}</button>)}
    </div>
  );
}

/** Looks like tabs, but chooses which part of a list to show rather than swapping panels. */
export function Views<K extends string>({ label, items, value, onChange }: { label: string; items: { key: K; label: string; count?: number; alert?: boolean }[]; value: K | undefined; onChange: (k: K) => void }) {
  return (
    <div role="group" aria-label={label} className="tabs">
      {items.map((x) => <button key={x.key} type="button" aria-pressed={x.key === value} onClick={() => onChange(x.key)} className="tab">{x.label}{x.count !== undefined && <span className={cx('num text-sm', x.alert && x.count > 0 ? 'text-urgent-text' : 'text-faint')}>{x.count}</span>}</button>)}
    </div>
  );
}

/** Table row that opens a page, while links and buttons inside it still work on their own. */
export function RowLink({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const go = useNavigate();
  return <tr className={cx('row-link', className)} onClick={(e) => { if (!(e.target as HTMLElement).closest('a,button,select,input') && !getSelection()?.toString()) void go(to); }}>{children}</tr>;
}
