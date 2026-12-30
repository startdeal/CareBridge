// Attendance and leave. A Sales Executive or Developer punches in and out (a live camera photo and, if allowed, the location)
// and asks for leave; Admin sees everyone's days, photos and locations, and approves or rejects leave. Kept apart
// from tickets and leads. The server checks who may do what; this page only shows what it allows.
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { CalendarCheck, CalendarPlus, CircleCheckBig, Clock, ExternalLink, Hourglass, ImageOff, LogIn, LogOut, MapPin, MapPinOff, Pencil, RefreshCw, TimerOff, Undo2, UserX, type LucideIcon } from 'lucide-react';
import {
  ATTENDANCE_LIMITS, ATTENDANCE_ROLE_LABEL, ATTENDANCE_ROLE_TYPES, ATTENDANCE_STATES, ATTENDANCE_STATE_LABEL, ATTENDANCE_TIMINGS, ATTENDANCE_TIMING_LABEL, clockIn, dayIn, instantAt, isSunday, LEAVE_HALF_LABEL, LEAVE_HALVES, leaveDays, leaveLength, LEAVE_STATUSES, LEAVE_STATUS_LABEL, LEAVE_TYPES, LEAVE_TYPE_LABEL, PAST_LEAVE, pastLeave, LOCATION_ERROR_LABEL, SUNDAY_HOLIDAY,
  type AttendanceState, type AttendanceTiming, type LeaveHalf, type LeaveType,
} from '@sscc/shared';
import { api, ApiError, queryClient, useAction, useGet, withQuery, type AttendanceRecord, type AttendanceRow, type AttendanceSummary as Summary, type EarlyCheckout, type Employee, type LeaveRequest, type LocationCheck, type MyDay, type Page, type Person, type Punch } from '../api.ts';
import { clockTime, isoDay, otherClock, timeZone, useFilters, validDay } from '../filters.ts';
import { keepsAttendance } from '../Layout.tsx';
import { useLive } from '../live.ts';
import { findLocation, type Search } from '../locate.ts';
import { aboutDistance, mapLink, useMapConfig } from '../map.tsx';
import { useMe } from '../session.tsx';
import { AttendanceBadge, Button, cx, DateFilter, Dialog, Empty, Field, fmtDay, fmtTime, FormDialog, LeaveBadge, Load, PageHeader, Pager, TimingBadge, toast, useConfirm, useLastPage, Views } from '../ui.tsx';
import { OfficeLocation } from './AttendanceOffice.tsx';
import { AttendanceSettings, timeLabel } from './AttendanceRules.tsx';
import { Cards, Heading } from './Dashboard.tsx';

// ---------- Formatting ----------
/** A time of a day's record, on the clock that day was kept on. */
const clock = (d: string | null, tz: string) => (d ? clockTime(d, tz) : '–');
const worked = (min: number | null) => (min === null ? '–' : min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`);
const daySpan = (a: string, b: string) => (a === b ? fmtDay(a) : `${fmtDay(a)} – ${fmtDay(b)}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Minutes worked so far, ticking while the person is punched in. */
function liveMinutes(r: AttendanceRecord | null, now: number, loadedAt: number) {
  // The server's count plus the time since it was loaded, so a phone whose clock is wrong still shows the right time.
  return r?.state === 'working' ? (r.workedMinutes ?? 0) + Math.max(0, Math.floor((now - loadedAt) / 60_000)) : r?.workedMinutes ?? null;
}
function useNow(every = 30_000) {
  const [now, set] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => set(Date.now()), every); return () => clearInterval(t); }, [every]);
  return now;
}

export function Attendance() {
  const me = useMe();
  return me.isAdmin ? <AdminAttendance /> : keepsAttendance(me) ? <MyAttendance /> : null;
}

// ---------- The employee's day ----------
/** Today's status with the Punch In or Punch Out button. On the Sales and Developer dashboards too (compact). */
export function TodayCard({ compact }: { compact?: boolean }) {
  const q = useGet<MyDay>('/attendance/me', { poll: 60_000 });
  const [punching, setPunching] = useState<'IN' | 'OUT' | null>(null);
  const [leave, setLeave] = useState(false);
  const [early, setEarly] = useState(false);
  const now = useNow();
  // Punch Out opens on time, not at the next poll.
  const from = q.data && !q.data.canPunchOut ? q.data.checkout?.from : undefined;
  useEffect(() => {
    const wait = from ? Date.parse(from) - Date.now() : 0;
    if (wait <= 0) return;
    const t = setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['/attendance/me'] }), wait + 500);
    return () => clearTimeout(t);
  }, [from]);
  return (
    <section aria-label="Attendance today" className="rounded-lg border border-line bg-surface px-4 py-4 sm:px-5">
      <Load q={q} rows={2}>{(d) => {
        const r = d.record, mins = liveMinutes(r, now, q.dataUpdatedAt), c = d.checkout, asked = r?.earlyCheckout;
        return (
          <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
            <div className="min-w-0 space-y-1">
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="font-medium">Attendance today</span><AttendanceBadge s={d.state} />{r?.timing && <TimingBadge t={r.timing} />}</p>
              <p className="text-sm text-muted">
                {fmtDay(d.date)}
                {r ? <> · In {clock(r.punchInAt, r.timeZone)}{r.punchOutAt && <> · Out {clock(r.punchOutAt, r.timeZone)}</>}{r.date !== d.date && <> (started {fmtDay(r.date)})</>}</>
                  : d.leave && !d.leave.half ? <> · {LEAVE_TYPE_LABEL[d.leave.type]} approved{d.leave.startDate !== d.leave.endDate && ` (${daySpan(d.leave.startDate, d.leave.endDate)})`}</> : d.state === 'weekly_holiday' ? ' · Sunday, no work expected' : ' · Not punched in yet'}
              </p>
              {d.leave?.half && <p className="text-sm text-muted"><CalendarCheck size={14} className="mr-1 inline align-[-2px]" />{LEAVE_TYPE_LABEL[d.leave.type]} approved · {LEAVE_HALF_LABEL[d.leave.half]} off</p>}
              {r && r.verification === 'location_missing' && <p className="text-sm text-wait"><MapPinOff size={14} className="mr-1 inline align-[-2px]" />Recorded without a location</p>}
              {d.geofence && (d.canPunchIn || c) && <p className="text-sm text-muted"><MapPin size={14} className="mr-1 inline align-[-2px]" />Punch within {d.geofence.radius.toLocaleString()} m of the office, with location turned on</p>}
              {(d.canPunchIn || c) && <p className="text-sm text-muted"><Clock size={14} className="mr-1 inline align-[-2px]" />Working hours {timeLabel(d.hours.start)} – {timeLabel(d.hours.end)}{otherClock(d.hours.timeZone)}{c && !d.canPunchOut && <> · Punch out from {clock(c.from, d.hours.timeZone)}</>}</p>}
              {asked && <p className="flex flex-wrap items-center gap-x-2 text-sm"><span className="text-muted">Early checkout at {clock(asked.leaveAt, d.hours.timeZone)}</span><EarlyBadge r={r} />{asked.decisionComment && <span className="min-w-0 break-words text-muted">{asked.decidedBy?.name ?? 'Admin'}: {asked.decisionComment}</span>}</p>}
            </div>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              {r && <p className="sm:text-right"><span className="block text-sm text-muted">{r.state === 'working' ? 'Working for' : 'Worked'}</span><span className="num text-xl font-semibold">{worked(mins)}</span></p>}
              <div className="flex flex-wrap gap-2">
                {d.canPunchIn && <Button kind="primary" icon={LogIn} onClick={() => setPunching('IN')}>Punch In</Button>}
                {c && <Button kind="primary" icon={LogOut} disabled={!d.canPunchOut} onClick={() => setPunching('OUT')}>Punch Out</Button>}
                {c?.canRequest && <Button icon={Hourglass} onClick={() => setEarly(true)}>Request early checkout</Button>}
                {compact ? <Link className="btn" to="/attendance"><CalendarCheck size={16} />History and leave</Link> : <Button icon={CalendarPlus} onClick={() => setLeave(true)}>Request leave</Button>}
              </div>
            </div>
            {compact && d.pendingLeave > 0 && <p className="w-full text-sm text-muted"><Link className="link" to="/attendance?tab=leave">{plural(d.pendingLeave, 'leave request')} waiting for approval</Link></p>}
          </div>
        );
      }}</Load>
      {punching && <PunchDialog kind={punching} geofence={q.data?.geofence ?? null} onClose={() => setPunching(null)} />}
      {leave && <LeaveForm onClose={() => setLeave(false)} />}
      {early && q.data?.checkout && <EarlyForm endsAt={q.data.checkout.endsAt} half={q.data.leave?.half === 'SECOND'} tz={q.data.hours.timeZone} onClose={() => setEarly(false)} />}
    </section>
  );
}

