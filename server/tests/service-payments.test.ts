// Request types, the fixed price of a chosen service, final quotations and additional fees: what is charged, what is
// still to pay, and one payment for all of it (docs/PAYMENTS.md). Mock payments; Razorpay is in combined-razorpay.test.ts.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REQUEST_MODULE } from '@sscc/shared';
import { prisma } from './helpers.ts';
import { accepted, balance, charge, chosen, decide, deliver, feesOf, kit, pay, paymentsOf, payMock, quote, raise, receive, sent, service, start, stop, update, use, type Raised } from './service-pay-kit.ts';

let web = '', free = '';
const detail = async (t: Raised, by = kit.admin) => (await by.get(`/tickets/${t.id}`)).body;
const typeOf = async (t: Raised) => (await prisma.ticket.findUniqueOrThrow({ where: { id: t.id } })).requestType;
const status = (t: Raised, to: string) => kit.admin.put(`/tickets/${t.id}/status`, { status: to });

beforeAll(async () => { await start('mock'); web = await service('Website setup', 1300); free = await service('Consulting', null); });
afterAll(stop);
beforeEach(() => deliver(true));

describe('what a ticket is', () => {
  it('tells support tickets, service requests and update requests apart, and lists them separately', async () => {
    const support = await raise({ module: 'Billing', category: 'BUG' });
    const change = await raise({ category: 'FEATURE_REQUEST' });
    const custom = await raise({ customService: { name: 'Loyalty wallet', description: 'Points' }, category: 'OTHER' });
    const listed = await raise({ ...chosen(web), category: 'FEATURE_REQUEST' });
    const gone = await raise({ serviceId: 'srv-unknown', category: 'OTHER' });
    const build = await raise({ category: 'INTEGRATION' });
    const told = await raise({ category: 'OTHER', requestType: 'SERVICE_REQUEST' });
    expect(await Promise.all([support, change, custom, listed, gone, build, told].map(typeOf))).toEqual(['TECHNICAL_SUPPORT', 'UPDATE_REQUEST', 'SERVICE_REQUEST', 'SERVICE_REQUEST', 'SERVICE_REQUEST', 'SERVICE_REQUEST', 'SERVICE_REQUEST']);
    expect((await kit.admin.get('/tickets/queues')).body).toMatchObject({ services: 5, requests: 1 });
    const list = async (q: string) => (await kit.admin.get(`/tickets?${q}`)).body.items.map((t: { id: string }) => t.id);
    expect(await list('requestType=UPDATE_REQUEST')).toEqual([change.id]);
    expect(await list('requestType=TECHNICAL_SUPPORT')).toEqual([support.id]);
    expect(await list(`module=${encodeURIComponent(REQUEST_MODULE)}`)).toHaveLength(6); // the old filter still works
  });

  it('follows an edit in SocialSell, except where staff corrected it', async () => {
    const t = await raise({ category: 'OTHER' });
    await update(t, { category: 'INTEGRATION' });
    expect(await typeOf(t)).toBe('SERVICE_REQUEST');
    expect((await kit.dev.patch(`/tickets/${t.id}`, { requestType: 'UPDATE_REQUEST' })).status).toBe(404); // not assigned to them
    expect((await kit.admin.patch(`/tickets/${t.id}`, { requestType: 'NONSENSE' })).status).toBe(400);
    expect((await kit.admin.patch(`/tickets/${t.id}`, { requestType: 'UPDATE_REQUEST' })).status).toBe(200);
    await update(t, { category: 'CUSTOM_DEVELOPMENT' });
    expect(await typeOf(t)).toBe('UPDATE_REQUEST');
    // Someone else's edit of only the text leaves the type as it was told.
    const told = await raise({ category: 'OTHER', requestType: 'SERVICE_REQUEST' });
    await update(told, { category: 'OTHER', subject: 'New words' });
    expect(await typeOf(told)).toBe('SERVICE_REQUEST');
  });
});

