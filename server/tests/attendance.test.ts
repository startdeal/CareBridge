// Attendance (punch in and out with a live photo and location) and leave requests for Sales Executives.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { leaveDays, PAST_LEAVE, pastLeave, type Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { adminRows, decideLeave, addDays, asDate, cancelLeave, captureToken, createRule, dayIn, decideEarlyCheckout, deviceName, distanceMetres, myToday, punch, requestEarlyCheckout, requestLeave, setHours, updateLeave } from '../src/services/attendance.ts';
import request from 'supertest';
import { app, Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'customers.view'];
const HOUR = 3_600_000;
const today = () => dayIn(new Date(), 'UTC');
// Sundays are holidays, so on one these tests run as if it were Monday (the Sunday tests name their dates).
if (new Date().getUTCDay() === 0) vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 24 * HOUR, shouldAdvanceTime: true });
afterAll(() => { vi.useRealTimers(); });
/** The first Monday at least `n` days from today: leave from there on has no Sunday in it for six days. */
const monday = (n: number) => { let d = addDays(today(), n); while (asDate(d).getUTCDay() !== 1) d = addDays(d, 1); return d; };
let admin: Client, manager: Client, dev: Client, sam: Client, sara: Client;
let samId = '', saraId = '', devId = '', adminId = '', salesRole = '';

/** An Exif block as an iPhone writes one: which way up the picture goes, the phone, the place and a small copy of the picture. */
function exifBlock(orientation: number, order: 'MM' | 'II' = 'MM') {
  const t = Buffer.alloc(8 + 2 + 2 * 12 + 4), le = order === 'II';
  const u16 = (v: number, at: number) => (le ? t.writeUInt16LE(v, at) : t.writeUInt16BE(v, at)), u32 = (v: number, at: number) => (le ? t.writeUInt32LE(v, at) : t.writeUInt32BE(v, at));
  t.write(order, 0, 'latin1'); u16(42, 2); u32(8, 4); u16(2, 8);
  u16(0x010f, 10); u16(2, 12); u32(6, 14); u32(t.length, 18); // Make
  u16(0x0112, 22); u16(3, 24); u32(1, 26); u16(orientation, 30);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, Buffer.from('Apple\0', 'latin1'), Buffer.from('GPS 12.9716,77.5946 iPhone 15 Pro', 'latin1'), Buffer.from('ffd8ffe000104a464946ffd9', 'hex')]);
}
/** A JPEG as a browser canvas makes it (JFIF, with Exif as Safari adds it, or without); the server checks structure, not pixels. */
function jpeg(o: { w?: number; h?: number; exif?: Buffer; extra?: Buffer[]; after?: Buffer; size?: number } = {}) {
  const seg = (marker: number, body: Buffer) => { const h = Buffer.alloc(4); h.writeUInt16BE(0xff00 | marker, 0); h.writeUInt16BE(body.length + 2, 2); return Buffer.concat([h, body]); };
  const sof = Buffer.alloc(15); sof[0] = 8; sof.writeUInt16BE(o.h ?? 480, 1); sof.writeUInt16BE(o.w ?? 640, 3); sof[5] = 3;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xe0, Buffer.from('4a46494600010100000100010000', 'hex')),
    ...(o.exif ? [seg(0xe1, o.exif)] : []), ...(o.extra ?? []),
    seg(0xc0, sof),
    seg(0xda, Buffer.from('03010002110311003f00', 'hex')),
    Buffer.alloc(o.size ?? 6000, 0x55),
    Buffer.from([0xff, 0xd9]), o.after ?? Buffer.alloc(0),
  ]);
}
const segment = (marker: number, text: string) => { const b = Buffer.from(text, 'latin1'), h = Buffer.alloc(4); h.writeUInt16BE(0xff00 | marker, 0); h.writeUInt16BE(b.length + 2, 2); return Buffer.concat([h, b]); };
const here = { latitude: '12.9716', longitude: '77.5946', accuracy: '18' };
type PunchOpts = { kind?: 'IN' | 'OUT'; photo?: Buffer | null; token?: string; fields?: Record<string, string>; location?: 'here' | 'denied' | 'none' };
async function punchAs(c: Client, o: PunchOpts = {}) {
  const kind = o.kind ?? 'IN';
  const token = o.token ?? (await c.post('/attendance/capture', { kind })).body.token;
  let r = c.upload(`/attendance/${kind === 'IN' ? 'punch-in' : 'punch-out'}`).field('token', token).field('tz', 'UTC');
  const loc = o.location ?? 'here';
  if (loc === 'here') { for (const [k, v] of Object.entries(here)) r = r.field(k, v); r = r.field('locationAge', '1200'); }
  if (loc === 'denied') r = r.field('locationError', 'denied');
  for (const [k, v] of Object.entries(o.fields ?? {})) r = r.field(k, v);
  if (o.photo !== null) r = r.attach('photo', o.photo ?? jpeg(), { filename: 'punch.jpg', contentType: 'image/jpeg' });
  return r.then((x) => x);
}
const files = () => readdirSync(config.uploadDir).length;
const clearDay = () => prisma.attendance.deleteMany({});

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id); adminId = a.id; admin = await signIn(a);
  manager = await signIn(await makeUser('Mo Manager', R.manager.id));
  const role = async (name: string, type: 'SALES' | 'DEVELOPER', permissions: Permission[]) => { const r = await admin.post('/roles', { name, description: '', type, permissions }); expect(r.status, r.text).toBe(201); return r.body.id as string; };
  salesRole = await role('Sales Executive', 'SALES', SALES);
  const devRole = await role('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view']);
  const s1 = await makeUser('Sam Sales', salesRole); samId = s1.id; sam = await signIn(s1);
  const s2 = await makeUser('Sara Sales', salesRole); saraId = s2.id; sara = await signIn(s2);
  const d1 = await makeUser('Dev Dana', devRole); devId = d1.id; dev = await signIn(d1);
  await dayIsOver();
});
/** Working hours that ended at 00:01, so punching out is allowed whenever the tests run. */
const dayIsOver = (timeZone = 'UTC') => { const value = { start: '00:00', end: '00:01', timeZone }; return prisma.setting.upsert({ where: { key: 'attendance.hours' }, create: { key: 'attendance.hours', value }, update: { value } }); };

describe('punch in and out', () => {
  beforeEach(clearDay);

  it('records the day with server times, a photo and the location, and refuses duplicates', async () => {
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ date: today(), state: 'not_started', record: null, canPunchIn: true, canPunchOut: false });
    const before = Date.now();
    // A time sent by the device is ignored: the server's clock decides.
    const r = await punchAs(sam, { fields: { punchInAt: '2020-01-01T00:00:00Z' } });
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ date: today(), state: 'working', punchOutAt: null, verification: 'verified', user: { id: samId } });
    expect(new Date(r.body.punchInAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(r.body.punches).toEqual([expect.objectContaining({ kind: 'IN', latitude: 12.9716, longitude: 77.5946, accuracy: 18, locationError: null, photoUrl: expect.stringMatching(/^\/api\/attendance\/punches\/.+\/photo$/) })]);
    expect(r.body.punches[0]).not.toHaveProperty('photoKey');
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'working', canPunchIn: false, canPunchOut: true });

    expect((await punchAs(sam)).body.error.code).toBe('ALREADY_PUNCHED_IN');
    // A token for punching in cannot be used to punch out.
    const inToken = (await sam.post('/attendance/capture', { kind: 'IN' })).body.token;
    expect((await punchAs(sam, { kind: 'OUT', token: inToken })).body.error.code).toBe('CAPTURE_INVALID');

    const out = await punchAs(sam, { kind: 'OUT', location: 'denied' });
    expect(out.status, out.text).toBe(200);
    expect(out.body).toMatchObject({ state: 'completed', verification: 'location_missing', workedMinutes: expect.any(Number) });
    expect(out.body.punches).toEqual([expect.objectContaining({ kind: 'IN' }), expect.objectContaining({ kind: 'OUT', latitude: null, locationError: 'denied' })]);
    expect((await punchAs(sam, { kind: 'OUT' })).body.error.code).toBe('NOT_PUNCHED_IN');
    const again = await punchAs(sam);
    expect([again.status, again.body.error.code, again.body.error.message]).toEqual([409, 'ATTENDANCE_DONE', "You have already completed today's attendance."]);
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'completed', canPunchIn: false, canPunchOut: false });
    expect((await sam.get('/attendance/me/history')).body).toMatchObject({ total: 1, items: [expect.objectContaining({ date: today(), state: 'completed' })] });

    // The audit log says whether the location was captured, never where the person was.
    const logs = await prisma.auditLog.findMany({ where: { entityType: 'Attendance' }, orderBy: { createdAt: 'asc' } });
    expect(logs.map((l) => [l.action, l.details])).toEqual([['attendance.punch_in', { Location: 'Captured' }], ['attendance.punch_out', { Location: 'Location permission denied' }]]);
    expect(JSON.stringify(logs)).not.toContain('12.97');
  });

  it('refuses missing, saved, invalid or late photos and bad locations, keeping no file', async () => {
    const n = files();
    const code = async (o: PunchOpts) => { const r = await punchAs(sam, o); return `${r.status} ${r.body.error?.code}`; };
    expect(await code({ photo: null })).toBe('422 PHOTO_REQUIRED');
    expect(await code({ photo: jpeg().subarray(0, 4000) })).toBe('422 PHOTO_INVALID'); // cut off on the way
    expect(await code({ photo: Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(5000)]) })).toBe('422 PHOTO_INVALID');
    expect(await code({ photo: jpeg({ size: 100 }) })).toBe('422 PHOTO_INVALID');
    expect(await code({ photo: jpeg({ w: 40, h: 30 }) })).toBe('422 PHOTO_INVALID');
    expect(await code({ photo: jpeg({ size: 3 * 1024 * 1024 }) })).toBe('422 PHOTO_INVALID');
    expect(await code({ token: captureToken(samId, 'IN', new Date(Date.now() - 10 * 60_000)).token })).toBe('422 CAPTURE_EXPIRED');
    expect(await code({ token: captureToken(saraId, 'IN').token })).toBe('422 CAPTURE_INVALID');
    const t = captureToken(samId, 'IN').token;
    expect(await code({ token: `${t.split('.')[0]}x.${t.split('.')[1]}` })).toBe('422 CAPTURE_INVALID');
    expect(await code({ location: 'none' })).toBe('400 VALIDATION');
    expect(await code({ location: 'none', fields: { latitude: '12.9' } })).toBe('400 VALIDATION');
    expect(await code({ location: 'none', fields: { latitude: '95', longitude: '10', locationAge: '0' } })).toBe('400 VALIDATION');
    expect(await code({ location: 'none', fields: { ...here, locationAge: String(20 * 60_000) } })).toBe('422 LOCATION_STALE');
    expect(await code({ location: 'none', fields: { locationError: 'teleported' } })).toBe('400 VALIDATION');
    expect((await sam.upload('/attendance/punch-in').field('token', t).field('tz', 'Mars/Base').field('locationError', 'denied').attach('photo', jpeg(), 'p.jpg')).status).toBe(400);
    expect(files()).toBe(n);
    expect(await prisma.attendance.count()).toBe(0);
  });

  it('judges the location by its age, never by the time on the device', async () => {
    const stale = async (age: unknown) => { const r = await punchAs(sam, { location: 'none', fields: { ...here, locationAge: String(age) } }); await clearDay(); return [r.status, r.body.error?.code ?? null]; };
    expect(await stale(0)).toEqual([201, null]);
    expect(await stale(4 * 60_000)).toEqual([201, null]);
    expect(await stale(5 * 60_000 + 1000)).toEqual([422, 'LOCATION_STALE']);
    expect(await stale(3 * 24 * HOUR)).toEqual([422, 'LOCATION_STALE']);
    // A reading cannot come from the future.
    expect(await stale(-60_000)).toEqual([400, 'VALIDATION']);
    expect(await stale('soon')).toEqual([400, 'VALIDATION']);

    // The reading's time is kept on the server's clock, and so is the punch.
    const before = Date.now();
    const r = await punchAs(sam, { location: 'none', fields: { ...here, locationAge: '30000' } });
    expect(r.status, r.text).toBe(201);
    expect(Math.abs(Date.parse(r.body.punches[0].locatedAt) - (before - 30_000))).toBeLessThan(5_000);
    expect(Math.abs(Date.parse(r.body.punchInAt) - before)).toBeLessThan(5_000);
    await clearDay();

    // A page opened before the update still sends a time. It is not trusted, whatever it says: reloading is asked for.
    for (const off of [-20, 0, 20]) {
      const old = await punchAs(sam, { location: 'none', fields: { ...here, locatedAt: new Date(Date.now() + off * 60_000).toISOString() } });
      expect([old.status, old.body.error.message]).toEqual([400, 'This page is out of date. Reload it, then try again.']);
    }
    expect(await prisma.attendance.count()).toBe(0);
  });

  it('accepts an iPhone photo and stores it without its metadata, the right way up', async () => {
    const stored = async (photo: Buffer) => {
      const r = await punchAs(sam, { photo });
      expect(r.status, r.text).toBe(201);
      const shown = await sam.get(r.body.punches[0].photoUrl.replace('/api', '')).buffer(true).parse((res, cb) => { const l: Buffer[] = []; res.on('data', (c: Buffer) => l.push(c)); res.on('end', () => cb(null, Buffer.concat(l))); });
      expect([shown.status, shown.headers['content-type']]).toEqual([200, 'image/jpeg']);
      const p = await prisma.attendancePunch.findFirstOrThrow({ where: { attendanceId: r.body.id } });
      expect(p.photoSize).toBe((shown.body as Buffer).length);
      await clearDay();
      return shown.body as Buffer;
    };
    // An Android photo (no Exif) is kept byte for byte; an iPhone's upright one becomes the same thing.
    expect((await stored(jpeg())).equals(jpeg())).toBe(true);
    expect((await stored(jpeg({ exif: exifBlock(1) }))).equals(jpeg())).toBe(true);
    // One that must be turned keeps that, in either byte order, and nothing else: no phone, place or small copy.
    for (const [o, order] of [[6, 'MM'], [3, 'II'], [8, 'MM'], [2, 'II'], [5, 'MM']] as const) {
      const got = await stored(jpeg({ exif: exifBlock(o, order) }));
      expect(got.subarray(2, 38).toString('hex')).toBe(`ffe10022457869660000${'4d4d002a0000000800010112000300000001000'}${o}000000000000`);
      expect(Buffer.concat([got.subarray(0, 2), got.subarray(38)]).equals(jpeg())).toBe(true);
    }
    // Damaged Exif, comments, other blocks and pictures added after the end go too; the colour profile stays.
    const profile = segment(0xe2, 'ICC_PROFILE\0\x01\x01Display P3');
    const got = await stored(jpeg({ exif: Buffer.concat([Buffer.from('Exif\0\0MM', 'latin1'), Buffer.alloc(40, 0xff)]), extra: [segment(0xe1, 'http://ns.adobe.com/xap/1.0/\0GPS'), segment(0xe2, 'MPF\0GPS'), profile, segment(0xfe, 'GPS')], after: jpeg({ exif: exifBlock(1) }) }));
    expect(got.equals(jpeg({ extra: [profile] }))).toBe(true);
  });

  it('keeps photos encrypted on disk and shows them only to their owner and Admin', async () => {
    const photo = jpeg({ size: 4000 });
    const r = await punchAs(sam, { photo });
    const p = await prisma.attendancePunch.findFirstOrThrow({ where: { attendanceId: r.body.id } });
    const onDisk = readFileSync(path.join(config.uploadDir, p.photoKey));
    expect(onDisk.subarray(0, 3).toString('hex')).not.toBe('ffd8ff');
    expect(onDisk.includes(photo.subarray(0, 200))).toBe(false);
    const url = r.body.punches[0].photoUrl.replace(/^\/api/, '');
    for (const c of [sam, admin]) {
      const g = await c.get(url).buffer(true);
      expect([g.status, g.headers['content-type'], g.headers['cache-control']]).toEqual([200, 'image/jpeg', 'private, no-store']);
      expect(Buffer.compare(g.body as Buffer, photo)).toBe(0);
    }
    for (const c of [sara, manager, dev]) expect((await c.get(url)).status).toBe(404);
    expect((await sam.get('/attendance/punches/nope/photo')).status).toBe(404);
  });

  it('lets only one of two simultaneous punch-ins through', async () => {
    const n = files();
    const [a, b] = await Promise.all([punchAs(sam), punchAs(sam)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await prisma.attendance.count({ where: { userId: samId } })).toBe(1);
    expect(files()).toBe(n + 1);
  });

  it('leaves a day never punched out as incomplete and lets the next day start', async () => {
    const yesterday = addDays(today(), -1);
    await prisma.attendance.create({ data: { userId: samId, date: asDate(yesterday), timeZone: 'UTC', punchInAt: new Date(Date.now() - 22 * HOUR), punches: { create: { kind: 'IN', photoKey: 'old-photo', photoSize: 1, photoSha256: 'x', locationError: 'denied' } } } });
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'not_started', canPunchIn: true });
    const out = await punchAs(sam, { kind: 'OUT' });
    expect([out.status, out.body.error.code]).toEqual([409, 'PUNCH_IN_EXPIRED']);
    expect((await punchAs(sam)).status).toBe(201);
    const hist = (await sam.get('/attendance/me/history')).body.items;
    expect(hist.map((x: { date: string; state: string; workedMinutes: number | null }) => [x.date, x.state, x.workedMinutes === null])).toEqual([[today(), 'working', false], [yesterday, 'incomplete', true]]);
  });

  it('keeps a night shift open across midnight until it is punched out', async () => {
    const yesterday = addDays(today(), -1);
    await prisma.attendance.create({ data: { userId: samId, date: asDate(yesterday), timeZone: 'UTC', punchInAt: new Date(Date.now() - 3 * HOUR), punches: { create: { kind: 'IN', photoKey: 'night-photo', photoSize: 1, photoSha256: 'x', locationError: 'denied' } } } });
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'working', canPunchIn: false, canPunchOut: true, record: { date: yesterday } });
    expect((await punchAs(sam)).body.error.code).toBe('ALREADY_PUNCHED_IN');
    const out = await punchAs(sam, { kind: 'OUT' });
    expect(out.body).toMatchObject({ date: yesterday, state: 'completed', workedMinutes: expect.any(Number) });
    expect(out.body.workedMinutes).toBeGreaterThanOrEqual(179);
  });
});

