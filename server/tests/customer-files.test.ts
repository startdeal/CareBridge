// Files a customer attaches in SocialSell, sent to CareBridge with the installation's key and signature
// (POST /api/webhooks/socialsell/attachments) and shown on the ticket for the team to preview and download.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { config } from '../src/config.ts';
import { sign } from '../src/lib/crypto.ts';
import { processDue } from '../src/webhooks/queue.ts';
import { app, Client, makeRole, makeUser, prisma, reset, signIn } from './helpers.ts';

interface Creds { id: string; keyId: string; key: string; signingSecret: string }
let admin: Client, developer: Client, outsider: Client;
let developerId = '';
let acme: Creds, globex: Creds;
let n = 0;

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('a real screenshot body')]);
const JPEG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(64, 1)]);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function signed(c: Creds, p: string, body: string, ts = String(Math.floor(Date.now() / 1000))) {
  return request(app).post(`/api/webhooks${p}`).set({ 'content-type': 'application/json', authorization: `Bearer ${c.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign(c.signingSecret, ts, body) }).send(body);
}
const send = (c: Creds, type: string, data: object) => signed(c, '/socialsell', JSON.stringify({ id: `evt-file-${++n}`, type, data }));
/** SocialSell's ID of the file last sent with this content on this ticket, as its removal names it. */
const sentAs = new Map<string, string>();
function fileBody(ticketId: string, requesterId: string, content: Buffer, fileName = 'checkout-error.png', contentType = 'image/png', extra: object = {}) {
  sentAs.set(`${ticketId} ${sha(content)}`, `att-${++n}`);
  return { ticketId, requesterId, attachment: { id: `att-${n}`, fileName, contentType, size: content.length, sha256: sha(content), content: content.toString('base64'), ...extra } };
}
const sendFile = (c: Creds, body: object) => signed(c, '/socialsell/attachments', JSON.stringify(body));
async function drain() { for (let i = 0; i < 50; i++) if (!(await processDue(10)).length) return; }
async function ticketFrom(c: Creds, ticketId: string, requester: string) {
  expect((await send(c, 'ticket.created', { ticketId, requester: { id: requester, name: `Shopper ${requester}`, email: `${requester}@shop.test` }, subject: `Help with ${ticketId}`, description: 'Please help' })).status).toBe(202);
  await drain();
  return prisma.ticket.findUniqueOrThrow({ where: { installationId_sourceTicketId: { installationId: c.id, sourceTicketId: ticketId } } });
}
async function connect(company: string) {
  const id = (await admin.post('/companies', { name: company })).body.id;
  const r = await admin.post(`/companies/${id}/installations`, { name: 'Main', ratePerMinute: 6000 });
  expect(r.status, r.text).toBe(201);
  return r.body as Creds;
}

beforeAll(async () => {
  const R = await reset();
  admin = await signIn(await makeUser('Ada Admin', R.admin.id));
  const dev = await makeRole('Developer', ['tickets.view', 'tickets.reply', 'customers.view']);
  const d = await makeUser('Dev Dana', dev.id);
  developerId = d.id;
  developer = await signIn(d);
  outsider = await signIn(await makeUser('Ola Outsider', dev.id));
  [acme, globex] = [await connect('Acme'), await connect('Globex')];
});

describe('files a customer attaches in SocialSell', () => {
  it('arrive on the right ticket, unchanged, and the team can preview and download them', async () => {
    const t = await ticketFrom(acme, 'T-1', 'u-1');
    const r = await sendFile(acme, fileBody('T-1', 'u-1', PNG, 'Screenshot 2026-12-18 114246.png'));
    expect(r.status, r.text).toBe(201);
    expect(r.body).toMatchObject({ status: 'stored', ticketId: t.id, ticketNumber: t.number, fileName: 'Screenshot 2026-12-18 114246.png' });
    const a = await prisma.attachment.findUniqueOrThrow({ where: { id: r.body.attachmentId } });
    expect(a).toMatchObject({ ticketId: t.id, replyId: null, noteId: null, uploadedById: null, mimeType: 'image/png', size: PNG.length, sha256: sha(PNG) });
    expect(existsSync(path.join(config.uploadDir, a.storageKey))).toBe(true);

    // Shown on the ticket's request as the customer's, with its type; the admin downloads the exact bytes.
    const d = (await admin.get(`/tickets/${t.id}`)).body;
    expect(d.attachments).toEqual([expect.objectContaining({ id: a.id, fileName: 'Screenshot 2026-12-18 114246.png', mimeType: 'image/png', size: PNG.length, uploadedBy: null })]);
    const dl = await admin.get(`/tickets/${t.id}/attachments/${a.id}`);
    expect([dl.status, dl.headers['content-type'], Buffer.compare(dl.body, PNG)]).toEqual([200, 'image/png', 0]);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect((await prisma.activity.findFirstOrThrow({ where: { ticketId: t.id, type: 'ATTACHMENT_ADDED' } })).summary).toBe(`Shopper u-1 attached Screenshot 2026-12-18 114246.png to ${t.number} in SocialSell`);

    // A developer assigned to the ticket can download it too; one who is not cannot even see it.
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: developerId } });
    const mine = await developer.get(`/tickets/${t.id}/attachments/${a.id}`);
    expect([mine.status, Buffer.compare(mine.body, PNG)]).toEqual([200, 0]);
    expect((await outsider.get(`/tickets/${t.id}/attachments/${a.id}`)).status).toBe(404);
  });

  it('is stored once however often it is sent, and a second file is added beside it', async () => {
    const t = await ticketFrom(acme, 'T-2', 'u-2');
    const body = fileBody('T-2', 'u-2', PNG);
    const first = await sendFile(acme, body);
    const again = await sendFile(acme, { ...body, attachment: { ...body.attachment, fileName: 'renamed.png' } });
    expect([first.status, again.status, again.body.status, again.body.attachmentId]).toEqual([201, 200, 'duplicate', first.body.attachmentId]);
    expect((await sendFile(acme, fileBody('T-2', 'u-2', JPEG, 'photo.jpg', 'image/jpeg'))).status).toBe(201);
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(2);
  });

  it('all arrive when several are sent for one ticket at the same time, and Admin and Developer see every one', async () => {
    const t = await ticketFrom(acme, 'T-2b', 'u-2b');
    await prisma.ticket.update({ where: { id: t.id }, data: { assigneeId: developerId } });
    const names = ['1.txt', '2.txt', '3.txt', '4.txt', '5.txt'];
    const rs = await Promise.all(names.map((x) => sendFile(acme, fileBody('T-2b', 'u-2b', Buffer.from(`content of ${x}`), x, 'text/plain'))));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    for (const who of [admin, developer]) expect((await who.get(`/tickets/${t.id}`)).body.attachments.map((x: { fileName: string }) => x.fileName).sort()).toEqual(names);
  });

  it('waits for the ticket to arrive: 404 until ticket.created has been processed', async () => {
    const early = await sendFile(acme, fileBody('T-3', 'u-3', PNG));
    expect([early.status, early.body.error.code]).toEqual([404, 'TICKET_NOT_FOUND']);
    await ticketFrom(acme, 'T-3', 'u-3');
    expect((await sendFile(acme, fileBody('T-3', 'u-3', PNG))).status).toBe(201);
  });

  it("never reaches another company's ticket or another person's", async () => {
    const t = await ticketFrom(acme, 'T-4', 'u-4');
    expect((await sendFile(globex, fileBody('T-4', 'u-4', PNG))).status).toBe(404);
    expect((await sendFile(acme, fileBody('T-4', 'someone-else', PNG))).body.error.code).toBe('NOT_OWNER');
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(0);
  });

  it('refuses a file that is cut short, disguised, of another type, unsigned or on a deleted ticket, and keeps nothing', async () => {
    const t = await ticketFrom(acme, 'T-5', 'u-5');
    const refused = async (body: object, status = 422) => {
      const r = await sendFile(acme, body);
      expect(r.status, r.text).toBe(status);
      return r.body.error.code as string;
    };
    expect(await refused(fileBody('T-5', 'u-5', PNG, 'a.png', 'image/png', { sha256: sha(JPEG) }))).toBe('UPLOAD');
    expect(await refused(fileBody('T-5', 'u-5', PNG, 'a.png', 'image/png', { size: PNG.length + 1 }))).toBe('UPLOAD');
    expect(await refused(fileBody('T-5', 'u-5', Buffer.from('<html><script>x</script>'), 'page.html', 'text/html'))).toBe('UPLOAD');
    expect(await refused(fileBody('T-5', 'u-5', Buffer.from('MZ not an image at all'), 'photo.png', 'image/png'))).toBe('UPLOAD');
    expect(await refused(fileBody('T-5', 'u-5', PNG, 'a.png', 'image/png', { content: '%%%not-base64' }))).toBe('UPLOAD');
    const body = JSON.stringify(fileBody('T-5', 'u-5', PNG));
    const ts = String(Math.floor(Date.now() / 1000));
    const forged = await request(app).post('/api/webhooks/socialsell/attachments').set({ 'content-type': 'application/json', authorization: `Bearer ${acme.key}`, 'x-carebridge-timestamp': ts, 'x-carebridge-signature': sign('wrong-secret', ts, body) }).send(body);
    expect(forged.status).toBe(401);
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(0);

    await prisma.ticket.update({ where: { id: t.id }, data: { deletedAt: new Date() } });
    expect(await refused(fileBody('T-5', 'u-5', PNG), 409)).toBe('TICKET_DELETED');
  });

  it('names a file by what it really is when the name says otherwise', async () => {
    const t = await ticketFrom(acme, 'T-6', 'u-6');
    const r = await sendFile(acme, fileBody('T-6', 'u-6', JPEG, 'photo.png', 'image/jpeg'));
    expect([r.status, r.body.fileName]).toEqual([201, 'photo.png.jpg']);
    expect((await prisma.attachment.findFirstOrThrow({ where: { ticketId: t.id } })).mimeType).toBe('image/jpeg');
    // Older Office files and AVIF, which SocialSell also accepts.
    const doc = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(32, 2)]);
    const avif = Buffer.concat([Buffer.from('000000206674797061766966', 'hex'), Buffer.alloc(32, 3)]);
    expect((await sendFile(acme, fileBody('T-6', 'u-6', doc, 'quote.doc', 'application/msword'))).status).toBe(201);
    expect((await sendFile(acme, fileBody('T-6', 'u-6', avif, 'shot.avif', 'image/avif'))).status).toBe(201);
  });
});

// POST /api/webhooks/socialsell/attachments/remove: a file the customer removed in SocialSell.
describe('files a customer removes in SocialSell', () => {
  const removeFile = (c: Creds, body: object) => signed(c, '/socialsell/attachments/remove', JSON.stringify(body));
  const removal = (ticketId: string, requesterId: string, content: Buffer, careBridgeId?: string) =>
    ({ ticketId, requesterId, attachment: { id: sentAs.get(`${ticketId} ${sha(content)}`) ?? `att-${++n}`, ...(careBridgeId ? { careBridgeId } : {}), sha256: sha(content) } });
  const NOTES = Buffer.from('steps to reproduce: open checkout, pay, see error\n');

  it('removes only that file: gone from the ticket, its download and the disk, the others kept', async () => {
    const t = await ticketFrom(acme, 'R-1', 'r-1');
    const kept = (await sendFile(acme, fileBody('R-1', 'r-1', PNG, 'keep.png'))).body;
    const gone = (await sendFile(acme, fileBody('R-1', 'r-1', NOTES, 'notes.txt', 'text/plain'))).body;
    const alsoKept = (await sendFile(acme, fileBody('R-1', 'r-1', JPEG, 'also-keep.jpg', 'image/jpeg'))).body;
    const storageKey = (await prisma.attachment.findUniqueOrThrow({ where: { id: gone.attachmentId } })).storageKey;
    // Another ticket with the same content is not touched.
    await ticketFrom(acme, 'R-1b', 'r-1');
    const elsewhere = (await sendFile(acme, fileBody('R-1b', 'r-1', NOTES, 'notes.txt', 'text/plain'))).body;

    const r = await removeFile(acme, removal('R-1', 'r-1', NOTES, gone.attachmentId));
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ status: 'removed', attachmentId: gone.attachmentId, fileName: 'notes.txt', ticketId: t.id, ticketNumber: t.number });
    expect(await prisma.attachment.findUnique({ where: { id: gone.attachmentId } })).toBeNull();
    expect(existsSync(path.join(config.uploadDir, storageKey))).toBe(false);
    expect((await admin.get(`/tickets/${t.id}/attachments/${gone.attachmentId}`)).status).toBe(404);
    const listed = (await admin.get(`/tickets/${t.id}`)).body.attachments.map((a: { id: string }) => a.id).sort();
    expect(listed).toEqual([kept.attachmentId, alsoKept.attachmentId].sort());
    expect(await prisma.attachment.findUnique({ where: { id: elsewhere.attachmentId } })).not.toBeNull();
    expect((await prisma.activity.findFirstOrThrow({ where: { ticketId: t.id, type: 'ATTACHMENT_REMOVED' } })).summary).toBe(`Shopper r-1 removed notes.txt from ${t.number} in SocialSell`);

    // A repeat (a retried delivery) changes nothing and is not an error.
    const again = await removeFile(acme, removal('R-1', 'r-1', NOTES, gone.attachmentId));
    expect([again.status, again.body.status]).toEqual([200, 'already_removed']);
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(2);
  });

  it('finds a file by its content when SocialSell removed it before learning its CareBridge ID', async () => {
    const t = await ticketFrom(acme, 'R-2', 'r-2');
    await sendFile(acme, fileBody('R-2', 'r-2', PNG, 'in-flight.png'));
    const r = await removeFile(acme, removal('R-2', 'r-2', PNG));
    expect([r.status, r.body.status]).toEqual([200, 'removed']);
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(0);
    // The SHA-256 may be written in capitals.
    await sendFile(acme, fileBody('R-2', 'r-2', NOTES, 'capitals.txt', 'text/plain'));
    const capitals = removal('R-2', 'r-2', NOTES);
    capitals.attachment.sha256 = capitals.attachment.sha256.toUpperCase();
    expect((await removeFile(acme, capitals)).body.status).toBe('removed');
    // Never sent at all: nothing to remove, and nothing else is touched.
    expect((await removeFile(acme, removal('R-2', 'r-2', JPEG))).body.status).toBe('already_removed');
    // Sending the same content again afterwards stores it again.
    expect((await sendFile(acme, fileBody('R-2', 'r-2', PNG, 'in-flight.png'))).status).toBe(201);
  });

  it("never removes a staff file, another ticket's file, or a file whose content does not match", async () => {
    const t = await ticketFrom(acme, 'R-3', 'r-3');
    const customer = (await sendFile(acme, fileBody('R-3', 'r-3', PNG, 'mine.png'))).body;
    const staff = await prisma.attachment.create({ data: { ticketId: t.id, fileName: 'staff.png', storageKey: `staff-${n}.png`, mimeType: 'image/png', size: JPEG.length, sha256: sha(JPEG), uploadedById: developerId } });
    const other = await ticketFrom(acme, 'R-3b', 'r-3');
    const otherFile = (await sendFile(acme, fileBody('R-3b', 'r-3', NOTES, 'other.txt', 'text/plain'))).body;

    const staffTry = await removeFile(acme, removal('R-3', 'r-3', JPEG, staff.id));
    expect([staffTry.status, staffTry.body.error.code]).toEqual([409, 'ATTACHMENT_MISMATCH']);
    expect((await removeFile(acme, removal('R-3', 'r-3', JPEG))).body.status).toBe('already_removed'); // by content: staff files are not looked at
    const wrongContent = await removeFile(acme, removal('R-3', 'r-3', JPEG, customer.attachmentId));
    expect(wrongContent.body.error.code).toBe('ATTACHMENT_MISMATCH');
    const otherTicket = await removeFile(acme, removal('R-3', 'r-3', NOTES, otherFile.attachmentId));
    expect(otherTicket.body.status).toBe('already_removed');
    expect(await prisma.attachment.count({ where: { id: { in: [customer.attachmentId, staff.id, otherFile.attachmentId] } } })).toBe(3);
    expect(other.id).not.toBe(t.id);
  });

  it("never reaches another company's or another person's ticket, refuses unsigned or deleted tickets, and waits for a new ticket", async () => {
    await ticketFrom(acme, 'R-4', 'r-4');
    const file = (await sendFile(acme, fileBody('R-4', 'r-4', PNG, 'x.png'))).body;
    expect((await removeFile(globex, removal('R-4', 'r-4', PNG, file.attachmentId))).status).toBe(404);
    expect((await removeFile(acme, removal('R-4', 'someone-else', PNG, file.attachmentId))).body.error.code).toBe('NOT_OWNER');
    const unsigned = await request(app).post('/api/webhooks/socialsell/attachments/remove').set('content-type', 'application/json').send(JSON.stringify(removal('R-4', 'r-4', PNG, file.attachmentId)));
    expect(unsigned.status).toBe(401);
    const extra = await removeFile(acme, { ...removal('R-4', 'r-4', PNG, file.attachmentId), fileName: 'x.png' });
    expect(extra.status).toBe(400);
    expect(await prisma.attachment.findUnique({ where: { id: file.attachmentId } })).not.toBeNull();
    const missing = await removeFile(acme, removal('R-404', 'r-4', PNG));
    expect([missing.status, missing.body.error.code]).toEqual([404, 'TICKET_NOT_FOUND']);
    expect((await send(acme, 'ticket.deleted', { ticketId: 'R-4', deletedAt: new Date().toISOString() })).status).toBe(202);
    await drain();
    expect((await removeFile(acme, removal('R-4', 'r-4', PNG, file.attachmentId))).body.error.code).toBe('TICKET_DELETED');
  });

  it('keeps a file attached again in SocialSell when an old removal of the earlier one arrives late', async () => {
    const t = await ticketFrom(acme, 'R-5', 'r-5');
    const first = (await sendFile(acme, fileBody('R-5', 'r-5', PNG, 'shot.png'))).body;
    const old = removal('R-5', 'r-5', PNG, first.attachmentId), oldByContent = removal('R-5', 'r-5', PNG);
    // Its removal never got through, and the customer attached the same picture again: SocialSell's new file, the same copy here.
    const again = await sendFile(acme, fileBody('R-5', 'r-5', PNG, 'shot.png'));
    expect(again.body).toMatchObject({ status: 'duplicate', attachmentId: first.attachmentId });
    for (const late of [old, oldByContent, old]) expect((await removeFile(acme, late)).body.status).toBe('already_removed');
    expect((await admin.get(`/tickets/${t.id}`)).body.attachments).toHaveLength(1);
    expect(await prisma.activity.count({ where: { ticketId: t.id, type: 'ATTACHMENT_REMOVED' } })).toBe(0);
    // Removing the file that is there now does remove it.
    expect((await removeFile(acme, removal('R-5', 'r-5', PNG, first.attachmentId))).body.status).toBe('removed');
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(0);
  });

  it('removes a file received before SocialSell IDs were kept, from an old removal or by attaching and removing it again', async () => {
    const t = await ticketFrom(acme, 'R-6', 'r-6');
    const before = async (content: Buffer, name: string, type: string) => {
      const id = (await sendFile(acme, fileBody('R-6', 'r-6', content, name, type))).body.attachmentId as string;
      const a = await prisma.auditLog.findFirstOrThrow({ where: { entityId: t.id, action: 'ticket.attach', details: { path: ['attachmentId'], equals: id } } });
      await prisma.auditLog.update({ where: { id: a.id }, data: { details: { files: [name], from: 'socialsell' } } }); // as it was recorded then
      return id;
    };
    const one = await before(PNG, 'old.png', 'image/png');
    expect((await removeFile(acme, removal('R-6', 'r-6', PNG, one))).body.status).toBe('removed');
    // Removed in SocialSell when it did not tell CareBridge yet: no removal exists, so it stays until one is sent.
    const two = await before(NOTES, 'old.txt', 'text/plain');
    const again = await sendFile(acme, fileBody('R-6', 'r-6', NOTES, 'old.txt', 'text/plain'));
    expect(again.body).toMatchObject({ status: 'duplicate', attachmentId: two });
    expect((await removeFile(acme, removal('R-6', 'r-6', NOTES, two))).body.status).toBe('removed');
    expect((await admin.get(`/tickets/${t.id}`)).body.attachments).toEqual([]);
    expect(await prisma.activity.count({ where: { ticketId: t.id, type: 'ATTACHMENT_REMOVED' } })).toBe(2);
  });

  it('answers 5xx and keeps everything when it cannot save, so the retry removes the file once', async () => {
    const t = await ticketFrom(acme, 'R-7', 'r-7');
    const file = (await sendFile(acme, fileBody('R-7', 'r-7', PNG, 'x.png'))).body;
    const { storageKey } = await prisma.attachment.findUniqueOrThrow({ where: { id: file.attachmentId } });
    const body = removal('R-7', 'r-7', PNG, file.attachmentId);
    await prisma.$executeRawUnsafe(`ALTER TABLE "Activity" ADD CONSTRAINT "test_no_removal" CHECK ("type" <> 'ATTACHMENT_REMOVED') NOT VALID`);
    try { expect((await removeFile(acme, body)).status).toBe(500); } finally { await prisma.$executeRawUnsafe('ALTER TABLE "Activity" DROP CONSTRAINT "test_no_removal"'); }
    expect(await prisma.attachment.count({ where: { ticketId: t.id } })).toBe(1);
    expect(existsSync(path.join(config.uploadDir, storageKey))).toBe(true);
    // Two retries at once: one removes it, the other finds it gone. One line in the history.
    const both = await Promise.all([removeFile(acme, body), removeFile(acme, body)]);
    expect(both.map((r) => r.body.status).sort()).toEqual(['already_removed', 'removed']);
    expect(existsSync(path.join(config.uploadDir, storageKey))).toBe(false);
    expect(await prisma.activity.count({ where: { ticketId: t.id, type: 'ATTACHMENT_REMOVED' } })).toBe(1);
  });
});
