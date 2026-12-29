// The ONLY shapes that leave the system through the integration API and webhooks.
// Fields are listed one by one on purpose: internal notes, staff emails and private
// proposal notes can never leak by adding a database column.
import { externalStatus } from '@sscc/shared';
import type { Prisma } from '../lib/prisma.ts';

export const publicCustomer = (c: { id: string; socialSellAccountId: string | null; name: string; company: string; email: string; phone: string; plan: string; status: string; purchaseDate: Date | null }) => ({
  id: c.id, externalId: c.socialSellAccountId, name: c.name, company: c.company, email: c.email, phone: c.phone, plan: c.plan, status: c.status,
  purchaseDate: c.purchaseDate?.toISOString().slice(0, 10) ?? null,
});

export const publicTicketSelect = {
  id: true, number: true, externalRef: true, subject: true, description: true, category: true, requestType: true, priority: true, status: true, assigneeId: true, module: true, resolution: true,
  createdAt: true, updatedAt: true, resolvedAt: true, closedAt: true, customer: { select: { id: true, socialSellAccountId: true } },
} satisfies Prisma.TicketSelect;

export const publicTicket = (t: Prisma.TicketGetPayload<{ select: typeof publicTicketSelect }>) => ({
  ticketNumber: t.number, externalTicketId: t.externalRef, customerExternalId: t.customer.socialSellAccountId, subject: t.subject, description: t.description,
  category: t.category, requestType: t.requestType, priority: t.priority, status: externalStatus(t.status, !!t.assigneeId), module: t.module, resolution: t.resolution || null,
  createdAt: t.createdAt, updatedAt: t.updatedAt, resolvedAt: t.resolvedAt, closedAt: t.closedAt,
});

export const publicReply = (r: { id: string; externalRef: string | null; authorType: string; authorName: string; body: string; createdAt: Date; attachments?: { id: string; fileName: string; mimeType: string; size: number }[] }) => ({
  id: r.id, externalReplyId: r.externalRef, from: r.authorType === 'CUSTOMER' ? 'customer' : 'support', authorName: r.authorName, body: r.body, createdAt: r.createdAt,
  attachments: (r.attachments ?? []).map(publicAttachment),
});
export const publicAttachment = (a: { id: string; fileName: string; mimeType: string; size: number }) => ({ id: a.id, fileName: a.fileName, mimeType: a.mimeType, size: a.size });

export const publicProposal = (p: { number: string; title: string; description: string; estimatedPrice: unknown; currency: string; estimatedDays: number | null; status: string; sentAt: Date | null; decidedAt: Date | null; deliveredAt: Date | null; ticket?: { number: string; externalRef: string | null } | null; customer: { socialSellAccountId: string | null } }) => ({
  proposalNumber: p.number, customerExternalId: p.customer.socialSellAccountId, ticketNumber: p.ticket?.number ?? null, externalTicketId: p.ticket?.externalRef ?? null,
  title: p.title, description: p.description, estimatedPrice: p.estimatedPrice == null ? null : Number(p.estimatedPrice), currency: p.currency, estimatedDays: p.estimatedDays,
  status: p.status, sentAt: p.sentAt, decidedAt: p.decidedAt, deliveredAt: p.deliveredAt,
});
