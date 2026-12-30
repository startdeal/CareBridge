// Attendance (punch in and out with a live camera photo and, when the device allows it, the location) and leave
// requests for Sales Executives and Developers. Kept apart from tickets and leads. Times are always the server's clock.
import { createHmac, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ADMIN_ROLE_KEY, ATTENDANCE_LIMITS as L, ATTENDANCE_ROLE_TYPES, clockIn, dayIn, instantAt, isAttendanceRole, isSunday, LEAVE_HALF_LABEL, LEAVE_TYPE_LABEL, leaveDays, leaveLength, PAST_LEAVE, pastLeave, LOCATION_ERROR_LABEL, SUNDAY_HOLIDAY, STANDARD_PUNCH_TIMES, STANDARD_WORKING_HOURS, type AttendanceRoleType, type AttendanceState, type AttendanceTiming, type LeaveHalf, type LeaveStatus, type LeaveType, type LocationError, type RoleType } from '@sscc/shared';
import { config } from '../config.ts';
import { decryptBytes, encryptBytes, safeEqual, sha256 } from '../lib/crypto.ts';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { isUniqueViolation, prisma, transaction, type Tx } from '../lib/prisma.ts';
import { actorOf, type Auth } from './context.ts';
import { signalAttendance } from './live.ts';
import { audit, notify } from './records.ts';

const DAY = 86_400_000, SHIFT = L.maxShiftHours * 3_600_000;

/** Only a Sales or Developer role (never Admin) punches and asks for leave; only Admin manages everyone's. Checked on every route. */
export const keepsAttendance = (a: Auth) => a.roleKey !== ADMIN_ROLE_KEY && isAttendanceRole(a.roleType);
/** The same people, in the database. */
export const attendancePeople = { role: { type: { in: [...ATTENDANCE_ROLE_TYPES] }, key: null } };
const personSelect = { id: true, name: true, email: true, isActive: true, role: { select: { name: true, type: true } } } as const;
interface EmployeeView { id: string; name: string; email: string; isActive: boolean; role: { name: string; type: RoleType } }

// ---------- Days ----------
export { dayIn };
export const asDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (day: string, n: number) => dayOf(new Date(asDate(day).getTime() + n * DAY));
const daysBetween = (from: string, to: string) => Math.round((asDate(to).getTime() - asDate(from).getTime()) / DAY);
const fmtDay = (day: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(asDate(day));
const dateSpan = (from: string, to: string) => (from === to ? fmtDay(from) : `${fmtDay(from)} to ${fmtDay(to)}`);

// ---------- Capture tokens ----------
// Issued when the camera opens and required with the punch, so a punch is made from a photo taken in the last few
// minutes in the app, not prepared earlier and replayed. Signed with a key derived from ENCRYPTION_KEY.
const tokenKey = createHmac('sha256', config.encryptionKey).update('attendance-capture-token').digest();
const signToken = (body: string) => createHmac('sha256', tokenKey).update(body).digest('base64url');
export function captureToken(userId: string, kind: 'IN' | 'OUT', now = new Date()) {
  const body = Buffer.from(JSON.stringify({ u: userId, k: kind, t: now.getTime(), n: randomUUID() })).toString('base64url');
  return { token: `${body}.${signToken(body)}`, expiresAt: new Date(now.getTime() + L.captureSeconds * 1000).toISOString() };
}
function checkToken(token: string, userId: string, kind: 'IN' | 'OUT', now: Date) {
  const [body, sig] = token.split('.');
  let v: { u?: unknown; k?: unknown; t?: unknown } = {};
  try { if (body && sig && safeEqual(sig, signToken(body))) v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { /* invalid below */ }
  if (v.u !== userId || v.k !== kind || typeof v.t !== 'number') throw new AppError(422, 'CAPTURE_INVALID', 'The photo was not taken in this app. Open the camera and take it again.');
  const age = now.getTime() - v.t;
  if (age < -5_000 || age > L.captureSeconds * 1000) throw new AppError(422, 'CAPTURE_EXPIRED', 'The camera was opened too long ago. Take the photo again.');
}

// ---------- Photos ----------
/** How a camera says its picture must be turned (1 to 8) to look right, from a JPEG's Exif block. 1, upright, if it does not say. */
function orientationOf(tiff: Buffer) {
  try {
    const le = tiff.toString('latin1', 0, 2) === 'II';
    const u16 = (at: number) => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at)), first = le ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
    for (let k = 0, n = u16(first); k < n; k++) {
      const at = first + 2 + k * 12;
      if (u16(at) === 0x0112) { const v = u16(at + 8); return v >= 1 && v <= 8 ? v : 1; }
    }
  } catch { /* damaged: ignored, as browsers do */ }
  return 1;
}
/** An Exif block that says only how to turn the picture. */
const orientationBlock = (o: number) => Buffer.from(`ffe10022457869660000${'4d4d002a00000008'}${'0001'}${'0112000300000001000'}${o}0000${'00000000'}`, 'hex');

/**
 * Checks that the photo is a whole JPEG of a sensible size and returns what is stored: the same picture without its
 * metadata. iPhones put an Exif block in every JPEG, even one taken in the page, and it can hold the place, the device
 * and a small copy of the picture. Of all that only the orientation is kept, so a photo that needs turning still shows
 * upright and unmirrored; the picture itself is not compressed again. Also kept: the colour profile, which holds
 * nothing personal. Anything after the end of the picture (iPhones can add more pictures there) is dropped.
 * That the photo is a live one rests on the app offering only the camera, the capture token and Admin's review.
 */
export function cleanPhoto(buf: Buffer): Buffer {
  const fail = (m: string) => new AppError(422, 'PHOTO_INVALID', m), unreadable = 'The photo could not be read. Take it again.';
  if (buf.length < 2048) throw fail('The photo is empty. Take it again.');
  if (buf.length > L.photoMaxBytes) throw fail('The photo is too large. Take it again.');
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw fail('The photo must be taken with the camera.');
  const kept: Buffer[] = [];
  let i = 2, w = 0, h = 0, orientation = 0, picture = false, ended = false;
  while (i + 2 <= buf.length) {
    if (buf[i] !== 0xff) throw fail(unreadable);
    const m = buf[i + 1]!;
    if (m === 0xff) { i += 1; continue; }
    if (m === 0xd9) { ended = true; break; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; }
    const len = i + 4 <= buf.length ? buf.readUInt16BE(i + 2) : 0;
    if (len < 2 || i + 2 + len > buf.length) throw fail(unreadable);
    const segment = buf.subarray(i, i + 2 + len), is = (name: string) => segment.toString('latin1', 4, 4 + name.length) === name;
    if (m === 0xe1 && !orientation && is('Exif\0\0')) orientation = orientationOf(segment.subarray(10));
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc && len >= 7) { h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); }
    // Application blocks and comments go, except the three that say how to read the picture's colours.
    const extra = (m >= 0xe0 && m <= 0xef) || m === 0xfe;
    if (!extra || (m === 0xe0 && is('JFIF\0')) || (m === 0xe2 && is('ICC_PROFILE\0')) || (m === 0xee && is('Adobe'))) kept.push(segment);
    i += segment.length;
    if (m === 0xda) {
      // The compressed picture runs until the next real marker (not a stuffed zero, a restart or a fill byte).
      const from = i;
      while (i + 1 < buf.length && (buf[i] !== 0xff || buf[i + 1] === 0 || buf[i + 1] === 0xff || (buf[i + 1]! >= 0xd0 && buf[i + 1]! <= 0xd7))) i += 1;
      kept.push(buf.subarray(from, i));
      picture = true;
    }
  }
  if (!picture || !ended) throw fail(unreadable);
  if (w < 160 || h < 120 || w > 4096 || h > 4096) throw fail('The photo could not be used. Take it again.');
  return Buffer.concat([buf.subarray(0, 2), ...(orientation > 1 ? [orientationBlock(orientation)] : []), ...kept, Buffer.from([0xff, 0xd9])]);
}
const photoPath = (key: string) => path.join(config.uploadDir, path.basename(key));
async function storePhoto(buf: Buffer) {
  const key = randomUUID();
  await writeFile(photoPath(key), encryptBytes(buf), { flag: 'wx' });
  return { photoKey: key, photoSize: buf.length, photoSha256: sha256(buf) };
}
export const readPhoto = async (key: string) => decryptBytes(await readFile(photoPath(key)));