type Cam = 'starting' | 'ready' | 'denied' | 'missing' | 'insecure' | 'error';
const LOOKING: Search<LocationCheck> = { reading: null, check: null, error: null, done: false, readings: 0, seconds: 0, firstAccuracy: null };
/** A reading this precise (metres) ends the search; until then a better one is looked for, for a short while. */
const PRECISE = 50;
/** Phones have GPS and computers mostly do not, so they need different advice. (An iPad calls itself a Mac, with touch.) */
const isPhone = () => /Android|iPhone|iPad|iPod|Mobile/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
/** Computers get longer to find a good enough location; phones settle quickly. */
const lookFor = () => (isPhone() ? ATTENDANCE_LIMITS.locateSeconds : ATTENDANCE_LIMITS.locateSecondsComputer);
const accepted = (c: Search<LocationCheck>['check']) => typeof c === 'object' && !!c?.required && c.accurate && c.inside;
const preciseHelp = () => (isPhone() ? 'Turn on precise location, or move near a window or outdoors, then try again.'
  : 'A computer finds its place from the Wi-Fi networks around it. Turn on Wi-Fi (even when a cable is plugged in) and location in the computer’s settings, then try again, or punch from your phone.');
const turnOnHelp = () => (isPhone() ? 'Turn on location (GPS), then try again.' : 'Turn on Wi-Fi and location in the computer’s settings (in Windows: Privacy & security, Location), then try again.');
const CAMERA_HELP: Record<Exclude<Cam, 'starting' | 'ready'>, string> = {
  denied: 'Camera access is blocked. Allow the camera for this site in your browser (usually the camera icon in the address bar, or the site settings), then try again.',
  missing: 'No camera was found. A live photo is needed to punch, so use a phone or a computer with a camera.',
  insecure: 'The camera only works on a secure (https) connection. Ask your administrator.',
  error: 'The camera could not start. Close other apps that may be using it, then try again.',
};

/**
 * Takes a live photo from the camera (there is deliberately no way to pick a saved picture) and reads the location for
 * a short while (see locate.ts). Nothing keeps running after the dialog closes: both are switched off.
 */