describe('fixed price and quotation', () => {
  it('unpaid fixed price 1,300 + accepted quotation 1,000 = one payment of 2,300', async () => {
    const t = await raise(chosen(web));
    const [fixed] = await feesOf(t);
    expect(fixed).toMatchObject({ kind: 'FIXED_PRICE', name: 'Website setup', serviceId: web, approval: 'APPROVED', status: 'OPEN', currency: 'INR' });
    expect(await balance(t)).toMatchObject({ requestType: 'SERVICE_REQUEST', eligible: true, outstanding: '1300.00', payableNow: '1300.00', combined: false, reason: null });
    const q = await quote(t, 1000);
    // Not accepted yet: only the fixed price.
    expect(await balance(t)).toMatchObject({ outstanding: '1300.00', charges: [{ kind: 'fixed_price', state: 'due' }, { kind: 'quotation', state: 'awaiting_approval', reason: 'QUOTATION_PENDING', payable: false }] });
    // An order for the fixed price alone was started before; the combined one replaces it.
    const alone = (await pay('order', { feeId: fixed!.id })).body;
    expect(alone.amount).toBe('1300.00');
    await decide(t, q.id, 'accepted');
    const b = await balance(t);
    expect(b).toMatchObject({ eligible: true, charged: '2300.00', paid: '0.00', outstanding: '2300.00', payableNow: '2300.00', combined: true, currency: 'INR', externalTicketId: t.ref });
    expect(b.charges.map((c: any) => [c.kind, c.amount, c.outstanding, c.payable])).toEqual([['fixed_price', '1300.00', '1300.00', true], ['quotation', '1000.00', '1000.00', true]]);
    const o = await pay('order', { ...t.all, combined: true });
    expect(o.status, o.text).toBe(200);
    expect(o.body).toMatchObject({ amount: '2300.00', amountMinor: 230000, currency: 'INR', combined: true, kind: 'combined', status: 'PENDING', provider: 'mock' });
    expect(o.body.parts.map((p: any) => [p.kind, p.reference, p.amount])).toEqual([['fee', fixed!.number, '1300.00'], ['proposal', q.number, '1000.00']]);
    expect((await prisma.payment.findFirstOrThrow({ where: { orderId: alone.orderId } })).status).toBe('FAILED');
    // Asked again (a second click, a retry): the same order.
    const again = await Promise.all([1, 2, 3].map(() => pay('order', { ...t.all, combined: true })));
    expect(new Set(again.map((x) => x.body.orderId))).toEqual(new Set([o.body.orderId]));
    expect(await prisma.paymentGroup.count({ where: { ticketId: t.id } })).toBe(1);
    const { paid } = await payMock({ ...t.all, combined: true });
    expect(paid).toMatchObject({ status: 'SUCCESSFUL', amount: '2300.00', method: 'upi' });
    expect(await balance(t)).toMatchObject({ eligible: false, reason: { code: 'ALREADY_PAID' }, paid: '2300.00', outstanding: '0.00' });
    // Each part is its own payment, and nothing can be paid again.
    const rows = (await paymentsOf(t)).filter((p) => p.status === 'SUCCESSFUL');
    expect(rows.map((p) => p.amount.toFixed(2)).sort()).toEqual(['1000.00', '1300.00']);
    for (const what of [{ ...t.all, combined: true }, { feeId: fixed!.id }, { proposalId: q.id }]) expect((await pay('order', what)).body.error.code).toBe('ALREADY_PAID');
    // SocialSell hears of both, with the order's own ID; staff see them too.
    await deliver();
    const events = [...sent('ticket.fee.payment.updated'), ...sent('proposal.payment.updated')].filter((e) => e.data.payment.status === 'SUCCESSFUL');
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.data.payment.orderId))).toEqual(new Set([o.body.orderId]));
    expect((await detail(t)).balance).toMatchObject({ paid: '2300.00', outstanding: '0.00' });
    const list = (await kit.admin.get('/payments?status=SUCCESSFUL')).body.items.filter((p: any) => p.orderId === o.body.orderId);
    expect(list.map((p: any) => p.combined)).toEqual([true, true]);
  });

  it('a fixed price that is already paid is not charged again: only the quotation is left', async () => {
    const t = await raise(chosen(web));
    const [fixed] = await feesOf(t);
    await payMock({ feeId: fixed!.id });
    const q = await accepted(t, 1000);
    expect(await balance(t)).toMatchObject({ charged: '2300.00', paid: '1300.00', outstanding: '1000.00', payableNow: '1000.00', combined: false });
    const { order } = await payMock({ ...t.all, combined: true });
    expect(order).toMatchObject({ amount: '1000.00', combined: false, parts: [{ proposalId: q.id, amount: '1000.00' }] });
    expect(await balance(t)).toMatchObject({ paid: '2300.00', outstanding: '0.00', reason: { code: 'ALREADY_PAID' } });
  });

  it('a rejected quotation is never charged; the fixed price stays', async () => {
    const t = await raise(chosen(web)), q = await quote(t, 1000);
    await decide(t, q.id, 'rejected');
    expect(await balance(t)).toMatchObject({ outstanding: '1300.00', payableNow: '1300.00' });
    expect((await pay('order', { proposalId: q.id })).status).toBe(409);
    const custom = await raise({ customService: { name: 'Wallet', description: 'Points' } }), r = await quote(custom, 500);
    expect(await balance(custom)).toMatchObject({ eligible: false, reason: { code: 'QUOTATION_PENDING' }, outstanding: '0.00' });
    await decide(custom, r.id, 'rejected');
    expect(await balance(custom)).toMatchObject({ eligible: false, reason: { code: 'QUOTATION_REJECTED' }, outstanding: '0.00' });
    expect((await pay('order', { ...custom.all, combined: true })).body.error).toMatchObject({ code: 'QUOTATION_REJECTED', details: { balance: { eligible: false } } });
  });

  it('custom services and services without a price wait for a quotation', async () => {
    for (const extra of [{ customService: { name: 'Wallet', description: 'Points' } }, chosen(free, 'Consulting'), { serviceId: 'srv-gone' }]) {
      const t = await raise(extra);
      expect(await feesOf(t)).toEqual([]);
      expect(await balance(t)).toMatchObject({ requestType: 'SERVICE_REQUEST', eligible: false, reason: { code: 'AWAITING_QUOTATION' }, outstanding: '0.00' });
    }
    const t = await raise({ customService: { name: 'Wallet', description: 'Points' } });
    await accepted(t, 750);
    expect((await payMock({ ...t.all, combined: true })).paid.amount).toBe('750.00');
  });

  it('never charges the fixed price twice through a quotation', async () => {
    const t = await raise(chosen(web)), [fixed] = await feesOf(t);
    // The catalogue price copied into the quotation: refused.
    const copy = await quote(t, 1300, { serviceId: web, customServiceName: '' });
    expect(copy.sent.body.error.code).toBe('FIXED_PRICE_CHARGED_TWICE');
    // Said to be inside the price: charged by the quotation alone.
    expect((await kit.admin.patch(`/proposals/${copy.id}`, { estimatedPrice: 2000, includedFeeIds: [fixed!.id] })).status).toBe(200);
    const open = (await pay('order', { feeId: fixed!.id })).body.orderId;
    await deliver(true);
    expect((await kit.admin.put(`/proposals/${copy.id}/status`, { status: 'SENT' })).status).toBe(200);
    expect((await prisma.payment.findFirstOrThrow({ where: { orderId: open } })).status).toBe('FAILED');
    await deliver();
    expect(sent('proposal.sent')[0]!.data.includedFees).toEqual([{ feeId: fixed!.id, feeNumber: fixed!.number, name: 'Website setup', amount: '1300.00' }]);
    // For a SocialSell that knows nothing of it, the fee is simply no longer there to pay.
    expect(sent('ticket.fee.updated').at(-1)!.data.fee).toMatchObject({ id: fixed!.id, status: 'CANCELLED', includedIn: { proposalId: copy.id } });
    expect((await pay('order', { feeId: fixed!.id })).body.error.code).toBe('FEE_CANCELLED');
    expect(await balance(t)).toMatchObject({ outstanding: '0.00', reason: { code: 'QUOTATION_PENDING' } });
    await decide(t, copy.id, 'accepted');
    expect(await balance(t)).toMatchObject({ charged: '2000.00', outstanding: '2000.00', combined: false, charges: [{ kind: 'fixed_price', state: 'included', outstanding: '0.00' }, { kind: 'quotation', outstanding: '2000.00' }] });
    expect((await payMock({ ...t.all, combined: true })).paid.amount).toBe('2000.00');
    expect(await balance(t)).toMatchObject({ paid: '2000.00', outstanding: '0.00' });
  });

  it('when the quotation with the fixed price in it is rejected, the fixed price is charged by itself again', async () => {
    const t = await raise(chosen(web)), [fixed] = await feesOf(t);
    const q = await quote(t, 2000, { includedFeeIds: [fixed!.id] });
    expect(q.sent.status, q.sent.text).toBe(200);
    await decide(t, q.id, 'rejected');
    await deliver();
    const events = sent('ticket.fee.updated').map((e) => e.data.fee);
    expect(events.map((f) => f.status)).toEqual(['OPEN', 'CANCELLED', 'OPEN']);
    expect(events[2]!.updatedAt > events[1]!.updatedAt).toBe(true); // or SocialSell would ignore it as old
    expect(await balance(t)).toMatchObject({ outstanding: '1300.00', eligible: true });
  });

  it('the service changes in SocialSell: an unpaid price is replaced, a paid one stays and nothing is added', async () => {
    const other = await service('Shop setup', 2500);
    const t = await raise(chosen(web));
    await update(t, { ...chosen(other, 'Shop setup') });
    expect((await feesOf(t)).map((f) => [f.name, f.status])).toEqual([['Website setup', 'CANCELLED'], ['Shop setup', 'OPEN']]);
    expect(await balance(t)).toMatchObject({ outstanding: '2500.00' });
    await payMock({ ...t.all, combined: true });
    await update(t, { ...chosen(web) });
    expect(await feesOf(t)).toHaveLength(2);
    expect(await balance(t)).toMatchObject({ outstanding: '0.00', paid: '2500.00' });
  });

  it('the price comes from CareBridge\'s catalogue, and changing it later does not change what was asked', async () => {
    const s = await service('Audit', 400), t = await raise(chosen(s, 'Audit'));
    expect((await kit.admin.patch(`/services/${s}`, { basePrice: 900 })).status).toBe(200);
    expect(await balance(t)).toMatchObject({ outstanding: '400.00' });
    // An event delivered twice does not charge twice.
    await receive('ticket.created', { ticketId: t.ref, requester: { id: 'shopper-1', name: 'Kasun Perera', email: 'shopper-1@shop.test' }, subject: 'Again', description: 'x', module: REQUEST_MODULE, category: 'OTHER', ...chosen(s, 'Audit') });
    expect(await feesOf(t)).toHaveLength(1);
  });

  it('a request from before fixed prices were charged: staff charge it once', async () => {
    const t = await raise(chosen(web));
    await prisma.ticketFee.deleteMany({ where: { ticketId: t.id } });
    expect((await detail(t)).fixedPriceOffer).toEqual({ name: 'Website setup', amount: '1300.00', currency: 'INR' });
    expect((await kit.dev.post(`/tickets/${t.id}/fees`, { fixedPrice: true })).status).toBe(403);
    const r = await kit.admin.post(`/tickets/${t.id}/fees`, { fixedPrice: true });
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ kind: 'FIXED_PRICE', amount: '1300.00', approval: 'APPROVED' });
    expect((await detail(t)).fixedPriceOffer).toBeNull();
    expect((await kit.admin.post(`/tickets/${t.id}/fees`, { fixedPrice: true })).body.error.code).toBe('FEE_ALREADY_APPLIED');
  });
});