// ---------- Records ----------
const punchSelect = { id: true, kind: true, latitude: true, longitude: true, accuracy: true, locatedAt: true, locationError: true, createdAt: true } as const;
const earlySelect = { id: true, leaveAt: true, reason: true, status: true, decidedAt: true, decisionComment: true, createdAt: true, decidedBy: { select: { id: true, name: true } } } as const;
interface Early { id: string; leaveAt: Date; reason: string; status: LeaveStatus; decidedAt: Date | null; decisionComment: string; createdAt: Date; decidedBy: { id: string; name: string } | null }
const recordSelect = {
  id: true, date: true, timeZone: true, punchInAt: true, punchOutAt: true, timing: true, onTimeUntil: true, lateUntil: true,
  user: { select: personSelect },
  punches: { select: punchSelect, orderBy: { kind: 'asc' } },
  earlyCheckout: { select: earlySelect },
} as const;
type Rec = { id: string; date: Date; timeZone: string; punchInAt: Date; punchOutAt: Date | null; timing: AttendanceTiming | null; onTimeUntil: string | null; lateUntil: string | null; user: EmployeeView; punches: { id: string; kind: 'IN' | 'OUT'; latitude: number | null; longitude: number | null; accuracy: number | null; locatedAt: Date | null; locationError: string | null; createdAt: Date }[]; earlyCheckout: Early | null };

/**
 * Until when a day can still be punched out: three hours before the next day's working hours start, and at most
 * `maxShiftHours` after the punch-in. A forgotten punch-out so never stops the next morning's punch-in, or counts the
 * night as work. Someone who starts late in the evening (a night shift) always gets the full `maxShiftHours`.
 */
const BEFORE_NEXT_DAY = 3 * 3_600_000, SHORTEST_OPEN = 8 * 3_600_000;
function closesAt(r: { punchInAt: Date }, h: Hours) {
  const start = r.punchInAt.getTime();
  const next = instantAt(addDays(dayIn(r.punchInAt, h.timeZone), 1), h.start, h.timeZone).getTime() - BEFORE_NEXT_DAY;
  return next - start < SHORTEST_OPEN ? start + SHIFT : Math.min(next, start + SHIFT);
}
interface Times { punchInAt: Date; punchOutAt: Date | null }
const stateOf = (r: Times, now: Date, h: Hours): AttendanceState =>
  r.punchOutAt ? 'completed' : now.getTime() <= closesAt(r, h) ? 'working' : 'incomplete';

/** A record as the API shows it. The photo is only reachable through its own access-checked endpoint. */
export function view(r: Rec, now: Date, h: Hours) {
  const state = stateOf(r, now, h);
  const end = r.punchOutAt ?? (state === 'working' ? now : null);
  const located = r.punches.every((p) => p.latitude !== null);
  return {
    id: r.id, date: dayOf(r.date), timeZone: r.timeZone, punchInAt: r.punchInAt, punchOutAt: r.punchOutAt, state,
    /** On time, late or half day, and the times it was judged by. Null for days recorded before time rules existed. */
    timing: r.timing, onTimeUntil: r.onTimeUntil, lateUntil: r.lateUntil,
    workedMinutes: end ? Math.max(0, Math.floor((end.getTime() - r.punchInAt.getTime()) / 60_000)) : null,
    /** Every punch has its photo (always required); verified when every punch also has its location. */
    verification: located ? 'verified' as const : 'location_missing' as const,
    user: r.user,
    /** The request to leave early that day, if there was one, with who decided it. */
    earlyCheckout: r.earlyCheckout,
    punches: r.punches.map((p) => ({ ...p, photoUrl: `/api/attendance/punches/${p.id}/photo` })),
  };
}
export type RecordView = ReturnType<typeof view>;

// ---------- Punch-in time rules ----------
/**
 * Admin's rules each have a start date; the one in force on a day is the latest that has started by then, and with
 * none the standard times apply. The result is stored with the day at punch-in, together with the times used. When
 * the rules change, today's days (and any later) are worked out again; earlier days keep the result they had.
 */
interface PunchTimes { onTimeUntil: string; lateUntil: string; /** Whose clock the times are on. */ timeZone: string }
/** Whole minutes, as the clock shows them: 9:05:40 is still 9:05. "HH:MM" compares correctly as text. */
export function timingOf(punchInAt: Date, t: PunchTimes): AttendanceTiming {
  const at = clockIn(punchInAt, t.timeZone);
  return at <= t.onTimeUntil ? 'ON_TIME' : at <= t.lateUntil ? 'LATE' : 'HALF_DAY';
}
const ruleSelect = { id: true, startDate: true, onTimeUntil: true, lateUntil: true, timeZone: true } as const;
const ruleFor = (tx: Tx, day: Date) => tx.attendanceRule.findFirst({ where: { startDate: { lte: day } }, orderBy: { startDate: 'desc' }, select: ruleSelect });
/**
 * The times for a person's day, on the company's clock, so changing a phone's time zone gains nothing. With approved
 * leave for the first half, the day starts halfway through the working hours, so both times move by as much.
 */