function PunchDialog({ kind, geofence, onClose }: { kind: 'IN' | 'OUT'; geofence: MyDay['geofence']; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [cam, setCam] = useState<Cam>('starting');
  const [camTry, setCamTry] = useState(0);
  const [photo, setPhoto] = useState<{ blob: Blob; url: string; token: string } | null>(null);
  // With an office area set, each reading comes with whether it would be accepted (the server checks the punch again itself).
  const [loc, setLoc] = useState<Search<LocationCheck>>(LOOKING);
  const stopLooking = useRef<(() => void) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const verb = kind === 'IN' ? 'Punch In' : 'Punch Out';

  useEffect(() => {
    let stream: MediaStream | null = null, gone = false;
    setCam('starting');
    if (!window.isSecureContext) { setCam('insecure'); return; }
    if (!navigator.mediaDevices?.getUserMedia) { setCam('missing'); return; }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 960 }, height: { ideal: 720 } }, audio: false }).then((s) => {
      if (gone) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s;
      if (video.current) { video.current.srcObject = s; void video.current.play().catch(() => {}); }
      setCam('ready');
    }, (e: DOMException) => setCam(e.name === 'NotAllowedError' || e.name === 'SecurityError' ? 'denied' : e.name === 'NotFoundError' || e.name === 'OverconstrainedError' ? 'missing' : 'error'));
    return () => { gone = true; stream?.getTracks().forEach((t) => t.stop()); };
  }, [camTry]);

  const locate = () => {
    stopLooking.current?.();
    setLoc(LOOKING);
    stopLooking.current = findLocation<LocationCheck>({
      geo: navigator.geolocation, seconds: ATTENDANCE_LIMITS.locateSeconds,
      // Without an office area any reading will do, so the first is taken.
      enough: geofence ? PRECISE : Infinity,
      longer: geofence && !isPhone() ? { seconds: lookFor(), accepted } : undefined,
      check: geofence ? (r) => api.post<LocationCheck>('/attendance/location-check', { latitude: r.latitude, longitude: r.longitude, accuracy: r.accuracy }) : undefined,
      onChange: (s) => {
        setLoc(s);
        const c = typeof s.check === 'object' && s.check?.required ? s.check : null;
        const reason = s.error ?? (c && !c.accurate ? 'inaccurate' : c && !c.inside ? 'outside' : null);
        // Noted in the server's log without the position, to see why it fails on some devices. Not worth an error here.
        if (s.done && reason) {
          void api.post('/attendance/location-report', { reason, readings: s.readings, seconds: Math.round(s.seconds), ...(s.reading && { accuracy: s.reading.accuracy }), ...(s.firstAccuracy !== null && { firstAccuracy: s.firstAccuracy }), ...(c && { needed: c.needed, distance: c.distance }) }).catch(() => {});
        }
      },
    });
  };
  useEffect(() => { locate(); return () => stopLooking.current?.(); }, []);
  // On a computer, allowing the location in the address bar carries on by itself, without "Try again".
  const denied = loc.error === 'denied';
  useEffect(() => {
    if (!denied || isPhone() || !navigator.permissions) return;
    let state: PermissionStatus | null = null, gone = false;
    const changed = () => { if (state?.state === 'granted') locate(); };
    navigator.permissions.query({ name: 'geolocation' }).then((p) => { if (!gone) { state = p; p.addEventListener('change', changed); } }, () => {});
    return () => { gone = true; state?.removeEventListener('change', changed); };
  }, [denied]);
  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.url); }, [photo]);

  const take = async () => {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    setError('');
    const scale = Math.min(1, 960 / v.videoWidth);
    const c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * scale); c.height = Math.round(v.videoHeight * scale);
    c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    try {
      const [blob, t] = await Promise.all([
        new Promise<Blob>((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error('no image'))), 'image/jpeg', 0.85)),
        api.post<{ token: string }>('/attendance/capture', { kind }),
      ]);
      setPhoto({ blob, url: URL.createObjectURL(blob), token: t.token });
    } catch (e) { setError(e instanceof ApiError ? e.message : 'The photo could not be taken. Try again.'); }
  };

  // Where the office area is set, a punch needs a precise enough reading within it; the buttons wait for that.
  // If the check itself fails, trying to punch is still allowed: the server decides either way.
  const check = typeof loc.check === 'object' && loc.check?.required ? loc.check : null;
  const verified = accepted(loc.check);
  const blocked = !!geofence && loc.done && (loc.error !== null || (check !== null && !verified));
  const waiting = !loc.done && !verified;

  const submit = async () => {
    if (!photo || waiting || blocked) return;
    setBusy(true); setError('');
    const form = new FormData();
    form.set('token', photo.token); form.set('tz', timeZone());
    if (loc.reading) {
      form.set('latitude', String(loc.reading.latitude)); form.set('longitude', String(loc.reading.longitude));
      form.set('accuracy', String(loc.reading.accuracy)); form.set('locationAge', String(loc.reading.age()));
    } else form.set('locationError', loc.error ?? 'unavailable');
    form.set('photo', photo.blob, 'punch.jpg');
    try {
      const r = await api.post<AttendanceRecord>(`/attendance/${kind === 'IN' ? 'punch-in' : 'punch-out'}`, form);
      toast.success(kind === 'IN' ? `Punched in at ${clock(r.punchInAt, r.timeZone)}` : `Punched out at ${clock(r.punchOutAt, r.timeZone)} · worked ${worked(r.workedMinutes)}`);
      void queryClient.invalidateQueries();
      onClose();
    } catch (e) {
      const err = e instanceof ApiError ? e : null;
      setError(err?.message ?? 'Something went wrong. Try again.');
      if (err && ['CAPTURE_EXPIRED', 'CAPTURE_INVALID', 'PHOTO_INVALID'].includes(err.code)) setPhoto(null);
      if (err && ['LOCATION_STALE', 'LOCATION_REQUIRED', 'LOCATION_INACCURATE', 'OUTSIDE_OFFICE'].includes(err.code)) locate();
      // The office area may have been set since this screen loaded: refresh it so the next reading is checked too.
      if (err && ['LOCATION_REQUIRED', 'LOCATION_INACCURATE', 'OUTSIDE_OFFICE'].includes(err.code)) void queryClient.invalidateQueries({ queryKey: ['/attendance/me'] });
      if (err?.status === 409) void queryClient.invalidateQueries();
    } finally { setBusy(false); }
  };

  return (
    <Dialog title={verb} onClose={onClose} footer={
      <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-line px-6 py-4">
        <Button kind="ghost" onClick={onClose}>Cancel</Button>
        {photo && <Button icon={RefreshCw} onClick={() => setPhoto(null)} disabled={busy}>Retake</Button>}
        {photo ? <Button kind="primary" icon={kind === 'IN' ? LogIn : LogOut} busy={busy} disabled={waiting || blocked} onClick={() => void submit()}>{verb}</Button>
          : <Button kind="primary" onClick={() => void take()} disabled={cam !== 'ready' || blocked}>Take photo</Button>}
      </footer>
    }>
      <div className="space-y-4 p-6">
        <div className="relative mx-auto aspect-[4/3] w-full max-w-md overflow-hidden rounded-lg bg-sunken">
          {/* Mirrored like a mirror while framing; the photo itself is kept the right way round. */}
          <video ref={video} playsInline muted aria-label="Camera preview" className={cx('size-full -scale-x-100 object-cover', (photo || cam !== 'ready') && 'invisible')} />
          {photo && <img src={photo.url} alt="The photo you just took" className="absolute inset-0 size-full object-cover" />}
          {cam === 'starting' && <p className="absolute inset-0 grid place-items-center text-sm text-muted">Starting the camera…</p>}
          {cam !== 'starting' && cam !== 'ready' && (
            <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-sm">{CAMERA_HELP[cam]}</p>
              {(cam === 'denied' || cam === 'error') && <Button sm icon={RefreshCw} onClick={() => setCamTry((n) => n + 1)}>Try again</Button>}
            </div>
          )}
        </div>
        <LocationStatus loc={loc} check={check} verified={verified} geofence={geofence} verb={verb} onRetry={locate} />
        <p className="text-sm text-muted">Your location is read only while this window is open, for up to {lookFor()} seconds, and is not tracked afterwards.</p>
        {error && <p role="alert" className="font-medium text-urgent-text">{error}</p>}
      </div>
    </Dialog>
  );
}

