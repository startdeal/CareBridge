// Attendance and leave. Sales Executives and Developers reach only their own records; Admin reaches everyone's. Both are
// checked here, on every request, whatever the web app shows.
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { ATTENDANCE_LIMITS as L, ATTENDANCE_ROLE_TYPES, ATTENDANCE_STATES, ATTENDANCE_TIMINGS, LEAVE_HALVES, LEAVE_STATUSES, LEAVE_TYPES, LOCATION_ERRORS, LOCATION_PROBLEMS } from '@sscc/shared';
import { config } from '../config.ts';
import { AppError, forbidden, notFound } from '../lib/errors.ts';
import { idField, pageFields, paged, paging, param, parse, required, text, timezone } from '../lib/http.ts';
import { prisma } from '../lib/prisma.ts';
import { requirePermission } from '../middleware/auth.ts';
import { can } from '../services/context.ts';
import { addDays, adminRows, attendancePeople, cancelLeave, captureToken, checkAgainst, countPendingEarly, createRule, dayIn, decideEarlyCheckout, decideLeave, deleteRule, getHours, getOffice, hoursView, keepsAttendance, leaveSelect, leaveView, listPeople, listRules, myHistory, myToday, officeView, pendingEarlyCheckouts, punch, readPhoto, requestEarlyCheckout, requestLeave, setHours, setOffice, updateLeave, updateRule, withdrawLeave, logLocationProblem } from '../services/attendance.ts';

const employeeOnly = (req: Request, _res: Response, next: NextFunction) => { if (!keepsAttendance(req.auth)) throw forbidden('Attendance and leave are for Sales Executives and Developers.'); next(); };
const seesAll = (a: Request['auth']) => can(a, 'attendance.view_all');

/** One camera photo, kept in memory (it is encrypted before it touches the disk). */
const photoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: L.photoMaxBytes, files: 1, fields: 12, fieldSize: 4_000 } }).single('photo');
const receivePhoto = (req: Request, res: Response, next: NextFunction) => {
  res.locals.arrivedAt = Date.now(); // before the upload, so a slow one adds to the age of the location reading
  photoUpload(req, res, (e: unknown) => {
    if (e instanceof multer.MulterError) return next(new AppError(422, 'PHOTO_INVALID', e.code === 'LIMIT_FILE_SIZE' ? 'The photo is too large. Take it again.' : 'Send one photo from the camera.'));
    next(e);
  });
};

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-01-31').refine((d) => !Number.isNaN(new Date(`${d}T00:00:00Z`).getTime()) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'Not a real date');
const reasonField = required(L.reasonMax, 'A reason').refine((s) => s.length >= 3, 'Give a short reason');
const decisionBody = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), comment: text(L.commentMax).default(''), seen: z.iso.datetime().transform((s) => new Date(s)).optional() }).superRefine((v, ctx) => {
  if (v.decision === 'REJECTED' && !v.comment) ctx.addIssue({ code: 'custom', path: ['comment'], message: 'Say why the request is rejected' });
});
const num = (min: number, max: number) => z.coerce.number().min(min).max(max);
const punchFields = z.object({
  token: z.string().min(10).max(1000),
  tz: timezone,
  latitude: num(-90, 90).optional(), longitude: num(-180, 180).optional(), accuracy: num(0, 1_000_000).optional(),
  /**
   * How old the reading is, in milliseconds, as measured on the device. An age, not a time: phone clocks are often a few
   * minutes out, so a time from one cannot be compared with the server's.
   */
  locationAge: num(0, Number.MAX_SAFE_INTEGER).optional(),
  locatedAt: z.string().optional(), // sent by pages opened before locationAge existed; never used as a time
  locationError: z.enum(LOCATION_ERRORS).optional(),
}).superRefine((v, ctx) => {
  if (v.locatedAt !== undefined && v.locationAge === undefined) { ctx.addIssue({ code: 'custom', path: [], message: 'This page is out of date. Reload it, then try again.' }); return; }
  const some = v.latitude !== undefined || v.longitude !== undefined || v.locationAge !== undefined;
  const all = v.latitude !== undefined && v.longitude !== undefined && v.locationAge !== undefined;
  if (some && !all) ctx.addIssue({ code: 'custom', path: ['location'], message: 'Send latitude, longitude and the age of the reading together' });
  if (!some && !v.locationError) ctx.addIssue({ code: 'custom', path: ['location'], message: 'Send the location, or why it is not available' });
});