async function timesFor(tx: Tx, day: Date, userId: string): Promise<PunchTimes> {
  const h = await getHours(tx), t = { ...(await ruleFor(tx, day) ?? STANDARD_PUNCH_TIMES), timeZone: h.timeZone };
  return await tx.leaveRequest.count({ where: { userId, status: 'APPROVED', half: 'FIRST', startDate: day } }) ? fromMiddle(t, h) : t;
}
const minutesOf = (c: string) => Number(c.slice(0, 2)) * 60 + Number(c.slice(3));
const clockOf = (min: number) => { const m = Math.min(Math.max(min, 0), 23 * 60 + 59); return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
/** The times moved to the middle of the working hours, or (`back`) from there to the start of the day again. */
function fromMiddle<T extends PunchTimes>(t: T, h: Hours, back = false): PunchTimes {
  const by = (minutesOf(middleOf(h)) - minutesOf(h.start)) * (back ? -1 : 1);
  return { onTimeUntil: clockOf(minutesOf(t.onTimeUntil) + by), lateUntil: clockOf(minutesOf(t.lateUntil) + by), timeZone: t.timeZone };
}
const timed = (punchInAt: Date, t: PunchTimes) => ({ timing: timingOf(punchInAt, t), onTimeUntil: t.onTimeUntil, lateUntil: t.lateUntil });

export async function listRules(now = new Date()) {
  const { timeZone } = await getHours(), today = dayIn(now, timeZone);
  const rules = await prisma.attendanceRule.findMany({ orderBy: { startDate: 'desc' }, select: ruleSelect });
  const current = rules.find((r) => dayOf(r.startDate) <= today)?.id;
  return {
    rules: rules.map((r) => ({ ...r, startDate: dayOf(r.startDate), state: r.id === current ? 'in_force' as const : dayOf(r.startDate) > today ? 'upcoming' as const : 'ended' as const })),
    standard: STANDARD_PUNCH_TIMES,
    /** The company's day and time zone, which the rules are read in. */
    today, timeZone,
  };
}

export interface RuleInput { startDate: string; onTimeUntil: string; lateUntil: string }
/** Works out the days from `today` on again, by the times and the company's clock as they are now. Earlier days keep their results. */
async function judgeAgain(tx: Tx, today: string, timeZone: string) {
  const days = await tx.attendance.findMany({ where: { date: { gte: asDate(today) } }, select: { id: true, userId: true, date: true, timeZone: true, punchInAt: true, timing: true, onTimeUntil: true, lateUntil: true } });
  for (const d of days) {
    const next = { timeZone, ...timed(d.punchInAt, await timesFor(tx, d.date, d.userId)) };
    if (next.timing !== d.timing || next.onTimeUntil !== d.onTimeUntil || next.lateUntil !== d.lateUntil || timeZone !== d.timeZone) await tx.attendance.update({ where: { id: d.id }, data: next });
  }
}
/** Changes the rules, then works out today's days again, all or nothing. Punch-ins wait, so none uses old times. */
async function changeRules(now: Date, change: (tx: Tx, today: string, timeZone: string) => Promise<void>) {
  try {
    await transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('attendance:rules'))`;
      const { timeZone } = await getHours(tx), today = dayIn(now, timeZone);
      await change(tx, today, timeZone);
      await judgeAgain(tx, today, timeZone);
      await tellEveryone(tx);
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new AppError(400, 'VALIDATION', 'Another rule already starts on that day. Edit that one instead.', { startDate: 'Another rule already starts on that day. Edit that one instead.' });
    throw e;
  }
  return listRules(now);
}
const notPast = (startDate: string, today: string) => {
  if (startDate < today) throw new AppError(400, 'VALIDATION', 'Choose today or a later day. Earlier days keep their results.', { startDate: 'Choose today or a later day. Earlier days keep their results.' });
};
const ruleName = (startDate: string) => `Punch-in times from ${fmtDay(startDate)}`;

export const createRule = (a: Auth, b: RuleInput, now = new Date()) => changeRules(now, async (tx, today, timeZone) => {
  notPast(b.startDate, today);
  const r = await tx.attendanceRule.create({ data: { startDate: asDate(b.startDate), onTimeUntil: b.onTimeUntil, lateUntil: b.lateUntil, timeZone } });
  await audit(tx, actorOf(a), 'attendance.rule_create', 'AttendanceRule', { id: r.id, name: ruleName(b.startDate) }, { 'On time until': b.onTimeUntil, 'Late until': b.lateUntil });
});
export const updateRule = (a: Auth, id: string, b: RuleInput, now = new Date()) => changeRules(now, async (tx, today, timeZone) => {
  const was = await tx.attendanceRule.findUnique({ where: { id }, select: ruleSelect });
  if (!was) throw notFound('Rule');
  const start = dayOf(was.startDate);
  if (start <= today) {
    if (b.startDate !== start) throw new AppError(400, 'VALIDATION', 'This rule has already started. Add a new rule for another day.', { startDate: 'This rule has already started. Add a new rule for another day.' });
    if (await tx.attendanceRule.count({ where: { startDate: { gt: was.startDate, lte: asDate(today) } } })) throw conflict('This rule has ended: a newer one is in force. Edit the newer one instead.', 'RULE_ENDED');
  } else notPast(b.startDate, today);
  await tx.attendanceRule.update({ where: { id }, data: { startDate: asDate(b.startDate), onTimeUntil: b.onTimeUntil, lateUntil: b.lateUntil, timeZone } });
  const changed = ([['Starts on', start, b.startDate], ['On time until', was.onTimeUntil, b.onTimeUntil], ['Late until', was.lateUntil, b.lateUntil]] as const).filter(([, from, to]) => from !== to);
  await audit(tx, actorOf(a), 'attendance.rule_update', 'AttendanceRule', { id, name: ruleName(b.startDate) }, Object.fromEntries(changed.map(([k, from, to]) => [k, { from, to }])));
});
export const deleteRule = (a: Auth, id: string, now = new Date()) => changeRules(now, async (tx) => {
  const was = await tx.attendanceRule.findUnique({ where: { id }, select: ruleSelect });
  if (!was) throw notFound('Rule');
  await tx.attendanceRule.delete({ where: { id } });
  await audit(tx, actorOf(a), 'attendance.rule_delete', 'AttendanceRule', { id, name: ruleName(dayOf(was.startDate)) }, { 'On time until': was.onTimeUntil, 'Late until': was.lateUntil });
});

// ---------- Working hours and early checkout ----------
/**
 * Punching out is allowed from the end of the working hours, on the day of the punch-in. Earlier needs a request that
 * Admin has approved, and then from the time asked for. With approved leave for the second half of the day, the day
 * ends halfway through the working hours instead. None of this changes the punch-in result or the time worked.
 */
const HOURS_KEY = 'attendance.hours';
interface Hours { start: string; end: string; /** The company's time zone: the only one used for attendance and leave. */ timeZone: string }
const isClock = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
export async function getHours(db: Tx = prisma): Promise<Hours> {
  const v = (await db.setting.findUnique({ where: { key: HOURS_KEY } }))?.value as Partial<Hours> | undefined;
  return v && isClock(v.start) && isClock(v.end) && typeof v.timeZone === 'string' ? { start: v.start, end: v.end, timeZone: v.timeZone } : { ...STANDARD_WORKING_HOURS };
}
export const hoursView = async (db: Tx = prisma) => ({ hours: await getHours(db), standard: STANDARD_WORKING_HOURS });

/** `tz` is the company's time zone; left out, it stays as it is. With another one, today's punch-ins are judged again on the new clock. */
export async function setHours(a: Auth, b: { start: string; end: string; tz?: string }, now = new Date()) {
  return transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${HOURS_KEY}))`;
    const was = await getHours(tx), timeZone = b.tz ?? was.timeZone;
    const value = { start: b.start, end: b.end, timeZone, updatedAt: now.toISOString(), updatedById: a.userId };
    await tx.setting.upsert({ where: { key: HOURS_KEY }, create: { key: HOURS_KEY, value }, update: { value } });
    const changed = ([['Start', was.start, b.start], ['End', was.end, b.end], ['Time zone', was.timeZone, timeZone]] as const).filter(([, from, to]) => from !== to);
    if (timeZone !== was.timeZone) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('attendance:rules'))`;
      await judgeAgain(tx, dayIn(now, timeZone), timeZone);
    }
    if (changed.length) await audit(tx, actorOf(a), 'attendance.hours', 'Setting', { name: 'Working hours' }, Object.fromEntries(changed.map(([k, from, to]) => [k, { from, to }])));
    await tellEveryone(tx);
    return hoursView(tx);
  });
}

/** Halfway through the working hours: "13:30" for 09:00 to 18:00. */
const middleOf = (h: Hours) => clockOf(Math.floor((minutesOf(h.start) + minutesOf(h.end)) / 2));
/** When this person's working day ends, and why then. The day is read on the company's clock, not the device's. */
async function endOfDay(db: Tx, h: Hours, userId: string, r: { date: Date; punchInAt: Date }) {
  const tz = h.timeZone;
  const half = await db.leaveRequest.count({ where: { userId, status: 'APPROVED', half: 'SECOND', startDate: r.date } }) > 0;
  return { endsAt: instantAt(dayIn(r.punchInAt, tz), half ? middleOf(h) : h.end, tz), why: half ? 'your half-day leave starts' : 'the working hours end' };
}
/** From when this person may punch out. */
const punchOutFrom = (endsAt: Date, early: { status: LeaveStatus; leaveAt: Date } | null) => (early?.status === 'APPROVED' && early.leaveAt < endsAt ? early.leaveAt : endsAt);
const isOpen = (r: Times, now: Date, h: Hours) => stateOf(r, now, h) === 'working';

const lockPerson = (tx: Tx, userId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attendance:${userId}`}))`;
/** A time for messages that are read later, on the working hours' clock: "4:00 pm". */
const fmtClock = (d: Date, tz: string) => new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(d);

export async function requestEarlyCheckout(a: Auth, b: { leaveAt: Date; reason: string }, now = new Date()) {
  return transaction(async (tx) => {
    // The same lock as a punch, so a request cannot arrive in the middle of one, or twice.
    await lockPerson(tx, a.userId);
    const rec = await tx.attendance.findFirst({ where: { userId: a.userId, punchOutAt: null }, orderBy: { punchInAt: 'desc' }, select: recordSelect });
    const h = await getHours(tx);
    if (!rec || !isOpen(rec, now, h)) throw conflict('Punch in first. An early checkout is for the day you are working.', 'NOT_PUNCHED_IN');
    if (rec.earlyCheckout) {
      throw conflict({ PENDING: 'Your early checkout request is already waiting for Admin.', APPROVED: 'Your early checkout is already approved.', REJECTED: 'Your early checkout request for this day was rejected, so the normal working hours apply.' }[rec.earlyCheckout.status as 'PENDING' | 'APPROVED' | 'REJECTED'], 'EARLY_CHECKOUT_EXISTS');
    }
    const { endsAt, why } = await endOfDay(tx, h, a.userId, rec), tz = h.timeZone;
    if (now >= endsAt) throw conflict('Your working day has ended, so you can punch out now.', 'CHECKOUT_ALLOWED');
    const field = (m: string) => new AppError(400, 'VALIDATION', m, { leaveAt: m });
    if (b.leaveAt >= endsAt) throw field(`Choose a time before ${why}`);
    // A few minutes ago is fine: "now", chosen when the form was opened.
    if (b.leaveAt.getTime() < now.getTime() - 15 * 60_000) throw field('Choose the current time or later');
    const early = await tx.earlyCheckout.create({ data: { attendanceId: rec.id, leaveAt: b.leaveAt, reason: b.reason }, select: earlySelect });
    const at = fmtClock(b.leaveAt, tz);
    await audit(tx, actorOf(a), 'attendance.checkout_request', 'EarlyCheckout', { id: early.id, name: `${a.name} · ${fmtDay(dayOf(rec.date))}` }, { 'Checkout time': at });
    await notify(tx, actorOf(a), (await admins(tx)).map((x) => x.id), { type: 'CHECKOUT_REQUESTED', title: `Early checkout request from ${a.name}`, body: `${fmtDay(dayOf(rec.date))}, ${at} · ${b.reason}` });
    await tellAdmins(tx);
    return early;
  });
}

const pendingEarly = (now: Date) => ({ status: 'PENDING', attendance: { punchOutAt: null, punchInAt: { gte: new Date(now.getTime() - SHIFT) } } } as const);
/** Requests Admin can still decide: the person is at work. Decided and passed ones stay in the attendance history. */
export async function pendingEarlyCheckouts(now = new Date()) {
  const h = await getHours();
  const rows = await prisma.earlyCheckout.findMany({
    where: pendingEarly(now), orderBy: { leaveAt: 'asc' },
    select: { ...earlySelect, attendance: { select: { date: true, punchInAt: true, punchOutAt: true, timeZone: true, user: { select: { id: true, name: true, role: { select: { name: true, type: true } } } } } } },
  });
  return rows.filter((x) => isOpen(x.attendance, now, h)).map(({ attendance: r, ...x }) => ({ ...x, date: dayOf(r.date), timeZone: r.timeZone, punchInAt: r.punchInAt, user: r.user }));
}
export const countPendingEarly = async (now = new Date()) => (await pendingEarlyCheckouts(now)).length;

export async function decideEarlyCheckout(a: Auth, id: string, decision: 'APPROVED' | 'REJECTED', comment: string, now = new Date()) {
  return transaction(async (tx) => {
    const x = await tx.earlyCheckout.findUnique({ where: { id }, select: { leaveAt: true, attendance: { select: { userId: true } } } });
    if (!x) throw notFound('Request');
    await lockPerson(tx, x.attendance.userId);
    const rec = await tx.attendance.findFirstOrThrow({ where: { earlyCheckout: { id } }, select: recordSelect });
    if (rec.earlyCheckout!.status !== 'PENDING') throw conflict('This request has already been approved or rejected.', 'EARLY_CHECKOUT_DECIDED');
    const h = await getHours(tx);
    if (!isOpen(rec, now, h)) throw conflict(`${rec.user.name} is no longer at work, so there is nothing left to decide.`, 'EARLY_CHECKOUT_CLOSED');
    const done = await tx.earlyCheckout.update({ where: { id }, data: { status: decision, decidedById: a.userId, decidedAt: now, decisionComment: comment }, select: earlySelect });
    const tz = h.timeZone, at = fmtClock(x.leaveAt, tz), { endsAt, why } = await endOfDay(tx, h, x.attendance.userId, rec);
    await audit(tx, actorOf(a), decision === 'APPROVED' ? 'attendance.checkout_approve' : 'attendance.checkout_reject', 'EarlyCheckout', { id, name: `${rec.user.name} · ${fmtDay(dayOf(rec.date))}` }, { 'Checkout time': at });
    await notify(tx, actorOf(a), [x.attendance.userId], {
      type: 'CHECKOUT_DECIDED', title: `Your early checkout was ${decision === 'APPROVED' ? 'approved' : 'rejected'}`,
      body: `${decision === 'APPROVED' ? `You can punch out from ${at}` : `You can punch out from ${fmtClock(endsAt, tz)}, when ${why}`}${comment ? ` · ${a.name}: ${comment}` : ''}`,
    });
    await tellAdmins(tx);
    await signalAttendance(tx, [x.attendance.userId]); // their Punch Out button follows at once
    return done;
  });
}

// ---------- The office area ----------
/**
 * Where attendance may be marked: a point and a radius, set by Admin. Kept as one row in Setting (no table of its
 * own), and left out of the settings every signed-in person receives. Until it is set, punches are not limited to a
 * place (as before this setting existed); once set, every punch, in and out, must be within the radius.
 */
const OFFICE_KEY = 'attendance.office';
export interface Office { latitude: number; longitude: number; radius: number; /** The accuracy a reading must have, in metres. */ maxAccuracy: number; updatedAt: string; updatedById: string | null }
const finite = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
export async function getOffice(db: Tx = prisma): Promise<Office | null> {
  const v = (await db.setting.findUnique({ where: { key: OFFICE_KEY } }))?.value as Partial<Office> | undefined;
  if (!v || !finite(v.latitude, -90, 90) || !finite(v.longitude, -180, 180) || !finite(v.radius, L.officeRadiusMin, L.officeRadiusMax)) return null;
  // An office saved before this setting existed has the standard one.
  const maxAccuracy = finite(v.maxAccuracy, L.accuracyMin, L.accuracyMax) ? v.maxAccuracy! : L.locationMaxAccuracy;
  return { latitude: v.latitude!, longitude: v.longitude!, radius: v.radius!, maxAccuracy, updatedAt: String(v.updatedAt ?? ''), updatedById: typeof v.updatedById === 'string' ? v.updatedById : null };
}
export async function officeView(db: Tx = prisma) {
  const o = await getOffice(db);
  if (!o) return null;
  const by = o.updatedById ? await db.user.findUnique({ where: { id: o.updatedById }, select: { name: true } }) : null;
  return { latitude: o.latitude, longitude: o.longitude, radius: o.radius, maxAccuracy: o.maxAccuracy, updatedAt: o.updatedAt || null, updatedBy: by };
}
export async function setOffice(a: Auth, input: { latitude: number; longitude: number; radius: number; maxAccuracy?: number }, now = new Date()) {
  return transaction(async (tx) => {
    const was = await getOffice(tx);
    const maxAccuracy = input.maxAccuracy ?? was?.maxAccuracy ?? L.locationMaxAccuracy;
    const value = { latitude: input.latitude, longitude: input.longitude, radius: input.radius, maxAccuracy, updatedAt: now.toISOString(), updatedById: a.userId };
    await tx.setting.upsert({ where: { key: OFFICE_KEY }, create: { key: OFFICE_KEY, value }, update: { value } });
    const moved = !was || was.latitude !== input.latitude || was.longitude !== input.longitude;
    await audit(tx, actorOf(a), 'attendance.office', 'Setting', { name: 'Office location for attendance' }, {
      ...(moved ? { 'Office location': was ? 'Moved' : 'Set' } : {}),
      ...(was?.radius !== input.radius ? { 'Radius (m)': { from: was?.radius ?? null, to: input.radius } } : {}),
      ...(was?.maxAccuracy !== maxAccuracy ? { 'Required accuracy (m)': { from: was?.maxAccuracy ?? null, to: maxAccuracy } } : {}),
    });
    return officeView(tx);
  });
}

/** Metres between two points on the Earth's surface (haversine; plenty accurate over an office's distances). */
export function distanceMetres(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const rad = Math.PI / 180, dLat = (b.latitude - a.latitude) * rad, dLon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** "about 340 m", "about 1.2 km": a reading is never exact, so neither is the figure. */
export const aboutDistance = (m: number) => (m < 1000 ? `about ${m < 100 ? Math.round(m) : Math.round(m / 10) * 10} m` : `about ${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`);

/** `needed` is the accuracy this reading must have: Admin's setting, or less near the edge of the area. */
export type OfficeCheck = { inside: boolean; accurate: boolean; distance: number; radius: number; maxAccuracy: number; needed: number };
export const checkAgainst = (o: Office, loc: { latitude: number; longitude: number; accuracy: number | null }): OfficeCheck => {
  const distance = Math.round(distanceMetres(o, loc));
  const inside = distance <= o.radius;
  // Admin may allow less precise readings (a laptop finds itself by Wi-Fi). Beyond the standard accuracy, such a reading
  // must still put the person inside the area even if it is wrong by its whole accuracy.
  const needed = inside ? Math.min(o.maxAccuracy, Math.max(L.locationMaxAccuracy, o.radius - distance)) : o.maxAccuracy;
  // Some devices say 0 when they do not know.
  return { inside, accurate: loc.accuracy !== null && loc.accuracy > 0 && loc.accuracy <= needed, distance, radius: o.radius, maxAccuracy: o.maxAccuracy, needed };
};

/** "Windows Chrome/140": enough to see which devices have trouble, from what the browser says about itself. */
export function deviceName(userAgent: string | undefined) {
  const u = userAgent ?? '';
  const os = /iPhone|iPad|iPod/.test(u) ? 'iOS' : /Android/.test(u) ? 'Android' : /Windows/.test(u) ? 'Windows' : /Macintosh/.test(u) ? 'Mac' : /CrOS/.test(u) ? 'ChromeOS' : /Linux/.test(u) ? 'Linux' : 'unknown device';
  const browser = /(?:Edg|EdgA|EdgiOS|OPR|SamsungBrowser|Firefox|FxiOS|CriOS)\/\d{1,4}/.exec(u) ?? /Chrome\/\d{1,4}/.exec(u) ?? /Version\/\d{1,4}/.exec(u);
  return browser ? `${os} ${browser[0].replace('Version', 'Safari')}` : os;
}
/**
 * Why a location was not accepted, in the server's log. It has the person's id and rounded figures only: never the
 * position, the office's or the person's name.
 */
export function logLocationProblem(a: Auth, userAgent: string | undefined, what: string, f: Record<string, number | string | null | undefined>) {
  const says = Object.entries(f).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${typeof v === 'number' ? Math.round(v) : v}`).join(' ');
  console.warn(`[attendance] ${what}: ${says} device="${deviceName(userAgent)}" user=${a.userId}`);
}

