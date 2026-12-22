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
function fileBody(ticketId: string, requesterId: string, content: Buffer, fileName = 'checkout-error.png', contentType = 'image/png', extra: object = {}) {
  return { ticketId, requesterId, attachment: { id: `att-${++n}`, fileName, contentType, size: content.length, sha256: sha(content), content: content.toString('base64'), ...extra } };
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