describe('additional fees', () => {
  it('only an admin adds a charge with its own description and amount; list fees keep their permission', async () => {
    const t = await raise({ customService: { name: 'Wallet', description: 'Points' } });
    await kit.admin.put(`/tickets/${t.id}/assignee`, { assigneeId: kit.managerId });
    expect((await charge(t, 200, 'Extra banner', kit.manager)).status).toBe(403);
    for (const c of [kit.dev, kit.sales]) expect((await charge(t, 200, 'Extra banner', c)).status).toBe(403);
    const listed = (await kit.admin.post('/payments/fees', { name: 'Priority', amount: 99, currency: 'INR' })).body.id;
    expect((await kit.manager.post(`/tickets/${t.id}/fees`, { supportFeeId: listed })).status).toBe(201);
    for (const [bad, field] of [[{ description: 'x', amount: 0 }, 'amount'], [{ description: 'x', amount: 1.234 }, 'amount'], [{ description: ' ', amount: 5 }, 'description']] as const) {
      const r = await kit.admin.post(`/tickets/${t.id}/fees`, bad);
      expect(r.status).toBe(400);
      expect(Object.keys(r.body.error.details)).toContain(field);
    }
    const r = await charge(t, 200);
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ kind: 'ADDITIONAL', approval: 'PENDING', description: 'Extra banner', amount: '200.00' });
    expect((await charge(t, 200)).body.error.code).toBe('FEE_ALREADY_APPLIED'); // a double click
    expect(await prisma.auditLog.count({ where: { action: 'ticket.fee.apply', entityId: r.body.id } })).toBe(1);
  });

  it('is collected only after the customer approved it, and then joins the one payment', async () => {
    const t = await raise(chosen(web));
    await accepted(t, 1000);
    const fee = (await charge(t, 200)).body;
    await deliver();
    expect(sent('ticket.fee.updated').at(-1)!.data.fee).toMatchObject({ id: fee.id, kind: 'ADDITIONAL', approval: 'PENDING', status: 'OPEN' });
    // Not in the balance, nor in the combined order.
    expect(await balance(t)).toMatchObject({ outstanding: '2300.00' });
    const before = (await pay('order', { ...t.all, combined: true })).body;
    expect(before.amount).toBe('2300.00');
    const answer = { ticketId: t.ref, requesterId: 'shopper-1', feeId: fee.id };
    // Someone else, or another amount than it is: refused, nothing approved.
    for (const bad of [{ ...answer, requesterId: 'other' }, { ...answer, amount: '150.00', currency: 'INR' }]) expect((await receive('ticket.fee.approved', bad)).status).not.toBe('DONE');
    expect(await balance(t)).toMatchObject({ outstanding: '2300.00' });
    expect((await receive('ticket.fee.approved', { ...answer, amount: '200.00', currency: 'INR' })).status).toBe('DONE');
    await receive('ticket.fee.approved', answer); // a repeat
    expect((await feesOf(t)).at(-1)).toMatchObject({ approval: 'APPROVED', approvalBy: 'Kasun Perera' });
    expect(await prisma.auditLog.count({ where: { action: 'ticket.fee.approve', entityId: fee.id } })).toBe(1);
    expect(await balance(t)).toMatchObject({ outstanding: '2500.00', combined: true });
    const { paid } = await payMock({ ...t.all, combined: true });
    expect(paid.amount).toBe('2500.00');
    expect(paid.orderId).not.toBe(before.orderId);
    expect(paid.parts).toHaveLength(3);
  });

  it('a declined fee is never charged, and cannot be approved or paid afterwards', async () => {
    const t = await raise({ customService: { name: 'Wallet', description: 'Points' } }), fee = (await charge(t, 200)).body;
    expect(await balance(t)).toMatchObject({ eligible: false, reason: { code: 'FEE_APPROVAL_REQUIRED' }, outstanding: '0.00' });
    const answer = { ticketId: t.ref, requesterId: 'shopper-1', feeId: fee.id };
    await receive('ticket.fee.declined', { ...answer, note: 'Too much' });
    expect((await feesOf(t))[0]).toMatchObject({ approval: 'DECLINED', status: 'CANCELLED' });
    expect((await receive('ticket.fee.approved', answer)).status).not.toBe('DONE');
    expect((await pay('order', { feeId: fee.id })).body.error.code).toBe('FEE_CANCELLED');
    expect(await balance(t)).toMatchObject({ eligible: false, reason: { code: 'FEE_DECLINED' }, charges: [{ state: 'declined' }] });
    // The fixed price is not an additional fee: it goes with the request.
    const s = await raise(chosen(web)), [fixed] = await feesOf(s);
    expect((await receive('ticket.fee.declined', { ticketId: s.ref, requesterId: 'shopper-1', feeId: fixed!.id })).status).not.toBe('DONE');
    expect(await balance(s)).toMatchObject({ outstanding: '1300.00' });
  });

  it('today\'s SocialSell, which has no approve button: paying that one fee is recorded as the approval', async () => {
    const t = await raise({ customService: { name: 'Wallet', description: 'Points' } }), fee = (await charge(t, 200)).body;
    const o = await pay('order', { feeId: fee.id });
    expect(o.body.amount).toBe('200.00');
    expect((await feesOf(t))[0]).toMatchObject({ approval: 'APPROVED', approvalBy: 'Kasun Perera' });
    expect(await prisma.activity.count({ where: { ticketId: t.id, summary: { contains: 'approved by Kasun Perera by choosing to pay it' } } })).toBe(1);
  });

  it('a fee that a quotation includes is counted once', async () => {
    const t = await raise(chosen(web)), fee = (await charge(t, 200)).body;
    await receive('ticket.fee.approved', { ticketId: t.ref, requesterId: 'shopper-1', feeId: fee.id });
    const q = await quote(t, 1000, { includedFeeIds: [fee.id] });
    await decide(t, q.id, 'accepted');
    expect(await balance(t)).toMatchObject({ charged: '2300.00', outstanding: '2300.00' }); // 1,300 + 1,000, not + 200
    const second = await kit.admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'More', description: 'x', estimatedPrice: 300, currency: 'INR', includedFeeIds: [fee.id] });
    expect(second.body.error.code).toBe('FEE_INCLUDED_ELSEWHERE');
    const other = await raise(chosen(web));
    expect((await kit.admin.post('/proposals', { customerId: other.customerId, ticketId: other.id, title: 'More', description: 'x', estimatedPrice: 300, currency: 'INR', includedFeeIds: [fee.id] })).status).toBe(400); // another ticket's fee
    const small = await quote(other, 100, { includedFeeIds: [(await feesOf(other))[0]!.id] });
    expect(small.sent.body.error.code).toBe('INCLUDED_FEES_EXCEED_PRICE');
    await payMock({ ...t.all, combined: true });
    expect(await balance(t)).toMatchObject({ paid: '2300.00', outstanding: '0.00' });
    const unpaid = (await kit.admin.get('/payments/summary')).status;
    expect(unpaid).toBeLessThan(500);
  });
  it('a fee paid before the quotation was sent cannot also be part of its price', async () => {
    const t = await raise(chosen(web)), [fixed] = await feesOf(t);
    const draft = (await kit.admin.post('/proposals', { customerId: t.customerId, ticketId: t.id, title: 'All in', description: 'x', estimatedPrice: 2300, currency: 'INR', includedFeeIds: [fixed!.id] })).body;
    await payMock({ feeId: fixed!.id }); // a draft does not hold it back
    expect((await kit.admin.put(`/proposals/${draft.id}/status`, { status: 'SENT' })).body.error.code).toBe('FEE_PAID');
  });
});