/** Refuses a punch that cannot be shown to be within the office area. Returns the distance for the audit log. */
function requireAtOffice(o: Office, location: PunchInput['location'], error: LocationError | null) {
  const within = `Attendance can be marked only within ${o.radius.toLocaleString('en')} m of the office.`;
  if (!location) {
    throw new AppError(422, 'LOCATION_REQUIRED', error === 'denied'
      ? `Location permission is blocked. Allow location for this site, then try again. ${within}`
      : `Your location could not be found. Turn on location (GPS), then try again. ${within}`);
  }
  const c = checkAgainst(o, location);
  if (!c.accurate) {
    throw new AppError(422, 'LOCATION_INACCURATE', !location.accuracy
      ? `Your device did not say how precise its location is, so it cannot show you are at the office. Turn on precise location and try again.`
      : `Your location is only precise to ${aboutDistance(location.accuracy)}; within ${c.needed} m is needed to check you are at the office. On a phone, turn on precise location or move near a window. On a computer, turn on Wi-Fi. Then try again.`);
  }
  if (!c.inside) throw new AppError(422, 'OUTSIDE_OFFICE', `You are ${aboutDistance(c.distance)} from the office. ${within}`);
  return c.distance;
}

export interface PunchInput {
  token: string; tz: string;
  /** locatedAt is on the server's clock: when the punch arrived, less the age of the reading. */
  location: { latitude: number; longitude: number; accuracy: number | null; locatedAt: Date } | null;
  locationError: LocationError | null;
  userAgent?: string;
}

