// Importing leads from Excel and CSV files: reading, checking, confirming, history, deletion, and who may do what.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import type { Permission } from '@sscc/shared';
import { config } from '../src/config.ts';
import { Client, makeUser, prisma, reset, signIn } from './helpers.ts';

type Row = { row: number; excluded?: boolean; name?: string; phone?: string; email?: string; place?: string; company?: string; source?: string; service?: string; executive?: string };
const SALES: Permission[] = ['dashboard.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert'];
let admin: Client, sam: Client, sara: Client, importer: Client, isha: Client, manager: Client, dev: Client;
let adminId = '', samId = '', saraId = '', importerId = '', ishaId = '', importers = '', oldId = '';

beforeAll(async () => {
  const R = await reset();
  const role = (name: string, type: 'SALES' | 'DEVELOPER', perms: Permission[]) => prisma.role.create({ data: { name, type, permissions: { create: perms.map((permission) => ({ permission })) } } });
  const sales = await role('Sales Executive', 'SALES', SALES), who = async (name: string, roleId: string) => { const u = await makeUser(name, roleId); return [u.id, await signIn(u)] as const; };
  [adminId, admin] = await who('Ada Admin', R.admin.id); [, manager] = await who('Mo Manager', R.manager.id);
  [samId, sam] = await who('Sam Sales', sales.id); [saraId, sara] = await who('Sara Sales', sales.id);
  // Sales Executives who may import. They may also assign leads elsewhere in the app, which must not reach the import.
  importers = (await role('Sales importer', 'SALES', [...SALES, 'leads.assign', 'leads.import'])).id;
  [importerId, importer] = await who('Ira Importer', importers); [ishaId, isha] = await who('Isha Importer', importers);
  [, dev] = await who('Dev Dana', (await role('Developer', 'DEVELOPER', ['dashboard.view', 'tickets.view'])).id);
  [oldId] = await who('Olly Old', sales.id); await prisma.user.update({ where: { id: oldId }, data: { isActive: false } });
});
beforeEach(async () => { await prisma.notification.deleteMany(); await prisma.lead.deleteMany(); await prisma.leadImport.deleteMany(); await prisma.auditLog.deleteMany(); });

const book = (sheets: Record<string, unknown[][]>, bookType: 'xlsx' | 'biff8' = 'xlsx') => {
  const wb = XLSX.utils.book_new();
  for (const [n, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), n);
  return XLSX.write(wb, { type: 'buffer', bookType }) as Buffer;
};
const read = (name: string, content: Buffer | string, sheet?: string, c: Client = admin) => { const r = c.upload('/leads/imports/read'); if (sheet) r.field('sheet', sheet); return r.attach('file', Buffer.from(content as string), name); };
const one = (ownerId: string | null) => ({ mode: 'one', ownerId }), FILE = { mode: 'file' };
const check = (rows: Row[], assign: object = one(null), c: Client = admin) => c.post('/leads/imports/check', { rows, assign });
const confirm = (rows: Row[], assign: object = one(null), c: Client = admin, fileName = 'leads.xlsx') => c.post('/leads/imports', { rows, assign, fileName, sheetName: 'Leads' });
const people = (n: number, from = 0): Row[] => Array.from({ length: n }, (_, i) => ({ row: i + 2, name: `Person ${from + i}`, phone: `98450${String(10000 + from + i)}`, email: `p${from + i}@x.test`, company: `Shop ${from + i}` }));
const HEAD = ['Name', 'Mobile No.', 'E-mail', 'City', 'Company Name', 'Lead Source', 'Service', 'Sales Executive'];

