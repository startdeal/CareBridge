// Cross-cutting writes that accompany every change: timeline, audit log, notifications, outbound events.
import type { NotificationType, OutboundEventType, ProposalStatus } from '@sscc/shared';
import type { Prisma, Tx } from '../lib/prisma.ts';
import { queueForInstallation, queueProposalForInstallation } from '../webhooks/outbound.ts';
import type { Actor } from './context.ts';
import { signalNotifications } from './live.ts';

export function addActivity(tx: Tx, actor: Actor, a: { customerId: string; ticketId?: string | null; proposalId?: string | null; type: string; summary: string; isInternal?: boolean }) {
  return tx.activity.create({ data: { ...a, actorType: actor.type, actorId: actor.id, actorName: actor.name } });
}

export function audit(tx: Tx, actor: Actor, action: string, entityType: string, entity: { id?: string | null; name?: string }, details?: Record<string, unknown>) {
  return tx.auditLog.create({
    data: { actorType: actor.type, actorId: actor.id, actorName: actor.name, ip: actor.ip, action, entityType, entityId: entity.id, entityName: entity.name ?? '', details: details as Prisma.InputJsonValue | undefined },
  });
}

/** Field-by-field differences, for the audit log. */
export function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  const norm = (v: unknown) => (v instanceof Date ? v.toISOString() : v != null && typeof v === 'object' ? String(v) : (v ?? null));
  for (const k of Object.keys(after)) {
    if (after[k] === undefined) continue;
    const from = norm(before[k]), to = norm(after[k]);
    if (String(from) !== String(to)) out[k] = { from, to };
  }
  return out;
}

export interface Notice { type: NotificationType; title: string; body?: string; customerId?: string | null; ticketId?: string | null; proposalId?: string | null; leadId?: string | null; conversationId?: string | null }

/** Never notifies the person who did it, or anyone deactivated. */
export async function notify(tx: Tx, actor: Actor, userIds: (string | null | undefined)[], n: Notice) {
  const ids = [...new Set(userIds)].filter((x): x is string => !!x && x !== actor.id);
  if (!ids.length) return;
  const users = await tx.user.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } });
  if (!users.length) return;
  await tx.notification.createMany({ data: users.map((u) => ({ ...n, body: n.body ?? '', userId: u.id })) });
  await signalNotifications(tx, users.map((u) => u.id));
}

/** Queues a customer-safe event. `data` must come from integration/serializers.ts. */
export async function emitEvent(tx: Tx, type: OutboundEventType, ids: { customerId: string; ticketId?: string | null; proposalId?: string | null }, data: Record<string, unknown>, actor?: Actor) {
  const event = await tx.outboundEvent.create({ data: { type, ...ids, payload: JSON.parse(JSON.stringify(data)) as Prisma.InputJsonValue } });
  // Webhook endpoints are not tied to a company, so a company's events must not go to them.
  // They go only to the installation the ticket came from, in that installation's own format.
  if ((await tx.customer.findUniqueOrThrow({ where: { id: ids.customerId }, select: { companyId: true } })).companyId) {
    if (ids.proposalId) await queueProposalForInstallation(tx, type, ids.proposalId, data.previousStatus as ProposalStatus | undefined, actor);
    else if (ids.ticketId) await queueForInstallation(tx, type, ids.ticketId, data, actor);
    return;
  }
  const endpoints = await tx.webhookEndpoint.findMany({ where: { isActive: true, events: { has: type } }, select: { id: true } });
  if (endpoints.length) await tx.webhookDelivery.createMany({ data: endpoints.map((e) => ({ eventId: event.id, endpointId: e.id })) });
}

/** Next number in a yearly sequence, e.g. SS-2026-00001 (LD for leads, IM for lead imports). Atomic under concurrency. */
export async function nextNumber(tx: Tx, scope: 'SS' | 'SP' | 'SF' | 'LD' | 'IM') {
  const year = new Date().getUTCFullYear();
  const [row] = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "Counter" ("scope", "year", "value") VALUES (${scope}, ${year}, 1)
    ON CONFLICT ("scope", "year") DO UPDATE SET "value" = "Counter"."value" + 1 RETURNING "value"`;
  return `${scope}-${year}-${String(row!.value).padStart(5, '0')}`;
}