/** Tells Admins' open screens to reload attendance. Sent only if the punch is saved. */
const tellAdmins = async (tx: Tx) => signalAttendance(tx, (await admins(tx)).map((x) => x.id));
/** After Admin changes the times: employees' own open screens too. */
const tellEveryone = async (tx: Tx) => signalAttendance(tx, [...await admins(tx), ...await tx.user.findMany({ where: { isActive: true, ...attendancePeople }, select: { id: true } })].map((x) => x.id));

/** Punches in or out. The photo is stored (encrypted) first and removed again if the punch is refused. */
export async function punch(a: Auth, kind: 'IN' | 'OUT', input: PunchInput, photo: Buffer, now = new Date()) {
  checkToken(input.token, a.userId, kind, now);
  const picture = cleanPhoto(photo);
  const office = await getOffice(), age = input.location && now.getTime() - input.location.locatedAt.getTime();
  let fromOffice: number | null = null;
  try {
    if (age !== null && age > L.locationMaxAgeSeconds * 1000) throw new AppError(422, 'LOCATION_STALE', 'The location reading is too old. Try again to get a fresh one.');
    if (office) fromOffice = requireAtOffice(office, input.location, input.locationError);
  } catch (e) {
    if (e instanceof AppError) {
      const c = office && input.location && checkAgainst(office, input.location);
      logLocationProblem(a, input.userAgent, `punch-${kind === 'IN' ? 'in' : 'out'} refused`, { reason: e.code, error: input.location ? null : input.locationError, accuracy: input.location?.accuracy, needed: c?.needed, distance: c?.distance, radius: office?.radius, age: age === null ? null : age / 1000 });
    }
    throw e;
  }
  const stored = await storePhoto(picture);
  const punchData = {
    kind, ...stored, latitude: input.location?.latitude ?? null, longitude: input.location?.longitude ?? null, accuracy: input.location?.accuracy ?? null,
    locatedAt: input.location?.locatedAt ?? null, locationError: input.location ? null : (input.locationError ?? 'unavailable'), ip: a.ip ?? null, userAgent: input.userAgent?.slice(0, 300) ?? null,
  };
  const where = fromOffice !== null ? `Within the office area (${aboutDistance(fromOffice)} from it)` : input.location ? 'Captured' : LOCATION_ERROR_LABEL[punchData.locationError as LocationError];
  try {
    const id = await transaction(async (tx) => {
      // One punch at a time per person, so a double tap or a second device cannot slip a duplicate past the checks.
      await lockPerson(tx, a.userId);
      const open = await tx.attendance.findFirst({ where: { userId: a.userId, punchOutAt: null }, orderBy: { punchInAt: 'desc' }, select: { id: true, date: true, punchInAt: true, timeZone: true, earlyCheckout: { select: earlySelect } } });
      const h = await getHours(tx), openNow = open && isOpen({ ...open, punchOutAt: null }, now, h) ? open : null;
      if (kind === 'IN') {
        if (openNow) throw conflict(`You are already punched in (since ${openNow.punchInAt.toISOString()}).`, 'ALREADY_PUNCHED_IN');
        const tz = h.timeZone, day = dayIn(now, tz), other = dayIn(now, input.tz) !== day || clockIn(now, input.tz) !== clockIn(now, tz);
        const last = await tx.attendance.findFirst({ where: { userId: a.userId }, orderBy: { date: 'desc' }, select: { date: true } });
        if (last && dayOf(last.date) >= day) {
          throw conflict(dayOf(last.date) === day ? "You have already completed today's attendance." : "Your last attendance is dated after today. Ask Admin to check the company's time zone.", 'ATTENDANCE_DONE');
        }
        // Shared with other punch-ins; waits only while Admin is changing the rules.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('attendance:rules'))`;
        const r = await tx.attendance.create({ data: { userId: a.userId, date: asDate(day), timeZone: tz, punchInAt: now, ...timed(now, await timesFor(tx, asDate(day), a.userId)), punches: { create: punchData } }, select: { id: true } });
        await audit(tx, actorOf(a), 'attendance.punch_in', 'Attendance', { id: r.id, name: `${a.name} · ${fmtDay(day)}` }, { Location: where, ...(other && { 'Time zone of the device': input.tz }) });
        await tellAdmins(tx);
        return r.id;
      }
      if (!open) throw conflict('You have not punched in yet.', 'NOT_PUNCHED_IN');
      if (!openNow) throw conflict(`Your punch-in on ${fmtDay(dayOf(open.date))} was too long ago to punch out now. Punch in again for today.`, 'PUNCH_IN_EXPIRED');
      const { endsAt, why } = await endOfDay(tx, h, a.userId, openNow), early = openNow.earlyCheckout, from = punchOutFrom(endsAt, early);
      if (now < from) {
        const at = fmtClock(from, h.timeZone);
        throw conflict(early?.status === 'APPROVED' ? `Your early checkout is approved from ${at}. You can punch out then.`
          : early?.status === 'PENDING' ? `Your early checkout request is waiting for Admin. Until it is approved, you can punch out from ${at}.`
          : early ? `Your early checkout request was rejected. You can punch out from ${at}, when ${why}.`
          : `You can punch out from ${at}, when ${why}. To leave earlier, request an early checkout.`, 'CHECKOUT_TOO_EARLY');
      }
      const done = await tx.attendance.updateMany({ where: { id: openNow.id, punchOutAt: null }, data: { punchOutAt: now } });
      if (!done.count) throw conflict('You have already punched out.', 'ALREADY_PUNCHED_OUT');
      await tx.attendancePunch.create({ data: { ...punchData, attendanceId: openNow.id } });
      await audit(tx, actorOf(a), 'attendance.punch_out', 'Attendance', { id: openNow.id, name: `${a.name} · ${fmtDay(dayOf(openNow.date))}` }, { Location: where, ...(now < endsAt && { 'Early checkout': `Approved by ${early?.decidedBy?.name ?? 'Admin'}` }) });
      await tellAdmins(tx);
      return openNow.id;
    });
    return view(await prisma.attendance.findUniqueOrThrow({ where: { id }, select: recordSelect }), now, await getHours());
  } catch (e) {
    await rm(photoPath(stored.photoKey), { force: true });
    if (isUniqueViolation(e)) throw conflict(kind === 'IN' ? "You have already punched in today." : 'You have already punched out.', kind === 'IN' ? 'ALREADY_PUNCHED_IN' : 'ALREADY_PUNCHED_OUT');
    throw e;
  }
}