describe('reading a file', () => {
  it.each(['xlsx', 'biff8'] as const)('%s: gives the chosen sheet as text and recognises the columns, creating nothing', async (type) => {
    const file = book({ Notes: [['Nothing here']], 'Dec leads': [HEAD, ['Priya Rao', 9845012345, 'priya@x.test', 'Bengaluru', 'Bright Bakes', 'Facebook', 'Website', 'Sam Sales'], [], ['Ravi', '+91 98450 11111', '', '-', '', '', '', '']] }, type);
    const name = type === 'xlsx' ? 'leads.xlsx' : 'leads.xls', disk = readdirSync(config.uploadDir).length;
    const first = await read(name, file);
    expect(first.status, first.text).toBe(200);
    expect(first.body).toMatchObject({ fileName: name, sheets: ['Notes', 'Dec leads'], sheet: 'Notes', total: 1 });
    const r = (await read(name, file, 'Dec leads')).body;
    expect(r).toMatchObject({ sheet: 'Dec leads', total: 3, hasHeader: true, columns: { name: 0, phone: 1, email: 2, place: 3, company: 4, source: 5, service: 6, executive: 7 } });
    expect(r.rows.slice(1)).toEqual([{ row: 2, cells: ['Priya Rao', '9845012345', 'priya@x.test', 'Bengaluru', 'Bright Bakes', 'Facebook', 'Website', 'Sam Sales'] }, { row: 4, cells: ['Ravi', '+91 98450 11111'] }]);
    expect((await read(name, file, 'Gone')).status).toBe(400);
    expect([await prisma.lead.count(), await prisma.leadImport.count(), readdirSync(config.uploadDir).length]).toEqual([0, 0, disk]);
  });

  it('CSV: quotes, line breaks, other separators, older Excel text, and files without column names', async () => {
    const a = (await read('a.csv', '\uFEFFName,Phone,Company\r\n"Rao, ""Priya""",+91 98450 12345,"Bright\nBakes"\r\n,,\r\n')).body;
    expect(a.rows[1]).toEqual({ row: 2, cells: ['Rao, "Priya"', '+91 98450 12345', 'Bright Bakes'] });
    expect((await read('b.csv', 'Naam;Telephone;Location\nप्रिया;09845012345;Pune')).body).toMatchObject({ columns: { phone: 1, place: 2 }, rows: [{}, { cells: ['प्रिया', '09845012345', 'Pune'] }] });
    expect((await read('c.csv', Buffer.from('Name,Place\nJos\xe9,M\xfcnchen', 'latin1'))).body.rows[1].cells).toEqual(['José', 'München']);
    expect((await read('d.csv', 'Priya,9845012345,priya@x.test\nRavi,9845011111,ravi@x.test')).body).toMatchObject({ hasHeader: false, columns: {}, total: 2 });
  });

  it('formulas arrive as the value shown, never as something to run', async () => {
    const wb = XLSX.utils.book_new(), ws = XLSX.utils.aoa_to_sheet([['Name', 'Phone'], ['x', '1']]);
    ws.A2 = { t: 's', v: 'Shown', f: 'HYPERLINK("http://bad.test","Shown")' };
    XLSX.utils.book_append_sheet(wb, ws, 'S');
    expect((await read('f.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer)).body.rows[1].cells[0]).toBe('Shown');
  });

  it('refuses other types, false contents, damaged, protected-looking, macro and oversized files', async () => {
    const zip = (parts: Record<string, Buffer>) => { // a ZIP written by hand
      const local: Buffer[] = [], dir: Buffer[] = []; let at = 0;
      for (const [n, b] of Object.entries(parts)) {
        const z = deflateRawSync(b), h = Buffer.alloc(30), c = Buffer.alloc(46), name = Buffer.from(n);
        h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(b.length, 22); h.writeUInt16LE(name.length, 26);
        c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(z.length, 20); c.writeUInt32LE(10, 24); /* a false size */ c.writeUInt16LE(name.length, 28); c.writeUInt32LE(at, 42);
        local.push(h, name, z); dir.push(c, name); at += 30 + name.length + z.length;
      }
      const d = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(parts).length, 8); e.writeUInt16LE(Object.keys(parts).length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
      return Buffer.concat([...local, d, e]);
    };
    const good = book({ S: [['Name']] }), wb = Buffer.from('<workbook/>');
    const bad: [string, Buffer | string, string][] = [
      ['a.exe', 'MZ', 'not an Excel'], ['a.pdf', '%PDF-1.4', 'not an Excel'], ['a.xlsm', good, 'not an Excel'], ['a.xlsx.html', '<table>', 'not an Excel'],
      ['a.xlsx', 'Name,Phone', 'does not match'], ['a.xls', '<html><table></table></html>', 'does not match'], ['a.xls', good, 'does not match'], ['a.csv', good, 'does not match'], ['a.csv', '', 'empty'],
      ['a.xlsx', good.subarray(0, good.length - 40), 'damaged'], ['a.xls', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600, 7)]), 'could not be read'],
      ['a.xlsx', zip({ 'word/document.xml': wb }), 'not an Excel workbook'], ['a.xlsx', zip({ 'xl/workbook.xml': wb, 'xl/vbaProject.bin': wb }), 'macros'],
      ['a.xlsx', zip({ 'xl/workbook.xml': wb, 'xl/worksheets/sheet1.xml': Buffer.alloc(120 * 1024 * 1024, 32) }), 'far more data'],
      ['a.csv', 'Name\n"never closed', 'never closed'], ['a.csv', Array.from({ length: 51 }, (_, i) => `c${i}`).join(','), '51 columns'], ['big.csv', Buffer.alloc(10 * 1024 * 1024 + 1, 65), '10 MB'],
    ];
    for (const [name, content, why] of bad) { const r = await read(name, content); expect(r.status, `${name} ${why}: ${r.text}`).toBe(400); expect(r.body.error.message).toContain(why); }
    expect((await admin.upload('/leads/imports/read')).status).toBe(400);
    expect((await admin.upload('/leads/imports/read').attach('file', Buffer.from('a'), 'a.csv').attach('file', Buffer.from('a'), 'b.csv')).status).toBe(400);
    // More rows than fit are counted, not silently cut off.
    const long = (await read('long.csv', `Name\n${'x\n'.repeat(1500)}`)).body;
    expect([long.total, long.rows.length]).toEqual([1501, 1001]);
  });
});

