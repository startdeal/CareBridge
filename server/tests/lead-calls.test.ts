// How a call to a lead went: saved once as a call in the lead's history, apart from its stage. Also the phone numbers
// and the way back from the dialer, which run in the browser (web/src/phone.ts and web/src/calls.ts).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendDueFollowUps } from '../src/services/leads.ts';
import { Client, makeUser, prisma, reset, signIn } from './helpers.ts';

const web = (f: string) => import(new URL(`../../web/src/${f}`, import.meta.url).href); // the type check does not follow it; it is checked with the web app
type Call = { id: string; user: string; lead: string; name: string };
const { phoneNumber } = await web('phone.ts') as { phoneNumber: (p: string) => { dial: string; whatsapp: string | null } };
const { startCall, endCall, watchCalls } = await web('calls.ts') as { startCall: (c: Omit<Call, 'id'>) => void; endCall: (id: string) => void; watchCalls: (user: string, ask: (c: Call) => void) => () => void };

let admin: Client, sam: Client, sara: Client, viewer: Client, dev: Client, n = 0;
const role = (name: string, type: 'SALES' | 'DEVELOPER', perms: string[]) => prisma.role.create({ data: { name, type, permissions: { create: perms.map((permission) => ({ permission })) } } });
beforeAll(async () => {
  const R = await reset(), who = async (name: string, roleId: string) => signIn(await makeUser(name, roleId));
  const sales = await role('Sales Executive', 'SALES', ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert']);
  admin = await who('Ada Admin', R.admin.id); sam = await who('Sam Sales', sales.id); sara = await who('Sara Sales', sales.id);
  viewer = await who('Vic Viewer', (await role('Looks only', 'SALES', ['leads.view', 'leads.view_all'])).id);
  dev = await who('Dev Dana', (await role('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view'])).id);
});
beforeEach(async () => { await prisma.notification.deleteMany(); await prisma.lead.deleteMany(); });

const add = async (c: Client, body: object = {}): Promise<string> => { n++; const r = await c.post('/leads', { businessName: `Shop ${n}`, contactName: `Owner ${n}`, phone: `98${String(n).padStart(8, '0')}`, ...body }); expect(r.status, r.text).toBe(201); return r.body.number; };
const id = () => `call-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}-00000000`.slice(0, 40);
const outcome = (c: Client, lead: string, o: string, more: object = {}) => c.post(`/leads/${lead}/interactions`, { kind: 'CALL', outcome: o, requestId: id(), ...more });
const open = async (lead: string) => (await admin.get(`/leads/${lead}`)).body;
const calls = async (lead: string) => ((await open(lead)).history as { type: string; summary: string; body: string; actorName: string }[]).filter((h) => h.type === 'CALL');