const approvedLeaveOn = (userId: string, day: string) => prisma.leaveRequest.findFirst({
  where: { userId, status: 'APPROVED', startDate: { lte: asDate(day) }, endDate: { gte: asDate(day) } },
  select: { id: true, type: true, half: true, startDate: true, endDate: true },
});

/** The person's own day: what to show and which button to offer. */
export async function myToday(a: Auth, now = new Date()) {
  const h = await getHours(), day = dayIn(now, h.timeZone);
  const last = await prisma.attendance.findFirst({ where: { userId: a.userId, punchOutAt: null, punchInAt: { gt: new Date(now.getTime() - SHIFT) } }, orderBy: { punchInAt: 'desc' }, select: recordSelect });
  const open = last && isOpen(last, now, h) ? last : null;
  const rec = open ?? await prisma.attendance.findUnique({ where: { userId_date: { userId: a.userId, date: asDate(day) } }, select: recordSelect });
  // A half day off leaves the other half to work, so it is shown beside the attendance, not instead of it.
  // On a Sunday nobody is expected, so leave around it says nothing about that day.
  const holiday = !rec && isSunday(day);
  const off = holiday ? null : await approvedLeaveOn(a.userId, rec ? dayOf(rec.date) : day), leave = rec && !off?.half ? null : off;
  const state: AttendanceState = rec ? stateOf(rec, now, h) : holiday ? 'weekly_holiday' : leave && !leave.half ? 'on_leave' : 'not_started';
  const endsAt = rec && state === 'working' ? (await endOfDay(prisma, h, a.userId, rec)).endsAt : null, from = endsAt && punchOutFrom(endsAt, rec!.earlyCheckout);
  return {
    date: day, state, record: rec ? view(rec, now, h) : null,
    leave: leave && { ...leave, startDate: dayOf(leave.startDate), endDate: dayOf(leave.endDate) },
    canPunchIn: !rec, canPunchOut: from !== null && now >= from,
    hours: h,
    // While at work: when the working day ends (halfway with the second half off), and from when punching out is allowed (earlier with an approved request).
    checkout: endsAt && from && { endsAt, from, canRequest: now < endsAt && !rec!.earlyCheckout },
    // Whether punches must be made at the office, and how close; the office's position itself is not sent.
    geofence: await getOffice().then((o) => (o ? { radius: o.radius, maxAccuracy: o.maxAccuracy } : null)),
    pendingLeave: await prisma.leaveRequest.count({ where: { userId: a.userId, status: 'PENDING' } }),
  };
}

export async function myHistory(a: Auth, q: { skip: number; take: number }, now = new Date()) {
  const where = { userId: a.userId };
  const [items, total, h] = await Promise.all([
    prisma.attendance.findMany({ where, orderBy: { date: 'desc' }, ...q, select: recordSelect }),
    prisma.attendance.count({ where }),
    getHours(),
  ]);
  return { items: items.map((r) => view(r, now, h)), total };
}