describe('update requests and support tickets', () => {
  it('an ordinary update request costs nothing until a quotation is accepted or a fee approved', async () => {
    const t = await raise({ category: 'FEATURE_REQUEST' });
    expect(await feesOf(t)).toEqual([]);
    expect(await balance(t)).toMatchObject({ requestType: 'UPDATE_REQUEST', eligible: false, reason: { code: 'NO_APPROVED_CHARGE' }, charges: [], outstanding: '0.00' });
    expect((await pay('order', { ...t.all, combined: true })).body.error.code).toBe('NO_APPROVED_CHARGE');
    const fee = (await charge(t, 150)).body;
    expect((await pay('order', { ...t.all, combined: true })).body.error.code).toBe('FEE_APPROVAL_REQUIRED');
    await receive('ticket.fee.approved', { ticketId: t.ref, requesterId: 'shopper-1', feeId: fee.id });
    await accepted(t, 600);
    expect((await payMock({ ...t.all, combined: true })).paid.amount).toBe('750.00');
    expect(await typeOf(t)).toBe('UPDATE_REQUEST');
    const support = await raise({ module: '', category: 'BUG' });
    expect(await balance(support)).toMatchObject({ requestType: 'TECHNICAL_SUPPORT', reason: { code: 'NO_CHARGE' } });
  });
});