/** How precise the location is, how far from the office, and whether it counts; and what to do when it does not. */
function LocationStatus({ loc, check, verified, geofence, verb, onRetry }: { loc: Search<LocationCheck>; check: Extract<LocationCheck, { required: true }> | null; verified: boolean; geofence: MyDay['geofence']; verb: string; onRetry: () => void }) {
  const r = loc.reading, unchecked = !!geofence && loc.done && loc.check === 'failed';
  const notNeeded = !geofence || (typeof loc.check === 'object' && loc.check?.required === false);
  const [tone, status] = loc.error ? [geofence ? 'text-urgent-text' : 'text-wait', LOCATION_ERROR_LABEL[loc.error]]
    : !r ? ['text-muted', 'Finding your location…']
    : verified ? ['text-good', 'Verified: at the office']
    : notNeeded ? ['text-good', 'Location captured']
    : !loc.done ? ['text-wait', check && !check.accurate ? 'Improving the accuracy…' : 'Checking…']
    : unchecked ? ['text-wait', 'Could not be checked']
    : ['text-urgent-text', check && !check.accurate ? 'Not verified: not accurate enough' : 'Not verified: outside the office area'];
  const Icon = loc.error || (loc.done && !verified && !notNeeded) ? MapPinOff : MapPin;
  // Near the edge of the area a rough location could be outside it, so there more accuracy is needed than Admin's setting.
  const needs = !check ? '' : check.needed < check.maxAccuracy ? `Within ${check.needed.toLocaleString()} m is needed here, because you are close to the edge of the office area.` : `Within ${check.needed.toLocaleString()} m is needed to check you are at the office.`;
  const help = loc.error
    ? geofence ? `Your location is needed: attendance can be marked only within ${geofence.radius.toLocaleString()} m of the office. ${loc.error === 'denied' ? `Allow location for this site in your browser${isPhone() ? '' : ', and check that location is on in the computer’s settings'}, then try again.` : loc.error === 'unsupported' ? 'Use another browser or your phone.' : turnOnHelp()}`
      : `You can still ${verb.toLowerCase()}; Admin will see it was recorded without a location.${loc.error === 'denied' ? ' To include it, allow location for this site and try again.' : ''}`
    : unchecked ? 'Check your internet connection, then try again.'
    : loc.done && check && !check.accurate ? `${needs} ${preciseHelp()}`
    : loc.done && check && !check.inside ? `Attendance can be marked only within ${check.radius.toLocaleString()} m of the office.`
    : !loc.done && check && !check.accurate ? `${needs} This can take up to ${lookFor()} seconds.` : '';
  return (
    <div className="space-y-2 rounded-lg border border-line px-4 py-3 text-sm">
      <p aria-live="polite" className={cx('font-medium', tone)}><Icon size={15} className="mr-1.5 inline align-[-3px]" />{status}</p>
      {r && <dl className="flex flex-wrap gap-x-8 gap-y-1">
        <div className="flex gap-2"><dt className="shrink-0 text-muted">Accuracy</dt><dd className="num">within {r.accuracy.toLocaleString()} m</dd></div>
        {check && <div className="flex gap-2"><dt className="shrink-0 text-muted">Distance from office</dt><dd className="num">{aboutDistance(check.distance)} (allowed {check.radius.toLocaleString()} m)</dd></div>}
      </dl>}
      {help && <p role={loc.done && !notNeeded ? 'alert' : undefined} className="text-muted">{help}</p>}
      {loc.done && !verified && (!notNeeded || !!loc.error) && <Button sm icon={RefreshCw} onClick={onRetry}>Try again</Button>}
    </div>
  );
}

/** After a 409 the list is out of date (decided, or changed, elsewhere): reload it behind the message. */
const reloadOnConflict = (e: unknown): never => { if (e instanceof ApiError && e.status === 409) void queryClient.invalidateQueries({ predicate: (q) => String(q.queryKey[0]).startsWith('/leave') }); throw e; };

/** A new request, or (with `r`) a change to one that Admin has not decided yet. */
function LeaveForm({ r, onClose }: { r?: LeaveRequest; onClose: () => void }) {
  // Today as the server counts it; the card on this page has already loaded it.
  const today = useGet<MyDay>('/attendance/me').data?.date ?? isoDay(new Date());
  const [v, set] = useState({ type: (r?.type ?? '') as LeaveType | '', startDate: r?.startDate ?? today, endDate: r?.endDate ?? today, span: (r?.half ? 'half' : r && r.startDate !== r.endDate ? 'several' : 'one') as 'one' | 'half' | 'several', half: (r?.half ?? 'FIRST') as LeaveHalf, reason: r?.reason ?? '' });
  const multi = v.span === 'several', end = multi ? v.endDate : v.startDate;
  const n = v.startDate && end >= v.startDate ? leaveDays(v.startDate, end) : null;
  // Past dates and Sundays (holidays): said as soon as one is chosen, and a request for nothing else is not sent.
  const past = v.startDate ? pastLeave(today, { startDate: v.startDate, endDate: end }, r) : null;
  const holiday = !!n && !n.leave, [tried, setTried] = useState(false);
  const refused: Record<string, string> | null = past ? { [past]: PAST_LEAVE } : holiday ? { startDate: SUNDAY_HOLIDAY } : null;
  const sunday = (day: string) => (day && isSunday(day) ? SUNDAY_HOLIDAY : undefined);
  const body = { type: v.type, startDate: v.startDate, endDate: end, half: v.span === 'half' ? v.half : null, reason: v.reason };
  const save = useAction(() => (r ? api.put(`/leave/${r.id}`, body).catch(reloadOnConflict) : api.post('/leave', body)), { done: r ? 'Leave request updated' : 'Leave request sent', quiet: true, onDone: onClose });
  const e: Record<string, string> = { ...save.error?.fields, ...(tried && refused) };
  return (
    <FormDialog title={r ? 'Edit leave request' : 'Request leave'} onClose={onClose} onSubmit={() => { if (refused) setTried(true); else save.mutate(); }} submit={r ? 'Save changes' : 'Send request'} busy={save.isPending}>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Leave type" required error={e.type}>{(p) => <select {...p} className="input" value={v.type} onChange={(x) => set({ ...v, type: x.target.value as LeaveType })}><option value="" disabled>Choose…</option>{LEAVE_TYPES.map((t) => <option key={t} value={t}>{LEAVE_TYPE_LABEL[t]}</option>)}</select>}</Field>
      <div role="group" aria-label="How long" className="flex flex-wrap gap-x-5 gap-y-2">
        <label className="flex items-center gap-2"><input type="radio" name="span" className="size-4" checked={v.span === 'one'} onChange={() => set({ ...v, span: 'one' })} />One day</label>
        <label className="flex items-center gap-2"><input type="radio" name="span" className="size-4" checked={v.span === 'half'} onChange={() => set({ ...v, span: 'half' })} />Half day</label>
        <label className="flex items-center gap-2"><input type="radio" name="span" className="size-4" checked={multi} onChange={() => set({ ...v, span: 'several', endDate: v.endDate < v.startDate ? v.startDate : v.endDate })} />Several days</label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={multi ? 'First day' : 'Day'} required error={e.startDate} hint={past === 'startDate' ? PAST_LEAVE : sunday(v.startDate)}>{(p) => <input {...p} type="date" className="input" min={today} value={v.startDate} onChange={(x) => set({ ...v, startDate: x.target.value })} />}</Field>
        {v.span === 'half' && <Field label="Which half" required error={e.half}>{(p) => <select {...p} className="input" value={v.half} onChange={(x) => set({ ...v, half: x.target.value as LeaveHalf })}>{LEAVE_HALVES.map((h) => <option key={h} value={h}>{LEAVE_HALF_LABEL[h]}</option>)}</select>}</Field>}
        {multi && <Field label="Last day" required error={e.endDate} hint={past === 'endDate' ? PAST_LEAVE : v.endDate === v.startDate ? undefined : sunday(v.endDate)}>{(p) => <input {...p} type="date" className="input" min={v.startDate > today ? v.startDate : today} value={v.endDate} onChange={(x) => set({ ...v, endDate: x.target.value })} />}</Field>}
      </div>
      {!multi && e.endDate && <p className="text-sm text-urgent-text">{e.endDate}</p>}
      {!n || refused ? null : v.span === 'half' ? <p className="text-sm text-muted">{v.half === 'FIRST' ? 'You work the second half: punch in when you arrive.' : 'You work the first half: once approved, you can punch out from the middle of the working hours.'}</p>
        : <p className="text-sm text-muted">{plural(n.leave, 'day')} of leave{n.sundays > 0 && `. Sunday is a weekly holiday, so ${plural(n.sundays, 'Sunday')} ${n.sundays === 1 ? 'is' : 'are'} not counted`}{n.total > ATTENDANCE_LIMITS.leaveMaxDays && `. One request can cover at most ${ATTENDANCE_LIMITS.leaveMaxDays} calendar days`}.</p>}
      <Field label="Reason" required error={e.reason}>{(p) => <textarea {...p} className="input" rows={3} maxLength={ATTENDANCE_LIMITS.reasonMax} value={v.reason} onChange={(x) => set({ ...v, reason: x.target.value })} />}</Field>
    </FormDialog>
  );
}