describe('office area (geofence)', () => {
  const office = { latitude: 12.9716, longitude: 77.5946 };
  /** A reading at a given place, with a given precision, taken just now. */
  const at = (latitude: number, longitude: number, accuracy: number | null = 15) => ({
    latitude: String(latitude), longitude: String(longitude), locationAge: '0', ...(accuracy === null ? {} : { accuracy: String(accuracy) }),
  });
  const near = at(12.9725, 77.5946); // about 100 m north
  const far = at(12.99, 77.5946); // about 2 km north
  const removeOffice = () => prisma.setting.deleteMany({ where: { key: 'attendance.office' } });
  beforeAll(async () => { await removeOffice(); await clearDay(); });
  afterAll(removeOffice);

  it('measures distances on the Earth correctly', () => {
    expect(Math.round(distanceMetres({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 }))).toBe(111_195);
    expect(Math.round(distanceMetres(office, { latitude: 12.9725, longitude: 77.5946 }))).toBe(100);
    expect(distanceMetres(office, office)).toBe(0);
  });

  it('lets only Admin read and change the office location, validates it, and never sends it to others', async () => {
    expect((await admin.get('/attendance/office')).body).toEqual({ office: null, limits: { radiusMin: 50, radiusMax: 5000, accuracyMin: 50, accuracyMax: 300, maxAccuracy: 100 } });
    for (const c of [sam, manager, dev]) {
      expect((await c.get('/attendance/office')).status).toBe(403);
      expect((await c.put('/attendance/office', { ...office, radius: 200 })).status).toBe(403);
    }
    const bad = async (body: object, field: string) => { const r = await admin.put("/attendance/office", body); expect(r.status, r.text).toBe(400); expect(r.body.error.details, r.text).toHaveProperty(field); };
    await bad({ ...office, radius: 10 }, 'radius');
    await bad({ ...office, radius: 9000 }, 'radius');
    await bad({ ...office, radius: 120.5 }, 'radius');
    await bad({ latitude: 95, longitude: 77.5, radius: 200 }, 'latitude');
    await bad({ latitude: 12.9, longitude: 'east', radius: 200 }, 'longitude');
    expect((await admin.put('/attendance/office', { ...office, radius: 200, enforce: false })).status).toBe(400);
    expect(await prisma.setting.count({ where: { key: 'attendance.office' } })).toBe(0);

    const r = await admin.put('/attendance/office', { latitude: 12.97160004, longitude: 77.5946, radius: 200 });
    expect(r.status, r.text).toBe(200);
    expect(r.body.office).toMatchObject({ latitude: 12.9716, longitude: 77.5946, radius: 200, updatedBy: { name: 'Ada Admin' } });
    expect((await admin.get('/attendance/office')).body.office).toEqual(r.body.office);
    expect(await prisma.auditLog.findFirst({ where: { action: 'attendance.office' }, orderBy: { createdAt: 'desc' }, select: { details: true } })).toMatchObject({ details: { 'Office location': 'Set', 'Radius (m)': { from: null, to: 200 } } });
    // Settings that every signed-in person receives do not include it, and a Sales Executive learns only the radius.
    for (const c of [sam, manager, dev, admin]) expect(JSON.stringify((await c.get('/auth/me')).body)).not.toContain('77.5946');
    const mine = (await sam.get('/attendance/me?tz=UTC')).body;
    expect(mine.geofence).toEqual({ radius: 200, maxAccuracy: 100 });
    expect(JSON.stringify(mine)).not.toContain('77.5946');
    // The general settings screen cannot write it either.
    expect((await admin.put('/settings', { 'attendance.office': { latitude: 0, longitude: 0, radius: 5000 } })).body).not.toHaveProperty('attendance.office');
    expect((await admin.get('/attendance/office')).body.office.latitude).toBe(12.9716);
  });

  it('accepts punches in and out only within the radius, with a usable reading', async () => {
    await admin.put('/attendance/office', { ...office, radius: 200 });
    await clearDay();
    const n = files();
    const refused = async (o: PunchOpts, code: string, ...says: string[]) => {
      const r = await punchAs(sam, o);
      expect(r.status, r.text).toBe(422);
      expect(r.body.error.code).toBe(code);
      for (const s of says) expect(r.body.error.message).toContain(s);
    };
    await refused({ location: 'denied' }, 'LOCATION_REQUIRED', 'Allow location', 'within 200 m of the office');
    await refused({ location: 'none', fields: { locationError: 'unavailable' } }, 'LOCATION_REQUIRED', 'could not be found', '200 m');
    await refused({ location: 'none', fields: at(12.9716, 77.5946, 500) }, 'LOCATION_INACCURATE', 'about 500 m', 'within 100 m');
    await refused({ location: 'none', fields: at(12.9716, 77.5946, null) }, 'LOCATION_INACCURATE', 'precise');
    await refused({ location: 'none', fields: far }, 'OUTSIDE_OFFICE', 'about 2.0 km from the office', 'only within 200 m');
    await refused({ location: 'none', fields: at(12.9736, 77.5946) }, 'OUTSIDE_OFFICE', 'about 220 m');
    expect(files()).toBe(n); // no photo kept from a refused punch
    expect(await prisma.attendance.count()).toBe(0);

    // The pre-check gives the screen the same answer, without the office's position.
    expect((await sam.post('/attendance/location-check', { latitude: 12.99, longitude: 77.5946, accuracy: 15 })).body).toEqual({ required: true, inside: false, accurate: true, distance: 2046, radius: 200, maxAccuracy: 100, needed: 100 });
    expect((await sam.post('/attendance/location-check', { latitude: 12.9725, longitude: 77.5946, accuracy: 300 })).body).toMatchObject({ inside: true, accurate: false, distance: 100 });
    for (const c of [admin, manager]) expect((await c.post('/attendance/location-check', { latitude: 1, longitude: 1, accuracy: 5 })).status).toBe(403);

    const r = await punchAs(sam, { location: 'none', fields: near });
    expect(r.status, r.text).toBe(201);
    expect(await prisma.auditLog.findFirst({ where: { action: 'attendance.punch_in' }, orderBy: { createdAt: 'desc' }, select: { details: true } })).toMatchObject({ details: { Location: 'Within the office area (about 100 m from it)' } });
    // Punching out is held to the same rule.
    await refused({ kind: 'OUT', location: 'none', fields: far }, 'OUTSIDE_OFFICE', 'only within 200 m');
    await refused({ kind: 'OUT', location: 'denied' }, 'LOCATION_REQUIRED');
    expect((await sam.get('/attendance/me?tz=UTC')).body.state).toBe('working');
    expect((await punchAs(sam, { kind: 'OUT', location: 'none', fields: near })).status).toBe(200);
    expect(files()).toBe(n + 2);

    // A wider radius takes effect for the next punch.
    await admin.put('/attendance/office', { ...office, radius: 3000 });
    await clearDay();
    expect((await punchAs(sara, { location: 'none', fields: far })).status).toBe(201);
  });

  it('keeps the required accuracy apart from the radius: 100 m until Admin changes it, within limits', async () => {
    await removeOffice();
    const put = (b: object) => admin.put('/attendance/office', b);
    // A page opened before the setting existed does not send it: the standard applies, then whatever is set stays.
    expect((await put({ ...office, radius: 5000 })).body.office).toMatchObject({ radius: 5000, maxAccuracy: 100 });
    for (const maxAccuracy of [49, 301, 120.5, '250', null]) { const r = await put({ ...office, radius: 5000, maxAccuracy }); expect(r.status, String(maxAccuracy)).toBe(400); expect(r.body.error.details).toHaveProperty('maxAccuracy'); }
    for (const c of [sam, manager, dev]) expect((await c.put('/attendance/office', { ...office, radius: 5000, maxAccuracy: 250 })).status).toBe(403);
    expect((await admin.get('/attendance/office')).body.office.maxAccuracy).toBe(100);
    expect((await put({ ...office, radius: 5000, maxAccuracy: 250 })).body.office).toMatchObject({ radius: 5000, maxAccuracy: 250 });
    expect((await prisma.auditLog.findFirst({ where: { action: 'attendance.office' }, orderBy: { createdAt: 'desc' }, select: { details: true } }))!.details).toEqual({ 'Required accuracy (m)': { from: 100, to: 250 } });
    expect((await put({ ...office, radius: 4000 })).body.office).toMatchObject({ radius: 4000, maxAccuracy: 250 });
    expect((await sam.get('/attendance/me?tz=UTC')).body.geofence).toEqual({ radius: 4000, maxAccuracy: 250 });
    // An office saved before the setting existed, and a damaged value, both mean the standard.
    for (const x of [{}, { maxAccuracy: 99_999 }, { maxAccuracy: 'any' }]) {
      await prisma.setting.update({ where: { key: 'attendance.office' }, data: { value: { ...office, radius: 5000, ...x } } });
      expect((await admin.get('/attendance/office')).body.office).toMatchObject({ radius: 5000, maxAccuracy: 100 });
    }
  });

  it('accepts a laptop reading only as far as Admin allows, and only when it is inside the area even at its worst', async () => {
    const check = async (metresNorth: number, accuracy: number) => (await sam.post('/attendance/location-check', { latitude: office.latitude + metresNorth / 111_195, longitude: office.longitude, accuracy })).body;
    const laptop = (metresNorth: number, accuracy: number) => ({ location: 'none' as const, fields: at(office.latitude + metresNorth / 111_195, office.longitude, accuracy) });
    // A wide radius alone never makes an imprecise reading good enough.
    await admin.put('/attendance/office', { ...office, radius: 5000, maxAccuracy: 100 }); await clearDay();
    expect((await punchAs(sam, laptop(369, 212))).body.error).toMatchObject({ code: 'LOCATION_INACCURATE', message: expect.stringContaining('about 210 m; within 100 m is needed') });
    await admin.put('/attendance/office', { ...office, radius: 5000, maxAccuracy: 250 });
    expect(await check(369, 212)).toEqual({ required: true, inside: true, accurate: true, distance: 369, radius: 5000, maxAccuracy: 250, needed: 250 });
    expect(await check(369, 251)).toMatchObject({ accurate: false, needed: 250 });
    expect(await check(4850, 212)).toMatchObject({ inside: true, accurate: false, needed: 150 }); // could be outside
    expect(await check(4850, 150)).toMatchObject({ inside: true, accurate: true });
    expect(await check(4990, 100)).toMatchObject({ inside: true, accurate: true, needed: 100 }); // as before for precise readings
    expect(await check(5100, 20)).toMatchObject({ inside: false, accurate: true });
    expect(await check(0, 0)).toMatchObject({ accurate: false }); // "0" is a device that does not know
    expect((await punchAs(sam, laptop(0, 0))).body.error.code).toBe('LOCATION_INACCURATE');
    expect((await punchAs(sam, laptop(4850, 212))).body.error).toMatchObject({ code: 'LOCATION_INACCURATE', message: expect.stringContaining('within 150 m') });
    expect((await punchAs(sam, laptop(5100, 212))).body.error.code).toBe('OUTSIDE_OFFICE');
    expect(await prisma.attendance.count()).toBe(0);
    const r = await punchAs(sam, laptop(369, 212));
    expect(r.status, r.text).toBe(201);
    expect(r.body.punches[0]).toMatchObject({ accuracy: 212, locationError: null });
    expect((await punchAs(sam, { kind: 'OUT', ...laptop(369, 260) })).body.error.code).toBe('LOCATION_INACCURATE');
    expect((await punchAs(sam, { kind: 'OUT', ...laptop(369, 139) })).status).toBe(200);
  });

  it('notes in the log why a location failed, without the position or a name', async () => {
    await admin.put('/attendance/office', { ...office, radius: 5000, maxAccuracy: 100 }); await clearDay();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await punchAs(sam, { location: 'none', fields: at(12.9749, 77.5946, 212) });
      await punchAs(sam, { location: 'denied' });
      await punchAs(sam, { location: 'none', fields: { ...at(12.9749, 77.5946, 12), locationAge: '400000' } });
      const report = { reason: 'inaccurate', accuracy: 139, firstAccuracy: 212, needed: 100, distance: 367, readings: 5, seconds: 25 };
      expect((await sam.post('/attendance/location-report', report)).status).toBe(204);
      expect((await sam.post('/attendance/location-report', { reason: 'denied', readings: 0, seconds: 1 })).status).toBe(204);
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([
        expect.stringContaining('punch-in refused: reason=LOCATION_INACCURATE accuracy=212 needed=100 distance=367 radius=5000 age=0 '),
        expect.stringContaining('punch-in refused: reason=LOCATION_REQUIRED error=denied radius=5000 '),
        expect.stringMatching(/reason=LOCATION_STALE .* age=40\d /),
        expect.stringContaining('location not confirmed: reason=inaccurate accuracy=139 firstAccuracy=212 needed=100 distance=367 readings=5 seconds=25 '),
        expect.stringContaining('location not confirmed: reason=denied readings=0 seconds=1 '),
      ]);
      for (const l of lines) { expect(l).toContain(`user=${samId}`); expect(l).not.toMatch(/12\.97|77\.59|Sam/); }
      // Accepted punches are not noted; only employees report; nothing else can be written into the log.
      log.mockClear();
      expect((await punchAs(sam, { location: 'none', fields: near })).status).toBe(201);
      for (const c of [admin, manager]) expect((await c.post('/attendance/location-report', report)).status).toBe(403);
      for (const bad of [{ ...report, reason: 'x\n[payments] forged' }, { ...report, note: 'hello' }, { ...report, readings: 'many' }]) expect((await sam.post('/attendance/location-report', bad)).status).toBe(400);
      expect(log).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36')).toBe('Windows Chrome/140');
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0')).toBe('Windows Edg/140');
    expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('iOS Safari/18');
    expect(deviceName('evil" user=1\n[x]')).toBe('unknown device');
  });

  it('leaves days recorded before the office was set exactly as they were', async () => {
    await removeOffice(); await clearDay();
    expect((await punchAs(sam, { location: 'denied' })).status).toBe(201); // no office set: allowed, flagged
    const before = await prisma.attendance.findMany({ include: { punches: true } });
    await admin.put('/attendance/office', { ...office, radius: 200 });
    expect(await prisma.attendance.findMany({ include: { punches: true } })).toEqual(before);
    const list = (await admin.get(`/attendance?tz=UTC&userId=${samId}`)).body;
    expect(list.items[0]).toMatchObject({ state: 'working', record: { verification: 'location_missing' } });
    // ... and that day is closed under the new rule.
    expect((await punchAs(sam, { kind: 'OUT', location: 'denied' })).body.error.code).toBe('LOCATION_REQUIRED');
    expect((await punchAs(sam, { kind: 'OUT', location: 'none', fields: near })).status).toBe(200);
  });
});