export const attendanceRouter = Router();

// ---------- The employee's own ----------
attendanceRouter.get('/me', employeeOnly, async (req, res) => { res.json(await myToday(req.auth)); });
attendanceRouter.get('/me/history', employeeOnly, async (req, res) => {
  const q = parse(z.object(pageFields), req.query);
  const { items, total } = await myHistory(req.auth, paging(q));
  res.json(paged(items, total, q));
});
/** Asked for when the camera opens; the punch must follow within a few minutes. */
attendanceRouter.post('/capture', employeeOnly, (req, res) => {
  const { kind } = parse(z.object({ kind: z.enum(['IN', 'OUT']) }), req.body);
  res.json(captureToken(req.auth.userId, kind));
});
for (const [path, kind] of [['/punch-in', 'IN'], ['/punch-out', 'OUT']] as const) {
  attendanceRouter.post(path, employeeOnly, receivePhoto, async (req, res) => {
    const photo = req.file?.buffer;
    if (!photo) throw new AppError(422, 'PHOTO_REQUIRED', 'Take a photo with the camera first.');
    const f = parse(punchFields, req.body);
    const location = f.latitude !== undefined && f.longitude !== undefined && f.locationAge !== undefined
      ? { latitude: f.latitude, longitude: f.longitude, accuracy: f.accuracy ?? null, locatedAt: new Date(Math.max(0, (res.locals.arrivedAt as number) - f.locationAge)) } : null;
    res.status(kind === 'IN' ? 201 : 200).json(await punch(req.auth, kind, { token: f.token, tz: f.tz, location, locationError: location ? null : f.locationError!, userAgent: req.get('user-agent') }, photo));
  });
}

/**
 * Before the photo is taken: is this reading good enough, and close enough to the office? Only advice for the screen;
 * the punch itself is checked again on its own. The office's position is never sent, only the distance to it.
 */
attendanceRouter.post('/location-check', employeeOnly, async (req, res) => {
  const b = parse(z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().min(0).max(1_000_000).nullable() }), req.body);
  const office = await getOffice();
  res.json(office ? { required: true, ...checkAgainst(office, b) } : { required: false });
});

/** The screen gave up finding a good enough location: noted in the server's log, to see why it fails on some devices. */
const metres = z.number().min(0).max(100_000_000).optional();
attendanceRouter.post('/location-report', employeeOnly, (req, res) => {
  const b = parse(z.object({ reason: z.enum(LOCATION_PROBLEMS), accuracy: metres, firstAccuracy: metres, needed: metres, distance: metres, readings: z.number().int().min(0).max(1000), seconds: z.number().min(0).max(600) }).strict(), req.body);
  logLocationProblem(req.auth, req.get('user-agent'), 'location not confirmed', b);
  res.status(204).end();
});

/** Asks Admin to allow punching out before the working hours end. The reason is required. */
attendanceRouter.post('/early-checkout', employeeOnly, async (req, res) => {
  res.status(201).json(await requestEarlyCheckout(req.auth, parse(z.object({
    leaveAt: z.iso.datetime({ offset: true, error: 'Choose a time' }).transform((s) => new Date(s)),
    reason: reasonField,
  }).strict(), req.body)));
});

/** The map provider (from the server's settings) for the office map and "Open in map" links. Nothing secret. */
attendanceRouter.get('/map', (req, res) => {
  if (!seesAll(req.auth) && !keepsAttendance(req.auth)) throw forbidden();
  const { tileOrigin: _, ...map } = config.map;
  res.set('Cache-Control', 'private, max-age=3600').json(map);
});