/** Asks Admin to allow punching out before the working hours end. */
function EarlyForm({ endsAt, half, tz, onClose }: { endsAt: string; half: boolean; tz: string; onClose: () => void }) {
  const [v, set] = useState(() => ({ time: clockIn(new Date(), tz), reason: '' }));
  const save = useAction(() => api.post('/attendance/early-checkout', { leaveAt: v.time ? instantAt(dayIn(new Date(), tz), v.time, tz).toISOString() : '', reason: v.reason }), { done: 'Early checkout request sent', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title="Request early checkout" onClose={onClose} onSubmit={() => save.mutate()} submit="Send request" busy={save.isPending}>
      <p className="text-sm text-muted">{half ? 'Your half-day leave starts' : 'The working hours end'} at {clock(endsAt, tz)}{otherClock(tz)}. Once Admin approves, you can punch out from the time you choose. You can ask once a day.</p>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Checkout time" required error={e.leaveAt}>{(p) => <input {...p} type="time" className="input num" value={v.time} onChange={(x) => set({ ...v, time: x.target.value })} />}</Field>
      <Field label="Reason" required hint="Admin will see it." error={e.reason}>{(p) => <textarea {...p} className="input" rows={3} maxLength={ATTENDANCE_LIMITS.reasonMax} value={v.reason} onChange={(x) => set({ ...v, reason: x.target.value })} />}</Field>
    </FormDialog>
  );
}

/** A request nobody decided while the person was at work is over, not waiting. */
const EarlyBadge = ({ r }: { r: AttendanceRecord }) => (r.earlyCheckout!.status === 'PENDING' && r.state !== 'working' ? <span className="text-sm text-muted">Not decided</span> : <LeaveBadge s={r.earlyCheckout!.status} />);
function EarlyDetail({ r, x }: { r: AttendanceRecord; x: EarlyCheckout }) {
  return (
    <section aria-label="Early checkout" className="space-y-1 text-sm">
      <h3 className="flex flex-wrap items-center gap-x-3 text-base font-medium">Early checkout at {clock(x.leaveAt, r.timeZone)} <EarlyBadge r={r} /></h3>
      <p className="break-words whitespace-pre-line">{x.reason}</p>
      <p className="text-muted">Asked {fmtTime(x.createdAt, r.timeZone)}{x.decidedAt && <> · {x.status === 'APPROVED' ? 'Approved' : 'Rejected'} by {x.decidedBy?.name ?? 'a removed user'} {fmtTime(x.decidedAt, r.timeZone)}</>}</p>
      {x.decisionComment && <p className="break-words"><span className="text-muted">Comment: </span>{x.decisionComment}</p>}
    </section>
  );
}

function MyAttendance() {
  const f = useFilters();
  const tab = f.get('tab') === 'leave' ? 'leave' : 'history';
  return (
    <div className="space-y-6">
      <PageHeader title="Attendance" sub="Your punch-ins, punch-outs and leave requests" />
      <TodayCard />
      <section>
        <Views label="Attendance" value={tab} onChange={(t) => f.set({ tab: t === 'history' ? '' : t })} items={[{ key: 'history', label: 'Attendance history' }, { key: 'leave', label: 'Leave requests' }]} />
        {tab === 'history' ? <MyHistory /> : <MyLeave />}
      </section>
    </div>
  );
}

function MyHistory() {
  const f = useFilters();
  const page = Number(f.get('page')) || 1;
  const q = useGet<Page<AttendanceRecord>>(withQuery('/attendance/me/history', { page }), { keep: true });
  const [open, setOpen] = useState<AttendanceRecord | null>(null);
  return (
    <Load q={q}>{(d) => !d.items.length ? <Empty icon={CalendarCheck} title="No attendance yet">Your days appear here once you punch in.</Empty> : (
      <>
        <RecordTable rows={d.items.map((r) => ({ key: r.id, date: r.date, state: r.state, user: r.user, record: r, leave: null }))} onOpen={setOpen} />
        <Pager page={d.page} pageSize={d.pageSize} total={d.total} onPage={(p) => f.set({ page: String(p) }, true)} />
        {open && <RecordDialog r={open} onClose={() => setOpen(null)} />}
      </>
    )}</Load>
  );
}

function MyLeave() {
  const f = useFilters();
  const page = Number(f.get('page')) || 1;
  const q = useGet<Page<LeaveRequest>>(withQuery('/leave/me', { page }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const [asking, setAsking] = useState(false);
  const [editing, setEditing] = useState<LeaveRequest | null>(null);
  const confirm = useConfirm();
  const withdraw = useAction((id: string) => api.post(`/leave/${id}/withdraw`).catch(reloadOnConflict), { done: 'Leave request withdrawn' });
  const askWithdraw = async (r: LeaveRequest) => {
    const body = <>{LEAVE_TYPE_LABEL[r.type]}, {daySpan(r.startDate, r.endDate)}. Admin will no longer be asked to decide it. It stays in your list as Withdrawn and cannot be reopened; you can send a new request.</>;
    if (await confirm({ title: 'Withdraw this leave request?', body, confirm: 'Withdraw request', danger: true })) withdraw.mutate(r.id);
  };
  return (
    <>
      <div className="flex justify-end pt-4"><Button icon={CalendarPlus} onClick={() => setAsking(true)}>Request leave</Button></div>
      <Load q={q}>{(d) => !d.items.length ? <Empty icon={CalendarPlus} title="No leave requests yet" /> : (
        <><LeaveList items={d.items} edit={setEditing} withdraw={withdraw.isPending ? undefined : (r) => void askWithdraw(r)} /><Pager page={d.page} pageSize={d.pageSize} total={d.total} onPage={(p) => f.set({ page: String(p) }, true)} /></>
      )}</Load>
      {asking && <LeaveForm onClose={() => setAsking(false)} />}
      {editing && <LeaveForm r={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

// ---------- Shared views ----------
const Verification = ({ r }: { r: AttendanceRecord }) => (
  <span className={cx('inline-flex items-center gap-1.5 text-sm whitespace-nowrap', r.verification === 'verified' ? 'text-good' : 'text-wait')}>
    {r.verification === 'verified' ? <MapPin size={14} aria-hidden /> : <MapPinOff size={14} aria-hidden />}{r.verification === 'verified' ? 'Photo and location' : 'Photo, no location'}
  </span>
);

function RecordTable({ rows, onOpen, people }: { rows: AttendanceRow[]; onOpen: (r: AttendanceRecord) => void; people?: boolean }) {
  return (
    <div className="scroll-x"><table className="w-full">
      <thead><tr>
        {people && <th className="th">Employee</th>}<th className="th">Date</th><th className="th">Punch in</th><th className="th">Punch out</th>
        <th className="th">Worked</th><th className="th">Status</th><th className="th hidden md:table-cell">Verification</th>
      </tr></thead>
      <tbody>{rows.map((x) => {
        const r = x.record;
        return (
          <tr key={x.key} className={cx(r && 'row-link')} onClick={() => r && onOpen(r)}>
            {people && <td className="td"><span className="block font-medium whitespace-nowrap">{x.user.name}</span><span className="text-sm whitespace-nowrap text-muted">{x.user.role.name}{!x.user.isActive && ' · Inactive'}</span></td>}
            <td className="td whitespace-nowrap">{r ? <button type="button" className="link !font-normal" onClick={(e) => { e.stopPropagation(); onOpen(r); }}>{fmtDay(x.date)}</button> : fmtDay(x.date)}</td>
            <td className="td num whitespace-nowrap">{r ? clock(r.punchInAt, r.timeZone) : '–'}</td>
            <td className="td num whitespace-nowrap">{r ? clock(r.punchOutAt, r.timeZone) : '–'}</td>
            <td className="td num whitespace-nowrap">{worked(r?.workedMinutes ?? null)}</td>
            <td className="td"><AttendanceBadge s={x.state} />{r?.timing && <span className="block"><TimingBadge t={r.timing} /></span>}{r?.earlyCheckout && <span className="block text-sm whitespace-nowrap"><span className="text-muted">Early checkout:</span> <EarlyBadge r={r} /></span>}{x.leave && <span className="block text-sm text-muted">{LEAVE_TYPE_LABEL[x.leave.type]}{x.leave.half && ` · ${LEAVE_HALF_LABEL[x.leave.half]} off`}</span>}</td>
            <td className="td hidden md:table-cell">{r ? <Verification r={r} /> : <span className="text-faint">–</span>}</td>
          </tr>
        );
      })}</tbody>
    </table></div>
  );
}

function PunchDetail({ p, tz }: { p: Punch | undefined; tz: string }) {
  const [broken, setBroken] = useState(false);
  const mapConfig = useMapConfig();
  if (!p) return <div className="min-w-0"><h3 className="mb-2 font-medium">Punch out</h3><p className="text-muted">Not punched out.</p></div>;
  const located = p.latitude !== null && p.longitude !== null;
  const map = located ? mapLink(mapConfig, p.latitude!, p.longitude!) : null;
  return (
    <div className="min-w-0 space-y-2">
      <h3 className="font-medium">{p.kind === 'IN' ? 'Punch in' : 'Punch out'} · {clock(p.createdAt, tz)}</h3>
      <div className="aspect-[4/3] w-full overflow-hidden rounded-lg bg-sunken">
        {broken ? <p className="grid size-full place-items-center text-sm text-muted"><span><ImageOff size={16} className="mr-1.5 inline align-[-3px]" />Photo not available</span></p>
          : <img src={p.photoUrl} alt={`Photo taken at ${p.kind === 'IN' ? 'punch in' : 'punch out'}`} loading="lazy" onError={() => setBroken(true)} className="size-full object-cover" />}
      </div>
      {located ? (
        <p className="text-sm">
          <span className="num block">{p.latitude!.toFixed(5)}, {p.longitude!.toFixed(5)}{p.accuracy !== null && <span className="text-muted"> · within {Math.round(p.accuracy).toLocaleString()} m</span>}</span>
          {p.locatedAt && <span className="block text-muted">Read at {fmtTime(p.locatedAt, tz)}</span>}
          {map && <a className="link inline-flex items-center gap-1" href={map} target="_blank" rel="noopener">Open in map<ExternalLink size={13} aria-hidden /></a>}
        </p>
      ) : <p className="text-sm text-wait"><MapPinOff size={14} className="mr-1 inline align-[-2px]" />{p.locationError ? LOCATION_ERROR_LABEL[p.locationError] : 'No location'}</p>}
    </div>
  );
}

function RecordDialog({ r, onClose }: { r: AttendanceRecord; onClose: () => void }) {
  const me = useMe();
  return (
    <Dialog title={me.isAdmin ? `${r.user.name} · ${fmtDay(r.date)}` : fmtDay(r.date)} onClose={onClose} wide>
      <div className="space-y-6 p-6">
        <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
          <div><dt className="text-muted">Status</dt><dd><AttendanceBadge s={r.state} /></dd></div>
          {r.timing && <div className="order-last col-span-2 sm:col-span-4"><dt className="text-muted">Punch-in</dt><dd className="flex flex-wrap items-center gap-x-3"><TimingBadge t={r.timing} />{r.onTimeUntil && r.lateUntil && <span className="text-muted">On time until {timeLabel(r.onTimeUntil)}, late until {timeLabel(r.lateUntil)} that day</span>}</dd></div>}
          <div><dt className="text-muted">Worked</dt><dd className="num">{worked(r.workedMinutes)}</dd></div>
          <div><dt className="text-muted">Verification</dt><dd><Verification r={r} /></dd></div>
          <div><dt className="text-muted">Time zone</dt><dd>{r.timeZone}</dd></div>
        </dl>
        <div className="grid gap-6 sm:grid-cols-2">
          <PunchDetail p={r.punches.find((p) => p.kind === 'IN')} tz={r.timeZone} />
          <PunchDetail p={r.punches.find((p) => p.kind === 'OUT')} tz={r.timeZone} />
        </div>
        {r.earlyCheckout && <EarlyDetail r={r} x={r.earlyCheckout} />}
        {r.state === 'incomplete' && <p className="text-sm text-muted">This day was never punched out, so no working time is counted for it.</p>}
      </div>
    </Dialog>
  );
}

function LeaveList({ items, decide, cancel, edit, withdraw }: { items: LeaveRequest[]; decide?: (r: LeaveRequest, d: 'APPROVED' | 'REJECTED') => void; cancel?: (r: LeaveRequest) => void; edit?: (r: LeaveRequest) => void; withdraw?: (r: LeaveRequest) => void }) {
  return (
    <ul className="ledger">{items.map((r) => (
      <li key={r.id} className="grid gap-x-6 gap-y-2 border-b border-line py-4 sm:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {decide && <><span className="font-medium">{r.user.name}</span><span className="text-sm text-muted">{r.user.role.name}</span></>}
            <span className={cx(!decide && 'font-medium')}>{daySpan(r.startDate, r.endDate)}</span>
            <span className="text-sm text-muted">{LEAVE_TYPE_LABEL[r.type]} · {leaveLength(r)}</span>
            <LeaveBadge s={r.status} />
          </p>
          <p className="break-words whitespace-pre-line">{r.reason}</p>
          <p className="text-sm text-muted">Asked {fmtTime(r.createdAt)}{r.status === 'PENDING' && Date.parse(r.updatedAt) - Date.parse(r.createdAt) > 1000 && <> · Edited {fmtTime(r.updatedAt)}</>}{r.status === 'WITHDRAWN' && <> · Withdrawn {fmtTime(r.updatedAt)}</>}{r.decidedAt && <> · {r.status === 'REJECTED' ? 'Rejected' : 'Approved'} by {r.decidedBy?.name ?? 'a removed user'} {fmtTime(r.decidedAt)}</>}{r.cancelledAt && <> · Cancelled by {r.cancelledBy?.name ?? 'a removed user'} {fmtTime(r.cancelledAt)}</>}</p>
          {r.decisionComment && <p className="text-sm break-words"><span className="text-muted">Comment: </span>{r.decisionComment}</p>}
          {r.cancelReason && <p className="text-sm break-words"><span className="text-muted">Reason for cancelling: </span>{r.cancelReason}</p>}
        </div>
        {decide && r.status === 'PENDING' && <div className="flex gap-2 sm:justify-end"><Button sm kind="primary" onClick={() => decide(r, 'APPROVED')}>Approve</Button><Button sm onClick={() => decide(r, 'REJECTED')}>Reject</Button></div>}
        {cancel && r.status === 'APPROVED' && <div className="flex gap-2 sm:justify-end"><Button sm icon={Undo2} onClick={() => cancel(r)}>Cancel leave</Button></div>}
        {edit && r.status === 'PENDING' && <div className="flex gap-2 sm:justify-end"><Button sm icon={Pencil} onClick={() => edit(r)}>Edit</Button><Button sm icon={Undo2} disabled={!withdraw} onClick={() => withdraw?.(r)}>Withdraw</Button></div>}
      </li>
    ))}</ul>
  );
}

// ---------- Admin ----------
function AdminAttendance() {
  const f = useFilters();
  const tab = f.get('tab') === 'leave' ? 'leave' : f.get('tab') === 'office' ? 'office' : f.get('tab') === 'rules' ? 'rules' : 'records';
  const s = useGet<Summary>('/attendance/summary', { poll: 60_000 }).data;
  return (
    <div>
      <PageHeader title="Attendance" sub="Working days, punch photos and locations, and leave of Sales Executives and Developers" />
      <Views label="Attendance" value={tab} onChange={(t) => f.set({ tab: t === 'records' ? '' : t, status: '', timing: '', page: '' })}
        items={[{ key: 'records', label: 'Attendance records' }, { key: 'leave', label: 'Leave requests', count: s?.pendingLeave, alert: true }, { key: 'office', label: 'Office location' }, { key: 'rules', label: 'Attendance settings', count: s?.pendingCheckouts || undefined, alert: true }]} />
      <section className="min-w-0">{tab === 'records' ? <AdminRecords /> : tab === 'leave' ? <AdminLeave /> : tab === 'office' ? <OfficeLocation /> : <AttendanceSettings />}</section>
    </div>
  );
}

/** Which people: a role, one person, or everyone. Choosing a role narrows the names to it. */
function WhoFilter() {
  const f = useFilters();
  const role = f.get('role');
  const people = useGet<Employee[]>('/attendance/people').data ?? [];
  return (
    <>
      <select aria-label="Role" className="input sm:!w-44" value={role} onChange={(e) => { const r = e.target.value; f.set({ role: r, user: !r || people.find((p) => p.id === f.get('user'))?.role.type === r ? f.get('user') : '' }); }}>
        <option value="">Every role</option>{ATTENDANCE_ROLE_TYPES.map((x) => <option key={x} value={x}>{ATTENDANCE_ROLE_LABEL[x]}</option>)}
      </select>
      <select aria-label="Employee" className="input sm:!w-52" value={f.get('user')} onChange={(e) => f.set({ user: e.target.value })}>
        <option value="">Every employee</option>{people.filter((p) => !role || p.role.type === role).map((p) => <option key={p.id} value={p.id}>{p.name}{!p.isActive ? ' (inactive)' : ''}</option>)}
      </select>
    </>
  );
}

function AdminRecords() {
  const f = useFilters();
  // Today as the company counts it; the page has already loaded it.
  const company = useGet<Summary>('/attendance/summary').data, today = company?.date ?? isoDay(new Date());
  const from = validDay(f.get('from')) || today, to = validDay(f.get('to')) || from;
  const status = f.get('status') as AttendanceState | '', timing = f.get('timing') as AttendanceTiming | '';
  // Reloaded when someone punches in or out (live.ts); polled only while live updates are not arriving.
  const q = useGet<Page<AttendanceRow> & { from: string; to: string; counts: Record<AttendanceState, number>; timings: Record<AttendanceTiming, number> }>(
    withQuery('/attendance', { from, to, userId: f.get('user'), role: f.get('role'), status, timing, page: f.get('page') }), { keep: true, poll: useLive() ? undefined : 20_000 });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const [open, setOpen] = useState<AttendanceRecord | null>(null);
  const latest = open && (q.data?.items.find((x) => x.record?.id === open.id)?.record ?? open);
  return (
    <>
      <div className="filters flex flex-wrap items-center gap-2">
        <WhoFilter />
        <DateFilter aria-label="From" className="input sm:!w-40" value={from} max={today} onChange={(d) => f.set({ from: d, to: d > to ? d : f.get('to') })} />
        <DateFilter aria-label="To" className="input sm:!w-40" value={to} min={from} onChange={(d) => f.set({ to: d })} />
        <select aria-label="Status" className="input sm:!w-44" value={status} onChange={(e) => f.set({ status: e.target.value })}>
          <option value="">Any status</option>{ATTENDANCE_STATES.map((x) => <option key={x} value={x}>{ATTENDANCE_STATE_LABEL[x]}{q.data ? ` (${q.data.counts[x]})` : ''}</option>)}
        </select>
        <select aria-label="Punch-in" className="input sm:!w-48" value={timing} onChange={(e) => f.set({ timing: e.target.value })}>
          <option value="">Any punch-in time</option>{ATTENDANCE_TIMINGS.map((x) => <option key={x} value={x}>{ATTENDANCE_TIMING_LABEL[x]}{q.data ? ` (${q.data.timings[x]})` : ''}</option>)}
        </select>
        {(from !== today || to !== today) && <Button kind="ghost" onClick={() => f.set({ from: '', to: '' })}>Today</Button>}
      </div>
      <Load q={q}>{(d) => (
        <>
          <p className="mb-2 text-sm text-muted">{from === to ? fmtDay(from) : daySpan(from, to)}{company && otherClock(company.timeZone)} · {ATTENDANCE_STATES.filter((x) => d.counts[x]).map((x) => `${ATTENDANCE_STATE_LABEL[x]} ${d.counts[x]}`).join(' · ') || (status || timing || f.get('role') || f.get('user') ? 'None' : 'No Sales Executives or Developers yet')}{ATTENDANCE_TIMINGS.some((x) => d.timings[x]) && <span className="block">{ATTENDANCE_TIMINGS.filter((x) => d.timings[x]).map((x) => `${ATTENDANCE_TIMING_LABEL[x]} ${d.timings[x]}`).join(' · ')}</span>}</p>
          {!d.items.length ? <Empty icon={UserX} title="Nothing matches these filters" />
            : <><RecordTable people rows={d.items} onOpen={setOpen} /><Pager page={d.page} pageSize={d.pageSize} total={d.total} onPage={(p) => f.set({ page: String(p) }, true)} /></>}
        </>
      )}</Load>
      {latest && <RecordDialog r={latest} onClose={() => setOpen(null)} />}
    </>
  );
}

function AdminLeave() {
  const f = useFilters();
  const status = f.get('status') === 'all' ? '' : (f.get('status') || 'PENDING');
  const q = useGet<Page<LeaveRequest>>(withQuery('/leave', { status, userId: f.get('user'), role: f.get('role'), page: f.get('page') }), { keep: true });
  useLastPage(q.data, (p) => f.set({ page: String(p) }, true));
  const [deciding, setDeciding] = useState<{ r: LeaveRequest; d: 'APPROVED' | 'REJECTED' } | null>(null);
  const [cancelling, setCancelling] = useState<LeaveRequest | null>(null);
  return (
    <>
      <div className="filters flex flex-wrap gap-2">
        <select aria-label="Leave status" className="input sm:!w-44" value={f.get('status') || 'PENDING'} onChange={(e) => f.set({ status: e.target.value === 'PENDING' ? '' : e.target.value })}>
          {LEAVE_STATUSES.map((x) => <option key={x} value={x}>{LEAVE_STATUS_LABEL[x]}</option>)}<option value="all">Any status</option>
        </select>
        <WhoFilter />
      </div>
      <Load q={q}>{(d) => !d.items.length ? <Empty icon={status === 'PENDING' ? CircleCheckBig : CalendarPlus} title={status === 'PENDING' ? 'No leave requests waiting' : 'No leave requests'} /> : (
        <><LeaveList items={d.items} decide={(r, x) => setDeciding({ r, d: x })} cancel={setCancelling} /><Pager page={d.page} pageSize={d.pageSize} total={d.total} onPage={(p) => f.set({ page: String(p) }, true)} /></>
      )}</Load>
      {deciding && <Decision {...deciding} onClose={() => setDeciding(null)} />}
      {cancelling && <CancelLeave r={cancelling} onClose={() => setCancelling(null)} />}
    </>
  );
}

function CancelLeave({ r, onClose }: { r: LeaveRequest; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const save = useAction(() => api.post(`/leave/${r.id}/cancel`, { reason }).catch(reloadOnConflict), { done: 'Leave cancelled', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={`Cancel approved leave for ${r.user.name}?`} onClose={onClose} onSubmit={() => save.mutate()} submit="Cancel leave" dismiss="Keep leave" busy={save.isPending}>
      <p>{LEAVE_TYPE_LABEL[r.type]} · {daySpan(r.startDate, r.endDate)} ({leaveLength(r)})</p>
      <p className="text-muted">{r.half ? 'The normal working hours and punch-in times apply to this day again.' : r.startDate === r.endDate ? 'This becomes a working day again. Without a punch-in it shows as Not started, even if it has already passed.' : 'These become working days again. Any of them without a punch-in shows as Not started, including days already past.'} The request stays in the list as Cancelled. This cannot be undone.</p>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Reason (optional)" hint={`${r.user.name} is notified and will see it.`} error={e.reason}>{(p) => <textarea {...p} className="input" rows={3} maxLength={ATTENDANCE_LIMITS.commentMax} value={reason} onChange={(x) => setReason(x.target.value)} />}</Field>
    </FormDialog>
  );
}

function Decision({ r, d, onClose }: { r: LeaveRequest; d: 'APPROVED' | 'REJECTED'; onClose: () => void }) {
  const [comment, setComment] = useState('');
  const save = useAction(() => api.post(`/leave/${r.id}/decision`, { decision: d, comment, seen: r.updatedAt }).catch(reloadOnConflict), { done: d === 'APPROVED' ? 'Leave approved' : 'Leave rejected', quiet: true, onDone: onClose });
  const e = save.error?.fields ?? {};
  return (
    <FormDialog title={`${d === 'APPROVED' ? 'Approve' : 'Reject'} leave for ${r.user.name}?`} onClose={onClose} onSubmit={() => save.mutate()} submit={d === 'APPROVED' ? 'Approve leave' : 'Reject leave'} busy={save.isPending}>
      <p>{LEAVE_TYPE_LABEL[r.type]} · {daySpan(r.startDate, r.endDate)} ({leaveLength(r)})</p>
      <p className="text-muted break-words whitespace-pre-line">{r.reason}</p>
      {save.error && !Object.keys(e).length && <p role="alert" className="font-medium text-urgent-text">{save.error.message}</p>}
      <Field label="Comment" required={d === 'REJECTED'} hint={`${r.user.name} will see it.`} error={e.comment}>{(p) => <textarea {...p} className="input" rows={3} maxLength={ATTENDANCE_LIMITS.commentMax} value={comment} onChange={(x) => setComment(x.target.value)} />}</Field>
    </FormDialog>
  );
}

/** Today's attendance on the Admin dashboard; hidden while there is nobody to keep it for and no requests. */
export function AttendanceSummary() {
  const s = useGet<Summary>('/attendance/summary', { poll: 60_000 }).data;
  if (!s || (!s.people && !s.pendingLeave)) return null;
  const card = (label: string, value: number, hint: string, to: string, icon: LucideIcon, tone?: string) => ({ label, value, hint, to, icon, tone });
  return (
    <section aria-label="Attendance today">
      <Heading to="/attendance" more="Attendance">Attendance today</Heading>
      <Cards cols="lg:grid-cols-5" cards={[
        card('Working', s.working, `Punched in, of ${plural(s.people, 'employee')}`, '/attendance?status=working', Clock, 'text-accent'),
        card('Completed', s.completed, 'Punched in and out today', '/attendance?status=completed', CircleCheckBig, 'text-good'),
        card('Not started', s.not_started, s.weekly_holiday ? 'Weekly holiday today' : 'No punch-in yet, no full-day leave', '/attendance?status=not_started', TimerOff),
        card('On leave', s.on_leave, 'Approved leave today', '/attendance?status=on_leave', CalendarCheck),
        card('Leave requests', s.pendingLeave, 'Waiting for your approval', '/attendance?tab=leave', Hourglass, s.pendingLeave ? 'text-wait' : undefined),
      ]} />
    </section>
  );
}
