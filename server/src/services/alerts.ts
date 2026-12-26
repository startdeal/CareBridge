// Tells Admins about failures between CareBridge, SocialSell and the payment provider that need a person to act.
import { ADMIN_ROLE_KEY, type NotificationType } from '@sscc/shared';
import { transaction, type Tx } from '../lib/prisma.ts';
import type { Actor } from './context.ts';
import { notify, type Notice } from './records.ts';

const SYSTEM: Actor = { type: 'SYSTEM', id: null, name: 'CareBridge' };

/** One notice per person for the same problem: a repeat adds nothing while the first is still unread. */
export async function alertAdmins(tx: Tx, n: Omit<Notice, 'type'>, also: (string | null | undefined)[] = [], type: NotificationType = 'INTEGRATION_FAILED') {
  const admins = await tx.user.findMany({ where: { isActive: true, role: { key: ADMIN_ROLE_KEY } }, select: { id: true } });
  const to = [...new Set([...admins.map((u) => u.id), ...also])].filter((x): x is string => !!x);
  const told = new Set((await tx.notification.findMany({ where: { userId: { in: to }, type, title: n.title, body: n.body ?? '', readAt: null }, select: { userId: true } })).map((x) => x.userId));
  await notify(tx, SYSTEM, to.filter((id) => !told.has(id)), { ...n, type });
}

const DECISION: Record<string, string> = { 'proposal.accepted': 'acceptance', 'proposal.rejected': 'rejection' };
/** Opening a proposal and testing the connection change nothing, so nobody needs to act when they fail. */
const QUIET = new Set(['connection.test', 'proposal.viewed']);

/** An event from SocialSell that will not be processed. SocialSell has already been told it was received. */
export async function alertInboundFailure(job: { installationId: string; type: string; payload: unknown }, reason: string) {
  if (QUIET.has(job.type)) return;
  await quietly(() => transaction(async (tx) => {
    const d = (job.payload ?? {}) as { proposalId?: unknown; ticketId?: unknown };
    // Only records of the installation that sent the event are ever named.
    const p = typeof d.proposalId === 'string' ? await tx.proposal.findFirst({ where: { id: d.proposalId, customer: { installationId: job.installationId } }, select: { id: true, number: true, customerId: true, createdById: true, customer: { select: { name: true } } } }) : null;
    if (p) {
      const what = DECISION[job.type];
      return alertAdmins(tx, { title: what ? `Customer's ${what} of ${p.number} was not recorded` : `SocialSell update for ${p.number} failed`, body: `${p.customer.name} · ${reason}`, customerId: p.customerId, proposalId: p.id }, what ? [p.createdById] : []);
    }
    const t = typeof d.ticketId === 'string' ? await tx.ticket.findUnique({ where: { installationId_sourceTicketId: { installationId: job.installationId, sourceTicketId: d.ticketId } }, select: { id: true, number: true, customerId: true } }) : null;
    await alertAdmins(tx, { title: t ? `SocialSell update for ${t.number} failed` : 'A SocialSell update failed', body: `${job.type} · ${reason}`, customerId: t?.customerId, ticketId: t?.id });
  }));
}

/** An update CareBridge stopped trying to deliver. It can be retried from Settings. */
export async function alertDeliveryFailure(e: { type: string; customerId: string | null; ticketId: string | null; proposalId: string | null }, reason: string) {
  await quietly(() => transaction((tx) => alertAdmins(tx, { title: 'An update could not be delivered', body: `${e.type} · ${reason}`.slice(0, 300), customerId: e.customerId, ticketId: e.ticketId, proposalId: e.proposalId })));
}

/** A notice that cannot be written must never stop the queue. */
async function quietly(fn: () => Promise<unknown>) {
  try { await fn(); } catch (e) { console.error('failure notice', e instanceof Error ? e.message : e); }
}