describe('checking rows', () => {
  it('names what is wrong in each row, field by field, and creates nothing', async () => {
    const r = (await check([
      { row: 2, name: 'Good', phone: '9845000001', email: 'Good@X.test', company: 'Good Co', source: 'instagram', place: 'Pune', service: 'Website' },
      { row: 3, name: '', phone: '9845000002' }, { row: 4, name: 'No contact' }, { row: 5, name: 'Bad phone', phone: '98450-abc' }, { row: 6, name: 'Short', phone: '12345' }, { row: 7, name: 'Bad mail', phone: '9845000007', email: 'nope' },
      { row: 8, name: 'No phone', email: 'only@mail.test', source: 'Justdial' }, { row: 9, name: '=cmd|calc', phone: '9845000009' }, { row: 10, name: 'P', phone: '9845000010', company: '@SUM(A1)', place: '-x', service: '+1' },
      { row: 11, name: 'n'.repeat(121), phone: '9845000011' }, { row: 12, name: 'Left out', excluded: true },
    ])).body;
    const by = Object.fromEntries(r.rows.map((x: { row: number }) => [x.row, x]));
    expect(by[2]).toEqual({ row: 2, status: 'ready', errors: {}, warnings: {}, owner: null, source: 'SOCIAL_MEDIA' });
    expect(Object.fromEntries([3, 4, 5, 6, 7, 9, 10, 11].map((n) => [n, [by[n].status, Object.keys(by[n].errors)]]))).toEqual({
      3: ['invalid', ['name']], 4: ['invalid', ['phone']], 5: ['invalid', ['phone']], 6: ['invalid', ['phone']], 7: ['invalid', ['email']], 9: ['invalid', ['name']], 10: ['invalid', ['place', 'company', 'service']], 11: ['invalid', ['name']],
    });
    expect(by[3].errors.name).toBe('A name is required'); expect(by[11].errors.name).toBe('Too long: use at most 120 characters');
    expect(by[8]).toMatchObject({ status: 'ready', source: 'OTHER', warnings: { phone: 'No phone number', source: expect.stringContaining('Justdial'), company: expect.any(String) } });
    expect(by[12].status).toBe('excluded');
    expect(r.summary).toEqual({ total: 11, ready: 2, invalid: 8, duplicate: 0, excluded: 1 });
    expect(await prisma.lead.count()).toBe(0);
  });

  it.each([
    ['+91 98450 12345', '9845012345'], ['+91-98450-12345', '9845012345'], ['919845012345', '9845012345'], ['0091 98450 12345', '9845012345'], ['+91 (0)98450 12345', '9845012345'],
    ['098450 12345', '9845012345'], ['(080) 1234.5678', '8012345678'], ['98450\u00a012345', '9845012345'], ['98450–12345', '9845012345'],
  ])('cleans "%s" to %s, and says so', async (phone, saved) => {
    const rows = [{ row: 2, name: 'A', phone, company: 'Co' }];
    expect((await check(rows)).body.rows[0]).toMatchObject({ status: 'ready', errors: {}, warnings: { phone: `Will be saved as ${saved}` } });
    expect((await confirm(rows)).status).toBe(201);
    expect((await prisma.lead.findFirstOrThrow()).phone).toBe(saved);
  });

  it.each(['+1 555 123 4567', '+9845012345', '+44 20 7946 0958', '98450 1234', '98450 123456', '9845012345 / 9845012346', '98450 12345 ext 2', '98450-abcde'])('leaves "%s" to be corrected', async (phone) => {
    expect((await check([{ row: 2, name: 'A', phone }])).body.rows[0]).toMatchObject({ status: 'invalid', errors: { phone: expect.stringContaining('exactly 10 digits') } });
  });

  it('keeps a number that is already ten digits, whatever it starts with', async () => {
    for (const phone of ['9845012345', '9198450123', '0801234567']) expect((await check([{ row: 2, name: 'A', phone, company: 'Co' }])).body.rows[0]).toMatchObject({ status: 'ready', warnings: {} });
  });

  it('finds duplicates of leads there are, in any stage, and of earlier rows', async () => {
    const add = async (b: object, c = admin) => (await c.post('/leads', { businessName: 'B', contactName: 'C', ...b })).body as { id: string; number: string };
    const a = await add({ phone: '9845012345' }), lost = await add({ email: 'lost@x.test' });
    await admin.patch(`/leads/${lost.number}`, { stage: 'LOST', lostReason: 'Price' });
    await prisma.lead.update({ where: { id: a.id }, data: { phone: '+91 98450-12345' } }); // as leads from before the 10-digit rule have it
    const rows: Row[] = [
      { row: 2, name: 'A', phone: '098450 12345' }, { row: 3, name: 'B', email: 'LOST@x.test' }, { row: 4, name: 'C', phone: '9845077777', email: 'c@x.test' },
      { row: 5, name: 'D', phone: '+919845077777' }, { row: 6, name: 'E', phone: '9845088888', email: 'c@x.test' }, { row: 7, name: 'F', phone: '9845099999' }, { row: 8, name: '', phone: '9845066666' }, { row: 9, name: 'G', phone: '9845066666' },
    ];
    const r = (await check(rows)).body;
    expect(r.rows.map((x: { status: string; duplicate?: string }) => [x.status, x.duplicate])).toEqual([
      ['duplicate', `Already a lead: ${a.number}`], ['duplicate', `Already a lead: ${lost.number}`], ['ready', undefined], ['duplicate', 'Same phone number or email address as row 4'], ['duplicate', 'Same phone number or email address as row 4'],
      ['ready', undefined], ['invalid', undefined], ['ready', undefined], // a row left out for another reason does not block a good one
    ]);
    // Someone who cannot open the other lead is not told which it is.
    const own = (await check([rows[0]!], one(importerId), importer)).body.rows[0];
    expect(own).toMatchObject({ status: 'duplicate', duplicate: expect.stringContaining('Another sales person') });
    expect(JSON.stringify(own)).not.toContain(a.number);
  });

  it('matches sales executives to people who can own leads, and never adds anyone', async () => {
    const twin = await makeUser('Sam Sales', (await prisma.role.findFirstOrThrow({ where: { name: 'Sales Executive' } })).id).catch(() => null);
    expect(twin).toBeNull(); // same address
    const users = await prisma.user.count(), base = people(8), ex = (i: number, executive: string) => ({ ...base[i]!, executive });
    const r = (await check([ex(0, 'sam  sales'), ex(1, 'SARA.SALES@test.local'), ex(2, samId), ex(3, ''), ex(4, 'Nobody Known'), ex(5, 'Olly Old'), ex(6, 'Dev Dana'), ex(7, 'Ada Admin')], FILE)).body.rows;
    expect(r.map((x: { status: string; owner: { name: string } | null }) => [x.status, x.owner?.name ?? null])).toEqual([
      ['invalid', null], ['ready', 'Sara Sales'], ['ready', 'Sam Sales'], ['ready', null], ['invalid', null], ['invalid', null], ['invalid', null], ['ready', 'Ada Admin'],
    ]);
    const same = await prisma.user.create({ data: { name: 'Sara  Sales', email: 'sara2@test.local', passwordHash: 'x', roleId: (await prisma.user.findUniqueOrThrow({ where: { id: saraId } })).roleId } });
    expect((await check([ex(0, 'Sara Sales'), ex(1, 'sara2@test.local')], FILE)).body.rows).toMatchObject([{ status: 'invalid', errors: { executive: expect.stringContaining('More than one') } }, { status: 'ready', owner: { id: same.id } }]);
    await prisma.user.delete({ where: { id: same.id } });
    await confirm([ex(4, 'New Person'), ex(5, 'Sam Sales')], FILE);
    expect(await prisma.user.count()).toBe(users);
  });

  it('refuses a request that is not a list of up to 1,000 rows', async () => {
    for (const body of [{}, { rows: [], assign: one(null) }, { rows: people(1001), assign: one(null) }, { rows: [people(1)[0], people(1)[0]], assign: one(null) }, { rows: [{ ...people(1)[0], stage: 'WON' }], assign: one(null) }, { rows: people(1), assign: { mode: 'x' } }, { rows: people(1), assign: one(null), importId: 'x' }])
      expect((await admin.post('/leads/imports/check', body)).status).toBe(400);
  });
});