describe('saving how a call went', () => {
  it('keeps every call with its outcome and note, newest first, and updates the last contact', async () => {
    const l = await add(sam);
    expect((await open(l)).lastContactedAt).toBeNull();
    let last = 0;
    for (const o of ['NOT_ANSWERED', 'BUSY', 'CALL_LATER', 'CONNECTED']) {
      const r = await outcome(sam, l, o, o === 'CALL_LATER' ? { body: ' Ring after 5 ' } : {});
      expect(r.status, r.text).toBe(201);
      const at = new Date((await open(l)).lastContactedAt).getTime();
      expect(at).toBeGreaterThan(last); last = at;
    }
    expect((await calls(l)).map((c) => [c.summary, c.body, c.actorName])).toEqual([
      ['Call: Connected', '', 'Sam Sales'], ['Call: Call Later', 'Ring after 5', 'Sam Sales'], ['Call: Busy', '', 'Sam Sales'], ['Call: Not Answered', '', 'Sam Sales']]);
    const row = (await sam.get('/leads')).body.items.find((x: { number: string }) => x.number === l);
    expect(new Date(row.lastContactedAt).getTime()).toBe(last);
  });

  it('a call that reached nobody leaves the stage alone; a first real contact moves a new lead on as before', async () => {
    const l = await add(sam);
    for (const o of ['NOT_ANSWERED', 'BUSY', 'CALL_LATER']) { await outcome(sam, l, o); expect((await open(l)).stage).toBe('NEW'); }
    expect((await open(l)).history.filter((h: { type: string }) => h.type === 'STAGE_CHANGED')).toEqual([]);
    await outcome(sam, l, 'CONNECTED');
    const d = await open(l);
    expect(d.stage).toBe('CONTACTED');
    expect(d.history[0]).toMatchObject({ type: 'STAGE_CHANGED', summary: 'Stage changed from New to Contacted' });
    await sam.patch(`/leads/${l}`, { stage: 'NEGOTIATION' });
    await outcome(sam, l, 'CONNECTED'); await outcome(sam, l, 'BUSY');
    expect((await open(l)).stage).toBe('NEGOTIATION');
  });

  it('leaves a planned follow-up and its reminder in place', async () => {
    const l = await add(sam, { nextFollowUpAt: new Date(Date.now() - 1000).toISOString(), followUpNote: 'Send quote' });
    await outcome(sam, l, 'CONNECTED');
    expect(await open(l)).toMatchObject({ followUpNote: 'Send quote', nextFollowUpAt: expect.any(String) });
    expect(await sendDueFollowUps()).toBe(1);
  });

  it('saves one call once, even when it is sent several times at the same moment', async () => {
    const l = await add(sam), other = await add(sam), requestId = id();
    const all = await Promise.all([1, 2, 3, 4].map(() => outcome(sam, l, 'CONNECTED', { requestId })));
    expect(all.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const first = (await open(l)).lastContactedAt;
    expect((await outcome(sam, l, 'BUSY', { requestId })).status).toBe(201);
    expect((await calls(l)).map((c) => c.summary)).toEqual(['Call: Connected']);
    expect((await open(l)).lastContactedAt).toBe(first);
    // The same ID from someone else, or for another lead, is another call.
    await outcome(admin, l, 'BUSY', { requestId }); await outcome(sam, other, 'BUSY', { requestId });
    expect([(await calls(l)).length, (await calls(other)).length]).toEqual([2, 1]);
  });

  it('only for leads the person works with: Admin any, others their own', async () => {
    const mine = await add(sam);
    expect((await outcome(admin, mine, 'CONNECTED')).status).toBe(201);
    expect((await outcome(sara, mine, 'CONNECTED')).status).toBe(404);
    expect((await outcome(viewer, mine, 'CONNECTED')).status).toBe(403);
    expect((await outcome(dev, mine, 'CONNECTED')).status).toBe(403);
    expect((await outcome(new Client(), mine, 'CONNECTED')).status).toBe(401);
    expect((await calls(mine)).map((c) => c.actorName)).toEqual(['Ada Admin']);
  });

  it('refuses anything else, and a stage along with it', async () => {
    const l = await add(sam);
    for (const body of [{ outcome: 'MAYBE' }, { outcome: null }, { outcome: 'BUSY', kind: 'EMAIL' }, { outcome: 'BUSY', stage: 'NEGOTIATION' }, { outcome: 'BUSY', requestId: undefined }, { outcome: 'BUSY', requestId: 'short' }, { outcome: 'BUSY', body: 'x'.repeat(5001) }, { outcome: 'BUSY', actorId: 'x' }])
      expect((await sam.post(`/leads/${l}/interactions`, { kind: 'CALL', requestId: id(), ...body })).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    // Interactions without an outcome work as before, and still need text.
    expect((await sam.post(`/leads/${l}/interactions`, { kind: 'CALL', body: '' })).status).toBe(400);
    expect((await sam.post(`/leads/${l}/interactions`, { kind: 'CALL', body: 'Spoke' })).status).toBe(201);
    expect((await calls(l)).map((c) => c.summary)).toEqual(['Call']);
  });
});

describe('phone numbers', () => {
  it.each([
    ['+91 98765 43210', '+919876543210'], ['98765 43210', '+919876543210'], ['098765-43210', '+919876543210'], ['919876543210', '+919876543210'], ['0091 98765 43210', '+919876543210'], ['+91 (0) 98765 43210', '+919876543210'], ['+91 098765 43210', '+919876543210'],
    ['080 4123 4567', '+918041234567'], ['+1 (555) 010-4477', '+15550104477'], ['0044 20 7946 0018', '+442079460018'], ['+44 (0)20 7946 0018', '+442079460018'], ['971501234567', '+971501234567'],
  ])('%s is called as %s', (typed, dial) => { expect(phoneNumber(typed)).toEqual({ dial, whatsapp: dial.slice(1) }); });
  it.each([['98765 4321', '987654321'], ['1800 123 4567', '18001234567'], ['+91 98765 4321', '+91987654321'], ['12345', '12345']])('%s is dialled as written, and WhatsApp is not offered', (typed, dial) => { expect(phoneNumber(typed)).toEqual({ dial, whatsapp: null }); });
});

describe('coming back from the dialer', () => {
  let doc: EventTarget & { hidden: boolean }, win: EventTarget, store: Map<string, string>, asked: Call[], stop: () => void;
  const hide = () => { doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange')); }, show = () => { doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); win.dispatchEvent(new Event('focus')); };
  const load = (user = 'sam') => { stop = watchCalls(user, (c) => asked.push(c)); };
  const tap = (lead = 'LD-1') => startCall({ user: 'sam', lead, name: 'Priya' });
  beforeEach(() => {
    vi.useFakeTimers(); asked = []; store = new Map();
    doc = Object.assign(new EventTarget(), { hidden: false }); win = new EventTarget();
    vi.stubGlobal('document', doc); vi.stubGlobal('window', win);
    vi.stubGlobal('sessionStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
    load();
  });
  afterEach(() => { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });
  const ids = () => new Set(asked.map((c) => c.id)).size;

  it('asks after the page was left and seen again, not on the tap', () => {
    tap(); expect(asked).toEqual([]);
    hide(); vi.advanceTimersByTime(20 * 60_000); expect(asked).toEqual([]);
    show(); expect(asked[0]).toMatchObject({ lead: 'LD-1', name: 'Priya' });
  });
  it('asks when a dialer beside the page only took the focus', () => { tap(); win.dispatchEvent(new Event('blur')); win.dispatchEvent(new Event('focus')); expect(ids()).toBe(1); });
  it('is still about the same call after several returns, and stops once answered', () => {
    tap(); hide(); show(); hide(); show(); expect(ids()).toBe(1);
    const before = asked.length; endCall(asked[0]!.id); hide(); show(); expect(asked.length).toBe(before);
  });
  it('asks after the phone reloaded the page during the call', () => { tap(); hide(); win.dispatchEvent(new Event('pagehide')); stop(); doc.hidden = false; expect(asked).toEqual([]); load(); expect(ids()).toBe(1); });
  it('never asks without a tap, when the page is left much later, after a day, or someone else who signed in', () => {
    hide(); show(); expect(asked).toEqual([]);
    tap(); vi.advanceTimersByTime(5 * 60_000); hide(); show(); expect(asked).toEqual([]);
    tap(); hide(); vi.advanceTimersByTime(24 * 3_600_000); show(); expect(asked).toEqual([]);
    tap(); hide(); stop(); doc.hidden = false; load('sara'); expect(asked).toEqual([]);
  });
  it('asks about the latest call, and an old answer does not drop it', () => { tap('LD-1'); hide(); show(); const old = asked[0]!.id; tap('LD-2'); endCall(old); hide(); show(); expect(asked.at(-1)).toMatchObject({ lead: 'LD-2' }); });
  it('works without storage', () => { vi.stubGlobal('sessionStorage', undefined); tap(); hide(); show(); expect(ids()).toBe(1); endCall(asked[0]!.id); });
});