describe('punch-in time rules', () => {
  const IST = 'Asia/Kolkata';
  /** An exact moment on the clock in India (UTC+5:30). */
  const ist = (day: string, time: string) => new Date(`${day}T${time}+05:30`);
  const authOf = (userId: string, name: string) => ({ userId, name, roleKey: null, roleType: 'SALES' }) as unknown as Parameters<typeof punch>[0];
  const adminAuth = () => ({ userId: adminId, name: 'Ada Admin', roleKey: 'ADMIN', roleType: 'GENERAL' }) as unknown as Parameters<typeof createRule>[0];
  const punchAt = (userId: string, now: Date, kind: 'IN' | 'OUT' = 'IN', tz = IST) =>
    punch(authOf(userId, 'Sam Sales'), kind, { token: captureToken(userId, kind, now).token, tz, location: null, locationError: 'denied' }, jpeg(), now);
  const rule = (startDate: string, onTimeUntil = '09:05', lateUntil = '09:30', tz = 'UTC') => ({ startDate, onTimeUntil, lateUntil, tz });
  const clear = async () => { await clearDay(); await prisma.attendanceRule.deleteMany({}); await dayIsOver(); };
  /** A day already in the records, punched in at a UTC wall-clock time. */
  const day = (userId: string, date: string, time: string, extra: object = {}) =>
    prisma.attendance.create({ data: { userId, date: asDate(date), timeZone: 'UTC', punchInAt: new Date(`${date}T${time}Z`), ...extra } });
  const result = async (id: string) => { const r = await prisma.attendance.findUniqueOrThrow({ where: { id } }); return [r.timing, r.onTimeUntil, r.lateUntil]; };
  beforeEach(clear);
  afterAll(clear);

  it('marks on time up to 9:05, late up to 9:30 and half day after, by the minute, and keeps it at punch-out', async () => {
    await dayIsOver(IST);
    const cases = [['00:10:00', 'ON_TIME'], ['09:04:59', 'ON_TIME'], ['09:05:00', 'ON_TIME'], ['09:05:59', 'ON_TIME'], ['09:06:00', 'LATE'], ['09:30:59', 'LATE'], ['09:31:00', 'HALF_DAY'], ['18:00:00', 'HALF_DAY']] as const;
    for (const [i, [time, want]] of cases.entries()) {
      const d = addDays('2026-06-01', i), r = await punchAt(samId, ist(d, time));
      expect([time, r.date, r.timing, r.onTimeUntil, r.lateUntil]).toEqual([time, d, want, '09:05', '09:30']);
      expect((await punchAt(samId, ist(d, '19:00:00'), 'OUT')).timing).toBe(want);
    }
    expect(await prisma.attendance.count()).toBe(cases.length);
    // The employee sees the same result, on any device.
    expect((await sam.get('/attendance/me/history')).body.items[0]).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:05', lateUntil: '09:30' });
  });

  it('uses the newest rule that has started, on the company\'s clock', async () => {
    await dayIsOver(IST);
    const now = ist('2026-06-01', '12:00:00');
    await createRule(adminAuth(), rule('2026-06-01', '10:00', '10:30', 'America/New_York'), now); // the time zone Admin's own device sends is not used
    await createRule(adminAuth(), rule('2026-06-03', '08:00', '08:15', IST), now);
    expect((await punchAt(samId, ist('2026-06-02', '09:50:00'))).timing).toBe('ON_TIME');
    expect((await punchAt(samId, ist('2026-06-03', '08:10:00'))).timing).toBe('LATE');
    // A phone set to London time (04:20 there) is still judged by the office clock.
    expect(await punchAt(samId, ist('2026-06-04', '08:50:00'), 'IN', 'Europe/London')).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '08:00' });
  });

  it('lets only Admin manage the rules, and refuses times and days that make no sense', async () => {
    const t = today();
    for (const c of [sam, manager, dev]) {
      expect((await c.get('/attendance/rules?tz=UTC')).status).toBe(403);
      expect((await c.post('/attendance/rules', rule(t))).status).toBe(403);
      expect((await c.put('/attendance/rules/x', rule(t))).status).toBe(403);
      expect((await c.delete('/attendance/rules/x?tz=UTC')).status).toBe(403);
    }
    expect((await admin.get('/attendance/rules?tz=UTC')).body).toEqual({ rules: [], standard: { onTimeUntil: '09:05', lateUntil: '09:30' }, today: t, timeZone: 'UTC' });
    const bad = async (body: object, field: string) => { const r = await admin.post('/attendance/rules', body); expect(r.status, r.text).toBe(400); expect(r.body.error.details, r.text).toHaveProperty(field); };
    await bad(rule(t, '09:30', '09:05'), 'lateUntil');
    await bad(rule(t, '09:05', '09:05'), 'lateUntil');
    await bad(rule(t, '9:05'), 'onTimeUntil');
    await bad(rule(t, '09:05', '24:10'), 'lateUntil');
    await bad(rule('2026-02-30'), 'startDate');
    await bad(rule(addDays(t, -1)), 'startDate');
    const a = await admin.post('/attendance/rules', rule(t, '09:15', '09:45'));
    expect(a.status, a.text).toBe(201);
    await bad(rule(t), 'startDate'); // one rule per start day
    const id = a.body.rules[0].id;
    expect((await admin.put(`/attendance/rules/${id}`, rule(addDays(t, 2)))).body.error.details).toHaveProperty('startDate');
    const next = (await admin.post('/attendance/rules', rule(addDays(t, 5), '08:00', '08:30'))).body.rules[0];
    expect(next).toMatchObject({ startDate: addDays(t, 5), state: 'upcoming' });
    const moved = await admin.put(`/attendance/rules/${next.id}`, rule(addDays(t, 7), '08:10', '08:30'));
    expect(moved.body.rules.map((r: { state: string; startDate: string }) => [r.state, r.startDate])).toEqual([['upcoming', addDays(t, 7)], ['in_force', t]]);
    // A rule replaced by a newer one applies to no day any more.
    const old = await prisma.attendanceRule.create({ data: { startDate: asDate(addDays(t, -9)), onTimeUntil: '09:00', lateUntil: '09:10', timeZone: 'UTC' } });
    expect((await admin.put(`/attendance/rules/${old.id}`, rule(addDays(t, -9)))).body.error.code).toBe('RULE_ENDED');
    expect((await admin.delete(`/attendance/rules/${next.id}?tz=UTC`)).body.rules).toHaveLength(2);
    expect((await admin.delete(`/attendance/rules/${next.id}?tz=UTC`)).status).toBe(404);
    const actions = await prisma.auditLog.findMany({ where: { action: { startsWith: 'attendance.rule' } }, orderBy: { createdAt: 'desc' }, take: 2, select: { action: true, details: true } });
    expect(actions[0]!.action).toBe('attendance.rule_delete');
    expect(actions[1]).toMatchObject({ action: 'attendance.rule_update', details: { 'On time until': { from: '08:00', to: '08:10' } } });
  });

  it('works today out again when the rules change, and never touches earlier days', async () => {
    const t = today(), std = { onTimeUntil: '09:05', lateUntil: '09:30' };
    const now = await day(samId, t, '09:20:00', { timing: 'LATE', ...std });
    const past = await day(samId, addDays(t, -1), '09:20:00', { timing: 'LATE', ...std });
    const before = await day(saraId, addDays(t, -3), '09:20:00'); // from before time rules existed
    const earlier = await prisma.attendance.findMany({ where: { id: { in: [past.id, before.id] } }, orderBy: { id: 'asc' } });

    const id = (await admin.post('/attendance/rules', rule(t, '09:25', '09:40'))).body.rules[0].id;
    expect(await result(now.id)).toEqual(['ON_TIME', '09:25', '09:40']);
    await admin.put(`/attendance/rules/${id}`, rule(t, '09:00', '09:10'));
    expect(await result(now.id)).toEqual(['HALF_DAY', '09:00', '09:10']);
    await admin.post('/attendance/rules', rule(addDays(t, 1), '11:00', '12:00')); // tomorrow's rule: not today's concern
    expect(await result(now.id)).toEqual(['HALF_DAY', '09:00', '09:10']);
    await admin.delete(`/attendance/rules/${id}?tz=UTC`);
    expect(await result(now.id)).toEqual(['LATE', '09:05', '09:30']); // the standard times again
    expect(await prisma.attendance.findMany({ where: { id: { in: [past.id, before.id] } }, orderBy: { id: 'asc' } })).toEqual(earlier);
    expect((await admin.get(`/attendance?tz=UTC&from=${addDays(t, -3)}&to=${addDays(t, -3)}&userId=${saraId}`)).body.items[0].record.timing).toBeNull();
    // Times, photos and hours are not part of the calculation.
    expect((await prisma.attendance.findUniqueOrThrow({ where: { id: now.id } })).punchInAt).toEqual(now.punchInAt);
  });

  it('leaves no day on old times when punches and a rule change happen together, and no duplicates', async () => {
    const t = today();
    const results = await Promise.all([punchAs(sam), admin.post('/attendance/rules', rule(t, '10:01', '10:02')), punchAs(sara), punchAs(sam)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 409]);
    const rows = await prisma.attendance.findMany();
    expect(rows.map((r) => [r.onTimeUntil, r.lateUntil])).toEqual([['10:01', '10:02'], ['10:01', '10:02']]);
  });

  it('filters by employee, result, status and dates, with matching figures', async () => {
    const t = today(), y = addDays(t, -1), out = (d: string) => ({ punchOutAt: new Date(`${d}T23:59:00Z`) });
    await day(samId, y, '09:00:00', { timing: 'ON_TIME', ...out(y) });
    await day(saraId, y, '09:20:00', { timing: 'LATE', ...out(y) });
    await day(samId, t, '10:00:00', { timing: 'HALF_DAY', ...out(t) });
    const list = async (q: string) => { const r = await admin.get(`/attendance?tz=UTC&${q}`); expect(r.status, r.text).toBe(200); return { got: r.body.items.map((x: { date: string; user: { id: string } }) => [x.date === t ? 't' : 'y', x.user.id === samId ? 'sam' : 'sara'].join(':')), ...r.body }; };
    const range = `from=${y}&to=${t}`;
    expect((await list(range)).timings).toEqual({ ON_TIME: 1, LATE: 1, HALF_DAY: 1 });
    expect((await list(`${range}&timing=ON_TIME`)).got).toEqual(['y:sam']);
    expect((await list(`${range}&timing=LATE`)).got).toEqual(['y:sara']);
    expect((await list(`${range}&timing=HALF_DAY`)).got).toEqual(['t:sam']);
    expect((await list(`${range}&timing=HALF_DAY&userId=${saraId}`)).got).toEqual([]);
    expect((await list(`from=${t}&to=${t}&timing=LATE`)).total).toBe(0);
    const both = await list(`${range}&timing=LATE&status=completed`);
    expect([both.got, both.counts.completed, both.timings.LATE, both.timings.ON_TIME]).toEqual([['y:sara'], 1, 1, 1]);
    expect((await admin.get('/attendance?tz=UTC&timing=EARLY')).status).toBe(400);
    expect((await sam.get('/attendance?tz=UTC&timing=LATE')).status).toBe(403);
  });
});