describe('confirming', () => {
  it('adds only the good rows, as ordinary new leads in the file\'s order, with a batch, history, audit and one notice per person', async () => {
    const rows: Row[] = [{ row: 2, name: 'Priya Rao', phone: '+91 98450 12345', email: 'Priya@x.test', place: 'Bengaluru', company: 'Bright Bakes', source: 'Referral', service: 'Website', executive: 'Sam Sales'.toUpperCase() }, { row: 3, name: 'Ravi', phone: '9845011111', executive: 'sara.sales@test.local' }, { row: 4, name: 'Meera', phone: '9845011112', executive: 'Sam Sales' }, { row: 5, name: 'Bad', phone: 'x' }, { row: 6, name: 'Again', phone: '9845011111' }, { row: 7, name: 'Out', phone: '9845011113', excluded: true }];
    const r = await confirm(rows, FILE, admin, '../Dec leads.xlsx');
    expect(r.status, r.text).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), number: expect.stringMatching(/^IM-\d{4}-\d{5}$/), imported: 3, duplicates: 1, invalid: 1, excluded: 1 });
    const list = (await admin.get('/leads')).body.items;
    expect(list.map((l: { contactName: string; stage: string; owner: { name: string } }) => [l.contactName, l.stage, l.owner.name])).toEqual([['Priya Rao', 'NEW', 'Sam Sales'], ['Ravi', 'NEW', 'Sara Sales'], ['Meera', 'NEW', 'Sam Sales']]);
    const lead = (await sam.get(`/leads/${list[0].number}`)).body;
    expect(lead).toMatchObject({ businessName: 'Bright Bakes', email: 'priya@x.test', phone: '9845012345', place: 'Bengaluru', source: 'REFERRAL', interestedIn: 'Website', kind: 'NEW_BUSINESS', createdBy: { name: 'Ada Admin' }, nextFollowUpAt: null, lastContactedAt: null });
    expect(lead.history.map((h: { type: string; summary: string }) => [h.type, h.summary]).sort()).toEqual([['ASSIGNED', 'Assigned to Sam Sales (previously Unassigned)'], ['CREATED', `Lead imported (${r.body.number})`]]);
    expect(await prisma.leadImport.findUniqueOrThrow({ where: { id: r.body.id } })).toMatchObject({ number: r.body.number, fileName: '.._Dec leads.xlsx', sheetName: 'Leads', total: 6, imported: 3, duplicates: 1, invalid: 1, excluded: 1, createdById: adminId });
    expect(await prisma.lead.count({ where: { importId: r.body.id } })).toBe(3);
    expect((await prisma.notification.findMany({ orderBy: { title: 'asc' } })).map((x) => [x.userId, x.type, x.title])).toEqual([[saraId, 'LEADS_BULK_ASSIGNED', '1 lead has been assigned to you by Ada Admin'], [samId, 'LEADS_BULK_ASSIGNED', '2 leads have been assigned to you by Ada Admin']]);
    expect(await prisma.auditLog.count({ where: { action: 'lead.create' } })).toBe(3);
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: 'lead.import' } })).toMatchObject({ actorName: 'Ada Admin', entityType: 'LeadImport', entityId: r.body.id, details: { imported: 3, duplicates: 1, invalid: 1, excluded: 1 } });
    // From here on they are leads like any other.
    expect((await sam.post(`/leads/${lead.number}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', body: 'Hello', requestId: randomUUID() })).status).toBe(201);
    expect((await sam.get('/dashboard/sales')).body.leads).toMatchObject({ total: 2, open: 2 });
  });

  it('gives all to one person, or to nobody', async () => {
    expect((await confirm(people(3), one(saraId))).body.imported).toBe(3);
    expect(await prisma.lead.count({ where: { ownerId: saraId } })).toBe(3);
    expect((await confirm(people(2, 50), one(null))).body.imported).toBe(2);
    expect(await prisma.lead.count({ where: { ownerId: null } })).toBe(2);
    for (const id of [oldId, 'nobody']) expect((await confirm(people(1, 90), one(id))).status).toBe(400);
  });

  it('the same file again adds nothing, also when confirmed three times at once', async () => {
    const rs = await Promise.all([1, 2, 3].map(() => confirm(people(20))));
    expect(rs.map((r) => r.status).sort()).toEqual([201, 422, 422]);
    expect([await prisma.lead.count(), await prisma.leadImport.count()]).toEqual([20, 1]);
    const again = await confirm([...people(20), { row: 99, name: 'New one', phone: '9000000001' }]);
    expect(again.body).toMatchObject({ imported: 1, duplicates: 20 });
    expect(again.body.number).not.toBe((await prisma.leadImport.findFirstOrThrow({ orderBy: { createdAt: 'asc' } })).number);
  });

  it('is all or nothing: a failure halfway leaves no lead, batch, number, notice or audit entry', async () => {
    const before = await prisma.counter.findMany({ orderBy: [{ scope: 'asc' }, { year: 'asc' }] });
    await prisma.$executeRawUnsafe(`CREATE FUNCTION fail_import() RETURNS trigger AS $$ BEGIN IF NEW."contactName" = 'Person 7' THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER fail_import BEFORE INSERT ON "Lead" FOR EACH ROW EXECUTE FUNCTION fail_import()`);
    try { const r = await confirm(people(10), one(samId)); expect(r.status).toBe(500); expect(r.text).not.toContain('disk full'); }
    finally { await prisma.$executeRawUnsafe('DROP TRIGGER fail_import ON "Lead"'); await prisma.$executeRawUnsafe('DROP FUNCTION fail_import()'); }
    expect([await prisma.lead.count(), await prisma.leadImport.count(), await prisma.leadActivity.count(), await prisma.notification.count(), await prisma.auditLog.count()]).toEqual([0, 0, 0, 0, 0]);
    expect(await prisma.counter.findMany({ orderBy: [{ scope: 'asc' }, { year: 'asc' }] })).toEqual(before);
    expect((await confirm(people(10), one(samId))).status).toBe(201);
  });

  it('takes 1,000 rows', async () => {
    const t = Date.now(), r = await confirm(people(1000), one(samId));
    console.log(`1,000 leads imported in ${Date.now() - t} ms`);
    expect(r.body).toMatchObject({ imported: 1000 });
    expect(await prisma.lead.count()).toBe(1000);
  });
});

describe('history and deletion', () => {
  const batch = async (n: number, from = 0, assign: object = one(samId)) => (await confirm(people(n, from), assign)).body as { id: string; number: string };
  const detail = async (ref: string) => (await admin.get(`/leads/imports/${ref}`)).body;
  const del = (ref: string, leadIds?: string[], c: Client = admin) => c.delete(`/leads/imports/${ref}/leads`).send(leadIds ? { leadIds } : {});

  it('lists every import, newest first, with its leads', async () => {
    const a = await batch(2), b = await batch(3, 10);
    const l = (await admin.get('/leads/imports')).body;
    expect(l.total).toBe(2);
    expect(l.items.map((x: { number: string }) => x.number)).toEqual([b.number, a.number]);
    expect(l.items[0]).toMatchObject({ fileName: 'leads.xlsx', imported: 3, remaining: 3, createdBy: { name: 'Ada Admin' }, createdAt: expect.stringMatching(/Z$/) });
    expect(await detail(a.number)).toMatchObject({ id: a.id, remaining: 2, deletions: [], leads: [{ contactName: 'Person 0', owner: { name: 'Sam Sales' }, kept: null }, { contactName: 'Person 1' }] });
    expect((await admin.get('/leads/imports/IM-2000-00001')).status).toBe(404);
  });

  it('deletes only this import\'s leads, and keeps the import and a record of what went', async () => {
    const own = (await sam.post('/leads', { businessName: 'By hand', contactName: 'H', phone: '9111111111' })).body, a = await batch(3), b = await batch(2, 10);
    const r = await del(a.number);
    expect([r.status, r.body]).toEqual([200, { deleted: 3, kept: [] }]);
    expect((await prisma.lead.findMany({ where: { importId: b.id } })).length).toBe(2);
    expect((await sam.get(`/leads/${own.number}`)).status).toBe(200);
    expect(await prisma.lead.count()).toBe(3);
    const d = await detail(a.id);
    expect(d).toMatchObject({ imported: 3, remaining: 0, leads: [], deletions: [{ actorName: 'Ada Admin' }] });
    expect(d.deletions[0].leads).toHaveLength(3); expect(d.deletions[0].leads[0]).toMatch(/^LD-\d{4}-\d{5} Shop 0$/);
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: 'lead.import_delete' } })).toMatchObject({ entityId: a.id, details: { deleted: 3, kept: 0 } });
    expect((await del(a.number)).body.error.code).toBe('NOTHING_TO_DELETE');
    // Gone means it can be imported again, under new numbers.
    expect((await confirm(people(3), one(samId))).body.imported).toBe(3);
  });

  it('keeps every lead somebody has worked on, and says why', async () => {
    const a = await batch(9), L = (await detail(a.id)).leads as { id: string; number: string }[], n = (i: number) => L[i]!.number;
    await prisma.leadActivity.create({ data: { leadId: L[0]!.id, type: 'NOTE', summary: 'Note', body: 'Knows us', actorName: 'Sam Sales' } }); // a note from before changed nothing on the lead itself
    await sam.post(`/leads/${n(1)}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', requestId: randomUUID() });
    await sam.patch(`/leads/${n(2)}`, { requirements: 'More' });
    await sam.patch(`/leads/${n(3)}`, { stage: 'INTERESTED' });
    await sam.patch(`/leads/${n(4)}`, { nextFollowUpAt: '2030-01-01T10:00:00Z' });
    await admin.post('/leads/bulk-assign', { leadIds: [L[5]!.id], ownerId: saraId });
    await sam.post(`/leads/${n(6)}/convert`);
    const history = await prisma.leadActivity.count({ where: { leadId: { in: L.slice(0, 7).map((l) => l.id) } } });
    const r = (await del(a.number)).body;
    expect(r.deleted).toBe(2);
    expect(r.kept.map((k: { number: string; reason: string }) => [k.number, k.reason])).toEqual([[n(0), 'Has calls, notes or changes in its history'], [n(1), 'Has calls, notes or changes in its history'], [n(2), 'Has calls, notes or changes in its history'], [n(3), 'Has calls, notes or changes in its history'], [n(4), 'Has calls, notes or changes in its history'], [n(5), 'Changed since the import'], [n(6), 'Converted into a customer']]);
    expect(await prisma.leadActivity.count({ where: { leadId: { in: L.slice(0, 7).map((l) => l.id) } } })).toBe(history);
    const later = (await del(a.number)).body; // nothing left that may go
    expect([later.deleted, later.kept.length]).toEqual([0, 7]);
    expect(await prisma.auditLog.count({ where: { action: 'lead.import_delete' } })).toBe(1);
  });

  it('deletes single leads, and refuses ones from elsewhere', async () => {
    const a = await batch(3), b = await batch(1, 10), L = (await detail(a.id)).leads as { id: string }[], other = (await detail(b.id)).leads[0].id as string;
    expect((await del(a.id, [L[1]!.id])).body).toEqual({ deleted: 1, kept: [] });
    expect((await detail(a.id)).leads.map((l: { id: string }) => l.id)).toEqual([L[0]!.id, L[2]!.id]);
    for (const ids of [[other], [L[0]!.id, other], [L[1]!.id]]) expect((await del(a.id, ids)).status).toBe(404);
    expect(await prisma.lead.count()).toBe(3);
    expect((await del(a.id, [])).status).toBe(400);
  });

  it('a call logged at the same moment is never lost with its lead', async () => {
    const a = await batch(12), L = (await detail(a.id)).leads as { id: string; number: string }[];
    const [d, ...calls] = await Promise.all([del(a.id), ...L.map((l) => sam.post(`/leads/${l.number}/interactions`, { kind: 'CALL', outcome: 'BUSY', requestId: randomUUID() }))]);
    const saved = calls.filter((c) => c.status === 201).length;
    expect(calls.every((c) => [201, 404].includes(c.status)), calls.map((c) => c.status).join()).toBe(true);
    expect([d.body.deleted + saved, await prisma.lead.count(), await prisma.leadActivity.count({ where: { type: 'CALL' } })]).toEqual([12, saved, saved]);
  });
});

