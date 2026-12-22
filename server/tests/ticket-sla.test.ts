// Ticket deadlines (SLA): worked out from priority, creation, reopening and the targets in Settings; nothing stored on
// the ticket. Staff only: never in what SocialSell receives.
import { beforeAll, describe, expect, it } from 'vitest';
import { publicTicket, publicTicketSelect } from '../src/integration/serializers.ts';
import { sendSlaReminders } from '../src/services/sla.ts';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

const H = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * H);
let admin: Client, dev: Client, other: Client;
let ada: { id: string; email: string }, dina: { id: string; email: string }, oscar: { id: string; email: string };
let customerId: string;
type T = { id: string; number: string };

async function ticket(subject: string, o: { priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'; createdHoursAgo?: number; assigneeId?: string } = {}): Promise<T> {
  const r = await admin.post('/tickets', { customerId, subject, description: 'Details', ...(o.assigneeId && { assigneeId: o.assigneeId }) });
  expect(r.status, r.text).toBe(201);
  return prisma.ticket.update({ where: { id: r.body.id }, data: { priority: o.priority ?? 'NORMAL', createdAt: ago(o.createdHoursAgo ?? 0) }, select: { id: true, number: true } });
}
const setSla = async (v: object) => {
  const row = await prisma.setting.findUniqueOrThrow({ where: { key: 'sla' } });
  await prisma.setting.update({ where: { key: 'sla' }, data: { value: { ...(row.value as object), ...v } } });
};
const slaOf = async (c: Client, t: T) => (await c.get(`/tickets/${t.number}`)).body.sla;
const numbers = async (c: Client, query: string) => (await c.get(`/tickets?${query}&pageSize=100`)).body.items.map((x: { number: string }) => x.number).sort();
const notices = (type: string, ticketId: string) => prisma.notification.findMany({ where: { type, ticketId }, select: { userId: true } });

beforeAll(async () => {
  const roles = await reset();
  ada = await makeUser('Ada Admin', roles.admin.id);
  const devRole = await makeRole('Developer', ['dashboard.view', 'tickets.view', 'tickets.change_status', 'tickets.change_priority', 'tickets.reply', 'reports.view']);
  dina = await makeUser('Dina Dev', devRole.id);
  oscar = await makeUser('Oscar Other', devRole.id);
  admin = await signIn(ada);
  dev = await signIn(dina);
  other = await signIn(oscar);
  customerId = (await admin.post('/customers', { name: 'Acme Owner', company: 'Acme', email: 'owner@acme.test' })).body.id;
});

describe('deadline settings', () => {
  it('records when tracking started, once, with the default targets', async () => {
    const s = (await admin.get('/settings')).body.sla;
    expect(s.targets).toEqual({ URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 240 });
    expect(s.dueSoonHours).toBe(4);
    expect(Date.now() - Date.parse(s.startedAt)).toBeLessThan(60_000);
    expect((await admin.get('/settings')).body.sla.startedAt).toBe(s.startedAt);
    expect(await prisma.setting.count({ where: { key: 'sla' } })).toBe(1);
  });

  it('lets someone who manages settings change the targets, validated and audited, keeping the start date', async () => {
    const before = (await admin.get('/settings')).body.sla.startedAt;
    for (const bad of [
      { targets: { URGENT: 0, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 4 },
      { targets: { URGENT: 1.5, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 4 },
      { targets: { URGENT: 24, HIGH: 48, NORMAL: 120 }, dueSoonHours: 4 },
      { targets: { URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 99999 }, dueSoonHours: 4 },
      { targets: { URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 500 },
      { targets: { URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 4, startedAt: new Date().toISOString() },
    ]) expect((await admin.put('/settings/sla', bad)).status).toBe(400);
    expect((await dev.put('/settings/sla', { targets: { URGENT: 8, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 4 })).status).toBe(403);
    const r = await admin.put('/settings/sla', { targets: { URGENT: 8, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 2 });
    expect(r.status, r.text).toBe(200);
    expect(r.body.sla).toEqual({ targets: { URGENT: 8, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 2, startedAt: before });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'settings.update', entityName: 'Ticket deadlines' } });
    expect(log.details).toEqual({ 'Urgent target (hours)': { from: 24, to: 8 }, 'Due soon (hours before)': { from: 4, to: 2 } });
    // Other settings are untouched, and the general settings form cannot change deadlines.
    await admin.put('/settings', { companyName: 'Acme Support', sla: { targets: { URGENT: 1, HIGH: 1, NORMAL: 1, LOW: 1 }, dueSoonHours: 1 } });
    expect((await admin.get('/settings')).body.sla.targets.URGENT).toBe(8);
    await admin.put('/settings/sla', { targets: { URGENT: 24, HIGH: 48, NORMAL: 120, LOW: 240 }, dueSoonHours: 4 });
  });
});

describe('deadlines on tickets', () => {
  let overdue: T, soon: T, fine: T, waiting: T, met: T, late: T, others: T;
  beforeAll(async () => {
    await setSla({ startedAt: ago(30 * 24).toISOString() });
    overdue = await ticket('Overdue', { priority: 'URGENT', createdHoursAgo: 30, assigneeId: dina.id });
    soon = await ticket('Due soon', { priority: 'HIGH', createdHoursAgo: 46, assigneeId: dina.id });
    fine = await ticket('On track', { priority: 'NORMAL', createdHoursAgo: 1, assigneeId: dina.id });
    waiting = await ticket('Waiting', { priority: 'URGENT', createdHoursAgo: 48, assigneeId: dina.id });
    expect((await admin.put(`/tickets/${waiting.number}/status`, { status: 'WAITING_FOR_CUSTOMER' })).status).toBe(200);
    met = await ticket('Met', { priority: 'NORMAL', createdHoursAgo: 10, assigneeId: dina.id });
    expect((await admin.put(`/tickets/${met.number}/status`, { status: 'COMPLETED', resolution: 'Done' })).status).toBe(200);
    late = await ticket('Late', { priority: 'URGENT', createdHoursAgo: 50, assigneeId: dina.id });
    expect((await admin.put(`/tickets/${late.number}/status`, { status: 'COMPLETED', resolution: 'Done' })).status).toBe(200);
    others = await ticket('Someone else', { priority: 'URGENT', createdHoursAgo: 40, assigneeId: oscar.id });
  });

  it('works out each deadline and its state on the ticket page and in the list', async () => {
    const want: [T, string, number][] = [[overdue, 'overdue', 24], [soon, 'due_soon', 48], [fine, 'on_track', 120], [waiting, 'on_hold', 24], [met, 'met', 120], [late, 'missed', 24]];
    const list = (await admin.get('/tickets?view=all&pageSize=100')).body.items as { number: string; sla: { state: string } }[];
    for (const [t, state, hours] of want) {
      const s = await slaOf(admin, t);
      expect(s, t.number).toMatchObject({ state, targetHours: hours });
      const created = (await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).createdAt.getTime();
      expect(Date.parse(s.dueAt)).toBe(created + hours * H);
      expect(list.find((x) => x.number === t.number)?.sla.state).toBe(state);
    }
  });

  it('filters and counts overdue and due-soon tickets, leaving out those on hold, within each person\'s own tickets', async () => {
    expect(await numbers(admin, 'sla=overdue')).toEqual([overdue.number, others.number].sort());
    expect(await numbers(admin, 'sla=due_soon')).toEqual([soon.number]);
    expect(await numbers(dev, 'sla=overdue')).toEqual([overdue.number]);
    expect(await numbers(admin, 'sla=overdue&assignee=me')).toEqual([]);
    expect((await admin.get('/tickets?sla=late')).status).toBe(400);
    const q = (await admin.get('/tickets/queues')).body;
    expect([q.overdue, q.dueSoon]).toEqual([2, 1]);
    const d = (await dev.get('/tickets/queues')).body;
    expect([d.overdue, d.dueSoon]).toEqual([1, 1]);
    const c = (await dev.get('/dashboard/developer')).body.counts;
    expect([c.overdue, c.dueSoon]).toEqual([1, 1]);
    expect((await other.get('/dashboard/developer')).body.counts.overdue).toBe(1);
  });

  it('recalculates when the priority changes', async () => {
    expect((await admin.put(`/tickets/${others.number}/priority`, { priority: 'LOW' })).status).toBe(200);
    expect(await slaOf(admin, others)).toMatchObject({ state: 'on_track', targetHours: 240 });
    expect(await numbers(admin, 'sla=overdue')).toEqual([overdue.number]);
    await admin.put(`/tickets/${others.number}/priority`, { priority: 'URGENT' });
    expect((await slaOf(admin, others)).state).toBe('overdue');
  });

  it('starts a new clock when a ticket is reopened', async () => {
    expect((await admin.post(`/tickets/${late.number}/reopen`)).status).toBe(200);
    const s = await slaOf(admin, late);
    expect(s.state).toBe('on_track');
    expect(Math.abs(Date.parse(s.dueAt) - (Date.now() + 24 * H))).toBeLessThan(60_000);
    await admin.put(`/tickets/${late.number}/status`, { status: 'COMPLETED', resolution: 'Done again' });
    expect((await slaOf(admin, late)).state).toBe('met');
  });

  it('shows deadline results in reports and their exports', async () => {
    const r = (await admin.get('/reports')).body;
    expect(r.deadlines).toMatchObject({ met: 2, missed: 0, overdue: 2 });
    const mine = (await dev.get('/reports')).body;
    expect(mine.deadlines).toMatchObject({ met: 2, overdue: 1 });
    const row = (await admin.get('/reports')).body.managers.find((m: { id: string }) => m.id === dina.id);
    expect(row).toMatchObject({ overdue: 1, slaMet: 2, slaMissed: 0 });
    const csv = (await admin.get('/reports/export?kind=managers')).text;
    expect(csv.split('\n')[0]).toContain('Overdue now,Resolved on time,Resolved late');
    const tickets = (await admin.get('/reports/export?kind=tickets')).text.split('\n');
    expect(tickets[0]).toContain('Deadline,Deadline status');
    expect(tickets.find((l) => l.includes(overdue.number))).toContain('Overdue');
    expect(tickets.find((l) => l.includes(waiting.number))).toContain('On hold');
  });

  it('sends each reminder once, to the right people, and none for tickets on hold', async () => {
    await Promise.all([sendSlaReminders(), sendSlaReminders()]);
    await sendSlaReminders();
    expect((await notices('TICKET_OVERDUE', overdue.id)).map((n) => n.userId).sort()).toEqual([ada.id, dina.id].sort());
    expect((await notices('TICKET_DUE_SOON', soon.id)).map((n) => n.userId)).toEqual([dina.id]);
    expect(await notices('TICKET_OVERDUE', waiting.id)).toEqual([]);
    expect(await notices('TICKET_DUE_SOON', fine.id)).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: 'ticket.sla_overdue', entityId: overdue.id } })).toBe(1);
    // When it is overdue later, the due-soon ticket gets its overdue alert, once.
    await sendSlaReminders(new Date(Date.now() + 3 * H));
    await sendSlaReminders(new Date(Date.now() + 3 * H));
    expect((await notices('TICKET_OVERDUE', soon.id)).length).toBe(2);
    // Reopened: a new clock, so its reminders may come again.
    await admin.put(`/tickets/${overdue.number}/status`, { status: 'COMPLETED', resolution: 'Done' });
    await admin.post(`/tickets/${overdue.number}/reopen`);
    await sendSlaReminders(new Date(Date.now() + 25 * H));
    expect((await notices('TICKET_OVERDUE', overdue.id)).length).toBe(4);
  });

  it('never sends deadlines to SocialSell', async () => {
    const t = await prisma.ticket.findUniqueOrThrow({ where: { id: overdue.id }, select: publicTicketSelect });
    expect(JSON.stringify(publicTicket(t))).not.toMatch(/sla|dueAt|deadline/i);
    const events = await prisma.outboundEvent.findMany({ select: { payload: true } });
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(JSON.stringify(e.payload)).not.toMatch(/"sla"|dueAt|deadline/i);
  });
});

describe('tickets older than tracking', () => {
  it('count from when tracking started, so they are not overdue on day one', async () => {
    await setSla({ startedAt: new Date().toISOString() });
    const old = await ticket('Old urgent', { priority: 'URGENT', createdHoursAgo: 24 * 60, assigneeId: dina.id });
    const s = await slaOf(admin, old);
    expect(s.state).toBe('on_track');
    expect(await numbers(admin, 'sla=overdue')).not.toContain(old.number);
    // Finished before tracking started: no deadline result.
    await prisma.ticket.update({ where: { id: old.id }, data: { status: 'COMPLETED', resolvedAt: ago(24 * 50) } });
    expect(await slaOf(admin, old)).toBeNull();
  });
});