describe('working hours and early checkout', () => {
  const IST = 'Asia/Kolkata', D = '2026-06-01';
  const ist = (time: string, d = D) => new Date(`${d}T${time}+05:30`);
  type A = Parameters<typeof punch>[0];
  const authOf = (userId: string, name = 'Sam Sales') => ({ userId, name, roleKey: null, roleType: 'SALES' }) as unknown as A;
  const boss = () => ({ userId: adminId, name: 'Ada Admin', roleKey: 'ADMIN', roleType: 'GENERAL' }) as unknown as A;
  const punchAt = (now: Date, kind: 'IN' | 'OUT', userId = samId, tz = IST) =>
    punch(authOf(userId), kind, { token: captureToken(userId, kind, now).token, tz, location: null, locationError: 'denied' }, jpeg(), now);
  const ask = (now: Date, leaveAt: Date, reason = 'Doctor appointment') => requestEarlyCheckout(authOf(samId), { leaveAt, reason }, now);
  const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
  const noHours = () => prisma.setting.deleteMany({ where: { key: 'attendance.hours' } });
  beforeEach(async () => { await clearDay(); await noHours(); await prisma.notification.deleteMany({}); });
  afterAll(async () => { await clearDay(); await dayIsOver(); });

  it('refuses punching out before 6:00 PM unless Admin says otherwise, and keeps nothing of the attempt', async () => {
    const r = await punchAt(ist('09:00:00'), 'IN'), stored = files();
    expect(await myToday(authOf(samId), ist('17:59:59'))).toMatchObject({ canPunchOut: false, hours: { start: '09:00', end: '18:00' }, checkout: { endsAt: ist('18:00:00'), from: ist('18:00:00'), canRequest: true } });
    await expect(punchAt(ist('17:59:59'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', status: 409, message: expect.stringContaining('from 6:00') });
    expect(files()).toBe(stored);
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id }, include: { punches: true } })).toMatchObject({ punchOutAt: null, punches: [{ kind: 'IN' }] });
    expect(await myToday(authOf(samId), ist('18:00:00'))).toMatchObject({ canPunchOut: true, checkout: { canRequest: false } });
    expect(await punchAt(ist('18:00:00'), 'OUT')).toMatchObject({ state: 'completed', workedMinutes: 540, timing: 'ON_TIME', earlyCheckout: null });
  });

  it('allows an approved request from the time asked for, keeps the punch-in result, and records who approved it', async () => {
    const r = await punchAt(ist('09:00:00'), 'IN');
    const e = await ask(ist('14:00:00'), ist('16:00:00'));
    expect(e).toMatchObject({ status: 'PENDING', reason: 'Doctor appointment', leaveAt: ist('16:00:00'), decidedBy: null });
    await expect(punchAt(ist('16:10:00'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringContaining('waiting for Admin') });
    await decideEarlyCheckout(boss(), e.id, 'APPROVED', '', ist('14:30:00'));
    await expect(punchAt(ist('15:59:59'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringContaining('approved from 4:00') });
    expect(await myToday(authOf(samId), ist('16:00:00'))).toMatchObject({ canPunchOut: true, checkout: { from: ist('16:00:00'), canRequest: false } });
    // Neither a half day nor an absence: the punch-in result and the time worked are as they are.
    expect(await punchAt(ist('16:00:00'), 'OUT')).toMatchObject({ state: 'completed', timing: 'ON_TIME', workedMinutes: 420 });
    const want = { reason: 'Doctor appointment', leaveAt: ist('16:00:00').toISOString(), status: 'APPROVED', decidedBy: { id: adminId, name: 'Ada Admin' }, decidedAt: ist('14:30:00').toISOString() };
    expect((await sam.get('/attendance/me/history')).body.items[0].earlyCheckout).toMatchObject(want);
    expect((await admin.get(`/attendance?tz=UTC&from=${D}&to=${D}&userId=${samId}`)).body.items[0].record).toMatchObject({ id: r.id, earlyCheckout: want });
    const logs = await prisma.auditLog.findMany({ where: { entityId: { in: [e.id, r.id] } }, orderBy: { createdAt: 'asc' }, select: { action: true, details: true } });
    expect(logs.map((l) => l.action)).toEqual(['attendance.punch_in', 'attendance.checkout_request', 'attendance.checkout_approve', 'attendance.punch_out']);
    expect(logs[3]!.details).toMatchObject({ 'Early checkout': 'Approved by Ada Admin' });
  });

  it('keeps the normal hours after a rejection, and takes one request a day', async () => {
    await punchAt(ist('09:20:00'), 'IN');
    const e = await ask(ist('14:00:00'), ist('14:00:00'));
    expect(await code(ask(ist('14:01:00'), ist('15:00:00')))).toBe('EARLY_CHECKOUT_EXISTS');
    await decideEarlyCheckout(boss(), e.id, 'REJECTED', 'Client visit at 5', ist('14:05:00'));
    expect(await code(decideEarlyCheckout(boss(), e.id, 'APPROVED', '', ist('14:06:00')))).toBe('EARLY_CHECKOUT_DECIDED');
    expect(await code(ask(ist('14:10:00'), ist('15:00:00')))).toBe('EARLY_CHECKOUT_EXISTS');
    await expect(punchAt(ist('17:59:00'), 'OUT')).rejects.toMatchObject({ message: expect.stringContaining('was rejected') });
    expect(await punchAt(ist('18:00:00'), 'OUT')).toMatchObject({ timing: 'LATE', earlyCheckout: { status: 'REJECTED', decisionComment: 'Client visit at 5' } });
    // A new day may ask again.
    await punchAt(ist('09:00:00', '2026-06-02'), 'IN');
    expect(await ask(ist('12:00:00', '2026-06-02'), ist('12:00:00', '2026-06-02'))).toMatchObject({ status: 'PENDING' });
    expect(await prisma.earlyCheckout.count()).toBe(2);
  });

  it('refuses requests that make no sense, and decisions that come too late', async () => {
    expect(await code(ask(ist('10:00:00'), ist('11:00:00')))).toBe('NOT_PUNCHED_IN');
    await punchAt(ist('09:00:00'), 'IN');
    await expect(ask(ist('10:00:00'), ist('18:00:00'))).rejects.toMatchObject({ code: 'VALIDATION', details: { leaveAt: expect.stringContaining('before') } });
    await expect(ask(ist('10:00:00'), ist('09:30:00'))).rejects.toMatchObject({ details: { leaveAt: expect.stringContaining('current time') } });
    await expect(ask(ist('10:00:00'), ist('11:00:00', '2026-06-02'))).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await code(ask(ist('18:00:00'), ist('18:00:00')))).toBe('CHECKOUT_ALLOWED');
    const e = await ask(ist('15:00:00'), ist('16:00:00'));
    await punchAt(ist('18:01:00'), 'OUT'); // waited until closing time instead
    expect(await code(decideEarlyCheckout(boss(), e.id, 'APPROVED', '', ist('18:05:00')))).toBe('EARLY_CHECKOUT_CLOSED');
    expect(await code(ask(ist('18:05:00'), ist('18:10:00')))).toBe('NOT_PUNCHED_IN');
  });

  it('follows changed hours at once, on the clock Admin set them in, and leaves finished days alone', async () => {
    await punchAt(ist('09:00:00'), 'IN'); const done = await punchAt(ist('18:00:00'), 'OUT');
    const d2 = '2026-06-02';
    await punchAt(ist('09:00:00', d2), 'IN');
    await setHours(boss(), { start: '10:00', end: '19:30', tz: IST }, ist('12:00:00', d2));
    expect(await code(punchAt(ist('18:30:00', d2), 'OUT'))).toBe('CHECKOUT_TOO_EARLY');
    await setHours(boss(), { start: '09:00', end: '17:00', tz: IST }, ist('16:00:00', d2));
    expect(await code(punchAt(ist('17:00:00', d2), 'OUT'))).toBe('OK');
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: done.id } })).toMatchObject({ punchOutAt: ist('18:00:00') });
    // A phone set to Honolulu (still yesterday there) or Tokyo time does not move closing time.
    for (const [userId, tz] of [[saraId, 'Pacific/Honolulu'], [samId, 'Asia/Tokyo']] as const) {
      await punchAt(ist('09:00:00', '2026-06-04'), 'IN', userId, tz);
      expect(await code(punchAt(ist('16:59:00', '2026-06-04'), 'OUT', userId, tz))).toBe('CHECKOUT_TOO_EARLY');
      expect(await code(punchAt(ist('17:00:00', '2026-06-04'), 'OUT', userId, tz))).toBe('OK');
    }
    // Punched in after closing time: nothing to wait for. Past midnight: the working day was the day before.
    await punchAt(ist('20:00:00', '2026-06-08'), 'IN');
    expect(await code(punchAt(ist('01:00:00', '2026-06-09'), 'OUT'))).toBe('OK');
    // Summer time in London (UTC+1): 17:00 there is 16:00 UTC.
    await setHours(boss(), { start: '09:00', end: '17:00', tz: 'Europe/London' });
    await punchAt(new Date('2026-06-15T08:00:00Z'), 'IN', samId, 'Europe/London');
    expect((await myToday(authOf(samId), new Date('2026-06-15T09:00:00Z'))).checkout!.endsAt).toEqual(new Date('2026-06-15T16:00:00Z'));
  });

  it('counts the working day on the working hours\' clock, whatever the device says', async () => {
    await setHours(boss(), { start: '09:00', end: '18:00', tz: IST }, ist('08:00:00'));
    // 18:05 in India is already tomorrow on a phone set to UTC+14: it used to give a new, on-time day.
    const r = await punchAt(ist('18:05:00'), 'IN', samId, 'Pacific/Kiritimati');
    expect(r).toMatchObject({ date: D, timing: 'HALF_DAY', timeZone: IST });
    await punchAt(ist('18:06:00'), 'OUT', samId, 'Pacific/Kiritimati');
    expect(await code(punchAt(ist('18:07:00'), 'IN', samId, 'Pacific/Kiritimati'))).toBe('ATTENDANCE_DONE');
    expect((await myToday(authOf(samId), ist('18:10:00')))).toMatchObject({ date: D, state: 'completed', canPunchIn: false });
    // A phone behind India's day gains nothing either.
    expect(await punchAt(ist('09:01:00', '2026-06-02'), 'IN', samId, 'Pacific/Honolulu')).toMatchObject({ date: '2026-06-02', timing: 'ON_TIME' });
  });

  it('closes a day that was never punched out before the next one starts', async () => {
    await setHours(boss(), { start: '09:00', end: '18:00', tz: IST }, ist('08:00:00'));
    const r = await punchAt(ist('13:30:00'), 'IN'), next = '2026-06-02';
    const e = await ask(ist('14:00:00'), ist('16:00:00'));
    // Staying late is fine: it can be punched out until 6:00 the next morning.
    expect(await myToday(authOf(samId), ist('23:30:00'))).toMatchObject({ state: 'working', canPunchOut: true });
    expect(await myToday(authOf(samId), ist('06:00:00', next))).toMatchObject({ state: 'working', canPunchOut: true });
    expect(await myToday(authOf(samId), ist('09:00:00', next))).toMatchObject({ date: next, state: 'not_started', canPunchIn: true, canPunchOut: false, record: null });
    expect(await code(punchAt(ist('08:59:00', next), 'OUT'))).toBe('PUNCH_IN_EXPIRED');
    expect(await code(decideEarlyCheckout(boss(), e.id, 'APPROVED', '', ist('08:59:00', next)))).toBe('EARLY_CHECKOUT_CLOSED');
    expect(await punchAt(ist('09:00:00', next), 'IN')).toMatchObject({ date: next, state: 'working', timing: 'ON_TIME' });
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ punchOutAt: null }); // left as it was: incomplete
  });

  it('lets only Admin set the hours and decide, and tells the right people', async () => {
    const allDay = { start: '00:00', end: '23:59', tz: 'UTC' };
    for (const c of [sam, manager, dev]) {
      expect((await c.get('/attendance/hours')).status).toBe(403);
      expect((await c.put('/attendance/hours', allDay)).status).toBe(403);
      expect((await c.get('/attendance/early-checkouts')).status).toBe(403);
      expect((await c.post('/attendance/early-checkouts/x/decision', { decision: 'APPROVED' })).status).toBe(403);
    }
    for (const c of [admin, manager]) expect((await c.post('/attendance/early-checkout', { leaveAt: new Date().toISOString(), reason: 'Unwell' })).status).toBe(403);
    expect((await admin.get('/attendance/hours')).body).toEqual({ hours: { start: '09:00', end: '18:00', timeZone: 'Asia/Kolkata' }, standard: { start: '09:00', end: '18:00', timeZone: 'Asia/Kolkata' } });
    // Saved without a time zone: the company's stays.
    expect((await admin.put('/attendance/hours', { start: '09:00', end: '18:00' })).body.hours).toEqual({ start: '09:00', end: '18:00', timeZone: 'Asia/Kolkata' });
    expect((await admin.put('/attendance/hours', { start: '09:00', end: '18:00', tz: 'Mars/Base' })).status).toBe(400);
    for (const [b, field] of [[{ start: '18:00', end: '09:00' }, 'end'], [{ start: '09:00', end: '09:00' }, 'end'], [{ start: '9am', end: '18:00' }, 'start'], [{ start: '09:00', end: '24:00' }, 'end']] as const) {
      const r = await admin.put('/attendance/hours', { ...b, tz: 'UTC' }); expect(r.status).toBe(400); expect(r.body.error.details).toHaveProperty(field);
    }
    expect((await admin.put('/attendance/hours', allDay)).body.hours).toEqual({ start: '00:00', end: '23:59', timeZone: 'UTC' });
    // Not part of the settings every signed-in person receives.
    expect(JSON.stringify((await sam.get('/auth/me')).body)).not.toContain('attendance.hours');

    expect((await punchAs(sam)).status).toBe(201);
    expect((await punchAs(sam, { kind: 'OUT' })).body.error.code).toBe('CHECKOUT_TOO_EARLY');
    const at = new Date().toISOString();
    for (const [b, field] of [[{ leaveAt: at, reason: '' }, 'reason'], [{ leaveAt: at, reason: '  a ' }, 'reason'], [{ leaveAt: at }, 'reason'], [{ leaveAt: '', reason: 'Unwell' }, 'leaveAt'], [{ leaveAt: '5pm', reason: 'Unwell' }, 'leaveAt']] as const) {
      const r = await sam.post('/attendance/early-checkout', b); expect(r.status, r.text).toBe(400); expect(r.body.error.details).toHaveProperty(field);
    }
    // Sent twice at the same moment: one request.
    const both = await Promise.all([1, 2].map(() => sam.post('/attendance/early-checkout', { leaveAt: at, reason: 'Unwell' })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await admin.get('/attendance/summary?tz=UTC')).body.pendingCheckouts).toBe(1);
    expect(await prisma.notification.findMany({ select: { userId: true, type: true, title: true } })).toEqual([{ userId: adminId, type: 'CHECKOUT_REQUESTED', title: 'Early checkout request from Sam Sales' }]);
    const list = (await admin.get('/attendance/early-checkouts')).body;
    expect(list).toEqual([expect.objectContaining({ reason: 'Unwell', status: 'PENDING', date: today(), user: { id: samId, name: 'Sam Sales', role: { name: 'Sales Executive', type: 'SALES' } } })]);
    expect((await admin.post(`/attendance/early-checkouts/${list[0].id}/decision`, { decision: 'REJECTED' })).body.error.details).toHaveProperty('comment');
    expect((await admin.post('/attendance/early-checkouts/nope/decision', { decision: 'APPROVED' })).status).toBe(404);
    // Two Admin screens at once: one decision counts.
    const decided = await Promise.all((['APPROVED', 'APPROVED'] as const).map((decision) => admin.post(`/attendance/early-checkouts/${list[0].id}/decision`, { decision })));
    expect(decided.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await admin.get('/attendance/early-checkouts')).body).toEqual([]);
    expect(await prisma.notification.findMany({ where: { userId: samId }, select: { type: true, title: true } })).toEqual([{ type: 'CHECKOUT_DECIDED', title: 'Your early checkout was approved' }]);
    // Sara has no approval of her own.
    await punchAs(sara); expect((await punchAs(sara, { kind: 'OUT' })).body.error.code).toBe('CHECKOUT_TOO_EARLY');
    // The office area still applies to an approved early checkout.
    await admin.put('/attendance/office', { latitude: 13.5, longitude: 78.5, radius: 200 });
    expect((await punchAs(sam, { kind: 'OUT' })).body.error.code).toBe('OUTSIDE_OFFICE');
    await prisma.setting.deleteMany({ where: { key: 'attendance.office' } });
    expect((await punchAs(sam, { kind: 'OUT' })).body).toMatchObject({ state: 'completed', earlyCheckout: { status: 'APPROVED' } });
  });
});

describe('who may do what', () => {
  it('lets only Sales Executives and Developers punch and ask for leave, and only Admin manage', async () => {
    for (const c of [admin, manager]) {
      expect((await c.get('/attendance/me?tz=UTC')).status).toBe(403);
      expect((await c.get('/attendance/me/history')).status).toBe(403);
      expect((await c.post('/attendance/capture', { kind: 'IN' })).status).toBe(403);
      expect((await c.upload('/attendance/punch-in').field('tz', 'UTC').attach('photo', jpeg(), 'p.jpg')).status).toBe(403);
      expect((await c.get('/leave/me')).status).toBe(403);
      expect((await c.post('/leave', { type: 'CASUAL', startDate: today(), endDate: today(), reason: 'Family', tz: 'UTC' })).status).toBe(403);
    }
    for (const c of [sam, manager, dev]) {
      for (const url of ['/attendance?tz=UTC', '/attendance/people', '/attendance/summary?tz=UTC', '/leave']) expect((await c.get(url)).status, url).toBe(403);
      expect((await c.post('/leave/any/decision', { decision: 'APPROVED' })).status).toBe(403);
    }
    // Leads keep working for the Sales Executive.
    expect((await sam.get('/leads')).status).toBe(200);
  });

  it('follows the role: only while it is a Sales or Developer role', async () => {
    const r = await admin.post('/roles', { name: 'Temp general', description: '', type: 'GENERAL', permissions: ['dashboard.view'] });
    const u = await makeUser('Gus General', r.body.id);
    const gus = await signIn(u);
    expect((await gus.get('/attendance/me?tz=UTC')).status).toBe(403);
    await prisma.user.update({ where: { id: u.id }, data: { roleId: salesRole } });
    expect((await gus.get('/attendance/me?tz=UTC')).status).toBe(200);
    await prisma.user.update({ where: { id: u.id }, data: { isActive: false } });
  });
});

describe('Admin attendance monitoring', () => {
  beforeAll(async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); });

  it('lists every employee for a day, with filters, counts and the summary', async () => {
    expect((await punchAs(sam)).status).toBe(201);
    let r = await admin.get('/attendance?tz=UTC');
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ from: today(), to: today(), counts: { working: 1, not_started: 2, completed: 0, on_leave: 0, weekly_holiday: 0, incomplete: 0 } });
    // Deactivated people get no "not started" row; Admin and Manager have no attendance.
    expect(r.body.items.map((x: { user: { name: string }; state: string }) => [x.user.name, x.state])).toEqual([['Dev Dana', 'not_started'], ['Sam Sales', 'working'], ['Sara Sales', 'not_started']]);
    expect(r.body.items[1].record).toMatchObject({ verification: 'verified', punches: [expect.objectContaining({ latitude: 12.9716 })] });
    expect(r.body.items[2].record).toBeNull();

    r = await admin.get(`/attendance?tz=UTC&status=not_started&userId=${saraId}`);
    expect(r.body.items).toEqual([expect.objectContaining({ date: today(), state: 'not_started', user: expect.objectContaining({ id: saraId }) })]);
    expect((await admin.get(`/attendance?tz=UTC&userId=${samId}&status=completed`)).body.items).toEqual([]);

    // A week back: one "not started" row per person per day they existed, never days ahead.
    r = await admin.get(`/attendance?tz=UTC&from=${addDays(today(), -6)}&to=${addDays(today(), 3)}`);
    expect(r.body.items.every((x: { date: string }) => x.date <= today())).toBe(true);
    expect(r.body.total).toBe(3);

    expect((await admin.get(`/attendance?tz=UTC&from=${today()}&to=${addDays(today(), -1)}`)).status).toBe(400);
    expect((await admin.get(`/attendance?tz=UTC&from=${addDays(today(), -100)}&to=${today()}`)).status).toBe(400);
    expect((await admin.get('/attendance?tz=UTC&from=2026-02-30')).status).toBe(400);
    expect((await admin.get('/attendance?tz=UTC&status=sleeping')).status).toBe(400);

    expect((await admin.get('/attendance/people')).body.map((p: { name: string; isActive: boolean }) => [p.name, p.isActive])).toEqual([['Dev Dana', true], ['Sam Sales', true], ['Sara Sales', true], ['Gus General', false]]);
    expect((await admin.get('/attendance/summary?tz=UTC')).body).toEqual({ date: today(), timeZone: 'UTC', people: 3, working: 1, completed: 0, not_started: 2, on_leave: 0, weekly_holiday: 0, incomplete: 0, pendingLeave: 0, pendingCheckouts: 0 });
  });
});