describe('who may do what', () => {
  it('everything needs leads.import, checked on every request', async () => {
    const a = (await confirm(people(2), one(samId))).body, nobody = new Client();
    const calls = (c: Client) => [read('a.csv', 'Name', undefined, c), check(people(1, 70), one(null), c), confirm(people(1, 70), one(null), c), c.get('/leads/imports'), c.get(`/leads/imports/${a.number}`), c.delete(`/leads/imports/${a.number}/leads`).send({})];
    const status = async (c: Client) => (await Promise.all(calls(c))).map((r) => r.status);
    expect(await status(nobody)).toEqual(Array(6).fill(401));
    for (const c of [sam, sara, manager, dev]) expect(await status(c)).toEqual(Array(6).fill(403));
    expect((await sam.agent.post('/api/leads/imports').send({ rows: people(1, 70), assign: one(null), fileName: 'x.csv' })).status).toBe(403); // from another site
    expect(await prisma.lead.count()).toBe(2);
    // Taken away, it is gone at the next request, and the import with it.
    const own = (await confirm(people(1, 40), one(ishaId), isha)).body;
    await prisma.rolePermission.delete({ where: { roleId_permission: { roleId: importers, permission: 'leads.import' } } });
    try { for (const r of await Promise.all([isha.get('/leads/imports'), isha.get(`/leads/imports/${own.id}`), isha.delete(`/leads/imports/${own.id}/leads`).send({})])) expect(r.status).toBe(403); }
    finally { await prisma.rolePermission.create({ data: { roleId: importers, permission: 'leads.import' } }); }
  });

  it('a Sales Executive brings in leads for themselves only, even one who may assign leads', async () => {
    for (const assign of [one(samId), one(ishaId), one(adminId), one(null), FILE]) for (const r of await Promise.all([check(people(2, 30), assign, importer), confirm(people(2, 30), assign, importer)])) expect(r.status).toBe(403);
    expect(await prisma.lead.count()).toBe(0);
    expect((await read('a.csv', 'Name,Phone\nA,9845011111', undefined, importer)).status).toBe(200);
    // A name in the file does not matter either.
    expect((await confirm(people(2, 30).map((r) => ({ ...r, executive: 'Sam Sales' })), one(importerId), importer)).body.imported).toBe(2);
    expect(await prisma.lead.findMany({ select: { ownerId: true, createdById: true, stage: true } })).toEqual(Array(2).fill({ ownerId: importerId, createdById: importerId, stage: 'NEW' }));
    expect([(await importer.get('/leads')).body.total, (await sam.get('/leads')).body.total, (await isha.get('/leads')).body.total]).toEqual([2, 0, 0]);
    expect(await prisma.notification.count()).toBe(0); // nobody else hears of it, and one's own action is no news
  });

  it('a Sales Executive sees only their own imports; Admin sees all', async () => {
    const mine = (await confirm(people(2), one(importerId), importer)).body, hers = (await confirm(people(3, 10), one(ishaId), isha)).body;
    const given = (await confirm(people(1, 20), one(importerId))).body; // Admin's import, though its lead is theirs
    const list = async (c: Client) => { const b = (await c.get('/leads/imports')).body; return [b.total, b.items.map((x: { number: string }) => x.number)]; };
    expect(await list(importer)).toEqual([1, [mine.number]]);
    expect(await list(isha)).toEqual([1, [hers.number]]);
    expect(await list(admin)).toEqual([3, [given.number, hers.number, mine.number]]);
    expect((await importer.get(`/leads/imports/${mine.number}`)).body).toMatchObject({ id: mine.id, createdBy: { id: importerId }, leads: [{ kept: null }, { kept: null }] });
    for (const x of [hers, given]) for (const ref of [x.id, x.number, x.number.toLowerCase()]) expect((await importer.get(`/leads/imports/${ref}`)).status).toBe(404);
    expect((await admin.get(`/leads/imports/${hers.id}`)).body.leads).toHaveLength(3);
  });

  it('a Sales Executive deletes only from their own imports, and only leads that are still theirs', async () => {
    const mine = (await confirm(people(4), one(importerId), importer)).body, hers = (await confirm(people(2, 10), one(ishaId), isha)).body, given = (await confirm(people(1, 20), one(importerId))).body;
    const leads = async (importId: string) => prisma.lead.findMany({ where: { importId }, orderBy: { number: 'asc' } });
    const [m, h, g] = [await leads(mine.id), await leads(hers.id), await leads(given.id)], del = (ref: string, c: Client, leadIds?: string[]) => c.delete(`/leads/imports/${ref}/leads`).send(leadIds ? { leadIds } : {});
    for (const x of [hers, given]) for (const ref of [x.id, x.number]) expect((await del(ref, importer)).status).toBe(404);
    expect((await del(hers.id, importer, [h[0]!.id])).status).toBe(404);
    for (const ids of [[h[0]!.id], [g[0]!.id], [m[0]!.id, h[0]!.id]]) expect((await del(mine.id, importer, ids)).status).toBe(404); // through their own import
    expect(await prisma.lead.count()).toBe(7);

    // One goes to Isha, and one is changed in the database without any trace: neither is Ira's to delete now.
    await admin.post('/leads/bulk-assign', { leadIds: [m[0]!.id], ownerId: ishaId });
    await prisma.lead.update({ where: { id: m[1]!.id }, data: { ownerId: samId, updatedAt: m[1]!.createdAt } });
    await importer.post(`/leads/${m[2]!.number}/interactions`, { kind: 'CALL', outcome: 'CONNECTED', requestId: randomUUID() });
    const r = (await del(mine.number, importer)).body;
    expect([r.deleted, r.kept.map((k: { reason: string }) => k.reason)]).toEqual([1, ['No longer assigned to you', 'No longer assigned to you', 'Has calls, notes or changes in its history']]);
    expect((await leads(mine.id)).map((l) => l.id)).toEqual(m.slice(0, 3).map((l) => l.id));
    expect(await prisma.auditLog.findFirstOrThrow({ where: { action: 'lead.import_delete' } })).toMatchObject({ actorId: importerId, entityId: mine.id, details: { deleted: 1, kept: 3 } });
    // Admin manages every import, and still cannot delete what was worked on.
    expect((await del(mine.id, admin)).body).toMatchObject({ deleted: 1, kept: [{ reason: 'Changed since the import' }, { reason: 'Has calls, notes or changes in its history' }] });
    expect((await del(hers.id, admin)).body.deleted).toBe(2);
    expect((await importer.get(`/leads/imports/${mine.id}`)).body.deletions.map((d: { actorName: string }) => d.actorName)).toEqual(['Ada Admin', 'Ira Importer']);
  });

  it('someone who cannot own leads is told so, instead of adding leads nobody owns', async () => {
    const role = await prisma.role.create({ data: { name: 'Registers only', type: 'SALES', permissions: { create: ['leads.view', 'leads.create', 'leads.import'].map((permission) => ({ permission })) } } }), u = await makeUser('Rae Registers', role.id);
    const r = await confirm(people(1), one(u.id), await signIn(u));
    expect([r.status, r.body.error.message]).toEqual([403, expect.stringContaining('Work on leads')]);
    expect(await prisma.lead.count()).toBe(0);
  });

  it('no other role can hold the Admin permission', async () => {
    expect(await prisma.rolePermission.count({ where: { permission: 'leads.import_history' } })).toBe(0);
    expect((await admin.post('/roles', { name: 'Try', description: '', type: 'SALES', permissions: [...SALES, 'leads.import_history'] })).status).toBe(400);
    // Nor does it work when it was stored some other way.
    await prisma.rolePermission.create({ data: { roleId: importers, permission: 'leads.import_history' } });
    try { const a = (await confirm(people(1), one(samId))).body; expect((await importer.get(`/leads/imports/${a.id}`)).status).toBe(404); expect((await confirm(people(1, 5), one(samId), importer)).status).toBe(403); }
    finally { await prisma.rolePermission.delete({ where: { roleId_permission: { roleId: importers, permission: 'leads.import_history' } } }); }
  });

  it('the update gives "Import leads" to the Sales roles that work on leads, and to no other role', async () => {
    const sql = readFileSync(new URL('../prisma/migrations/20270107090000_sales_lead_imports/migration.sql', import.meta.url), 'utf8');
    const role = (name: string, type: 'SALES' | 'GENERAL' | 'DEVELOPER', permissions: string[]) => prisma.role.create({ data: { name, type, permissions: { create: permissions.map((permission) => ({ permission })) } } });
    const L = ['leads.view', 'leads.create', 'leads.edit'], team = await role('Sale Executive', 'SALES', [...L, 'leads.assign']), others = [await role('Reads leads', 'SALES', ['leads.view']), await role('Office', 'GENERAL', L), await role('Builders', 'DEVELOPER', ['tickets.view'])];
    const all = async () => (await prisma.rolePermission.findMany({ orderBy: [{ roleId: 'asc' }, { permission: 'asc' }] })).map((x) => `${x.roleId} ${x.permission}`), before = await all();
    await prisma.$executeRawUnsafe(sql); await prisma.$executeRawUnsafe(sql); // twice changes nothing more
    const added = (await all()).filter((x) => !before.includes(x));
    expect(before.every((x) => !added.includes(x))).toBe(true);
    expect(added).toContain(`${team.id} leads.import`);
    expect(added.every((x) => x.endsWith(' leads.import'))).toBe(true);
    for (const o of others) expect(added.some((x) => x.startsWith(o.id))).toBe(false);
    expect(await prisma.auditLog.findMany({ where: { entityId: team.id } })).toMatchObject([{ actorType: 'SYSTEM', action: 'role.update', entityName: 'Sale Executive', details: { added: ['leads.import'] } }]);
    await prisma.rolePermission.deleteMany({ where: { permission: 'leads.import', roleId: { not: importers } } });
  });
});
