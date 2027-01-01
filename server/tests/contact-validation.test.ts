// Phone numbers (ten digits, given with or without spaces and +91) and email addresses: refused by the API and by the forms, with numbers saved
// before the rule left alone. The forms' part runs in the browser (web/src/contact.ts).
import { beforeAll, describe, expect, it } from 'vitest';
import { EMAIL_ERROR, PHONE_ERROR } from '@sscc/shared';
import { Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const web = (f: string) => import(new URL(`../../web/src/${f}`, import.meta.url).href); // the type check does not follow it; it is checked with the web app
type How = { inputType?: string; data?: string | null };
const { enterPhone, phoneKeys, contactErrors } = await web('contact.ts') as { enterPhone: (prev: string, next: string, how: How) => { value: string; pasted: boolean }; phoneKeys: (x: { data?: string; preventDefault: () => void }) => void; contactErrors: (v: { email?: string; phone?: string }) => Record<string, string> };

const BAD_PHONES = ['12345', '987654321', '98765432101', '+91 98765 4321', '+91 98765 432101', '91987654321', '+9876543210', '+94 98765 43210', '09876543210', '++919876543210', '98765+9143210', '98765-43210', '+91-98765-43210', '98765abcde', 'abcdefghij', '(987)654321', '९८७६५४३२१०', '9876543210x'];
const BAD_EMAILS = ['nope', 'a@', '@b.test', 'a@b', 'a b@c.test', 'a@b..test', 'a@@b.test', 'a@b.test,c@d.test', 'a..b@c.test'];

let admin: Client, roleId = '', userId = '', n = 0;
beforeAll(async () => {
  const R = await reset(); roleId = R.manager.id;
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  userId = (await makeUser('Max Manager', R.manager.id)).id;
});
const customer = (b: object = {}) => { n++; return admin.post('/customers', { name: `C ${n}`, email: `c${n}@x.test`, ...b }); };
const lead = (b: object = {}) => { n++; return admin.post('/leads', { businessName: `B ${n}`, contactName: `P ${n}`, email: `l${n}@x.test`, ...b }); };

describe('phone numbers', () => {
  it.each(BAD_PHONES)('refuses "%s" when adding and editing', async (phone) => {
    const [c, l] = [(await customer()).body.id, (await lead()).body.number];
    for (const r of [await customer({ phone }), await lead({ phone }), await admin.patch(`/customers/${c}`, { phone }), await admin.patch(`/leads/${l}`, { phone })]) {
      expect(r.status).toBe(400);
      expect(r.body.error.details.phone).toBe(PHONE_ERROR);
    }
    expect(contactErrors({ phone })).toEqual({ phone: PHONE_ERROR });
  });

  it('accepts ten digits, and none at all where a phone number is optional', async () => {
    const c = await customer({ phone: '9876500001' }), l = await lead({ phone: '0801234567' });
    expect([c.status, l.status, (await customer({ phone: '' })).status, (await lead({ phone: '' })).status]).toEqual([201, 201, 201, 201]);
    expect((await admin.patch(`/customers/${c.body.id}`, { phone: '9876500002' })).status).toBe(200);
    expect((await admin.patch(`/leads/${l.body.number}`, { phone: '' })).status).toBe(200);
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.body.id } })).phone).toBe('9876500002');
    expect(contactErrors({ phone: '9876500001', email: 'a@b.test' })).toEqual({});
    expect(contactErrors({ phone: '', email: '' })).toEqual({});
  });

  it.each([['+919876543210'], ['+91 98765 43210'], ['919876543210'], ['91 98765 43210'], ['98765 43210'], ['  9876543210 '], ['+ 91 9 8 7 6 5 4 3 2 1 0'], ['+91\u00a098765\t43210'], ['\u202a+91 98765 43210\u202c']])('saves "%s" as ten digits when adding and editing', async (phone) => {
    const c = await customer({ phone }), l = await lead({ phone }), c2 = (await customer()).body.id, l2 = (await lead()).body;
    expect([c.status, l.status]).toEqual([201, 201]);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: l.body.id } })).phone).toBe('9876543210');
    await prisma.lead.delete({ where: { id: l.body.id } }); // or the next one is a duplicate
    expect([(await admin.patch(`/customers/${c2}`, { phone })).status, (await admin.patch(`/leads/${l2.number}`, { phone })).status]).toEqual([200, 200]);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: l2.id } })).phone).toBe('9876543210');
    await prisma.lead.delete({ where: { id: l2.id } });
    for (const id of [c.body.id, c2]) expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).phone).toBe('9876543210');
    expect(contactErrors({ phone })).toEqual({});
  });

  it('keeps a ten-digit number that happens to start with 91', async () => {
    const c = await customer({ phone: '9198450123' });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.body.id } })).phone).toBe('9198450123');
  });

  it('keeps a number from before the rule when something else is edited', async () => {
    const old = '+91 98450 12345', c = (await customer()).body.id, l = (await lead()).body;
    await prisma.customer.update({ where: { id: c }, data: { phone: old } }); await prisma.lead.update({ where: { id: l.id }, data: { phone: old } });
    expect((await admin.patch(`/customers/${c}`, { company: 'New name' })).status).toBe(200);
    expect((await admin.patch(`/leads/${l.number}`, { place: 'Pune' })).status).toBe(200);
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c } })).phone).toBe(old);
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: l.id } })).phone).toBe(old);
  });

  it('the forms ignore typed letters and symbols, and take a typed or pasted +91 off', () => {
    const type = (text: string, from = '') => [...text].reduce((v, data) => enterPhone(v, v + data, { inputType: 'insertText', data }).value, from);
    expect(['98a7-6 5', '+91 98450 12345', 'abc', '९', '98450123456'].map((t) => type(t))).toEqual(['98765', '9845012345', '', '', '98450123456']);
    expect(type('x', '+91 98450 12345 1')).toBe('+91 98450 12345 1'); // what is there already stays
    const blocked = (data: string) => { let b = false; phoneKeys({ data, preventDefault: () => { b = true; } }); return b; };
    expect(['a', '+', '-', ' ', '९', '5', '\r', '+91 98450 12345'].map(blocked)).toEqual([true, true, true, true, true, false, false, false]);
    const paste = (text: string) => enterPhone('', text, { inputType: 'insertFromPaste', data: null });
    for (const t of ['+91 98450 12345', '919845012345', ' 98450 12345\n']) expect(paste(t)).toEqual({ value: '9845012345', pasted: true });
    // Not made into another number: shown as pasted, with the message.
    for (const t of ['98450x12345', '98450-12345', '+91 98450 1234', '98450123456']) { expect(paste(t)).toEqual({ value: t, pasted: true }); expect(contactErrors({ phone: paste(t).value })).toEqual({ phone: PHONE_ERROR }); }
    expect(enterPhone('98450x12345', '9845012345', { inputType: 'deleteContentBackward', data: null })).toEqual({ value: '9845012345', pasted: false });
  });
});

describe('email addresses', () => {
  it.each(BAD_EMAILS)('refuses "%s" for customers, leads and team members, when adding and editing', async (email) => {
    const [c, l] = [(await customer()).body.id, (await lead()).body.number];
    const add = { name: 'New Person', email, roleId, password: 'A-long-password-1' };
    for (const r of [await customer({ email }), await lead({ email }), await admin.post('/users', add), await admin.patch(`/customers/${c}`, { email }), await admin.patch(`/leads/${l}`, { email }), await admin.patch(`/users/${userId}`, { email })]) {
      expect(r.status).toBe(400);
      expect(r.body.error.details.email).toBe(EMAIL_ERROR);
    }
    expect(contactErrors({ email })).toEqual({ email: EMAIL_ERROR });
  });

  it.each(['a@b.test', 'first.last+tag@mail.example.co.in', "o'neil@x-y.test", ' SPACES@Around.test '])('accepts "%s"', async (email) => {
    expect((await customer({ email })).status).toBe(201);
    expect(contactErrors({ email })).toEqual({});
  });
});
