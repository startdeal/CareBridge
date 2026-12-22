// Admin payment reports: date, status and type filters, totals by payment date and refund date, and the CSV export.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Permission } from '@sscc/shared';
import { Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

let admin: Client, manager: Client, sales: Client;
const NOV = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T23:59:59.999Z' };
const at = (s: string) => new Date(`${s}Z`);
const ids: Record<string, string> = {};
/** One CSV line into cells (quoted cells may hold commas). */
function cells(line: string) {
  const out: string[] = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch; }
    else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  return [...out, cur];
}

/** A payment as the payment flow leaves it, and the `payment.refunded` audit entries the refunds would have written. */
async function pay(key: string, o: {
  subject: { proposalId?: string; ticketFeeId?: string; entity: 'Proposal' | 'TicketFee'; number: string }; customerId: string; amount: number; status: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
  created: string; paid?: string; failed?: string; refundedAt?: string; refunds?: [date: string, runningTotal: string][]; refundedAmount?: number; mode?: string; provider?: string;
}) {
  const p = await prisma.payment.create({ data: {
    proposalId: o.subject.proposalId, ticketFeeId: o.subject.ticketFeeId, customerId: o.customerId, provider: o.provider ?? 'RAZORPAY', mode: o.mode ?? 'live',
    orderId: `order_${key}`, providerPaymentId: o.paid ? `pay_${key}` : null, amount: o.amount, currency: 'INR', status: o.status,
    refundedAmount: o.refundedAmount ?? 0, createdAt: at(o.created), paidAt: o.paid ? at(o.paid) : null, failedAt: o.failed ? at(o.failed) : null, refundedAt: o.refundedAt ? at(o.refundedAt) : null,
  } });
  for (const [date, total] of o.refunds ?? []) {
    await prisma.auditLog.create({ data: { actorType: 'SYSTEM', actorName: 'Razorpay', action: 'payment.refunded', entityType: o.subject.entity, entityId: o.subject.proposalId ?? o.subject.ticketFeeId, entityName: o.subject.number, createdAt: at(date), details: { provider: p.provider, mode: p.mode, orderId: p.orderId, refunded: total, currency: 'INR' } } });
  }
  ids[key] = p.id;
}

beforeAll(async () => {
  const R = await reset();
  const a = await makeUser('Ada Admin', R.admin.id); admin = await signIn(a);
  manager = await signIn(await makeUser('Max Manager', (await makeRole('Service manager', ['services.view', 'services.manage', 'customers.view', 'customers.view_all', 'tickets.view', 'tickets.view_all'] as Permission[])).id));
  sales = await signIn(await makeUser('Sara Sales', (await makeRole('Sales', ['leads.view', 'services.view'] as Permission[])).id));
  const c = await prisma.customer.create({ data: { name: 'Bloom Bakery', email: 'bloom@shop.test' } });
  const proposal = async (n: number) => {
    const r = await admin.post('/proposals', { title: `Work ${n}`, description: 'Details', estimatedPrice: 1000, currency: 'INR', customerId: c.id });
    expect(r.status, r.text).toBe(201);
    return { proposalId: r.body.id as string, entity: 'Proposal' as const, number: r.body.number as string };
  };
  const t = await admin.post('/tickets', { customerId: c.id, subject: 'Setup help', description: 'Details' });
  const fee = async (n: number) => {
    const f = await prisma.ticketFee.create({ data: { number: `SF-2026-0000${n}`, ticketId: t.body.id, name: 'Priority support', amount: 500, currency: 'INR', createdByName: 'Ada Admin' } });
    return { ticketFeeId: f.id, entity: 'TicketFee' as const, number: f.number };
  };
  const base = { customerId: c.id };
  // Paid in November, nothing refunded.
  await pay('A', { ...base, subject: await proposal(1), amount: 1000, status: 'SUCCESSFUL', created: '2026-11-05T00:00:00', paid: '2026-11-05T00:00:00' });
  // Paid in November, 200 of 500 refunded on 20 November.
  await pay('B', { ...base, subject: await fee(1), amount: 500, status: 'SUCCESSFUL', created: '2026-11-10T09:00:00', paid: '2026-11-10T09:00:00', refundedAmount: 200, refunds: [['2026-11-20T10:00:00', '200.00']] });
  // Paid in October; 300 refunded in October, the other 500 on 3 November.
  await pay('C', { ...base, subject: await proposal(2), amount: 800, status: 'REFUNDED', created: '2026-10-25T08:00:00', paid: '2026-10-25T08:00:00', refundedAmount: 800, refundedAt: '2026-11-03T12:00:00', refunds: [['2026-10-28T12:00:00', '300.00'], ['2026-11-03T12:00:00', '800.00']] });
  // Started in November, never paid; failed in November.
  await pay('D', { ...base, subject: await proposal(3), amount: 400, status: 'PENDING', created: '2026-11-07T08:00:00' });
  await pay('E', { ...base, subject: await fee(2), amount: 250, status: 'FAILED', created: '2026-11-08T08:00:00', failed: '2026-11-08T08:05:00' });
  // Paid in December: outside November.
  await pay('F', { ...base, subject: await proposal(4), amount: 700, status: 'SUCCESSFUL', created: '2026-12-02T08:00:00', paid: '2026-12-02T08:00:00' });
  // A mock test payment in November: totalled apart from live money.
  await pay('G', { ...base, subject: await proposal(5), amount: 999, status: 'SUCCESSFUL', created: '2026-11-12T08:00:00', paid: '2026-11-12T08:00:00', mode: 'test', provider: 'MOCK' });
  // Paid in November, refunded in full on 1 December: collected in November, refunded in December.
  await pay('H', { ...base, subject: await proposal(6), amount: 600, status: 'REFUNDED', created: '2026-11-15T08:00:00', paid: '2026-11-15T08:00:00', refundedAmount: 600, refundedAt: '2026-12-01T08:00:00', refunds: [['2026-12-01T08:00:00', '600.00']] });
  // Paid in September and fully refunded on 25 November, without an audit entry: dated by refundedAt.
  await pay('I', { ...base, subject: await proposal(7), amount: 300, status: 'REFUNDED', created: '2026-09-01T08:00:00', paid: '2026-09-01T08:00:00', refundedAmount: 300, refundedAt: '2026-11-25T08:00:00' });
});