describe('leave requests', () => {
  beforeAll(async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); });

  it('validates dates, type and reason, and refuses overlaps and duplicates', async () => {
    const m = monday(1), ask = (body: object) => sara.post('/leave', { type: 'CASUAL', startDate: m, endDate: m, reason: 'Family function', tz: 'UTC', ...body });
    const one = await ask({});
    expect(one.status, one.text).toBe(201);
    expect(one.body).toMatchObject({ status: 'PENDING', days: 1, type: 'CASUAL', startDate: m, endDate: m, decidedBy: null, decisionComment: '' });
    const many = await ask({ type: 'SICK', startDate: addDays(m, 7), endDate: addDays(m, 9), reason: 'Surgery and recovery' });
    expect(many.body).toMatchObject({ days: 3, type: 'SICK' });

    const err = async (body: object) => { const r = await ask(body); return `${r.status} ${Object.keys(r.body.error.details ?? {}).join(',') || r.body.error.code}`; };
    expect(await err({ startDate: addDays(m, -1), endDate: addDays(m, 1) })).toBe('409 LEAVE_OVERLAP');
    expect(await err({ startDate: addDays(m, 2), endDate: addDays(m, 1) })).toBe('400 endDate');
    expect(await err({ startDate: addDays(today(), 20), endDate: addDays(today(), 90) })).toBe('400 endDate');
    expect(await err({ startDate: addDays(today(), -40), endDate: addDays(today(), -39) })).toBe('400 startDate');
    expect(await err({ startDate: addDays(today(), 300), endDate: addDays(today(), 400) })).toBe('400 endDate');
    expect(await err({ reason: '' })).toBe('400 reason');
    expect(await err({ type: 'HOLIDAY' })).toBe('400 type');
    expect(await err({ startDate: '2027-02-30', endDate: '2027-02-30' })).toBe('400 startDate,endDate');

    // The same request sent twice at once creates it once.
    const body = { startDate: addDays(m, 28), endDate: addDays(m, 29), reason: 'Trip' };
    const [a, b] = await Promise.all([ask(body), ask(body)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);

    // Admins are told; the employee sees only their own.
    const notes = await prisma.notification.findMany({ where: { type: 'LEAVE_REQUESTED' } });
    expect(notes).toHaveLength(3);
    expect(notes.every((x) => x.userId === adminId)).toBe(true);
    expect(notes.map((x) => x.title)).toContain('Leave request from Sara Sales');
    expect((await sara.get('/leave/me')).body.total).toBe(3);
    expect((await sam.get('/leave/me')).body.total).toBe(0);
  });

  it('lets the employee change their own pending request, by the same rules', async () => {
    const t = addDays(monday(60), -60), body = { type: 'CASUAL', startDate: addDays(t, 60), endDate: addDays(t, 61), reason: 'Travel', tz: 'UTC' };
    const { id } = (await sam.post('/leave', body)).body;
    const other = (await sam.post('/leave', { ...body, startDate: addDays(t, 70), endDate: addDays(t, 70) })).body.id;
    const notes = () => prisma.notification.count({ where: { type: 'LEAVE_REQUESTED', title: 'Sam Sales changed their leave request' } });
    const edit = (b: object, who = sam) => who.put(`/leave/${id}`, { ...body, ...b });

    // Overlapping its own old dates is fine; the number of days follows.
    const r = await edit({ type: 'EARNED', startDate: addDays(t, 61), endDate: addDays(t, 63), reason: 'Longer trip' });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ id, status: 'PENDING', type: 'EARNED', days: 3, startDate: addDays(t, 61), endDate: addDays(t, 63), reason: 'Longer trip' });
    expect(await notes()).toBe(1);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'leave.update', entityId: id } })).details).toEqual({ Type: 'Changed', 'First day': { from: addDays(t, 60), to: addDays(t, 61) }, 'Last day': { from: addDays(t, 61), to: addDays(t, 63) }, Reason: 'Changed' });
    // Saving without a change tells nobody.
    expect((await edit({ type: 'EARNED', startDate: addDays(t, 61), endDate: addDays(t, 63), reason: 'Longer trip' })).status).toBe(200);
    expect(await notes()).toBe(1);

    expect((await edit({ endDate: addDays(t, 70) })).body.error.code).toBe('LEAVE_OVERLAP');
    expect((await edit({ endDate: addDays(t, 59) })).body.error.details).toHaveProperty('endDate');
    expect((await edit({ startDate: addDays(t, -40), endDate: addDays(t, -40) })).body.error.details).toHaveProperty('startDate');
    expect((await edit({ reason: ' ' })).body.error.details).toHaveProperty('reason');
    expect((await edit({ status: 'APPROVED' })).body.status).toBe('PENDING');
    for (const c of [sara, dev]) expect((await edit({}, c)).status).toBe(404);
    for (const c of [admin, manager]) expect((await edit({}, c)).status).toBe(403);

    // Admin deciding from a screen opened before a change is told to look again.
    const seen = (await admin.get(`/leave?status=PENDING&userId=${samId}`)).body.items.find((x: { id: string }) => x.id === id).updatedAt;
    await edit({ reason: 'Trip moved' });
    const stale = await admin.post(`/leave/${id}/decision`, { decision: 'APPROVED', seen });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'LEAVE_CHANGED']);
    const now = (await sam.get('/leave/me')).body.items.find((x: { id: string }) => x.id === id);
    expect(now).toMatchObject({ status: 'PENDING', reason: 'Trip moved' });
    expect((await admin.post(`/leave/${id}/decision`, { decision: 'APPROVED', seen: now.updatedAt })).status).toBe(200);
    expect((await edit({ reason: 'Too late' })).body.error.code).toBe('LEAVE_ALREADY_DECIDED');
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).reason).toBe('Trip moved');

    const old = monday(-56);
    // An old request keeps its dates while its reason is changed.
    await prisma.leaveRequest.update({ where: { id: other }, data: { startDate: asDate(old), endDate: asDate(old) } });
    expect((await sam.put(`/leave/${other}`, { ...body, startDate: old, endDate: old, reason: 'Clearer reason' })).body).toMatchObject({ reason: 'Clearer reason', days: 1 });
    await prisma.leaveRequest.deleteMany({ where: { userId: samId } });
    await prisma.notification.deleteMany({ where: { userId: samId } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: [id, other] } } });
  });

  it('lets Admin approve or reject once, with a comment, and tells the employee', async () => {
    const pending = (await admin.get('/leave?status=PENDING')).body;
    expect(pending.total).toBe(3);
    expect(pending.items[0]).toMatchObject({ startDate: monday(1), user: { name: 'Sara Sales' } });
    const [first, second] = pending.items as { id: string }[];

    const ok = await admin.post(`/leave/${first!.id}/decision`, { decision: 'APPROVED', comment: 'Enjoy' });
    expect(ok.body).toMatchObject({ status: 'APPROVED', decisionComment: 'Enjoy', decidedBy: { name: 'Ada Admin' }, decidedAt: expect.any(String) });
    expect((await admin.post(`/leave/${first!.id}/decision`, { decision: 'REJECTED', comment: 'No' })).body.error.code).toBe('LEAVE_ALREADY_DECIDED');
    expect((await admin.post(`/leave/${second!.id}/decision`, { decision: 'REJECTED' })).body.error.details).toEqual({ comment: 'Say why the request is rejected' });
    expect((await admin.post(`/leave/${second!.id}/decision`, { decision: 'MAYBE' })).status).toBe(400);
    expect((await admin.post('/leave/missing/decision', { decision: 'APPROVED' })).status).toBe(404);
    expect((await admin.post(`/leave/${second!.id}/decision`, { decision: 'REJECTED', comment: 'Month-end closing' })).body).toMatchObject({ status: 'REJECTED', decisionComment: 'Month-end closing' });

    const notes = await prisma.notification.findMany({ where: { type: 'LEAVE_DECIDED', userId: saraId }, orderBy: { createdAt: 'asc' } });
    expect(notes.map((x) => x.title)).toEqual(['Your leave was approved', 'Your leave was rejected']);
    expect(notes[1]!.body).toContain('Ada Admin: Month-end closing');
    expect((await sara.get('/leave/me')).body.items.map((x: { status: string }) => x.status).sort()).toEqual(['APPROVED', 'PENDING', 'REJECTED']);
    expect((await prisma.auditLog.findMany({ where: { entityType: 'LeaveRequest' } })).map((l) => l.action).sort()).toEqual(['leave.approve', 'leave.reject', 'leave.request', 'leave.request', 'leave.request']);

    // Rejected dates can be asked for again; approved leave shows as "on leave".
    const rejected = await prisma.leaveRequest.findUniqueOrThrow({ where: { id: second!.id } });
    expect((await sara.post('/leave', { type: 'SICK', startDate: rejected.startDate.toISOString().slice(0, 10), endDate: rejected.endDate.toISOString().slice(0, 10), reason: 'Again', tz: 'UTC' })).status).toBe(201);
    // Made directly: today may be a Sunday, which nobody can ask for.
    await prisma.leaveRequest.create({ data: { userId: saraId, type: 'OTHER', startDate: asDate(today()), endDate: asDate(today()), days: 1, reason: 'Errand', status: 'APPROVED' } });
    expect((await sara.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'on_leave', canPunchIn: true, leave: { type: 'OTHER', startDate: today() } });
    expect((await admin.get(`/attendance?tz=UTC&status=on_leave`)).body.items).toEqual([expect.objectContaining({ user: expect.objectContaining({ id: saraId }), leave: expect.objectContaining({ type: 'OTHER' }) })]);
    expect((await admin.get('/attendance/summary?tz=UTC')).body).toMatchObject({ on_leave: 1, pendingLeave: 2 });
  });
});

describe('privacy of leave in the audit log', () => {
  it('records the action without the type, reason or comment, and shows it only to those who may see all leave', async () => {
    const start = new Date(), day = monday(90), words = ['Knee surgery', 'Get well soon', 'Clinic at four', 'Rest at home', 'Operation moved', 'Sick leave', 'Casual leave'];
    const ask = async (n: number) => (await sam.post('/leave', { type: 'SICK', startDate: addDays(day, n), endDate: addDays(day, n), reason: 'Knee surgery', tz: 'UTC' })).body.id as string;
    const [yes, no, mine] = [await ask(0), await ask(1), await ask(2)];
    expect((await sam.put(`/leave/${mine}`, { type: 'CASUAL', startDate: addDays(day, 2), endDate: addDays(day, 2), reason: 'Operation moved', tz: 'UTC' })).status).toBe(200);
    expect((await sam.post(`/leave/${mine}/withdraw`)).status).toBe(200);
    expect((await admin.post(`/leave/${yes}/decision`, { decision: 'APPROVED', comment: 'Get well soon' })).status).toBe(200);
    expect((await admin.post(`/leave/${no}/decision`, { decision: 'REJECTED', comment: 'Get well soon' })).status).toBe(200);
    await clearDay();
    await prisma.setting.deleteMany({ where: { key: 'attendance.hours' } });
    await admin.put('/attendance/hours', { start: '00:00', end: '23:59', tz: 'UTC' });
    await punchAs(sam);
    expect((await sam.post('/attendance/early-checkout', { leaveAt: new Date().toISOString(), reason: 'Clinic at four' })).status).toBe(201);
    const [early] = (await admin.get('/attendance/early-checkouts')).body;
    expect((await admin.post(`/attendance/early-checkouts/${early.id}/decision`, { decision: 'APPROVED', comment: 'Rest at home' })).status).toBe(200);
    await dayIsOver();

    // Who, what, when and which request: yes. Anything about their health: no.
    const logs = await prisma.auditLog.findMany({ where: { createdAt: { gte: start }, entityType: { in: ['LeaveRequest', 'EarlyCheckout'] } }, orderBy: { createdAt: 'asc' } });
    expect(logs.map((l) => l.action)).toEqual(['leave.request', 'leave.request', 'leave.request', 'leave.update', 'leave.withdraw', 'leave.approve', 'leave.reject', 'attendance.checkout_request', 'attendance.checkout_approve']);
    for (const l of logs) expect([l.entityName.startsWith('Sam Sales · '), !!l.entityId, !!l.actorId]).toEqual([true, true, true]);
    for (const w of words) expect(JSON.stringify(logs), w).not.toContain(w);
    expect(logs[3]!.details).toEqual({ Type: 'Changed', Reason: 'Changed' });
    // Nothing is lost: the request has it all, for its owner and Admin.
    expect((await admin.get('/leave?status=REJECTED')).body.items.find((x: { id: string }) => x.id === no)).toMatchObject({ type: 'SICK', reason: 'Knee surgery', decisionComment: 'Get well soon' });

    // An entry from before, with the type and comment in it, is kept as it was; Admin alone reads it.
    const old = await prisma.auditLog.create({ data: { actorType: 'USER', actorId: samId, actorName: 'Sam Sales', action: 'leave.reject', entityType: 'LeaveRequest', entityName: 'Sam Sales · old', details: { Type: 'Sick leave', Comment: 'Old comment' } } });
    const role = await admin.post('/roles', { name: 'Auditor', description: '', type: 'GENERAL', permissions: ['audit.view', 'users.view'] });
    expect(role.status, role.text).toBe(201);
    const auditor = await signIn(await makeUser('Audrey Auditor', role.body.id));
    type Log = { total: number; items: { id: string; entityType: string }[] };
    const read = async (c: Client, url: string) => { const r = await c.get(url); expect(r.status, url).toBe(200); return r.body as Log; };
    const kinds = ['LeaveRequest', 'EarlyCheckout', 'Attendance'];
    for (const k of kinds) {
      expect((await read(admin, `/audit?entityType=${k}`)).total, k).toBeGreaterThan(0);
      expect(await read(auditor, `/audit?entityType=${k}`), k).toMatchObject({ total: 0, items: [] });
    }
    expect((await read(admin, '/audit?q=Sam%20Sales%20%C2%B7%20old')).items.map((x) => x.id)).toEqual([old.id]);
    for (const q of ['leave.', 'Sam%20Sales%20%C2%B7']) expect((await read(auditor, `/audit?q=${q}`)).total, q).toBe(0);
    for (const url of ['/audit?pageSize=100', `/audit?pageSize=100&actorId=${samId}`, `/users/${samId}/activity?pageSize=100`]) {
      expect((await read(admin, url)).items.some((x) => kinds.includes(x.entityType)), url).toBe(true);
      expect((await read(auditor, url)).items.filter((x) => kinds.includes(x.entityType)), url).toEqual([]);
    }
    expect((await read(auditor, '/audit')).total).toBeGreaterThan(0); // the rest of the log is there as before
    // Nor do these permissions open leave itself, and without them there is no log at all.
    expect([(await auditor.get('/leave')).status, (await auditor.post(`/leave/${yes}/decision`, { decision: 'REJECTED', comment: 'x' })).status]).toEqual([403, 403]);
    for (const c of [sam, dev, manager]) expect((await c.get('/audit')).status).toBe(403);
    expect((await request(app).get('/api/audit')).status).toBe(401);
    expect(await prisma.auditLog.findUniqueOrThrow({ where: { id: old.id } })).toEqual(old);
    await prisma.leaveRequest.deleteMany({ where: { id: { in: [yes, no, mine] } } });
    await clearDay();
  });
});

describe('kept apart from tickets, leads and SocialSell', () => {
  it('sends nothing outside and touches no ticket or lead records', async () => {
    await clearDay();
    const before = await Promise.all([prisma.outboundEvent.count(), prisma.activity.count(), prisma.leadActivity.count(), prisma.webhookDelivery.count()]);
    await punchAs(sam); await punchAs(sam, { kind: 'OUT' });
    await sam.post('/leave', { type: 'CASUAL', startDate: monday(50), endDate: monday(50), reason: 'Rest', tz: 'UTC' });
    expect(await Promise.all([prisma.outboundEvent.count(), prisma.activity.count(), prisma.leadActivity.count(), prisma.webhookDelivery.count()])).toEqual(before);
  });
});

