import { Router } from 'express';
import { z } from 'zod';
import { pageFields, paged, paging, param, parse } from '../lib/http.ts';
import { prisma } from '../lib/prisma.ts';
import { openableCustomers, proposalScope, ticketAccess } from '../services/access.ts';
import { can } from '../services/context.ts';
import { openStream, signalNotifications } from '../services/live.ts';

// Always limited to the signed-in person's own notifications.
export const notificationsRouter = Router();

notificationsRouter.get('/', async (req, res) => {
  const q = parse(z.object({ ...pageFields, unread: z.enum(['1']).optional() }), req.query);
  const where = { userId: req.auth.userId, ...(q.unread && { readAt: null }) };
  const [items, total] = await Promise.all([
    prisma.notification.findMany({ where, ...paging(q), orderBy: { createdAt: 'desc' }, select: { id: true, type: true, title: true, body: true, readAt: true, createdAt: true, ticket: { select: { id: true, number: true } }, proposal: { select: { id: true } }, lead: { select: { number: true } }, conversation: { select: { id: true, participants: { where: { userId: req.auth.userId, leftAt: null }, select: { userId: true } } } }, customer: { select: { id: true, name: true } } } }),
    prisma.notification.count({ where }),
  ]);
  // A notice is kept when the person can no longer open its record (a ticket given to someone else), but links nowhere.
  const a = req.auth, tickets = items.flatMap((n) => n.ticket?.id ?? []), proposals = items.flatMap((n) => n.proposal?.id ?? []);
  const [t, p, customers] = await Promise.all([
    tickets.length && can(a, 'tickets.view') ? prisma.ticket.findMany({ where: { AND: [{ id: { in: tickets } }, ticketAccess(a)] }, select: { id: true } }) : [],
    proposals.length ? prisma.proposal.findMany({ where: { AND: [{ id: { in: proposals } }, proposalScope(a)] }, select: { id: true } }) : [],
    openableCustomers(a, items.map((n) => n.customer?.id)),
  ]);
  const open = new Set([...t, ...p].map((x) => x.id));
  res.json(paged(items.map((n) => ({
    ...n,
    ticket: n.ticket && open.has(n.ticket.id) ? { number: n.ticket.number } : null,
    proposal: n.proposal && open.has(n.proposal.id) ? n.proposal : null,
    conversation: n.conversation?.participants.length ? { id: n.conversation.id } : null,
    customer: n.customer && customers.has(n.customer.id) ? n.customer : null,
  })), total, q));
});
notificationsRouter.get('/unread-count', async (req, res) => { res.json({ count: await prisma.notification.count({ where: { userId: req.auth.userId, readAt: null } }) }); });
/** Server-Sent Events: the unread count now and whenever it changes. The other endpoints remain the fallback. */
notificationsRouter.get('/stream', openStream);
notificationsRouter.post('/read-all', async (req, res) => {
  const r = await prisma.notification.updateMany({ where: { userId: req.auth.userId, readAt: null }, data: { readAt: new Date() } });
  if (r.count) await signalNotifications(prisma, [req.auth.userId]);
  res.json({ ok: true });
});
notificationsRouter.patch('/:id', async (req, res) => {
  const { read } = parse(z.object({ read: z.boolean() }), req.body);
  const r = await prisma.notification.updateMany({ where: { id: param(req, 'id'), userId: req.auth.userId }, data: { readAt: read ? new Date() : null } });
  if (r.count) await signalNotifications(prisma, [req.auth.userId]);
  res.json({ ok: true });
});