/** A punch's photo: the person's own, or anyone's for Admin. Decrypted on the way out, never cached. */
attendanceRouter.get('/punches/:id/photo', async (req, res) => {
  const p = await prisma.attendancePunch.findUnique({ where: { id: param(req, 'id') }, select: { photoKey: true, attendance: { select: { userId: true } } } });
  if (!p || (!seesAll(req.auth) && !(keepsAttendance(req.auth) && p.attendance.userId === req.auth.userId))) throw notFound('Photo');
  const data = await readPhoto(p.photoKey).catch(() => { throw notFound('Photo'); });
  res.set({ 'Content-Type': 'image/jpeg', 'Content-Disposition': 'inline; filename="punch.jpg"', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  res.send(data);
});

// ---------- Admin ----------
/** The office area that punches must be made in. Only Admin reads or changes it. */
attendanceRouter.get('/office', requirePermission('attendance.manage'), async (_req, res) => {
  res.json({ office: await officeView(), limits: { radiusMin: L.officeRadiusMin, radiusMax: L.officeRadiusMax, accuracyMin: L.accuracyMin, accuracyMax: L.accuracyMax, maxAccuracy: L.locationMaxAccuracy } });
});
attendanceRouter.put('/office', requirePermission('attendance.manage'), async (req, res) => {
  const b = parse(z.object({
    latitude: z.number({ error: 'Enter a latitude' }).min(-90, 'Latitude is between -90 and 90').max(90, 'Latitude is between -90 and 90'),
    longitude: z.number({ error: 'Enter a longitude' }).min(-180, 'Longitude is between -180 and 180').max(180, 'Longitude is between -180 and 180'),
    radius: z.number({ error: 'Enter the radius in metres' }).int('Use whole metres').min(L.officeRadiusMin, `Use at least ${L.officeRadiusMin} m`).max(L.officeRadiusMax, `Use ${L.officeRadiusMax.toLocaleString('en')} m or less`),
    // Left out by a page opened before this setting existed: then it stays as it is.
    maxAccuracy: z.number({ error: 'Enter the accuracy in metres' }).int('Use whole metres').min(L.accuracyMin, `Use at least ${L.accuracyMin} m`).max(L.accuracyMax, `Use ${L.accuracyMax} m or less`).optional(),
  }).strict(), req.body);
  // Stored to 6 decimal places (about 10 cm), which is far finer than any phone's reading.
  const round = (n: number) => Math.round(n * 1e6) / 1e6;
  res.json({ office: await setOffice(req.auth, { latitude: round(b.latitude), longitude: round(b.longitude), radius: b.radius, maxAccuracy: b.maxAccuracy }) });
});

/** Punch-in times: on time, late, and half day after that. Only Admin reads or changes them. */
const clock = z.string({ error: 'Enter a time' }).regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Enter a time like 09:05');
// Days and times are always in the company's time zone. `tz` is still accepted, as pages opened earlier send it, but not used.
const ruleBody = z.object({ startDate: day, onTimeUntil: clock, lateUntil: clock, tz: timezone }).strict()
  .refine((r) => r.onTimeUntil < r.lateUntil, { path: ['lateUntil'], message: 'Must be later than the on-time limit' });
attendanceRouter.get('/rules', requirePermission('attendance.manage'), async (_req, res) => { res.json(await listRules()); });
attendanceRouter.post('/rules', requirePermission('attendance.manage'), async (req, res) => { res.status(201).json(await createRule(req.auth, parse(ruleBody, req.body))); });
attendanceRouter.put('/rules/:id', requirePermission('attendance.manage'), async (req, res) => { res.json(await updateRule(req.auth, param(req, 'id'), parse(ruleBody, req.body))); });
attendanceRouter.delete('/rules/:id', requirePermission('attendance.manage'), async (req, res) => {
  res.json(await deleteRule(req.auth, param(req, 'id')));
});

/**
 * Working hours: punching out before the end needs an early checkout request that Admin approved. `tz` is the company's
 * time zone, for all attendance and leave; without it the present one stays.
 */
attendanceRouter.get('/hours', requirePermission('attendance.manage'), async (_req, res) => { res.json(await hoursView()); });
attendanceRouter.put('/hours', requirePermission('attendance.manage'), async (req, res) => {
  res.json(await setHours(req.auth, parse(z.object({ start: clock, end: clock, tz: timezone.unwrap().optional() }).strict().refine((h) => h.start < h.end, { path: ['end'], message: 'Must be later than the start time' }), req.body)));
});
attendanceRouter.get('/early-checkouts', requirePermission('attendance.view_all'), async (_req, res) => { res.json(await pendingEarlyCheckouts()); });
attendanceRouter.post('/early-checkouts/:id/decision', requirePermission('attendance.approve'), async (req, res) => {
  const b = parse(decisionBody, req.body);
  res.json(await decideEarlyCheckout(req.auth, param(req, 'id'), b.decision, b.comment));
});

attendanceRouter.get('/people', requirePermission('attendance.view_all'), async (_req, res) => {
  res.json((await listPeople()).map(({ createdAt: _, ...p }) => p));
});
attendanceRouter.get('/', requirePermission('attendance.view_all'), async (req, res) => {
  const q = parse(z.object({ ...pageFields, from: day.optional(), to: day.optional(), userId: idField.optional(), role: z.enum(ATTENDANCE_ROLE_TYPES).optional(), status: z.enum(ATTENDANCE_STATES).optional(), timing: z.enum(ATTENDANCE_TIMINGS).optional() }), req.query);
  const today = dayIn(new Date(), (await getHours()).timeZone);
  const from = q.from ?? q.to ?? today, to = q.to ?? q.from ?? today;
  if (to < from) throw new AppError(400, 'VALIDATION', 'The end date must be on or after the start date', { to: 'The end date must be on or after the start date' });
  if (from < addDays(to, -92)) throw new AppError(400, 'VALIDATION', 'Choose at most 93 days at a time', { from: 'Choose at most 93 days at a time' });
  const { rows, counts, timings } = await adminRows({ from, to, userId: q.userId, role: q.role, status: q.status, timing: q.timing });
  const { skip, take } = paging(q);
  res.json({ ...paged(rows.slice(skip, skip + take), rows.length, q), from, to, counts, timings });
});
/** Today's figures for the Admin dashboard. */
attendanceRouter.get('/summary', requirePermission('attendance.view_all'), async (_req, res) => {
  const { timeZone } = await getHours(), today = dayIn(new Date(), timeZone);
  const [{ counts }, people, pendingLeave, pendingCheckouts] = await Promise.all([
    adminRows({ from: today, to: today }),
    prisma.user.count({ where: { isActive: true, ...attendancePeople } }),
    prisma.leaveRequest.count({ where: { status: 'PENDING' } }),
    countPendingEarly(),
  ]);
  res.json({ date: today, timeZone, people, ...counts, pendingLeave, pendingCheckouts });
});

export const leaveRouter = Router();
const leaveBody = z.object({
  type: z.enum(LEAVE_TYPES, 'Choose a leave type'),
  startDate: day, endDate: day,
  half: z.enum(LEAVE_HALVES, 'Choose the first or second half').nullable().default(null),
  reason: reasonField,
}).refine((l) => !l.half || l.startDate === l.endDate, { path: ['endDate'], message: 'A half day is on one day only' });
leaveRouter.get('/me', employeeOnly, async (req, res) => {
  const q = parse(z.object(pageFields), req.query);
  const where = { userId: req.auth.userId };
  const [items, total] = await Promise.all([prisma.leaveRequest.findMany({ where, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }], ...paging(q), select: leaveSelect }), prisma.leaveRequest.count({ where })]);
  res.json(paged(items.map(leaveView), total, q));
});
leaveRouter.post('/', employeeOnly, async (req, res) => {
  res.status(201).json(await requestLeave(req.auth, parse(leaveBody, req.body)));
});
leaveRouter.put('/:id', employeeOnly, async (req, res) => {
  res.json(await updateLeave(req.auth, param(req, 'id'), parse(leaveBody, req.body)));
});
leaveRouter.post('/:id/withdraw', employeeOnly, async (req, res) => {
  res.json(await withdrawLeave(req.auth, param(req, 'id')));
});
leaveRouter.get('/', requirePermission('attendance.view_all'), async (req, res) => {
  const q = parse(z.object({ ...pageFields, status: z.enum(LEAVE_STATUSES).optional(), userId: idField.optional(), role: z.enum(ATTENDANCE_ROLE_TYPES).optional() }), req.query);
  const where = { ...(q.status && { status: q.status }), ...(q.userId && { userId: q.userId }), ...(q.role && { user: { role: { type: q.role } } }) };
  const [items, total] = await Promise.all([
    // Pending ones by the first day off, soonest first; decided ones newest first.
    prisma.leaveRequest.findMany({ where, orderBy: q.status === 'PENDING' ? [{ startDate: 'asc' }, { createdAt: 'asc' }] : [{ createdAt: 'desc' }], ...paging(q), select: leaveSelect }),
    prisma.leaveRequest.count({ where }),
  ]);
  res.json(paged(items.map(leaveView), total, q));
});
leaveRouter.post('/:id/decision', requirePermission('attendance.approve'), async (req, res) => {
  const b = parse(decisionBody, req.body);
  res.json(await decideLeave(req.auth, param(req, 'id'), b.decision, b.comment, b.seen));
});
leaveRouter.post('/:id/cancel', requirePermission('attendance.approve'), async (req, res) => {
  res.json(await cancelLeave(req.auth, param(req, 'id'), parse(z.object({ reason: text(L.commentMax).default('') }), req.body ?? {}).reason));
});
