// Internal messages. Everyone signed in may read and write in their own conversations; groups and bulk messages need
// messages.bulk. services/messages.ts limits every query to the conversations the person is in.
import { Router } from 'express';
import { z } from 'zod';
import { MESSAGE_AUDIENCES, MESSAGE_MAX } from '@sscc/shared';
import { idField, pageFields, paged, paging, param, parse, required, text } from '../lib/http.ts';
import { discardFiles, receiveFiles, sendFile, withFiles } from '../lib/uploads.ts';
import { requirePermission } from '../middleware/auth.ts';
import * as messages from '../services/messages.ts';

export const messagesRouter = Router();

const seq = z.coerce.number().int().min(1).max(2_000_000_000);
const clientId = z.string().regex(/^[\w-]{16,64}$/, 'Send a new random ID with each message');
const people = z.array(idField).max(1000);
const bulk = requirePermission('messages.bulk');

messagesRouter.get('/unread-count', async (req, res) => { res.json({ count: await messages.unreadMessages(req.auth.userId) }); });
messagesRouter.get('/people', async (req, res) => { res.json(await messages.messagePeople(req.auth)); });
messagesRouter.get('/search', async (req, res) => {
  const { q } = parse(z.object({ q: z.string().trim().min(2, 'Type at least two characters').max(200) }), req.query);
  res.json(await messages.searchMessages(req.auth, q));
});
messagesRouter.get('/files/:id', async (req, res) => { await sendFile(res, await messages.findMessageFile(req.auth, param(req, 'id'))); });

messagesRouter.get('/conversations', async (req, res) => {
  const q = parse(z.object({ ...pageFields, q: text(200).optional() }), req.query);
  const { items, total } = await messages.listConversations(req.auth, { q: q.q, ...paging(q) });
  res.json(paged(items, total, q));
});
messagesRouter.get('/conversations/:id', async (req, res) => { res.json(await messages.describeConversation(req.auth, param(req, 'id'))); });
messagesRouter.get('/conversations/:id/messages', async (req, res) => {
  res.json(await messages.listMessages(req.auth, param(req, 'id'), parse(z.object({ before: seq.optional(), around: seq.optional() }), req.query)));
});
messagesRouter.get('/conversations/:id/messages/:messageId/readers', async (req, res) => { res.json(await messages.messageReaders(req.auth, param(req, 'id'), param(req, 'messageId'))); });
messagesRouter.post('/conversations/:id/read', async (req, res) => {
  await messages.markRead(req.auth, param(req, 'id'), parse(z.object({ seq: z.number().int().min(0).max(2_000_000_000) }), req.body).seq);
  res.json({ ok: true });
});

/** Opens the conversation with one person, or the one there already is. */
messagesRouter.post('/direct', async (req, res) => {
  const r = await messages.openDirect(req.auth, parse(z.object({ userId: idField }), req.body).userId);
  res.status(r.created ? 201 : 200).json({ id: r.id });
});

messagesRouter.post('/conversations/:id/messages', async (req, _res, next) => {
  await messages.findConversation(req.auth, param(req, 'id')); // before any file is stored
  next();
}, receiveFiles, (req, res) => withFiles(req, async (files) => {
  const body = parse(z.object({ body: text(MESSAGE_MAX).default(''), clientId, replyToId: idField.optional() }), req.body);
  const { added, ...m } = await messages.postMessage(req.auth, param(req, 'id'), { ...body, files });
  if (!added) await discardFiles(req); // this message is there already, with its files
  res.status(added ? 201 : 200).json(m);
}));

/** One's own messages only (services/messages.ts). A deleted message stays stored and shows as deleted. */
messagesRouter.patch('/conversations/:id/messages/:messageId', async (req, res) => {
  await messages.editMessage(req.auth, param(req, 'id'), param(req, 'messageId'), parse(z.object({ body: text(MESSAGE_MAX) }).strict(), req.body).body);
  res.json({ ok: true });
});
messagesRouter.delete('/conversations/:id/messages/:messageId', async (req, res) => {
  await messages.deleteMessage(req.auth, param(req, 'id'), param(req, 'messageId'));
  res.json({ ok: true });
});

messagesRouter.post('/groups', bulk, async (req, res) => {
  const r = await messages.createGroup(req.auth, parse(z.object({ name: required(80, 'Group name'), userIds: people, clientId }), req.body));
  res.status(r.created ? 201 : 200).json({ id: r.id });
});
messagesRouter.patch('/groups/:id', bulk, async (req, res) => {
  await messages.changeGroup(req.auth, param(req, 'id'), parse(z.object({ name: required(80, 'Group name') }), req.body));
  res.json({ ok: true });
});
messagesRouter.post('/groups/:id/members', bulk, async (req, res) => {
  await messages.changeGroup(req.auth, param(req, 'id'), { add: parse(z.object({ userIds: people }), req.body).userIds });
  res.json({ ok: true });
});
messagesRouter.delete('/groups/:id/members/:userId', bulk, async (req, res) => {
  await messages.changeGroup(req.auth, param(req, 'id'), { remove: param(req, 'userId') });
  res.json({ ok: true });
});

messagesRouter.post('/announcements', bulk, receiveFiles, (req, res) => withFiles(req, async (files) => {
  const body = parse(z.object({
    title: required(120, 'Title'), body: text(MESSAGE_MAX).default(''), audience: z.enum(MESSAGE_AUDIENCES), clientId,
    /** Selected people, as "id,id". */
    userIds: z.string().optional().transform((v) => (v ? v.split(',').filter(Boolean) : [])).pipe(people),
  }), req.body);
  const r = await messages.announce(req.auth, { ...body, files });
  if (!r.created) await discardFiles(req);
  res.status(r.created ? 201 : 200).json({ id: r.id });
}));
