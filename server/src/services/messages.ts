// Internal messages between members of the team: direct conversations, groups, and announcements (bulk messages).
//
// Kept apart from everything customers can reach: no customer, ticket or outbound event is involved, and neither the
// integration API nor the SocialSell webhooks read these tables. A conversation, its messages and its files are open
// only to its current participants. Nobody else has access, Admin included.
import { ADMIN_ROLE_KEY, MESSAGE_AUDIENCE_LABEL, type MessageAudience } from '@sscc/shared';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { isUniqueViolation, Prisma, prisma, transaction, type Tx } from '../lib/prisma.ts';
import type { StoredFile } from '../lib/uploads.ts';
import { actorOf, can, need, type Auth } from './context.ts';
import { signalConversation, signalNotifications } from './live.ts';
import { audit, notify } from './records.ts';

/** Conversations the person is in now. Every query goes through this. */
export const conversationScope = (a: Auth): Prisma.ConversationWhereInput => ({ participants: { some: { userId: a.userId, leftAt: null } } });

const head = { id: true, kind: true, title: true, audience: true, lastSeq: true, createdById: true } as const;
type Head = Prisma.ConversationGetPayload<{ select: typeof head }>;

/** Someone else's conversation answers "not found", so its existence is not revealed. */
export async function findConversation(a: Auth, id: string, db: Tx = prisma): Promise<Head> {
  const c = await db.conversation.findFirst({ where: { AND: [{ id }, conversationScope(a)] }, select: head });
  if (!c) throw notFound('Conversation');
  return c;
}

/** Locks the conversation, so messages, reads and membership changes happen one at a time, then checks access again. */
async function lockConversation(tx: Tx, a: Auth, id: string) {
  await tx.$queryRaw`SELECT "id" FROM "Conversation" WHERE "id" = ${id} FOR UPDATE`;
  return findConversation(a, id, tx);
}

// ---------- Reading ----------