/** Everyone who has a Sales or Developer role (never Admin): the people attendance is kept for. */
export const listPeople = () => prisma.user.findMany({
  where: attendancePeople,
  orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
  select: { ...personSelect, createdAt: true },
});
/** When attendance began to cover Developers here (written once by the migration), so earlier days are not shown as missed. */
async function developersFrom() {
  const v = (await prisma.setting.findUnique({ where: { key: 'attendance.developersFrom' } }))?.value;
  const d = typeof v === 'string' ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/**
 * Whether each person was active on a day, from the audit log of deactivations and activations. The next change
 * after a day tells what held on it; with none, it is how they are now.
 */
async function activeOn(people: { id: string; isActive: boolean }[], tz: string) {
  const log = await prisma.auditLog.findMany({
    where: { entityType: 'User', action: { in: ['user.deactivate', 'user.activate'] }, entityId: { in: people.map((p) => p.id) } },
    orderBy: { createdAt: 'asc' }, select: { entityId: true, action: true, details: true, createdAt: true },
  });
  const changes = new Map<string, { day: string; off: boolean }[]>();
  for (const x of log) {
    if (!(x.details as { isActive?: unknown } | null)?.isActive) continue; // other details of someone already inactive
    changes.set(x.entityId!, [...(changes.get(x.entityId!) ?? []), { day: dayIn(x.createdAt, tz), off: x.action === 'user.deactivate' }]);
  }
  return (p: { id: string; isActive: boolean }, d: string) => changes.get(p.id)?.find((c) => c.day > d)?.off ?? p.isActive;
}

export interface Row { key: string; date: string; state: AttendanceState; user: EmployeeView; record: RecordView | null; leave: { id: string; type: LeaveType; half: LeaveHalf | null } | null }

/**
 * Admin's list for a range of days: every record, plus a "not started", "on leave" or (on Sundays) "weekly holiday" row for each
 * employee who was active on a day up to today and has no record. An approved half day off is noted on the row, whatever its status.
 * Sorted by day (newest first), then name.
 */
export async function adminRows(q: { from: string; to: string; userId?: string; role?: AttendanceRoleType; status?: AttendanceState; timing?: AttendanceTiming }, now = new Date()) {
  const h = await getHours(), tz = h.timeZone, today = dayIn(now, tz);
  const [records, everyone, leaves, devFrom] = await Promise.all([
    prisma.attendance.findMany({ where: { date: { gte: asDate(q.from), lte: asDate(q.to) }, ...(q.userId && { userId: q.userId }), ...(q.role && { user: { role: { type: q.role } } }) }, select: recordSelect }),
    listPeople(),
    prisma.leaveRequest.findMany({ where: { status: 'APPROVED', startDate: { lte: asDate(q.to) }, endDate: { gte: asDate(q.from) }, ...(q.userId && { userId: q.userId }) }, select: { id: true, userId: true, type: true, half: true, startDate: true, endDate: true } }),
    developersFrom(),
  ]);
  const people = q.role ? everyone.filter((p) => p.role.type === q.role) : everyone;
  const wasActive = await activeOn(people, tz);
  const since = (p: (typeof people)[number]) => dayIn(p.role.type === 'DEVELOPER' && devFrom && devFrom > p.createdAt ? devFrom : p.createdAt, tz);
  const leaveOn = (userId: string, d: string) => leaves.find((x) => x.userId === userId && dayOf(x.startDate) <= d && dayOf(x.endDate) >= d);
  const brief = (l: ReturnType<typeof leaveOn>) => (l ? { id: l.id, type: l.type, half: l.half } : null);
  const rows: Row[] = records.map((r) => { const l = leaveOn(r.user.id, dayOf(r.date)); return { key: r.id, date: dayOf(r.date), state: stateOf(r, now, h), user: r.user, record: view(r, now, h), leave: l?.half ? brief(l) : null }; });
  const has = new Set(records.map((r) => `${r.user.id}:${dayOf(r.date)}`));
  const last = q.to < today ? q.to : today;
  for (let d = q.from; d <= last; d = addDays(d, 1)) {
    for (const p of people) {
      if (!wasActive(p, d) || (q.userId && p.id !== q.userId) || has.has(`${p.id}:${d}`) || since(p) > d) continue;
      const holiday = isSunday(d), l = holiday ? undefined : leaveOn(p.id, d);
      rows.push({ key: `${p.id}:${d}`, date: d, state: holiday ? 'weekly_holiday' : l && !l.half ? 'on_leave' : 'not_started', user: { id: p.id, name: p.name, email: p.email, isActive: p.isActive, role: p.role }, record: null, leave: brief(l) });
    }
  }
  const counts = { not_started: 0, working: 0, completed: 0, incomplete: 0, on_leave: 0, weekly_holiday: 0 } satisfies Record<AttendanceState, number>;
  const timings = { ON_TIME: 0, LATE: 0, HALF_DAY: 0 } satisfies Record<AttendanceTiming, number>;
  // Each filter's figures count what choosing it would show, with the other filter as it is.
  const status = (r: Row) => !q.status || r.state === q.status, timing = (r: Row) => !q.timing || r.record?.timing === q.timing;
  for (const r of rows) { if (timing(r)) counts[r.state]++; if (status(r) && r.record?.timing) timings[r.record.timing]++; }
  const shown = rows.filter((r) => status(r) && timing(r)).sort((x, y) => y.date.localeCompare(x.date) || x.user.name.localeCompare(y.user.name));
  return { rows: shown, counts, timings };
}

// ---------- Leave ----------
const leaveSelect = {
  id: true, type: true, startDate: true, endDate: true, half: true, days: true, reason: true, status: true, decidedAt: true, decisionComment: true, createdAt: true, updatedAt: true,
  user: { select: personSelect }, decidedBy: { select: { id: true, name: true } },
  cancelledAt: true, cancelReason: true, cancelledBy: { select: { id: true, name: true } },
} as const;
/** A request nobody decided is counted afresh, so one from before Sundays were left out is right too; a decided one stays as it was decided. */
const daysOf = (r: { startDate: Date; endDate: Date; days: number; status: LeaveStatus }) => (r.status === 'PENDING' || r.status === 'WITHDRAWN' ? leaveDays(dayOf(r.startDate), dayOf(r.endDate)).leave : r.days);
export const leaveView = <T extends { startDate: Date; endDate: Date; half: LeaveHalf | null; days: number; status: LeaveStatus }>(r: T) => { const days = daysOf(r); return { ...r, days: r.half && days ? 0.5 : days, startDate: dayOf(r.startDate), endDate: dayOf(r.endDate) }; };
export { leaveSelect };

const admins = (tx: Tx) => tx.user.findMany({ where: { isActive: true, role: { key: ADMIN_ROLE_KEY } }, select: { id: true } });

export interface LeaveInput { type: LeaveType; startDate: string; endDate: string; half: LeaveHalf | null; reason: string }
const field = (k: string, m: string) => new AppError(400, 'VALIDATION', m, { [k]: m });
/** How many days of leave the dates are. Sundays are holidays: they are not counted, and only a Sunday needs no leave. */
function countLeave(input: LeaveInput) {
  const { leave } = leaveDays(input.startDate, input.endDate);
  if (!leave) throw field('startDate', SUNDAY_HOLIDAY);
  return leave;
}
/** Refuses dates leave cannot have; a request being changed (`was`) may keep days that have passed since. Returns how many days of leave they are. */
async function checkLeaveDates(db: Tx, input: LeaveInput, now: Date, was?: { startDate: string; endDate: string }) {
  const today = dayIn(now, (await getHours(db)).timeZone);
  if (input.endDate < input.startDate) throw field('endDate', 'The last day must be on or after the first day');
  const past = pastLeave(today, input, was);
  if (past) throw field(past, PAST_LEAVE);
  if (input.endDate > addDays(today, L.leaveFutureDays)) throw field('endDate', 'Leave can be requested at most a year ahead');
  if (daysBetween(input.startDate, input.endDate) + 1 > L.leaveMaxDays) throw field('endDate', `One request can cover at most ${L.leaveMaxDays} calendar days`);
  return countLeave(input);
}
/** Serialises one person's requests, so the same request sent twice cannot create two. */
const lockLeave = (tx: Tx, userId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`leave:${userId}`}))`;
async function refuseOverlap(tx: Tx, userId: string, input: LeaveInput, exceptId?: string) {
  const clash = await tx.leaveRequest.findFirst({
    where: { userId, ...(exceptId && { id: { not: exceptId } }), status: { in: ['PENDING', 'APPROVED'] }, startDate: { lte: asDate(input.endDate) }, endDate: { gte: asDate(input.startDate) } },
    select: { startDate: true, endDate: true, status: true },
  });
  if (clash) throw conflict(`You already have ${clash.status === 'PENDING' ? 'a pending' : 'approved'} leave for ${dateSpan(dayOf(clash.startDate), dayOf(clash.endDate))}, which overlaps these dates.`, 'LEAVE_OVERLAP');
}
// The audit log says who did what to which request, and when. The kind of leave (it can tell of an illness), the reason
// and Admin's comment stay on the request itself.
const leaveText = (input: Pick<LeaveInput, 'type' | 'startDate' | 'endDate' | 'half'>, days: number) => `${LEAVE_TYPE_LABEL[input.type]} · ${dateSpan(input.startDate, input.endDate)} (${leaveLength({ days, half: input.half })})`;

export async function requestLeave(a: Auth, input: LeaveInput, now = new Date()) {
  const r = await transaction(async (tx) => {
    const days = await checkLeaveDates(tx, input, now);
    await lockLeave(tx, a.userId);
    await refuseOverlap(tx, a.userId, input);
    const created = await tx.leaveRequest.create({ data: { userId: a.userId, type: input.type, startDate: asDate(input.startDate), endDate: asDate(input.endDate), half: input.half, days, reason: input.reason }, select: leaveSelect });
    await audit(tx, actorOf(a), 'leave.request', 'LeaveRequest', { id: created.id, name: `${a.name} · ${dateSpan(input.startDate, input.endDate)}` }, { Days: input.half ? 0.5 : days, ...(input.half && { 'Half day': LEAVE_HALF_LABEL[input.half] }) });
    await notify(tx, actorOf(a), (await admins(tx)).map((x) => x.id), { type: 'LEAVE_REQUESTED', title: `Leave request from ${a.name}`, body: leaveText(input, days) });
    await tellAdmins(tx);
    return created;
  });
  return leaveView(r);
}

/** Changes the person's own request while nobody has decided it. A decided one stays as it was decided. */
export async function updateLeave(a: Auth, id: string, input: LeaveInput, now = new Date()) {
  const r = await transaction(async (tx) => {
    await lockLeave(tx, a.userId);
    const was = await tx.leaveRequest.findFirst({ where: { id, userId: a.userId }, select: leaveSelect });
    if (!was) throw notFound('Leave request');
    const decided = () => conflict('This request has already been approved or rejected, so it can no longer be changed.', 'LEAVE_ALREADY_DECIDED');
    if (was.status === 'WITHDRAWN') throw conflict('You have withdrawn this request, so it can no longer be changed.', 'LEAVE_WITHDRAWN');
    if (was.status !== 'PENDING') throw decided();
    const before = leaveView(was), moved = before.startDate !== input.startDate || before.endDate !== input.endDate;
    const halfText = (x: LeaveHalf | null) => (x ? LEAVE_HALF_LABEL[x] : 'No');
    const fields = ([['Type', LEAVE_TYPE_LABEL[was.type], LEAVE_TYPE_LABEL[input.type]], ['First day', before.startDate, input.startDate], ['Last day', before.endDate, input.endDate], ['Half day', halfText(was.half), halfText(input.half)]] as const).filter(([, from, to]) => from !== to);
    if (!fields.length && was.reason === input.reason) return was;
    // Dates left alone were checked when they were asked for; by now they may be too long ago to ask for afresh.
    const days = moved ? await checkLeaveDates(tx, input, now, before) : countLeave(input);
    if (moved) await refuseOverlap(tx, a.userId, input, id);
    const done = await tx.leaveRequest.updateMany({ where: { id, status: 'PENDING' }, data: { type: input.type, startDate: asDate(input.startDate), endDate: asDate(input.endDate), half: input.half, days, reason: input.reason } });
    if (!done.count) throw decided();
    await audit(tx, actorOf(a), 'leave.update', 'LeaveRequest', { id, name: `${a.name} · ${dateSpan(input.startDate, input.endDate)}` }, { ...Object.fromEntries(fields.map(([k, from, to]) => [k, k === 'Type' ? 'Changed' : { from, to }])), ...(was.reason !== input.reason && { Reason: 'Changed' }) });
    await notify(tx, actorOf(a), (await admins(tx)).map((x) => x.id), { type: 'LEAVE_REQUESTED', title: `${a.name} changed their leave request`, body: leaveText(input, days) });
    await tellAdmins(tx);
    return tx.leaveRequest.findUniqueOrThrow({ where: { id }, select: leaveSelect });
  });
  return leaveView(r);
}

/**
 * Takes the person's own request back while nobody has decided it. The request stays, as history; being neither pending
 * nor approved, it counts nowhere and its dates can be asked for again.
 */
export async function withdrawLeave(a: Auth, id: string) {
  const r = await transaction(async (tx) => {
    await lockLeave(tx, a.userId);
    const was = await tx.leaveRequest.findFirst({ where: { id, userId: a.userId }, select: leaveSelect });
    if (!was) throw notFound('Leave request');
    if (was.status === 'WITHDRAWN') throw conflict('You have already withdrawn this request.', 'LEAVE_WITHDRAWN');
    const done = await tx.leaveRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'WITHDRAWN' } });
    if (!done.count) throw conflict('This request has already been approved or rejected, so it can no longer be withdrawn.', 'LEAVE_ALREADY_DECIDED');
    const v = leaveView(was);
    await audit(tx, actorOf(a), 'leave.withdraw', 'LeaveRequest', { id, name: `${a.name} · ${dateSpan(v.startDate, v.endDate)}` });
    await notify(tx, actorOf(a), (await admins(tx)).map((x) => x.id), { type: 'LEAVE_REQUESTED', title: `${a.name} withdrew their leave request`, body: leaveText(v, v.days) });
    await tellAdmins(tx);
    return tx.leaveRequest.findUniqueOrThrow({ where: { id }, select: leaveSelect });
  });
  return leaveView(r);
}

/**
 * Leave for the first half, approved (`off`) or cancelled after the person punched in that day: the times their day was
 * judged by move to the middle of the working hours, or back. The day's own times are used, so a rule changed since
 * then does not matter; a day that is not over (from `today` on) goes back to the times in force.
 */
async function judgeFirstHalf(tx: Tx, userId: string, date: Date, off: boolean, now: Date) {
  await lockPerson(tx, userId); // a punch-in either sees the approved leave or is already here
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('attendance:rules'))`;
  const d = await tx.attendance.findUnique({ where: { userId_date: { userId, date } }, select: { id: true, timeZone: true, punchInAt: true, onTimeUntil: true, lateUntil: true } });
  if (!d?.onTimeUntil || !d.lateUntil) return; // none, or from before time rules existed
  const t = { onTimeUntil: d.onTimeUntil, lateUntil: d.lateUntil, timeZone: d.timeZone };
  const h = await getHours(tx), current = !off && dayOf(date) >= dayIn(now, h.timeZone);
  const next = current ? { ...(await timesFor(tx, date, userId)), timeZone: d.timeZone } : fromMiddle(t, h, !off);
  await tx.attendance.update({ where: { id: d.id }, data: timed(d.punchInAt, next) });
  await tellAdmins(tx);
}