describe('Developers', () => {
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); await prisma.setting.deleteMany({ where: { key: { in: ['attendance.developersFrom', 'attendance.office'] } } }); };
  const hours = (start: string, end: string) => admin.put('/attendance/hours', { start, end, tz: 'UTC' });
  beforeEach(clear);
  afterAll(async () => { await clear(); await dayIsOver(); });

  it('punch, see their history, ask to leave early and ask for leave, under the same rules', async () => {
    await hours('00:00', '23:59');
    const r = await punchAs(dev);
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ state: 'working', timing: expect.stringMatching(/ON_TIME|LATE|HALF_DAY/), user: { id: devId, role: { name: 'Developer', type: 'DEVELOPER' } } });
    expect((await punchAs(dev)).body.error.code).toBe('ALREADY_PUNCHED_IN');
    expect((await punchAs(dev, { kind: 'OUT' })).body.error.code).toBe('CHECKOUT_TOO_EARLY');
    expect((await dev.get('/attendance/me?tz=UTC')).body).toMatchObject({ canPunchOut: false, checkout: { canRequest: true } });
    expect((await dev.post('/attendance/early-checkout', { leaveAt: new Date().toISOString(), reason: 'Unwell' })).status).toBe(201);
    const [ask] = (await admin.get('/attendance/early-checkouts')).body;
    expect(ask.user).toEqual({ id: devId, name: 'Dev Dana', role: { name: 'Developer', type: 'DEVELOPER' } });
    expect((await admin.post(`/attendance/early-checkouts/${ask.id}/decision`, { decision: 'APPROVED' })).status).toBe(200);
    // The office area is the same for everyone.
    await admin.put('/attendance/office', { latitude: 13.5, longitude: 78.5, radius: 200 });
    expect((await punchAs(dev, { kind: 'OUT' })).body.error.code).toBe('OUTSIDE_OFFICE');
    await prisma.setting.deleteMany({ where: { key: 'attendance.office' } });
    expect((await punchAs(dev, { kind: 'OUT' })).body).toMatchObject({ state: 'completed', earlyCheckout: { status: 'APPROVED' } });
    const mine = (await dev.get('/attendance/me/history')).body;
    expect(mine.items.map((x: { user: { id: string } }) => x.user.id)).toEqual([devId]);
    expect((await dev.get('/attendance/map')).status).toBe(200);

    // Photos stay private between employees, whatever their role.
    const photo = mine.items[0].punches[0].photoUrl.replace('/api', '');
    expect([(await dev.get(photo)).status, (await admin.get(photo)).status, (await sam.get(photo)).status]).toEqual([200, 200, 404]);

    const body = { type: 'SICK', startDate: monday(1), endDate: monday(1), reason: 'Check-up', tz: 'UTC' };
    const l = await dev.post('/leave', body);
    expect(l.status, l.text).toBe(201);
    expect((await dev.put(`/leave/${l.body.id}`, { ...body, reason: 'Hospital check-up' })).body.reason).toBe('Hospital check-up');
    expect((await sam.put(`/leave/${l.body.id}`, body)).status).toBe(404);
    expect((await admin.post(`/leave/${l.body.id}/decision`, { decision: 'APPROVED' })).status).toBe(200);
    expect((await dev.get('/leave/me')).body.items).toEqual([expect.objectContaining({ status: 'APPROVED' })]);
    expect((await sam.get('/leave/me')).body.total).toBe(0);
  });

  it('are filtered by role together with the other filters, in records and leave', async () => {
    await punchAs(dev); await punchAs(sam);
    const names = async (q: string) => { const r = await admin.get(`/attendance?tz=UTC&${q}`); expect(r.status, r.text).toBe(200); return { n: r.body.items.map((x: { user: { name: string } }) => x.user.name), c: r.body.counts }; };
    expect((await names('')).n).toEqual(['Dev Dana', 'Sam Sales', 'Sara Sales']);
    expect(await names('role=DEVELOPER')).toMatchObject({ n: ['Dev Dana'], c: { working: 1, not_started: 0 } });
    expect(await names('role=SALES')).toMatchObject({ n: ['Sam Sales', 'Sara Sales'], c: { working: 1, not_started: 1 } });
    expect((await names('role=SALES&status=working')).n).toEqual(['Sam Sales']);
    expect((await names(`role=SALES&userId=${devId}`)).n).toEqual([]);
    expect((await admin.get('/attendance?tz=UTC&role=GENERAL')).status).toBe(400);
    expect((await dev.get('/attendance?tz=UTC&role=DEVELOPER')).status).toBe(403);
    for (const c of [dev, sam]) await c.post('/leave', { type: 'CASUAL', startDate: monday(8), endDate: monday(8), reason: 'Family', tz: 'UTC' });
    const leave = async (role: string) => (await admin.get(`/leave?status=PENDING${role}`)).body.items.map((x: { user: { name: string } }) => x.user.name).sort();
    expect([await leave(''), await leave('&role=DEVELOPER'), await leave('&role=SALES')]).toEqual([['Dev Dana', 'Sam Sales'], ['Dev Dana'], ['Sam Sales']]);
  });

  it('are not shown as missing on days before attendance covered them', async () => {
    const t = today(), users = { id: { in: [devId, samId, saraId] } }, made = await prisma.user.findMany({ where: users, select: { id: true, createdAt: true } });
    await prisma.user.updateMany({ where: users, data: { createdAt: new Date(Date.now() - 9 * 24 * HOUR) } });
    const days = async (id: string) => (await admin.get(`/attendance?tz=UTC&from=${addDays(t, -5)}&to=${t}&userId=${id}`)).body.items.map((x: { date: string }) => x.date);
    expect(await days(devId)).toHaveLength(6); // where the start was never recorded: from when they were added
    await prisma.setting.create({ data: { key: 'attendance.developersFrom', value: `${addDays(t, -1)}T10:00:00.000Z` } });
    expect(await days(devId)).toEqual([t, addDays(t, -1)]);
    expect(await days(samId)).toHaveLength(6); // Sales Executives as before
    for (const u of made) await prisma.user.update({ where: { id: u.id }, data: { createdAt: u.createdAt } });
    expect(JSON.stringify((await dev.get('/auth/me')).body)).not.toContain('developersFrom');
  });
});

describe('people who were deactivated', () => {
  it('keep the days they missed while active, and get none for the time they were not', async () => {
    await clearDay();
    const u = await makeUser('Tia Temp', salesRole), t = today();
    await prisma.user.update({ where: { id: u.id }, data: { createdAt: asDate(addDays(t, -9)) } });
    const missed = async () => { const r = await admin.get(`/attendance?tz=UTC&userId=${u.id}&from=${addDays(t, -9)}&to=${t}`); expect(r.status, r.text).toBe(200); return r.body.items.map((x: { date: string }) => x.date).sort(); };
    const days = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => addDays(t, i - from));
    const backdate = async (action: string, daysAgo: number) => {
      const a = await prisma.auditLog.findFirstOrThrow({ where: { action, entityId: u.id }, orderBy: { createdAt: 'desc' } });
      await prisma.auditLog.update({ where: { id: a.id }, data: { createdAt: new Date(asDate(addDays(t, -daysAgo)).getTime() + 12 * HOUR) } });
    };
    expect(await missed()).toEqual(days(9, 0));
    expect((await admin.patch(`/users/${u.id}`, { isActive: false })).status).toBe(200);
    await backdate('user.deactivate', 5);
    expect(await missed()).toEqual(days(9, 6)); // until the day before they left
    expect((await admin.patch(`/users/${u.id}`, { isActive: false, name: 'Tia T' })).status).toBe(200); // an edit, not a second leaving
    expect(await missed()).toEqual(days(9, 6));
    expect((await admin.patch(`/users/${u.id}`, { isActive: true })).status).toBe(200);
    await backdate('user.activate', 2);
    expect(await missed()).toEqual([...days(9, 6), ...days(2, 0)]);
    await prisma.user.update({ where: { id: u.id }, data: { isActive: false, createdAt: new Date() } });
  });
});

describe('half-day leave', () => {
  const IST = 'Asia/Kolkata', D = '2026-06-01', ist = (time: string) => new Date(`${D}T${time}+05:30`);
  type A = Parameters<typeof punch>[0];
  const sales = () => ({ userId: samId, name: 'Sam Sales', roleKey: null, roleType: 'SALES' }) as unknown as A;
  const boss = () => ({ userId: adminId, name: 'Ada Admin', roleKey: 'ADMIN', roleType: 'GENERAL' }) as unknown as A;
  const punchAt = (now: Date, kind: 'IN' | 'OUT') => punch(sales(), kind, { token: captureToken(samId, kind, now).token, tz: IST, location: null, locationError: 'denied' }, jpeg(), now);
  const off = (half: 'FIRST' | 'SECOND' | null, status: 'PENDING' | 'APPROVED' | 'REJECTED' = 'APPROVED') => prisma.leaveRequest.create({ data: { userId: samId, type: 'CASUAL', startDate: new Date(D), endDate: new Date(D), half, days: 1, reason: 'Bank', status } });
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); await prisma.setting.deleteMany({ where: { key: 'attendance.hours' } }); };
  beforeEach(clear);
  afterAll(async () => { await clear(); await dayIsOver(); });

  it('is asked for, changed and approved like other leave, and counts as half a day', async () => {
    const d = monday(1), body = { type: 'CASUAL', startDate: d, endDate: d, half: 'SECOND', reason: 'Bank work', tz: 'UTC' };
    for (const who of [sam, dev]) {
      const r = await who.post('/leave', body);
      expect(r.status, r.text).toBe(201);
      expect(r.body).toMatchObject({ half: 'SECOND', days: 0.5, status: 'PENDING' });
    }
    expect((await prisma.notification.findMany({ where: { type: 'LEAVE_REQUESTED' } }))[0]!.body).toContain('(Half day, second half)');
    const err = async (b: object) => { const r = await sam.post('/leave', { ...body, ...b }); return `${r.status} ${Object.keys(r.body.error.details ?? {}).join(',') || r.body.error.code}`; };
    expect(await err({ startDate: addDays(d, 5), endDate: addDays(d, 6) })).toBe('400 endDate');
    expect(await err({ half: 'MORNING' })).toBe('400 half');
    expect(await err({})).toBe('409 LEAVE_OVERLAP');
    expect((await admin.post('/leave', body)).status).toBe(403);
    // Left out, it is whole days, as before.
    const { half: _, ...whole } = body;
    expect((await sam.post('/leave', { ...whole, startDate: addDays(d, 7), endDate: addDays(d, 8) })).body).toMatchObject({ half: null, days: 2 });

    const mine = (await sam.get('/leave/me')).body.items.find((x: { half: string | null }) => x.half);
    expect((await sam.put(`/leave/${mine.id}`, { ...body, half: 'FIRST' })).body).toMatchObject({ half: 'FIRST', days: 0.5 });
    expect((await sam.put(`/leave/${mine.id}`, { ...body, half: 'FIRST', endDate: addDays(d, 1) })).status).toBe(400);
    expect((await sam.put(`/leave/${mine.id}`, { ...body, half: null })).body).toMatchObject({ half: null, days: 1 });
    expect((await sam.put(`/leave/${mine.id}`, body)).body).toMatchObject({ half: 'SECOND', days: 0.5 });
    expect((await admin.post(`/leave/${mine.id}/decision`, { decision: 'APPROVED' })).body).toMatchObject({ status: 'APPROVED', half: 'SECOND', days: 0.5 });
    expect((await prisma.notification.findFirstOrThrow({ where: { type: 'LEAVE_DECIDED' } })).body).toContain('Half day, second half');
    // The database itself refuses half of several days.
    await expect(prisma.leaveRequest.update({ where: { id: mine.id }, data: { endDate: new Date(addDays(d, 1)) } })).rejects.toThrow();
  });

  it('second half off: allows punching out from the middle of the working hours, once approved', async () => {
    const l = await off('SECOND', 'PENDING');
    await punchAt(ist('09:00:00'), 'IN');
    await expect(punchAt(ist('13:30:00'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringContaining('from 6:00') });
    await decideLeave(boss(), l.id, 'APPROVED', '');
    await expect(punchAt(ist('13:29:59'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringMatching(/from 1:30.*half-day leave starts/) });
    expect(await myToday(sales(), ist('13:00:00'))).toMatchObject({ state: 'working', canPunchOut: false, leave: { half: 'SECOND' }, checkout: { from: ist('13:30:00') } });
    expect(await myToday(sales(), ist('13:30:00'))).toMatchObject({ canPunchOut: true, checkout: { canRequest: false } });
    await expect(requestEarlyCheckout(sales(), { leaveAt: ist('15:00:00'), reason: 'Earlier' }, ist('12:00:00'))).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await punchAt(ist('13:30:00'), 'OUT')).toMatchObject({ state: 'completed', workedMinutes: 270, timing: 'ON_TIME' });
  });

  it('first half off, or rejected: the normal end of the day still applies', async () => {
    await off('FIRST'); await off('SECOND', 'REJECTED');
    expect(await myToday(sales(), ist('10:00:00'))).toMatchObject({ state: 'not_started', canPunchIn: true, leave: { half: 'FIRST' } });
    // Half a day later than usual is on time.
    expect(await punchAt(ist('13:30:00'), 'IN')).toMatchObject({ timing: 'ON_TIME', onTimeUntil: '13:35', lateUntil: '14:00' });
    await expect(punchAt(ist('17:59:00'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY' });
    expect(await punchAt(ist('18:00:00'), 'OUT')).toMatchObject({ state: 'completed', workedMinutes: 270 });
  });

  it('first half off, approved after the punch-in: that day is judged from the middle of the hours, once', async () => {
    const l = await off('FIRST', 'PENDING'), r = await punchAt(ist('13:40:00'), 'IN');
    expect(r).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:05' }); // not approved yet
    const other = await prisma.attendance.create({ data: { userId: saraId, date: asDate(D), timeZone: IST, punchInAt: ist('13:40:00'), timing: 'HALF_DAY', onTimeUntil: '09:05', lateUntil: '09:30' } });
    await decideLeave(boss(), l.id, 'APPROVED', '');
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ timing: 'LATE', onTimeUntil: '13:35', lateUntil: '14:00', punchInAt: ist('13:40:00') });
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:05' }); // someone else's day
    // Changed rules keep it so.
    await createRule(boss(), { startDate: D, onTimeUntil: '09:15', lateUntil: '09:45' }, ist('15:00:00'));
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ timing: 'ON_TIME', onTimeUntil: '13:45', lateUntil: '14:15' });
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:15' });
    await prisma.attendanceRule.deleteMany({});
  });

  it('does not count as a day on leave for Admin, and is noted on the day; whole days are as before', async () => {
    await admin.put('/attendance/hours', { start: '09:00', end: '18:00', tz: 'UTC' });
    const l = await off('FIRST');
    await prisma.leaveRequest.update({ where: { id: l.id }, data: { startDate: new Date(today()), endDate: new Date(today()) } });
    const row = async () => (await admin.get(`/attendance?tz=UTC&userId=${samId}`)).body;
    expect(await row()).toMatchObject({ items: [{ state: 'not_started', leave: { type: 'CASUAL', half: 'FIRST' } }], counts: { not_started: 1, on_leave: 0 } });
    await punchAs(sam);
    expect(await row()).toMatchObject({ items: [{ state: 'working', leave: { half: 'FIRST' } }] });
    await prisma.leaveRequest.update({ where: { id: l.id }, data: { half: null } });
    expect((await row()).items[0]).toMatchObject({ state: 'working', leave: null });
    await clearDay();
    expect(await row()).toMatchObject({ items: [{ state: 'on_leave', leave: { half: null } }], counts: { on_leave: 1 } });
    expect((await sam.get('/attendance/me?tz=UTC')).body.state).toBe('on_leave');
  });
});