const EXCERPT = 160;
const excerpt = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT).trimEnd()}…` : s);

/** The start of a message, for a list or a reply. Of a deleted one, only that it was deleted. */
const quote = (m: { body: string; deletedAt: Date | null; _count: { files: number } }) => (m.deletedAt ? { body: '', files: 0, deleted: true } : { body: excerpt(m.body), files: m._count.files, deleted: false });

/** All unread messages, over every conversation the person is in. Their own never count: sending marks as read. */
export async function unreadMessages(userId: string): Promise<number> {
  const [r] = await prisma.$queryRaw<{ n: number }[]>`
    SELECT COALESCE(SUM(c."lastSeq" - p."lastReadSeq"), 0)::int AS n
    FROM "ConversationParticipant" p JOIN "Conversation" c ON c."id" = p."conversationId"
    WHERE p."userId" = ${userId} AND p."leftAt" IS NULL`;
  return r!.n;
}

export async function listConversations(a: Auth, o: { q?: string; skip: number; take: number }) {
  const contains = o.q ? { contains: o.q, mode: 'insensitive' as const } : undefined;
  const where: Prisma.ConversationWhereInput = { AND: [
    conversationScope(a),
    { NOT: { kind: 'DIRECT', lastSeq: 0 } }, // opened, but nothing written yet
    contains ? { OR: [{ title: contains }, { kind: { not: 'ANNOUNCEMENT' }, participants: { some: { userId: { not: a.userId }, leftAt: null, user: { name: contains } } } }] } : {},
  ] };
  const [rows, total] = await Promise.all([
    prisma.conversation.findMany({ where, orderBy: [{ lastMessageAt: 'desc' }, { id: 'asc' }], skip: o.skip, take: o.take, select: {
      ...head, lastMessageAt: true, participants: { where: { userId: a.userId }, select: { lastReadSeq: true } },
      messages: { orderBy: { seq: 'desc' }, take: 1, select: { body: true, deletedAt: true, sender: { select: { id: true, name: true } }, _count: { select: { files: true } } } },
    } }),
    prisma.conversation.count({ where }),
  ]);
  const direct = rows.filter((c) => c.kind === 'DIRECT').map((c) => c.id);
  const others = new Map((direct.length ? await prisma.conversationParticipant.findMany({ where: { conversationId: { in: direct }, userId: { not: a.userId } }, select: { conversationId: true, user: { select: { id: true, name: true, isActive: true } } } }) : []).map((p) => [p.conversationId, p.user]));
  return { total, items: rows.map((c) => {
    const last = c.messages[0], who = others.get(c.id);
    return {
      id: c.id, kind: c.kind, title: who?.name ?? c.title, person: who ?? null, unread: c.lastSeq - c.participants[0]!.lastReadSeq, lastMessageAt: c.lastMessageAt,
      last: last ? { sender: last.sender.name, mine: last.sender.id === a.userId, ...quote(last) } : null,
    };
  }) };
}

const person = { id: true, name: true, isActive: true, role: { select: { name: true } } } as const;
const asPerson = (u: Prisma.UserGetPayload<{ select: typeof person }>) => ({ id: u.id, name: u.name, isActive: u.isActive, role: u.role.name });

export async function describeConversation(a: Auth, id: string) {
  const c = await findConversation(a, id);
  const mine = await prisma.conversationParticipant.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: id, userId: a.userId } }, select: { lastReadSeq: true } });
  const creator = await prisma.user.findUniqueOrThrow({ where: { id: c.createdById }, select: { id: true, name: true } });
  // Who else received an announcement is its sender's to know. Members of a group, and of a direct conversation, see each other.
  const own = c.createdById === a.userId, open = c.kind !== 'ANNOUNCEMENT' || own;
  const members = open ? (await prisma.conversationParticipant.findMany({ where: { conversationId: id, leftAt: null }, orderBy: { user: { name: 'asc' } }, select: { user: { select: person } } })).map((p) => asPerson(p.user)) : null;
  const other = c.kind === 'DIRECT' ? members!.find((m) => m.id !== a.userId) ?? null : null;
  return {
    id: c.id, kind: c.kind, title: other?.name ?? c.title, audience: c.audience, createdBy: creator, person: other, members,
    lastSeq: c.lastSeq, readSeq: mine.lastReadSeq,
    canPost: c.kind === 'GROUP' || (c.kind === 'DIRECT' ? !!other?.isActive : own && can(a, 'messages.bulk')),
    canManage: c.kind === 'GROUP' && can(a, 'messages.bulk'),
  };
}

const PAGE = 40;
/** Newest first. `before`: older than that number. `around`: a found message with what was said before and after it. */
export async function listMessages(a: Auth, id: string, o: { before?: number; around?: number }) {
  await findConversation(a, id);
  const rows = await prisma.conversationMessage.findMany({
    where: { conversationId: id, ...(o.around ? { seq: { gte: o.around - PAGE / 2, lte: o.around + PAGE / 2 } } : o.before ? { seq: { lt: o.before } } : {}) },
    orderBy: { seq: 'desc' }, take: PAGE + 1,
    select: {
      id: true, seq: true, body: true, createdAt: true, editedAt: true, deletedAt: true, sender: { select: { id: true, name: true } },
      replyTo: { select: { id: true, seq: true, body: true, deletedAt: true, sender: { select: { name: true } }, _count: { select: { files: true } } } },
      files: { orderBy: { fileName: 'asc' }, select: { id: true, fileName: true, mimeType: true, size: true } },
    },
  });
  const items = o.around ? rows : rows.slice(0, PAGE);
  const readers = items.some((m) => m.sender.id === a.userId) ? await prisma.conversationParticipant.findMany({ where: { conversationId: id, leftAt: null, userId: { not: a.userId } }, select: { lastReadSeq: true, joinedSeq: true } }) : [];
  return {
    more: !o.around && rows.length > PAGE,
    items: items.map(({ deletedAt, ...m }) => {
      const to = readers.filter((p) => p.joinedSeq < m.seq); // someone added later was never sent it
      return {
        ...m, mine: m.sender.id === a.userId, deleted: !!deletedAt,
        // What a deleted message said, had attached or answered is not given to anyone, its sender included.
        ...(deletedAt && { body: '', files: [], editedAt: null }),
        replyTo: m.replyTo && !deletedAt ? { id: m.replyTo.id, seq: m.replyTo.seq, sender: m.replyTo.sender.name, ...quote(m.replyTo) } : null,
        /** Your own message: how many of the people it went to have read it. */
        read: m.sender.id === a.userId ? { by: to.filter((p) => p.lastReadSeq >= m.seq).length, of: to.length } : null,
      };
    }),
  };
}

/** Who has read a message, and who has not. For the person who sent it. */
export async function messageReaders(a: Auth, id: string, messageId: string) {
  await findConversation(a, id);
  const m = await prisma.conversationMessage.findFirst({ where: { id: messageId, conversationId: id, senderId: a.userId }, select: { seq: true } });
  if (!m) throw notFound('Message');
  const people = await prisma.conversationParticipant.findMany({ where: { conversationId: id, leftAt: null, userId: { not: a.userId }, joinedSeq: { lt: m.seq } }, orderBy: { user: { name: 'asc' } }, select: { lastReadSeq: true, user: { select: person } } });
  const list = (read: boolean) => people.filter((p) => p.lastReadSeq >= m.seq === read).map((p) => asPerson(p.user));
  return { read: list(true), unread: list(false) };
}

export async function searchMessages(a: Auth, q: string) {
  const rows = await prisma.conversationMessage.findMany({
    where: { conversation: conversationScope(a), deletedAt: null, OR: [{ body: { contains: q, mode: 'insensitive' } }, { files: { some: { fileName: { contains: q, mode: 'insensitive' } } } }] },
    orderBy: { createdAt: 'desc' }, take: 30,
    select: { id: true, seq: true, body: true, createdAt: true, sender: { select: { id: true, name: true } }, files: { select: { fileName: true } }, conversation: { select: { id: true, kind: true, title: true, participants: { where: { userId: { not: a.userId } }, take: 1, select: { user: { select: { name: true } } } } } } },
  });
  return rows.map(({ conversation: c, files, sender, ...m }) => {
    const at = m.body.toLowerCase().indexOf(q.toLowerCase()), from = Math.max(0, at - 40);
    return {
      id: m.id, seq: m.seq, createdAt: m.createdAt, sender: sender.name, mine: sender.id === a.userId,
      body: `${from ? '…' : ''}${excerpt(m.body.slice(from))}`, files: files.map((f) => f.fileName),
      conversation: { id: c.id, kind: c.kind, title: c.kind === 'DIRECT' ? c.participants[0]?.user.name ?? '' : c.title },
    };
  });
}

/** Everyone who can be written to, with what the choice of people needs. No email addresses. */
export async function messagePeople(a: Auth) {
  const users = await prisma.user.findMany({ where: { isActive: true, id: { not: a.userId } }, orderBy: { name: 'asc' }, select: { id: true, name: true, role: { select: { key: true, name: true, type: true } } } });
  return users.map((u) => ({ id: u.id, name: u.name, role: u.role.name, roleType: u.role.key === ADMIN_ROLE_KEY ? 'GENERAL' : u.role.type }));
}

/** A file of a conversation the person is in now. With its message deleted, it is kept but no longer given out. */
export async function findMessageFile(a: Auth, fileId: string) {
  const f = await prisma.conversationFile.findFirst({ where: { id: fileId, message: { deletedAt: null, conversation: conversationScope(a) } } });
  if (!f) throw notFound('File');
  return f;
}

async function clearNotice(tx: Tx, conversationId: string, userId: string) {
  const seen = await tx.notification.updateMany({ where: { userId, conversationId, readAt: null }, data: { readAt: new Date() } });
  if (seen.count) await signalNotifications(tx, [userId]);
}

/** Marks everything up to `seq` as read, for this person only, and the conversation's notice once nothing newer is left. */
export async function markRead(a: Auth, id: string, seq: number) {
  await transaction(async (tx) => {
    const c = await lockConversation(tx, a, id), key = { conversationId_userId: { conversationId: id, userId: a.userId } };
    const { lastReadSeq: was } = await tx.conversationParticipant.findUniqueOrThrow({ where: key, select: { lastReadSeq: true } });
    const now = Math.max(was, Math.min(seq, c.lastSeq));
    if (now > was) {
      await tx.conversationParticipant.update({ where: key, data: { lastReadSeq: now } });
      // The people whose messages were read see it, and so do this person's other open tabs.
      const senders = await tx.conversationMessage.findMany({ where: { conversationId: id, seq: { gt: was, lte: now } }, distinct: ['senderId'], select: { senderId: true } });
      await signalConversation(tx, id, [a.userId, ...senders.map((s) => s.senderId)]);
    }
    if (now === c.lastSeq) await clearNotice(tx, id, a.userId);
  });
}

// ---------- Writing ----------

export interface NewMessage { body: string; clientId: string; replyToId?: string; files: StoredFile[] }

const activeIds = async (tx: Tx, where: Prisma.UserWhereInput) => (await tx.user.findMany({ where: { AND: [{ isActive: true }, where] }, select: { id: true } })).map((u) => u.id);

/** One unread notice per person and conversation: further messages renew it instead of adding more. */
async function tell(tx: Tx, a: Auth, id: string, to: string[], n: { title: string; body: string }) {
  const waiting = (await tx.notification.findMany({ where: { conversationId: id, userId: { in: to }, readAt: null }, select: { id: true, userId: true } }));
  if (waiting.length) {
    await tx.notification.updateMany({ where: { id: { in: waiting.map((x) => x.id) } }, data: { ...n, createdAt: new Date() } });
    await signalNotifications(tx, waiting.map((x) => x.userId));
  }
  const has = new Set(waiting.map((x) => x.userId));
  await notify(tx, actorOf(a), to.filter((u) => !has.has(u)), { ...n, type: 'MESSAGE_RECEIVED', conversationId: id });
}

/** Adds a message to a locked conversation. `added` is false when this very message is there already (sent again after a lost answer). */
async function addMessage(tx: Tx, a: Auth, c: Head, m: NewMessage) {
  const again = await tx.conversationMessage.findUnique({ where: { conversationId_senderId_clientId: { conversationId: c.id, senderId: a.userId, clientId: m.clientId } }, select: { id: true, seq: true } });
  if (again) return { ...again, added: false };
  if (!m.body && !m.files.length) throw badRequest('Write a message or attach a file.', { body: 'Write a message or attach a file' });
  if (m.replyToId) {
    // A message of this conversation; or, in a direct one, a bulk message its writer got from the other person.
    const bulk: Prisma.ConversationMessageWhereInput = { senderId: { not: a.userId }, sender: { conversations: { some: { conversationId: c.id } } }, conversation: { kind: 'ANNOUNCEMENT', ...conversationScope(a) } };
    const to = await tx.conversationMessage.findFirst({ where: { id: m.replyToId, OR: [{ conversationId: c.id }, ...(c.kind === 'DIRECT' ? [bulk] : [])] }, select: { deletedAt: true } });
    if (!to) throw badRequest('The message you are replying to is not in this conversation.');
    if (to.deletedAt) throw conflict('The message you are replying to was deleted.');
  }
  const now = new Date(), { lastSeq: seq } = await tx.conversation.update({ where: { id: c.id }, data: { lastSeq: { increment: 1 }, lastMessageAt: now }, select: { lastSeq: true } });
  const { id } = await tx.conversationMessage.create({ data: { conversationId: c.id, seq, senderId: a.userId, body: m.body, clientId: m.clientId, replyToId: m.replyToId, createdAt: now, files: { create: m.files } }, select: { id: true } });
  await tx.conversationParticipant.update({ where: { conversationId_userId: { conversationId: c.id, userId: a.userId } }, data: { lastReadSeq: seq } });
  await clearNotice(tx, c.id, a.userId); // whoever writes has read what came before
  const people = (await tx.conversationParticipant.findMany({ where: { conversationId: c.id, leftAt: null, user: { isActive: true } }, select: { userId: true } })).map((p) => p.userId);
  await tell(tx, a, c.id, people.filter((u) => u !== a.userId), c.kind === 'DIRECT' ? { title: `${a.name} sent you a message`, body: '' }
    : c.kind === 'GROUP' ? { title: `New message in ${c.title}`, body: `From ${a.name}` } : { title: `Announcement: ${c.title}`, body: `From ${a.name}` });
  await signalConversation(tx, c.id, people);
  return { id, seq, added: true };
}

export const postMessage = (a: Auth, id: string, m: NewMessage) => transaction(async (tx) => {
  const c = await lockConversation(tx, a, id);
  if (c.kind === 'DIRECT' && !(await tx.conversationParticipant.count({ where: { conversationId: id, userId: { not: a.userId }, user: { isActive: true } } }))) throw conflict('This person no longer has an active account.');
  if (c.kind === 'ANNOUNCEMENT') {
    if (c.createdById !== a.userId) throw forbidden('Only the sender can add to an announcement. You can reply to them directly.');
    need(a, 'messages.bulk');
  }
  return addMessage(tx, a, c, m);
});

/** A message the person sent, in a conversation they are in now. Nobody changes someone else's, Admin included. */
async function ownMessage(tx: Tx, a: Auth, id: string, messageId: string) {
  const c = await lockConversation(tx, a, id);
  const m = await tx.conversationMessage.findFirst({ where: { id: messageId, conversationId: id }, select: { id: true, senderId: true, body: true, deletedAt: true, _count: { select: { files: true } } } });
  if (!m) throw notFound('Message');
  if (m.senderId !== a.userId) throw forbidden('You can only change messages you sent.');
  return { c, m };
}
/** Keeps what the message said, in its history, and shows the change on the screens of the people in the conversation. */
async function changed(tx: Tx, a: Auth, conversationId: string, change: { messageId: string; kind: 'EDITED' | 'DELETED'; bodyBefore: string; bodyAfter: string | null; createdAt: Date }) {
  await tx.conversationMessageChange.create({ data: { ...change, changedById: a.userId } });
  // The audit log says that it happened, not what was written: its readers may not be in the conversation.
  await audit(tx, actorOf(a), change.kind === 'EDITED' ? 'message.edit' : 'message.delete', 'Conversation', { id: conversationId }, {});
  await signalConversation(tx, conversationId, (await tx.conversationParticipant.findMany({ where: { conversationId, leftAt: null }, select: { userId: true } })).map((p) => p.userId));
}

/** Changes the text of one's own message. Its place, files, replies and who has read it stay; nobody is notified again. */
export const editMessage = (a: Auth, id: string, messageId: string, body: string) => transaction(async (tx) => {
  const { c, m } = await ownMessage(tx, a, id, messageId);
  if (m.deletedAt) throw conflict('This message was deleted.');
  // New text in a bulk message reaches everyone who got it, so that takes the same permission as sending one.
  if (c.kind === 'ANNOUNCEMENT') need(a, 'messages.bulk');
  if (!body && !m._count.files) throw badRequest('Write a message, or delete it instead.', { body: 'Write a message, or delete it instead' });
  if (body === m.body) return;
  const now = new Date();
  await tx.conversationMessage.update({ where: { id: m.id }, data: { body, editedAt: now } });
  await changed(tx, a, id, { messageId: m.id, kind: 'EDITED', bodyBefore: m.body, bodyAfter: body, createdAt: now });
});

/** Hides one's own message from everyone. The message, its files and its history stay stored. Deleting it again changes nothing. */
export const deleteMessage = (a: Auth, id: string, messageId: string) => transaction(async (tx) => {
  const { m } = await ownMessage(tx, a, id, messageId);
  if (m.deletedAt) return;
  const now = new Date();
  await tx.conversationMessage.update({ where: { id: m.id }, data: { deletedAt: now } });
  await changed(tx, a, id, { messageId: m.id, kind: 'DELETED', bodyBefore: m.body, bodyAfter: null, createdAt: now });
});

const byKey = (uniqueKey: string) => prisma.conversation.findUnique({ where: { uniqueKey }, select: { id: true } });
/** Creates a conversation, or gives the one that a request at the same moment just made. */
async function once<T extends { id: string }>(uniqueKey: string, make: () => Promise<T>): Promise<{ id: string; created: boolean }> {
  const there = await byKey(uniqueKey);
  if (there) return { ...there, created: false };
  try { return { id: (await make()).id, created: true }; } catch (e) {
    const other = isUniqueViolation(e) ? await byKey(uniqueKey) : null;
    if (!other) throw e;
    return { ...other, created: false };
  }
}

/** The one conversation between two people, made when it is first opened. Until someone writes, it is in nobody's list. */
export async function openDirect(a: Auth, userId: string) {
  if (userId === a.userId) throw badRequest('Choose someone other than yourself.');
  return once(`direct:${[a.userId, userId].sort().join(':')}`, async () => {
    if (!(await prisma.user.count({ where: { id: userId, isActive: true } }))) throw notFound('Person');
    return prisma.conversation.create({ data: { kind: 'DIRECT', uniqueKey: `direct:${[a.userId, userId].sort().join(':')}`, createdById: a.userId, participants: { create: [{ userId: a.userId }, { userId }] } }, select: { id: true } });
  });
}

/** Active people from a list of IDs, each once and without the person choosing. Refuses the whole list if one is not there. */
async function chosen(tx: Tx, a: Auth, userIds: string[]) {
  const ids = [...new Set(userIds)].filter((x) => x !== a.userId);
  if (!ids.length) throw badRequest('Choose at least one person.', { userIds: 'Choose at least one person' });
  const found = await activeIds(tx, { id: { in: ids } });
  if (found.length !== ids.length) throw badRequest('Someone you chose no longer has an active account. Choose again.', { userIds: 'Someone you chose is no longer active' });
  return found;
}

export async function createGroup(a: Auth, g: { name: string; userIds: string[]; clientId: string }) {
  need(a, 'messages.bulk');
  const uniqueKey = `new:${a.userId}:${g.clientId}`;
  return once(uniqueKey, () => transaction(async (tx) => {
    const ids = await chosen(tx, a, g.userIds);
    const c = await tx.conversation.create({ data: { kind: 'GROUP', title: g.name, uniqueKey, createdById: a.userId, participants: { create: [a.userId, ...ids].map((userId) => ({ userId })) } }, select: { id: true } });
    await tell(tx, a, c.id, ids, { title: `${a.name} added you to ${g.name}`, body: '' });
    await signalConversation(tx, c.id, [a.userId, ...ids]);
    await audit(tx, actorOf(a), 'message.group_create', 'Conversation', { id: c.id }, { members: ids.length + 1 });
    return c;
  }));
}

/** The name and members of a group, for someone in it who may manage groups. */
export const changeGroup = (a: Auth, id: string, ch: { name?: string; add?: string[]; remove?: string }) => transaction(async (tx) => {
  need(a, 'messages.bulk');
  const c = await lockConversation(tx, a, id);
  if (c.kind !== 'GROUP') throw conflict('Only groups can be changed.');
  const members = async () => (await tx.conversationParticipant.findMany({ where: { conversationId: id, leftAt: null }, select: { userId: true } })).map((p) => p.userId);
  const before = await members(), name = ch.name ?? c.title;
  if (ch.name && ch.name !== c.title) await tx.conversation.update({ where: { id }, data: { title: ch.name } });
  if (ch.add) {
    const add = (await chosen(tx, a, ch.add)).filter((u) => !before.includes(u));
    // They can read what was said before. Nothing of it counts as unread, and it never shows as read by them.
    const fresh = { lastReadSeq: c.lastSeq, joinedSeq: c.lastSeq, joinedAt: new Date(), leftAt: null };
    for (const userId of add) await tx.conversationParticipant.upsert({ where: { conversationId_userId: { conversationId: id, userId } }, create: { conversationId: id, userId, ...fresh }, update: fresh });
    if (add.length) {
      await tell(tx, a, id, add, { title: `${a.name} added you to ${name}`, body: '' });
      await audit(tx, actorOf(a), 'message.group_members', 'Conversation', { id }, { added: add.length });
    }
  }
  if (ch.remove) {
    if (ch.remove === a.userId) throw badRequest('You cannot remove yourself from a group you manage.');
    const r = await tx.conversationParticipant.updateMany({ where: { conversationId: id, userId: ch.remove, leftAt: null }, data: { leftAt: new Date() } });
    if (!r.count) throw notFound('Member');
    await clearNotice(tx, id, ch.remove);
    await audit(tx, actorOf(a), 'message.group_members', 'Conversation', { id }, { removed: 1 });
  }
  await signalConversation(tx, id, [...new Set([...before, ...(await members())])]);
});

/** Who an audience is right now. Someone who joins later does not get earlier announcements. */
const audienceOf = async (tx: Tx, a: Auth, audience: MessageAudience, userIds: string[]) =>
  audience === 'SELECTED' ? chosen(tx, a, userIds)
    : (await activeIds(tx, audience === 'EVERYONE' ? {} : { role: { type: audience === 'DEVELOPERS' ? 'DEVELOPER' : 'SALES' } })).filter((id) => id !== a.userId);

/** One message to many people. They read it, and answer its sender in a direct conversation. */
export async function announce(a: Auth, x: { title: string; audience: MessageAudience; userIds: string[] } & Omit<NewMessage, 'replyToId'>) {
  need(a, 'messages.bulk');
  const uniqueKey = `new:${a.userId}:${x.clientId}`;
  return once(uniqueKey, () => transaction(async (tx) => {
    const ids = await audienceOf(tx, a, x.audience, x.userIds);
    if (!ids.length) throw badRequest(`Nobody would receive this: there is no one in "${MESSAGE_AUDIENCE_LABEL[x.audience]}".`, { audience: 'Nobody is in this group of people' });
    const c = await tx.conversation.create({ data: { kind: 'ANNOUNCEMENT', title: x.title, audience: x.audience, uniqueKey, createdById: a.userId, participants: { create: [a.userId, ...ids].map((userId) => ({ userId })) } }, select: head });
    await addMessage(tx, a, c, x);
    await audit(tx, actorOf(a), 'message.announce', 'Conversation', { id: c.id }, { to: MESSAGE_AUDIENCE_LABEL[x.audience], recipients: ids.length });
    return c;
  }));
}