/** "1 Jun to 3 Jun", with which half for half a day. */
const leaveSpan = (r: { startDate: Date; endDate: Date; half: LeaveHalf | null; days: number }) => `${dateSpan(dayOf(r.startDate), dayOf(r.endDate))}${r.half ? ` (${leaveLength(r)})` : ''}`;

/** `seen` is the updatedAt Admin was looking at, so a request the employee changes meanwhile is not decided unread. */
export async function decideLeave(a: Auth, id: string, decision: 'APPROVED' | 'REJECTED', comment: string, seen?: Date, now = new Date()) {
  const r = await transaction(async (tx) => {
    const owner = await tx.leaveRequest.findUnique({ where: { id }, select: { userId: true } });
    if (!owner) throw notFound('Leave request');
    await lockLeave(tx, owner.userId);
    const before = await tx.leaveRequest.findUniqueOrThrow({ where: { id }, select: { userId: true, status: true, type: true, startDate: true, endDate: true, half: true, days: true, updatedAt: true, user: { select: { name: true } } } });
    if (before.status === 'PENDING' && seen && seen.getTime() !== before.updatedAt.getTime()) throw conflict(`${before.user.name} has just changed this request. Close this and check it again before deciding.`, 'LEAVE_CHANGED');
    if (before.status === 'WITHDRAWN') throw conflict(`${before.user.name} has withdrawn this request.`, 'LEAVE_WITHDRAWN');
    // Only a request from before Sundays were left out can still be for nothing but a Sunday, or count one.
    const days = daysOf(before);
    if (before.status === 'PENDING' && decision === 'APPROVED' && !days) throw new AppError(422, 'LEAVE_NOT_REQUIRED', `${SUNDAY_HOLIDAY} Reject the request instead.`);
    const done = await tx.leaveRequest.updateMany({ where: { id, status: 'PENDING' }, data: { status: decision, ...(days && { days }), decidedById: a.userId, decidedAt: now, decisionComment: comment } });
    if (!done.count) throw conflict('This request has already been approved or rejected.', 'LEAVE_ALREADY_DECIDED');
    const span = leaveSpan(before);
    await audit(tx, actorOf(a), decision === 'APPROVED' ? 'leave.approve' : 'leave.reject', 'LeaveRequest', { id, name: `${before.user.name} · ${span}` });
    await notify(tx, actorOf(a), [before.userId], {
      type: 'LEAVE_DECIDED', title: `Your leave was ${decision === 'APPROVED' ? 'approved' : 'rejected'}`,
      body: `${LEAVE_TYPE_LABEL[before.type]} · ${span}${comment ? ` · ${a.name}: ${comment}` : ''}`,
    });
    if (decision === 'APPROVED' && before.half === 'FIRST') await judgeFirstHalf(tx, before.userId, before.startDate, true, now);
    await signalAttendance(tx, [before.userId]); // their list follows, and a half day off moves their Punch Out time
    await tellAdmins(tx);
    return tx.leaveRequest.findUniqueOrThrow({ where: { id }, select: leaveSelect });
  });
  return leaveView(r);
}

/**
 * Admin cancels leave that was approved. The request and its approval stay, as history; no longer approved, it counts
 * nowhere, so its days are working days again and can be asked for again.
 */
export async function cancelLeave(a: Auth, id: string, reason: string, now = new Date()) {
  const r = await transaction(async (tx) => {
    const owner = await tx.leaveRequest.findUnique({ where: { id }, select: { userId: true } });
    if (!owner) throw notFound('Leave request');
    await lockLeave(tx, owner.userId);
    const done = await tx.leaveRequest.updateMany({ where: { id, status: 'APPROVED' }, data: { status: 'CANCELLED', cancelledById: a.userId, cancelledAt: now, cancelReason: reason } });
    const l = await tx.leaveRequest.findUniqueOrThrow({ where: { id }, select: leaveSelect });
    if (!done.count) throw l.status === 'CANCELLED' ? conflict('This leave has already been cancelled.', 'LEAVE_CANCELLED') : conflict('Only approved leave can be cancelled.', 'LEAVE_NOT_APPROVED');
    const span = leaveSpan(l);
    await audit(tx, actorOf(a), 'leave.cancel', 'LeaveRequest', { id, name: `${l.user.name} · ${span}` });
    await notify(tx, actorOf(a), [owner.userId], {
      type: 'LEAVE_DECIDED', title: 'Your approved leave was cancelled',
      body: `${LEAVE_TYPE_LABEL[l.type]} · ${span}${reason ? ` · ${a.name}: ${reason}` : ''}`,
    });
    if (l.half === 'FIRST') await judgeFirstHalf(tx, owner.userId, l.startDate, false, now);
    await signalAttendance(tx, [owner.userId]); // their day, list and Punch Out time follow
    await tellAdmins(tx);
    return l;
  });
  return leaveView(r);
}
