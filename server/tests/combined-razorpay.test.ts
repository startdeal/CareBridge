// One Razorpay order for several charges of a ticket: signatures, webhooks (alone, repeated, out of order, for a wrong
// amount), refunds of one part and refunds made in Razorpay's dashboard. Razorpay is a local mock of its API.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { prisma } from './helpers.ts';
import { accepted, balance, charge, chosen, feesOf, hook, kit, pay, paymentsOf, raise, receive, rz, service, signature, start, stop, type Raised } from './service-pay-kit.ts';

let web = '';
beforeAll(async () => { await start('razorpay'); web = await service('Website setup', 1300); });
afterAll(stop);

async function ordered() {
  const t = await raise(chosen(web)), q = await accepted(t, 1000), o = await pay('order', { ...t.all, combined: true });
  expect(o.status, o.text).toBe(200);
  return { t, q, orderId: o.body.orderId as string, body: o.body };
}
const at = (id: string, orderId: string, extra: object = {}) => { const p = { id, order_id: orderId, amount: 230000, currency: 'INR', status: 'captured', method: 'card', ...extra }; rz.payments.set(id, p); return p; };
const states = async (t: Raised) => (await paymentsOf(t)).map((p) => [p.amount.toFixed(2), p.status, p.refundedAmount.toFixed(2)]);
const refunded = (id: string, total: number, extra: object = {}) => { const p = rz.payments.get(id)!; Object.assign(p, { amount_refunded: total, status: total === p.amount ? 'refunded' : 'captured' }); return hook('refund.processed', { ...p, ...extra }, { refund: { entity: { payment_id: id } } }); };

it('one Razorpay order of 2,300 is recorded once its signature and Razorpay agree, and only once', async () => {
  const { t, orderId, body } = await ordered();
  expect(body).toMatchObject({ provider: 'razorpay', amountMinor: 230000, keyId: 'rzp_test_SvcKey123', combined: true });
  expect(JSON.stringify(body)).not.toContain('key-secret');
  expect(rz.orders.get(orderId)).toMatchObject({ amount: 230000, notes: { ticketNumber: t.number } });
  at('pay_A', orderId, { status: 'authorized' });
  expect((await pay('verify', { ...t.all, combined: true, ...signature(orderId, 'pay_A', 'wrong') })).body.error.code).toBe('INVALID_PAYMENT_SIGNATURE');
  expect((await states(t)).map((s) => s[1])).toEqual(['PENDING', 'PENDING']);
  const v = await pay('verify', { ...t.all, combined: true, ...signature(orderId, 'pay_A') });
  expect(v.body, v.text).toMatchObject({ status: 'SUCCESSFUL', amount: '2300.00', providerPaymentId: 'pay_A', orderId });
  for (let i = 0; i < 2; i++) expect((await hook('payment.captured', rz.payments.get('pay_A')!, {}, 'evt_same')).status).toBe(200);
  expect((await pay('verify', { ...t.all, combined: true, ...signature(orderId, 'pay_A') })).body.status).toBe('SUCCESSFUL');
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'SUCCESSFUL', '0.00']]);
  expect(await prisma.activity.count({ where: { ticketId: t.id, type: 'PAYMENT_RECEIVED' } })).toBe(2);
  expect(await balance(t)).toMatchObject({ paid: '2300.00', outstanding: '0.00' });
});

it('the webhook alone records it; a different amount is not recorded as paid', async () => {
  const a = await ordered();
  expect((await hook('payment.captured', at('pay_B', a.orderId))).body.outcome).toBe('recorded');
  expect(await balance(a.t)).toMatchObject({ paid: '2300.00', outstanding: '0.00' });
  const b = await ordered();
  expect((await hook('payment.captured', at('pay_C', b.orderId, { amount: 130000 }))).body.outcome).toBe('amount_mismatch');
  expect(await balance(b.t)).toMatchObject({ paid: '0.00', outstanding: '2300.00' });
  // The same payment cannot settle another order.
  expect((await hook('payment.captured', { ...at('pay_B', b.orderId) })).body.outcome).toBe('payment_on_another_order');
});

it('an admin refunds one part: Razorpay is asked for that amount, and its webhook changes nothing more', async () => {
  const { t, q, orderId } = await ordered();
  await hook('payment.captured', at('pay_D', orderId));
  const part = (await paymentsOf(t)).find((p) => p.proposalId === q.id)!;
  expect((await kit.manager.post(`/payments/${part.id}/refund`)).status).toBe(403);
  const r = await kit.admin.post(`/payments/${part.id}/refund`);
  expect(r.status, r.text).toBe(200);
  expect(rz.refunds.filter((x) => x.paymentId === 'pay_D')).toEqual([{ paymentId: 'pay_D', amount: 100000 }]);
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'REFUNDED', '1000.00']]);
  await refunded('pay_D', 100000);
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'REFUNDED', '1000.00']]);
  expect(await balance(t)).toMatchObject({ refunded: '1000.00', outstanding: '0.00' });
});