const list = async (c: Client, q: Record<string, string>) => {
  const r = await c.get(`/payments?pageSize=100&${new URLSearchParams(q)}`);
  expect(r.status, r.text).toBe(200);
  return r.body as { items: { id: string; status: string }[]; total: number; summary?: unknown };
};
const keys = (items: { id: string }[]) => items.map((x) => Object.keys(ids).find((k) => ids[k] === x.id)).sort();
const live = (s: unknown) => (s as { mode: string }[]).find((t) => t.mode === 'live');

describe('payment report', () => {
  it('lists the payments with activity in the period, and totals collections by payment date and refunds by refund date', async () => {
    const d = await list(admin, NOV);
    expect(keys(d.items)).toEqual(['A', 'B', 'C', 'D', 'E', 'G', 'H', 'I']);
    expect(d.total).toBe(8);
    expect(d.summary).toEqual([
      // Collected: A 1000 + B 500 + H 600. Refunded: B 200 + C's November 500 (not its October 300) + I 300. H's refund is December's.
      { currency: 'INR', mode: 'live', collected: '2100.00', refunded: '1000.00', net: '1100.00', successful: 3, refundedPayments: 3 },
      { currency: 'INR', mode: 'test', collected: '999.00', refunded: '0.00', net: '999.00', successful: 1, refundedPayments: 0 },
    ]);
  });

  it('without a period counts everything once: net equals what is still held', async () => {
    const d = await list(admin, {});
    expect(d.total).toBe(9);
    // Collected 1000+500+800+700+600+300; refunded 200+800+600+300; net = remaining A 1000 + B 300 + F 700.
    expect(live(d.summary)).toEqual({ currency: 'INR', mode: 'live', collected: '3900.00', refunded: '1900.00', net: '2000.00', successful: 6, refundedPayments: 4 });
  });

  it('filters by status (including partially refunded) and payment type, and totals only what was collected', async () => {
    expect(keys((await list(admin, { ...NOV, status: 'PAID' })).items)).toEqual(['A', 'G']);
    expect(keys((await list(admin, { ...NOV, status: 'PARTIALLY_REFUNDED' })).items)).toEqual(['B']);
    expect(keys((await list(admin, { ...NOV, status: 'REFUNDED' })).items)).toEqual(['C', 'H', 'I']);
    expect(keys((await list(admin, { ...NOV, status: 'SUCCESSFUL' })).items)).toEqual(['A', 'B', 'G']); // the stored status, still accepted
    // Pending and failed payments are listed but never counted.
    const pending = await list(admin, { ...NOV, status: 'PENDING,FAILED' });
    expect(keys(pending.items)).toEqual(['D', 'E']);
    expect(pending.summary).toEqual([]);
    const fees = await list(admin, { ...NOV, kind: 'fee' });
    expect(keys(fees.items)).toEqual(['B', 'E']);
    expect(fees.summary).toEqual([{ currency: 'INR', mode: 'live', collected: '500.00', refunded: '200.00', net: '300.00', successful: 1, refundedPayments: 1 }]);
    // A refund-only period: C's October refund and nothing collected then counts on its own date.
    const oct = await list(admin, { from: '2026-10-01', to: '2026-10-31' });
    expect(keys(oct.items)).toEqual(['C']);
    expect(live(oct.summary)).toMatchObject({ collected: '800.00', refunded: '300.00', net: '500.00' });
    // Bare dates are whole days; a bad date is refused.
    expect(keys((await list(admin, { from: '2026-11-20', to: '2026-11-20' })).items)).toEqual(['B']);
    expect((await admin.get('/payments?from=yesterday')).status).toBe(400);
    expect((await admin.get('/payments?status=PAID_TWICE')).status).toBe(400);
  });

  it('exports exactly the filtered payments, with remaining and refunded amounts apart, and the same totals', async () => {
    const r = await admin.get(`/payments/export?${new URLSearchParams({ ...NOV, tz: 'Asia/Kolkata' })}`);
    expect(r.status, r.text).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    const lines = r.text.replace(/^\uFEFF/, '').split('\r\n');
    const head = cells(lines[0]!);
    expect(head).toEqual(['Payment ID', 'Order ID', 'Customer', 'Payment type', 'Reference', 'Provider', 'Mode', 'Status', 'Payment date', 'Currency', 'Amount', 'Refunded amount', 'Remaining collected', 'Last refund date', 'Collected in period', 'Refunded in period', 'Net in period']);
    const rows = lines.slice(1).map((l) => Object.fromEntries(cells(l).map((v, i) => [head[i], v])));
    const byOrder = (k: string) => rows.find((x) => x['Order ID'] === `order_${k}`)!;
    expect(rows.filter((x) => x['Order ID']).map((x) => x['Order ID']!.slice(6)).sort()).toEqual(['A', 'B', 'C', 'D', 'E', 'G', 'H', 'I']);
    expect(byOrder('B')).toMatchObject({ 'Payment ID': 'pay_B', Customer: 'Bloom Bakery', 'Payment type': 'Ticket fee', Status: 'Partially refunded', 'Payment date': '2026-11-10 14:30', Amount: '500', 'Refunded amount': '200', 'Remaining collected': '300', 'Last refund date': '2026-11-20 15:30', 'Collected in period': '500', 'Refunded in period': '200', 'Net in period': '300' });
    expect(byOrder('C')).toMatchObject({ Status: 'Refunded', 'Payment type': 'Proposal', Amount: '800', 'Refunded amount': '800', 'Remaining collected': '0', 'Collected in period': '0', 'Refunded in period': '500', 'Net in period': '-500' });
    expect(byOrder('D')).toMatchObject({ Status: 'Pending', 'Payment ID': '', 'Remaining collected': '0', 'Collected in period': '0' });
    expect(byOrder('E')).toMatchObject({ Status: 'Failed', 'Collected in period': '0' });
    expect(byOrder('H')).toMatchObject({ Status: 'Refunded', 'Collected in period': '600', 'Refunded in period': '0', 'Last refund date': '2026-12-01 13:30' });
    // The total rows match the report, and the rows add up to them.
    const total = rows.find((x) => x['Payment ID'] === 'Total (INR)')!;
    expect(total).toMatchObject({ Status: '3 received, 3 refunded', 'Collected in period': '2100', 'Refunded in period': '1000', 'Net in period': '1100' });
    expect(rows.find((x) => x['Payment ID'] === 'Total (INR, test)')).toMatchObject({ 'Collected in period': '999', 'Net in period': '999' });
    const sum = (col: string) => rows.filter((x) => x['Order ID'] && x.Mode === 'live').reduce((s, x) => s + Number(x[col]), 0);
    expect([sum('Collected in period'), sum('Refunded in period'), sum('Net in period')]).toEqual([2100, 1000, 1100]);
    // Filters apply to the export too, and each export is audited.
    const fees = (await admin.get(`/payments/export?${new URLSearchParams({ ...NOV, kind: 'fee', status: 'PARTIALLY_REFUNDED' })}`)).text.split('\r\n').slice(1);
    expect(fees.filter((l) => l.includes('order_')).map((l) => cells(l)[1])).toEqual(['order_B']);
    expect(await prisma.auditLog.count({ where: { action: 'report.export', entityName: 'payments' } })).toBe(2);
  });

  it('is for Admins only: others keep their payment list and filters, without totals or export', async () => {
    const d = await list(manager, NOV);
    expect(d).not.toHaveProperty('summary');
    expect(d.total).toBe(8); // the same date filter applies to the list
    expect((await manager.get('/payments/export')).status).toBe(403);
    expect((await sales.get('/payments')).status).toBe(403);
    expect((await sales.get('/payments/export')).status).toBe(403);
  });

  it('leaves the payment records unchanged', async () => {
    const after = await prisma.payment.findMany({ orderBy: { orderId: 'asc' }, select: { orderId: true, status: true, refundedAmount: true, paidAt: true, refundedAt: true } });
    expect(after.map((x) => [x.orderId, x.status, x.refundedAmount.toFixed(2)])).toEqual([
      ['order_A', 'SUCCESSFUL', '0.00'], ['order_B', 'SUCCESSFUL', '200.00'], ['order_C', 'REFUNDED', '800.00'], ['order_D', 'PENDING', '0.00'], ['order_E', 'FAILED', '0.00'],
      ['order_F', 'SUCCESSFUL', '0.00'], ['order_G', 'SUCCESSFUL', '0.00'], ['order_H', 'REFUNDED', '600.00'], ['order_I', 'REFUNDED', '300.00'],
    ]);
  });
});