describe('when it ends', () => {
  it('a rejected request is not charged, says so to SocialSell, and is charged again once reopened', async () => {
    const t = await raise(chosen(web)), [fixed] = await feesOf(t), q = await accepted(t, 1000);
    const o = (await pay('order', { ...t.all, combined: true })).body;
    await deliver(true);
    expect((await status(t, 'REJECTED')).status).toBe(200);
    expect(new Set((await paymentsOf(t)).map((p) => p.status))).toEqual(new Set(['FAILED']));
    expect(await balance(t)).toMatchObject({ eligible: false, outstanding: '0.00', reason: { code: 'REQUEST_REJECTED' } });
    for (const what of [{ ...t.all, combined: true }, { feeId: fixed!.id }, { proposalId: q.id }]) expect((await pay('order', what)).body.error.code).toBe('REQUEST_REJECTED');
    expect((await pay('mock-checkout', { ...t.all, combined: true, orderId: o.orderId, outcome: 'success' })).body.error.code).toBe('PAYMENT_NOT_PENDING');
    await deliver();
    expect(sent('ticket.fee.updated').at(-1)!.data.fee.status).toBe('CANCELLED');
    expect((await kit.admin.post(`/tickets/${t.id}/reopen`)).status).toBeLessThan(300);
    await deliver();
    expect(sent('ticket.fee.updated').at(-1)!.data.fee.status).toBe('OPEN');
    expect(await balance(t)).toMatchObject({ eligible: true, outstanding: '2300.00' });
  });
  it('paid before the rejection stays paid; a deleted ticket is not charged', async () => {
    const t = await raise(chosen(web));
    await payMock({ ...t.all, combined: true });
    await status(t, 'REJECTED');
    expect(await balance(t)).toMatchObject({ paid: '1300.00', outstanding: '0.00', reason: { code: 'REQUEST_REJECTED' } });
    const d = await raise(chosen(web));
    await pay('order', { ...d.all, combined: true });
    await receive('ticket.deleted', { ticketId: d.ref, deletedAt: new Date().toISOString() });
    expect((await paymentsOf(d)).map((p) => p.status)).toEqual(['FAILED']); // its open order is closed
    expect(await balance(d)).toMatchObject({ eligible: false, outstanding: '0.00', reason: { code: 'TICKET_DELETED' } });
  });
});