describe('withdrawing a leave request', () => {
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); await prisma.auditLog.deleteMany({ where: { entityType: 'LeaveRequest' } }); };
  beforeEach(clear);
  afterAll(clear);
  const ask = async (who = sam, day = monday(1)) => { const r = await who.post('/leave', { type: 'CASUAL', startDate: day, endDate: day, reason: 'Family', tz: 'UTC' }); expect(r.status, r.text).toBe(201); return r.body.id as string; };
  const withdraw = (id: string, who = sam) => who.post(`/leave/${id}/withdraw`, {});
  const decide = (id: string, decision: string) => admin.post(`/leave/${id}/decision`, { decision, comment: 'Noted' });

  it('keeps the request as Withdrawn, for the employee and Admin, out of the pending counts', async () => {
    const id = await ask(), stay = await ask(sam, monday(8));
    const pending = async () => [(await admin.get('/attendance/summary?tz=UTC')).body.pendingLeave, (await sam.get('/attendance/me?tz=UTC')).body.pendingLeave, (await admin.get('/leave?status=PENDING')).body.total];
    expect(await pending()).toEqual([2, 2, 2]);
    const before = await prisma.leaveRequest.findUniqueOrThrow({ where: { id } });
    const r = await withdraw(id);
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ id, status: 'WITHDRAWN', days: 1, decidedAt: null, decidedBy: null });
    expect(await pending()).toEqual([1, 1, 1]);
    // Nothing else of the request changes, and it is still in both lists.
    expect(await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).toEqual({ ...before, status: 'WITHDRAWN', updatedAt: expect.any(Date) });
    expect((await sam.get('/leave/me')).body.items.map((x: { id: string }) => x.id).sort()).toEqual([id, stay].sort());
    expect((await admin.get('/leave?status=WITHDRAWN')).body.items).toEqual([expect.objectContaining({ id, status: 'WITHDRAWN', reason: 'Family' })]);
    expect((await admin.get('/leave')).body.total).toBe(2);
    expect((await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { createdAt: 'asc' } })).map((x) => x.action)).toEqual(['leave.request', 'leave.withdraw']);
    expect(await prisma.notification.count({ where: { userId: adminId, title: 'Sam Sales withdrew their leave request' } })).toBe(1);
  });

  it('frees the dates, and never shows as a day on leave', async () => {
    const id = await ask();
    expect((await withdraw(id)).status).toBe(200);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: await ask() } })).status).toBe('PENDING');
    await prisma.leaveRequest.create({ data: { userId: samId, type: 'CASUAL', startDate: asDate(today()), endDate: asDate(today()), days: 1, reason: 'Today', status: 'WITHDRAWN' } });
    expect((await sam.get('/attendance/me?tz=UTC')).body).toMatchObject({ state: 'not_started', leave: null, canPunchIn: true });
    expect((await admin.get('/attendance/summary?tz=UTC')).body.on_leave).toBe(0);
  });

  it('is only for the person\'s own pending request', async () => {
    const [ok, no, own] = [await ask(sam, monday(1)), await ask(sam, monday(8)), await ask(sam, monday(15))];
    for (const c of [sara, dev]) expect((await withdraw(own, c)).status).toBe(404);
    for (const c of [admin, manager]) expect((await withdraw(own, c)).status).toBe(403);
    expect((await withdraw('missing')).status).toBe(404);
    expect((await decide(ok, 'APPROVED')).status).toBe(200);
    expect((await decide(no, 'REJECTED')).status).toBe(200);
    for (const [id, status] of [[ok, 'APPROVED'], [no, 'REJECTED']] as const) {
      const r = await withdraw(id);
      expect([r.status, r.body.error.code]).toEqual([409, 'LEAVE_ALREADY_DECIDED']);
      expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).status).toBe(status);
    }
    expect((await withdraw(own)).status).toBe(200);
    // Once withdrawn it stays so: not again, not edited, not decided.
    const body = { type: 'SICK', startDate: monday(15), endDate: monday(15), reason: 'Back', tz: 'UTC' };
    for (const r of [await withdraw(own), await sam.put(`/leave/${own}`, body), await decide(own, 'APPROVED'), await decide(own, 'REJECTED')]) expect([r.status, r.body.error.code]).toEqual([409, 'LEAVE_WITHDRAWN']);
    expect(await prisma.leaveRequest.findUniqueOrThrow({ where: { id: own } })).toMatchObject({ status: 'WITHDRAWN', type: 'CASUAL', decidedById: null });
  });

  it('and a decision at the same moment: exactly one of them counts', async () => {
    for (let i = 0; i < 4; i++) {
      const id = await ask(sam, monday(1 + i * 7));
      const [w, d] = await Promise.all([withdraw(id), decide(id, 'APPROVED')]);
      expect([w.status, d.status].sort()).toEqual([200, 409]);
      expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).status).toBe(w.status === 200 ? 'WITHDRAWN' : 'APPROVED');
    }
  });
});

describe('cancelling approved leave', () => {
  const D = '2026-06-01', ist = (time: string, day = D) => new Date(`${day}T${time}+05:30`);
  const sales = () => ({ userId: samId, name: 'Sam Sales', roleKey: null, roleType: 'SALES' }) as unknown as Parameters<typeof punch>[0];
  const boss = () => ({ userId: adminId, name: 'Ada Admin', roleKey: 'ADMIN', roleType: 'GENERAL' }) as unknown as Parameters<typeof cancelLeave>[0];
  const punchAt = (now: Date, kind: 'IN' | 'OUT') => punch(sales(), kind, { token: captureToken(samId, kind, now).token, tz: 'Asia/Kolkata', location: null, locationError: 'denied' }, jpeg(), now);
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); await prisma.auditLog.deleteMany({ where: { entityType: 'LeaveRequest' } }); await prisma.attendanceRule.deleteMany({}); await prisma.setting.deleteMany({ where: { key: 'attendance.hours' } }); };
  beforeEach(clear);
  afterAll(clear);
  const make = (o: object = {}) => prisma.leaveRequest.create({ data: { userId: samId, type: 'SICK', startDate: asDate(monday(1)), endDate: asDate(monday(1)), days: 1, reason: 'Knee surgery', status: 'APPROVED', decidedById: adminId, decidedAt: new Date('2026-01-01T10:00:00Z'), decisionComment: 'Enjoy', ...o } });
  const cancel = (id: string, body: object = {}, who = admin) => who.post(`/leave/${id}/cancel`, body);

  it('keeps the request and its approval, says who, when and why, and tells the employee', async () => {
    const l = await make(), start = Date.now();
    const r = await cancel(l.id, { reason: ' Client visit moved ' });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ status: 'CANCELLED', cancelledBy: { id: adminId, name: 'Ada Admin' }, cancelReason: 'Client visit moved', decidedBy: { id: adminId }, decisionComment: 'Enjoy' });
    expect(Date.parse(r.body.cancelledAt)).toBeGreaterThanOrEqual(start - 1000);
    expect(await prisma.leaveRequest.findUniqueOrThrow({ where: { id: l.id } })).toEqual({ ...l, status: 'CANCELLED', cancelledById: adminId, cancelledAt: expect.any(Date), cancelReason: 'Client visit moved', updatedAt: expect.any(Date) });
    expect((await sam.get('/leave/me')).body.items).toEqual([expect.objectContaining({ id: l.id, status: 'CANCELLED', cancelReason: 'Client visit moved', cancelledBy: { id: adminId, name: 'Ada Admin' } })]);
    expect([(await admin.get('/leave?status=CANCELLED')).body.total, (await admin.get('/leave?status=APPROVED')).body.total]).toEqual([1, 0]);
    const notes = await prisma.notification.findMany({ where: { type: 'LEAVE_DECIDED' } });
    expect(notes.map((n) => [n.userId, n.title])).toEqual([[samId, 'Your approved leave was cancelled']]);
    expect(notes[0]!.body).toContain('Ada Admin: Client visit moved');
    // The audit log says who and when, never the kind of leave or the reasons.
    const log = await prisma.auditLog.findMany({ where: { entityId: l.id } });
    expect(log.map((x) => [x.action, x.actorId])).toEqual([['leave.cancel', adminId]]);
    expect(JSON.stringify(log)).not.toMatch(/sick|knee|client visit/i);
  });

  it('needs no reason, and frees the dates', async () => {
    const l = await make(), body = { type: 'CASUAL', startDate: monday(1), endDate: monday(1), reason: 'Family' };
    expect((await sam.post('/leave', body)).body.error.code).toBe('LEAVE_OVERLAP');
    expect((await cancel(l.id)).body).toMatchObject({ status: 'CANCELLED', cancelReason: '' });
    expect((await sam.post('/leave', body)).status).toBe(201);
    expect((await cancel((await make({ startDate: asDate(monday(8)), endDate: asDate(monday(8)) })).id, { reason: 'x'.repeat(5000) })).status).toBe(400);
  });

  it('is only for Admin, and only for approved leave, once', async () => {
    const l = await make();
    for (const c of [sam, sara, dev, manager]) expect((await cancel(l.id, {}, c)).status).toBe(403);
    expect((await new Client().post(`/leave/${l.id}/cancel`, {})).status).toBe(401);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: l.id } })).status).toBe('APPROVED');
    expect((await cancel('missing')).status).toBe(404);
    for (const status of ['PENDING', 'REJECTED', 'WITHDRAWN'] as const) {
      const x = await make({ status }), r = await cancel(x.id);
      expect([r.status, r.body.error.code]).toEqual([409, 'LEAVE_NOT_APPROVED']);
      expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: x.id } })).status).toBe(status);
    }
    const both = await Promise.all([cancel(l.id), cancel(l.id)]);
    expect(both.map((r) => r.body.error?.code ?? r.status).sort()).toEqual([200, 'LEAVE_CANCELLED']);
    expect(await prisma.notification.count({ where: { type: 'LEAVE_DECIDED' } })).toBe(1);
    // It stays cancelled.
    for (const r of [await admin.post(`/leave/${l.id}/decision`, { decision: 'APPROVED' }), await sam.post(`/leave/${l.id}/withdraw`, {}), await sam.put(`/leave/${l.id}`, { type: 'CASUAL', startDate: monday(1), endDate: monday(1), reason: 'Back' })]) expect(r.status).toBe(409);
    expect((await prisma.leaveRequest.findUniqueOrThrow({ where: { id: l.id } })).status).toBe('CANCELLED');
  });

  it('makes whole days working days again, everywhere they count', async () => {
    const day = monday(1), now = ist('10:00:00', day), l = await make({ endDate: asDate(addDays(day, 6)), days: 6 });
    const seen = async () => [(await myToday(sales(), now)).state, ...(await adminRows({ from: day, to: day, userId: samId }, now)).rows.map((x) => x.state)];
    expect(await seen()).toEqual(['on_leave', 'on_leave']);
    expect((await cancel(l.id)).body.days).toBe(6); // the count it was approved with
    expect(await seen()).toEqual(['not_started', 'not_started']);
    expect((await adminRows({ from: day, to: day, userId: samId }, now)).counts).toMatchObject({ on_leave: 0, not_started: 1 });
    expect((await myToday(sales(), ist('10:00:00', addDays(day, 6)))).state).toBe('weekly_holiday');
  });

  it('second half: punching out waits for the end of the working hours again; a day already over stays', async () => {
    const l = await make({ startDate: asDate(D), endDate: asDate(D), half: 'SECOND' });
    await punchAt(ist('09:00:00'), 'IN');
    await cancelLeave(boss(), l.id, '', ist('12:00:00'));
    await expect(punchAt(ist('13:30:00'), 'OUT')).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringContaining('from 6:00') });
    expect(await punchAt(ist('18:00:00'), 'OUT')).toMatchObject({ state: 'completed' });
    await clear();
    const l2 = await make({ startDate: asDate(D), endDate: asDate(D), half: 'SECOND' });
    await punchAt(ist('09:00:00'), 'IN'); const out = await punchAt(ist('13:30:00'), 'OUT');
    const was = await prisma.attendance.findUniqueOrThrow({ where: { id: out.id } });
    await cancelLeave(boss(), l2.id, '', ist('15:00:00'));
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: out.id } })).toEqual(was);
  });

  it('first half: the day is judged from its start again, that day or later, and nobody else\'s', async () => {
    for (const now of [ist('15:00:00'), ist('15:00:00', addDays(D, 3))]) {
      await clear();
      const l = await make({ startDate: asDate(D), endDate: asDate(D), half: 'FIRST' }), r = await punchAt(ist('13:30:00'), 'IN');
      expect(r).toMatchObject({ timing: 'ON_TIME', onTimeUntil: '13:35', lateUntil: '14:00' });
      const other = await prisma.attendance.create({ data: { userId: saraId, date: asDate(D), timeZone: 'Asia/Kolkata', punchInAt: ist('13:40:00'), timing: 'LATE', onTimeUntil: '13:35', lateUntil: '14:00' } });
      await cancelLeave(boss(), l.id, '', now);
      expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:05', lateUntil: '09:30', punchInAt: ist('13:30:00') });
      expect(await prisma.attendance.findUniqueOrThrow({ where: { id: other.id } })).toEqual(other);
    }
  });

  it('first half, the same day after the working hours changed: goes back to the times in force', async () => {
    const l = await make({ startDate: asDate(D), endDate: asDate(D), half: 'FIRST' }), r = await punchAt(ist('13:30:00'), 'IN');
    await prisma.setting.create({ data: { key: 'attendance.hours', value: { start: '09:00', end: '17:00', timeZone: 'Asia/Kolkata' } } });
    await cancelLeave(boss(), l.id, '', ist('15:00:00'));
    expect(await prisma.attendance.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ timing: 'HALF_DAY', onTimeUntil: '09:05', lateUntil: '09:30' });
  });
});

describe('Sundays and leave', () => {
  const SUNDAY = 'Sunday is a weekly holiday. Leave is not required for this day.';
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.notification.deleteMany({}); };
  beforeEach(clear);
  afterAll(clear);
  const ask = (startDate: string, endDate = startDate, more: object = {}) => sam.post('/leave', { type: 'CASUAL', startDate, endDate, reason: 'Family', tz: 'UTC', ...more });

  it('counts days as a calendar does', () => {
    for (let i = 0; i < 21; i++) for (let len = 1; len <= 21; len++) {
      const from = addDays('2026-12-20', i); let sundays = 0; // 20 December 2026 is a Sunday
      for (let k = 0; k < len; k++) if ((i + k) % 7 === 0) sundays++;
      expect(leaveDays(from, addDays(from, len - 1))).toEqual({ total: len, sundays, leave: len - sundays });
    }
  });

  it('refuses leave for only a Sunday, whole or half, new or edited', async () => {
    const m = monday(1), sun = addDays(m, 6);
    for (const r of [await ask(sun), await ask(sun, sun, { half: 'FIRST' }), await ask(sun, sun, { half: 'SECOND' })]) {
      expect(r.status).toBe(400);
      expect(r.body.error).toMatchObject({ message: SUNDAY, details: { startDate: SUNDAY } });
    }
    expect(await prisma.leaveRequest.count()).toBe(0);
    const { id } = (await ask(m)).body;
    expect((await sam.put(`/leave/${id}`, { type: 'CASUAL', startDate: sun, endDate: sun, reason: 'Family', tz: 'UTC' })).body.error.details).toEqual({ startDate: SUNDAY });
    expect(await prisma.leaveRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ startDate: asDate(m), days: 1 });
  });

  it('leaves Sundays out of several days, everywhere the count shows', async () => {
    const m = monday(1);
    const r = await ask(addDays(m, 4), addDays(m, 8)); // Friday to Tuesday
    expect(r.body).toMatchObject({ days: 4, startDate: addDays(m, 4), endDate: addDays(m, 8) });
    expect((await prisma.notification.findFirstOrThrow({ where: { type: 'LEAVE_REQUESTED' } })).body).toContain('(4 days)');
    expect((await admin.get('/leave')).body.items[0].days).toBe(4);
    const edit = await sam.put(`/leave/${r.body.id}`, { type: 'CASUAL', startDate: addDays(m, 6), endDate: addDays(m, 13), reason: 'Family', tz: 'UTC' }); // Sunday to Sunday
    expect(edit.body).toMatchObject({ days: 6 });
    expect((await admin.post(`/leave/${r.body.id}/decision`, { decision: 'APPROVED' })).body).toMatchObject({ status: 'APPROVED', days: 6 });
    expect((await ask(addDays(m, 5), addDays(m, 6))).body.error.code).toBe('LEAVE_OVERLAP'); // the span still clashes
    expect((await ask(addDays(m, 20), addDays(m, 79))).body.days).toBe(51); // 60 calendar days, 9 Sundays
    expect((await ask(addDays(m, 100), addDays(m, 160))).body.error.details).toEqual({ endDate: 'One request can cover at most 60 calendar days' });
  });

  it('puts right a request from before the rule when it is decided, and leaves decided ones alone', async () => {
    const m = monday(1), make = (from: string, to: string, days: number, status: 'PENDING' | 'APPROVED') => prisma.leaveRequest.create({ data: { userId: samId, type: 'CASUAL', startDate: asDate(from), endDate: asDate(to), days, reason: 'Old', status } });
    const span = await make(addDays(m, 4), addDays(m, 7), 4, 'PENDING'), only = await make(addDays(m, 13), addDays(m, 13), 1, 'PENDING'), done = await make(addDays(m, 18), addDays(m, 21), 4, 'APPROVED');
    const days = Object.fromEntries((await admin.get('/leave')).body.items.map((x: { id: string; days: number }) => [x.id, x.days]));
    expect(days).toEqual({ [span.id]: 3, [only.id]: 0, [done.id]: 4 });
    expect((await admin.post(`/leave/${span.id}/decision`, { decision: 'APPROVED' })).body.days).toBe(3);
    const no = await admin.post(`/leave/${only.id}/decision`, { decision: 'APPROVED' });
    expect([no.status, no.body.error.code]).toEqual([422, 'LEAVE_NOT_REQUIRED']);
    expect((await admin.post(`/leave/${only.id}/decision`, { decision: 'REJECTED', comment: 'A holiday' })).body.status).toBe('REJECTED');
  });
});