it('a refund whose answer was lost is recorded on the part it was for', async () => {
  const { t, orderId } = await ordered(), [fixed] = await feesOf(t);
  await hook('payment.captured', at('pay_E', orderId));
  const part = (await paymentsOf(t)).find((p) => p.ticketFeeId === fixed!.id)!;
  rz.refundMode = 'lost';
  try { expect((await kit.admin.post(`/payments/${part.id}/refund`)).status).toBe(502); } finally { rz.refundMode = 'ok'; }
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'SUCCESSFUL', '0.00']]);
  await refunded('pay_E', 130000);
  expect(await states(t)).toEqual([['1300.00', 'REFUNDED', '1300.00'], ['1000.00', 'SUCCESSFUL', '0.00']]);
});

it('partial refunds from Razorpay\'s dashboard add up to its total, never more', async () => {
  const { t, orderId } = await ordered();
  await hook('payment.captured', at('pay_F', orderId));
  await refunded('pay_F', 40000);
  await refunded('pay_F', 40000);
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'SUCCESSFUL', '400.00']]);
  await refunded('pay_F', 150000);
  expect(await states(t)).toEqual([['1300.00', 'SUCCESSFUL', '500.00'], ['1000.00', 'REFUNDED', '1000.00']]);
  expect(await balance(t)).toMatchObject({ paid: '2300.00', refunded: '1500.00', outstanding: '0.00', eligible: false });
  await refunded('pay_F', 230000);
  expect((await states(t)).map((s) => s[1])).toEqual(['REFUNDED', 'REFUNDED']);
});

it('a refund reported before its payment is applied after it', async () => {
  const { t, orderId } = await ordered();
  at('pay_G', orderId);
  await refunded('pay_G', 230000);
  expect((await states(t)).map((s) => s[1])).toEqual(['REFUNDED', 'REFUNDED']);
});

it('an order that was replaced and still gets paid is recorded, and flagged to the team', async () => {
  const { t, orderId } = await ordered(), fee = (await charge(t, 200)).body;
  await receive('ticket.fee.approved', { ticketId: t.ref, requesterId: 'shopper-1', feeId: fee.id });
  const next = (await pay('order', { ...t.all, combined: true })).body;
  expect(next).toMatchObject({ amount: '2500.00' });
  expect((await hook('payment.captured', at('pay_H', orderId))).body.outcome).toBe('recorded');
  // Only the added fee is left, whatever the newer order said.
  expect(await balance(t)).toMatchObject({ paid: '2300.00', outstanding: '200.00', payableNow: '200.00' });
  expect((await pay('order', { ...t.all, combined: true })).body).toMatchObject({ amount: '200.00', combined: false });
});

it('single and combined orders started at once leave one that can be paid', async () => {
  const t = await raise(chosen(web)), q = await accepted(t, 1000), [fixed] = await feesOf(t);
  const all = await Promise.all([{ ...t.all, combined: true }, { feeId: fixed!.id }, { proposalId: q.id }, { ...t.all, combined: true }].map((w) => pay('order', w)));
  expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  for (const where of [{ ticketFeeId: fixed!.id }, { proposalId: q.id }]) expect(await prisma.payment.count({ where: { ...where, status: 'PENDING' } })).toBeLessThanOrEqual(1);
});

it('orders, decisions, fees and a rejection at the same moment never block each other', async () => {
  for (let round = 0; round < 4; round++) {
    const t = await raise(chosen(web)), q = await accepted(t, 1000), [fixed] = await feesOf(t), extra = (await charge(t, 200 + round)).body;
    const next = await kit.admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'More', description: 'x', estimatedPrice: 1500, currency: 'INR', includedFeeIds: [extra.id] });
    await pay('order', { ...t.all, combined: true });
    const all = await Promise.all([
      pay('order', { feeId: fixed!.id }), pay('order', { ...t.all, combined: true }), pay('order', { proposalId: q.id }), pay('order', { feeId: extra.id }),
      kit.admin.put(`/proposals/${next.body.id}/status`, { status: 'SENT' }), kit.admin.post(`/tickets/${t.id}/fees/${fixed!.id}/cancel`), pay('order', { ...t.all, combined: true }), pay('balance', t.all),
      ...(round % 2 ? [kit.admin.put(`/tickets/${t.id}/status`, { status: 'REJECTED' })] : [charge(t, 50)]),
    ]);
    expect(all.filter((r) => r.status >= 500).map((r) => r.text)).toEqual([]);
    for (const where of [{ ticketFeeId: fixed!.id }, { proposalId: q.id }]) expect(await prisma.payment.count({ where: { ...where, status: 'PENDING' } })).toBeLessThanOrEqual(1);
    if (round % 2) expect(await prisma.payment.count({ where: { ticketId: t.id, status: 'PENDING' } })).toBe(0);
  }
});