describe('refunds and the answer for SocialSell', () => {
  it('refunding one part leaves the other paid; what was refunded is not asked for again', async () => {
    const t = await raise(chosen(web)), q = await accepted(t, 1000);
    await payMock({ ...t.all, combined: true });
    const part = (await paymentsOf(t)).find((p) => p.proposalId === q.id)!;
    expect((await kit.manager.post(`/payments/${part.id}/refund`)).status).toBe(403);
    expect((await kit.admin.post(`/payments/${part.id}/refund`)).status).toBe(200);
    expect((await paymentsOf(t)).map((p) => [p.amount.toFixed(2), p.status, p.refundedAmount.toFixed(2)])).toEqual([['1300.00', 'SUCCESSFUL', '0.00'], ['1000.00', 'REFUNDED', '1000.00']]);
    expect(await balance(t)).toMatchObject({ paid: '2300.00', refunded: '1000.00', outstanding: '0.00', eligible: false, reason: { code: 'ALREADY_PAID' } });
    const st = (await pay('status', { ...t.all, combined: true })).body;
    expect(st.payment.parts.map((p: any) => p.status)).toEqual(['SUCCESSFUL', 'REFUNDED']);
    // Then the other one too.
    const rest = (await paymentsOf(t)).find((p) => p.ticketFeeId)!;
    expect((await kit.admin.post(`/payments/${rest.id}/refund`)).status).toBe(200);
    expect(await balance(t)).toMatchObject({ refunded: '2300.00', outstanding: '0.00' });
  });
  it('a failed combined payment can be tried again on the same order', async () => {
    const t = await raise(chosen(web));
    await accepted(t, 1000);
    const o = (await pay('order', { ...t.all, combined: true })).body;
    expect((await pay('mock-checkout', { ...t.all, combined: true, orderId: o.orderId, outcome: 'failure' })).body.payment).toMatchObject({ status: 'FAILED' });
    expect(await balance(t)).toMatchObject({ eligible: true, outstanding: '2300.00' });
    expect((await payMock({ ...t.all, combined: true })).order.orderId).toBe(o.orderId);
  });
  it('answers only the ticket\'s own installation and person, and names exactly one thing', async () => {
    const t = await raise(chosen(web));
    expect((await pay('balance', t.all, kit.globex)).status).toBe(404);
    expect((await pay('order', { ...t.all, combined: true }, kit.globex)).status).toBe(404);
    expect((await pay('balance', { ...t.all, requesterId: 'someone' })).body.error.code).toBe('NOT_OWNER');
    expect((await pay('order', { ...t.all, requesterId: 'someone', combined: true })).body.error.code).toBe('NOT_OWNER');
    for (const bad of [{}, { combined: true }, { combined: true, ticketId: t.ref }, { ...t.all, combined: true, feeId: 'x' }, { feeId: 'x', proposalId: 'y' }, { ...t.all }, { ...t.all, combined: true, amount: 1 }]) expect((await pay('order', bad)).status).toBe(400);
    const [fixed] = await feesOf(t);
    expect((await pay('balance', { feeId: fixed!.id })).body).toMatchObject({ externalTicketId: t.ref, outstanding: '1300.00' });
    expect((await pay('status', { feeId: fixed!.id })).body).toMatchObject({ payment: null, balance: { eligible: true } });
  });
  it('says when online payment is not set up', async () => {
    const t = await raise(chosen(web));
    use('none');
    try { expect(await balance(t)).toMatchObject({ eligible: false, outstanding: '1300.00', payableNow: '0.00', reason: { code: 'PAYMENTS_NOT_CONFIGURED' } }); } finally { use('mock'); }
  });
  it('who sees what: developers no amounts, sales no tickets', async () => {
    const t = await raise(chosen(web));
    await kit.admin.put(`/tickets/${t.id}/assignee`, { assigneeId: kit.devId });
    await charge(t, 200);
    const d = await detail(t, kit.dev);
    expect(d).toMatchObject({ requestType: 'SERVICE_REQUEST', balance: null, fees: [], fixedPriceOffer: null, feesAllowed: false });
    expect(JSON.stringify(d.service)).not.toContain('1300');
    const own = await kit.dev.get(`/proposals/fees?ticketId=${t.id}`);
    expect(own.body.map((f: any) => f.kind)).toEqual(['FIXED_PRICE']);
    expect((await kit.admin.get(`/proposals/fees?ticketId=${t.id}`)).body).toHaveLength(2);
    expect((await kit.sales.get(`/tickets/${t.id}`)).status).toBe(403);
    expect((await kit.sales.get(`/proposals/fees?ticketId=${t.id}`)).status).toBe(403);
  });
});