describe('the company\'s time zone', () => {
  const IST = 'Asia/Kolkata', at = (d: string, time: string) => new Date(`${d}T${time}+05:30`);
  const person = (userId: string, name = 'Sam Sales') => ({ userId, name, roleKey: null, roleType: 'SALES' }) as unknown as Parameters<typeof punch>[0];
  const boss = () => ({ userId: adminId, name: 'Ada Admin', roleKey: 'ADMIN', roleType: 'GENERAL' }) as unknown as Parameters<typeof setHours>[0];
  const punchAt = (userId: string, now: Date, tz: string, kind: 'IN' | 'OUT' = 'IN') => punch(person(userId), kind, { token: captureToken(userId, kind, now).token, tz, location: null, locationError: 'denied' }, jpeg(), now);
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.attendanceRule.deleteMany({}); await prisma.setting.deleteMany({ where: { key: 'attendance.hours' } }); };
  beforeEach(clear);
  afterAll(async () => { await clear(); await dayIsOver(); });

  it('decides the day and the result for everyone before any hours are saved, whatever their phones say', async () => {
    // Monday 8 June 2026, 11:00 in India: 06:30 in London, and still Sunday evening in Honolulu.
    const now = at('2026-06-08', '11:00:00');
    for (const [userId, tz] of [[samId, IST], [saraId, 'Europe/London'], [devId, 'Pacific/Honolulu']] as const) {
      expect(await myToday(person(userId), now), tz).toMatchObject({ date: '2026-06-08', state: 'not_started', hours: { start: '09:00', end: '18:00', timeZone: IST } });
      expect(await punchAt(userId, now, tz), tz).toMatchObject({ date: '2026-06-08', timing: 'HALF_DAY', timeZone: IST });
      await expect(punchAt(userId, at('2026-06-08', '17:59:00'), tz, 'OUT'), tz).rejects.toMatchObject({ code: 'CHECKOUT_TOO_EARLY', message: expect.stringContaining('6:00') });
      expect(await punchAt(userId, at('2026-06-08', '18:00:00'), tz, 'OUT'), tz).toMatchObject({ state: 'completed', workedMinutes: 420 });
    }
    // The device's zone is noted only when it shows another time; the older name of the same zone does not.
    await clearDay();
    const noted = async () => (await prisma.auditLog.findFirstOrThrow({ where: { action: 'attendance.punch_in' }, orderBy: { createdAt: 'desc' } })).details;
    await punchAt(samId, now, 'Asia/Calcutta'); expect(await noted()).not.toHaveProperty('Time zone of the device');
    await punchAt(saraId, now, 'Europe/London'); expect(await noted()).toMatchObject({ 'Time zone of the device': 'Europe/London' });
  });

  it('starts and ends the Sunday holiday at midnight in the company, in attendance, the report and leave', async () => {
    const sat = at('2026-06-06', '23:59:00'), sun = at('2026-06-07', '00:01:00'), last = at('2026-06-07', '23:59:00'), mon = at('2026-06-08', '00:01:00');
    const states = await Promise.all([sat, sun, last, mon].map(async (now) => { const d = await myToday(person(samId), now); return [d.date, d.state]; }));
    expect(states).toEqual([['2026-06-06', 'not_started'], ['2026-06-07', 'weekly_holiday'], ['2026-06-07', 'weekly_holiday'], ['2026-06-08', 'not_started']]);
    const was = await prisma.user.findUniqueOrThrow({ where: { id: samId }, select: { createdAt: true } });
    await prisma.user.update({ where: { id: samId }, data: { createdAt: new Date('2026-05-01') } });
    // A whole week: six working days and Sunday. The report has no row for a day that has not started in the company.
    const report = async (now: Date) => (await adminRows({ from: '2026-06-01', to: '2026-06-08', userId: samId }, now)).rows.map((r) => [r.date.slice(8), r.state]);
    expect(await report(last)).toEqual([['07', 'weekly_holiday'], ...['06', '05', '04', '03', '02', '01'].map((d) => [d, 'not_started'])]);
    expect((await report(mon))[0]).toEqual(['08', 'not_started']);
    await prisma.user.update({ where: { id: samId }, data: was });
    // Leave: Saturday is still today at 23:59 in India, and the past two minutes later. Friday to Monday is three days.
    const ask = (startDate: string, endDate: string, now: Date) => requestLeave(person(samId), { type: 'CASUAL', startDate, endDate, half: null, reason: 'Trip' }, now);
    expect((await ask('2026-06-06', '2026-06-06', sat)).days).toBe(1);
    await prisma.leaveRequest.deleteMany({});
    await expect(ask('2026-06-06', '2026-06-06', sun)).rejects.toMatchObject({ details: { startDate: PAST_LEAVE } });
    expect((await ask('2026-06-12', '2026-06-15', mon)).days).toBe(3);
  });

  it('is changed only on purpose, judging today again and leaving earlier days', async () => {
    const before = await punchAt(samId, at('2026-06-08', '10:00:00'), IST); // half day
    await punchAt(samId, at('2026-06-08', '18:00:00'), IST, 'OUT');
    const today = await punchAt(samId, at('2026-06-09', '10:00:00'), IST);
    const row = async (id: string) => { const r = await prisma.attendance.findUniqueOrThrow({ where: { id } }); return [r.timing, r.timeZone, dayIn(r.date, 'UTC')]; };
    // New hours alone move no clock.
    await setHours(boss(), { start: '09:00', end: '17:30' }, at('2026-06-09', '11:00:00'));
    expect([await row(before.id), await row(today.id)]).toEqual([['HALF_DAY', IST, '2026-06-08'], ['HALF_DAY', IST, '2026-06-09']]);
    // 10:00 in India is 08:30 in Dubai.
    await setHours(boss(), { start: '09:00', end: '17:30', tz: 'Asia/Dubai' }, at('2026-06-09', '11:00:00'));
    expect([await row(before.id), await row(today.id)]).toEqual([['HALF_DAY', IST, '2026-06-08'], ['ON_TIME', 'Asia/Dubai', '2026-06-09']]);
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'attendance.hours' }, orderBy: { createdAt: 'desc' } })).details).toEqual({ 'Time zone': { from: IST, to: 'Asia/Dubai' } });
    // Rules follow the same clock, so hours and rules cannot disagree.
    const r = await createRule(boss(), { startDate: '2026-06-09', onTimeUntil: '08:00', lateUntil: '08:15' }, at('2026-06-09', '11:00:00'));
    expect(r).toMatchObject({ today: '2026-06-09', timeZone: 'Asia/Dubai', rules: [{ timeZone: 'Asia/Dubai' }] });
    expect(await row(today.id)).toEqual(['HALF_DAY', 'Asia/Dubai', '2026-06-09']);
  });
});

describe('Sundays in attendance', () => {
  // 7 June 2026 is a Sunday.
  const IST = 'Asia/Kolkata', SAT = '2026-06-06', SUN = '2026-06-07', MON = '2026-06-08', at = (d: string, time: string) => new Date(`${d}T${time}+05:30`);
  const sales = () => ({ userId: samId, name: 'Sam Sales', roleKey: null, roleType: 'SALES' }) as unknown as Parameters<typeof punch>[0];
  const punchAt = (now: Date, kind: 'IN' | 'OUT') => punch(sales(), kind, { token: captureToken(samId, kind, now).token, tz: IST, location: null, locationError: 'denied' }, jpeg(), now);
  const clear = async () => { await clearDay(); await prisma.leaveRequest.deleteMany({}); await prisma.setting.deleteMany({ where: { key: 'attendance.hours' } }); };
  const made: { id: string; createdAt: Date }[] = [];
  const list = (more: object = {}) => adminRows({ from: SAT, to: MON, userId: samId, ...more }, at(MON, '20:00:00'));
  beforeAll(async () => {
    made.push(...await prisma.user.findMany({ where: { id: { in: [samId, saraId, devId] } }, select: { id: true, createdAt: true } }));
    await prisma.user.updateMany({ where: { id: { in: made.map((u) => u.id) } }, data: { createdAt: new Date('2026-05-01') } });
  });
  beforeEach(clear);
  afterAll(async () => { await clear(); for (const u of made) await prisma.user.update({ where: { id: u.id }, data: { createdAt: u.createdAt } }); await dayIsOver(); });

  it('show as a weekly holiday, not as missing or on leave', async () => {
    expect((await list()).rows.map((r) => [r.date, r.state])).toEqual([[MON, 'not_started'], [SUN, 'weekly_holiday'], [SAT, 'not_started']]);
    await prisma.leaveRequest.create({ data: { userId: samId, type: 'CASUAL', startDate: asDate(SAT), endDate: asDate(MON), days: 2, reason: 'Trip', status: 'APPROVED' } });
    const r = await list();
    expect(r.rows.map((x) => [x.date, x.state, x.leave?.type ?? null])).toEqual([[MON, 'on_leave', 'CASUAL'], [SUN, 'weekly_holiday', null], [SAT, 'on_leave', 'CASUAL']]);
    expect(r.counts).toEqual({ not_started: 0, working: 0, completed: 0, incomplete: 0, on_leave: 2, weekly_holiday: 1 }); // as many days on leave as the request has
    expect((await list({ status: 'weekly_holiday' })).rows.map((x) => x.date)).toEqual([SUN]);
    expect(await myToday(sales(), at(SUN, '10:00:00'))).toMatchObject({ date: SUN, state: 'weekly_holiday', leave: null, record: null, canPunchIn: true });
    expect(await myToday(sales(), at(MON, '10:00:00'))).toMatchObject({ date: MON, state: 'on_leave', leave: { type: 'CASUAL' } });
    expect((await admin.get('/attendance?tz=UTC&status=weekly_holiday')).status).toBe(200);
  });

  it('count as worked for someone who does punch in', async () => {
    await punchAt(at(SUN, '09:00:00'), 'IN');
    expect(await myToday(sales(), at(SUN, '12:00:00'))).toMatchObject({ state: 'working', record: { timing: 'ON_TIME' } });
    await punchAt(at(SUN, '18:00:00'), 'OUT');
    const r = await list();
    expect(r.rows.map((x) => [x.date, x.state])).toEqual([[MON, 'not_started'], [SUN, 'completed'], [SAT, 'not_started']]);
    expect(r.counts).toMatchObject({ completed: 1, weekly_holiday: 0 });
  });
});

describe('leave on past dates', () => {
  // Wednesday 10 June 2026, 10:00 in India.
  const IST = 'Asia/Kolkata', TODAY = '2026-06-10', d = (n: number) => addDays(TODAY, n), at = (day: string, time: string) => new Date(`${day}T${time}+05:30`), NOW = at(TODAY, '10:00:00');
  const sales = () => ({ userId: samId, name: 'Sam Sales', roleKey: null, roleType: 'SALES' }) as unknown as Parameters<typeof requestLeave>[0];
  const input = (startDate: string, endDate = startDate, more: object = {}) => ({ type: 'SICK', startDate, endDate, half: null, reason: 'Fever', tz: IST, ...more }) as Parameters<typeof requestLeave>[1];
  const result = (p: Promise<{ days: number }>) => p.then((r) => r.days, (e: { status: number; details?: unknown }) => [e.status, e.details]);
  const ask = (start: string, end?: string, more?: object, now = NOW) => result(requestLeave(sales(), input(start, end, more), now));
  const clear = () => prisma.leaveRequest.deleteMany({});
  beforeEach(clear);
  afterAll(async () => { await clear(); await dayIsOver(); });

  it('is refused for one day, half a day and several days; today and later are fine', async () => {
    const no = [400, { startDate: PAST_LEAVE }];
    expect(await ask(d(-1))).toEqual(no);
    expect(await ask(d(-1), d(-1), { half: 'FIRST' })).toEqual(no);
    expect(await ask(d(-5), d(-3))).toEqual(no);
    expect(await ask(d(-1), d(2))).toEqual(no); // also when only the start has passed
    expect(await ask('2026-06-07')).toEqual(no); // a past Sunday
    expect(await prisma.leaveRequest.count()).toBe(0);
    expect(await ask(TODAY)).toBe(1);
    expect(await ask(d(1), d(5))).toBe(4); // Thursday to Monday, without the Sunday
    expect(await ask('2026-06-21')).toEqual([400, { startDate: 'Sunday is a weekly holiday. Leave is not required for this day.' }]);

    const y = addDays(today(), -1), r = await sam.post('/leave', { type: 'SICK', startDate: y, endDate: y, reason: 'Fever', tz: 'UTC' });
    expect([r.status, r.body.error.details]).toEqual([400, { startDate: PAST_LEAVE }]);
  });

  it('goes by the company clock, whatever time zone the device claims', async () => {
    await dayIsOver(IST);
    const late = at(TODAY, '00:30:00'); // still 9 June in UTC and further west
    for (const tz of ['UTC', 'Pacific/Pago_Pago']) expect(await ask(d(-1), d(-1), { tz }, late)).toEqual([400, { startDate: PAST_LEAVE }]);
    expect(await ask(TODAY, TODAY, { tz: 'Pacific/Pago_Pago' }, late)).toBe(1);
  });

  it('leaves earlier requests alone: they can still be changed, decided and withdrawn, but gain no past days', async () => {
    const make = (start: string, end: string, status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN' = 'PENDING') => prisma.leaveRequest.create({ data: { userId: samId, type: 'SICK', startDate: asDate(start), endDate: asDate(end), days: 1, reason: 'Fever', status } });
    const r = await make(d(-2), d(1)), edit = (start: string, end: string, more: object = {}) => result(updateLeave(sales(), r.id, input(start, end, more), NOW));
    expect(await edit(d(-2), d(1), { reason: 'High fever' })).toBe(4); // Monday to Thursday
    expect(await edit(d(-2), d(2))).toBe(5); // extended into the future
    expect(await edit(d(-3), d(2))).toEqual([400, { startDate: PAST_LEAVE }]); // begun earlier
    expect(await edit(d(-1), TODAY)).toBe(2); // shortened
    expect(pastLeave(TODAY, { startDate: d(-5), endDate: d(1) }, { startDate: d(-5), endDate: d(-4) })).toBe('endDate'); // days between have passed
    expect(pastLeave(TODAY, { startDate: d(-5), endDate: d(1) }, { startDate: d(-5), endDate: d(-1) })).toBeNull();

    const [a, b, c] = await Promise.all([make(d(-20), d(-20)), make(d(-22), d(-22)), make(d(-23), d(-23))]);
    for (const s of ['APPROVED', 'REJECTED', 'WITHDRAWN'] as const) await make(d(-30), d(-30), s);
    expect((await admin.post(`/leave/${a.id}/decision`, { decision: 'APPROVED' })).body.status).toBe('APPROVED');
    expect((await admin.post(`/leave/${b.id}/decision`, { decision: 'REJECTED', comment: 'No' })).body.status).toBe('REJECTED');
    expect((await sam.post(`/leave/${c.id}/withdraw`)).body.status).toBe('WITHDRAWN');
    expect((await sam.get('/leave/me')).body.total).toBe(7);
  });
});
