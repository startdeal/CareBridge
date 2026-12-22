// What SocialSell may do, independent of how the request arrived (REST call or signed webhook).
import { z } from 'zod';
import { CUSTOMER_STATUSES, PRIORITIES, TICKET_CATEGORIES } from '@sscc/shared';
import { AppError, conflict, notFound } from '../lib/errors.ts';
import { emailField, required, text } from '../lib/http.ts';
import { isUniqueViolation, prisma, transaction, type Tx } from '../lib/prisma.ts';
import type { StoredFile } from '../lib/uploads.ts';
import type { Actor } from '../services/context.ts';
import { createCustomer, updateCustomer } from '../services/customers.ts';
import { setProposalStatus } from '../services/proposals.ts';
import * as tickets from '../services/tickets.ts';
import type { ApiClient } from './auth.ts';
import { publicCustomer, publicProposal, publicReply, publicTicket, publicTicketSelect } from './serializers.ts';
import type { Result } from './idempotency.ts';

export const externalId = z.string().trim().min(1).max(100);

const profile = z.object({
  name: required(160, 'name'), email: emailField, company: text(160).optional(), phone: text(40).optional(), plan: text(80).optional(),
  status: z.enum(CUSTOMER_STATUSES).optional(), purchaseDate: z.iso.date().nullish(),
  /** When SocialSell last changed this customer. Older messages arriving late are ignored. */
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  /** Only a verified address may be linked to a customer the team added by hand. */
  emailVerified: z.boolean().optional(),
});
export const customerInput = profile;
export const ticketInput = z.object({
  externalTicketId: externalId,
  customer: profile.partial().extend({ externalId }),
  subject: required(200, 'subject'), description: required(20_000, 'description'),
  category: z.enum(TICKET_CATEGORIES).default('SUPPORT'), priority: z.enum(PRIORITIES).default('NORMAL'), module: text(100).default(''),
});
export const replyInput = z.object({ body: required(20_000, 'body'), externalReplyId: externalId.optional() });
export const actionInput = z.object({ action: z.enum(['close', 'reopen']) });
export const decisionInput = z.object({ decision: z.enum(['accepted', 'rejected']) });

const system = (c: ApiClient): Actor => ({ type: 'SYSTEM', id: null, name: `SocialSell (${c.name})` });
const asCustomer = (name: string): Actor => ({ type: 'CUSTOMER', id: null, name });

export async function syncCustomer(client: ApiClient, ext: string, input: z.output<typeof profile>): Promise<Result> {
  const run = () => transaction(async (tx) => {
    const { updatedAt, emailVerified, purchaseDate, ...rest } = input;
    const stamp = updatedAt ? new Date(updatedAt) : undefined;
    const data = {
      ...rest, socialSellAccountId: ext,
      ...(purchaseDate !== undefined && { purchaseDate: purchaseDate ? new Date(`${purchaseDate}T00:00:00Z`) : null }),
    };
    let found = await tx.customer.findUnique({ where: { socialSellAccountId: ext, companyId: null } });
    if (!found && emailVerified) {
      const byEmail = await tx.customer.findMany({ where: { email: input.email, socialSellAccountId: null, companyId: null }, take: 2 });
      if (byEmail.length === 1) found = byEmail[0]!;
    }
    const actor = system(client);
    const sync = { lastSyncedAt: new Date(), ...(stamp && { externalUpdatedAt: stamp }) };
    if (!found) {
      const c = await createCustomer(tx, actor, { ...data, source: 'SOCIALSELL', ...sync });
      return { status: 201, body: publicCustomer(c) };
    }
    if (stamp && found.externalUpdatedAt && stamp < found.externalUpdatedAt) return { status: 200, body: { ...publicCustomer(found), ignored: 'stale' } };
    await updateCustomer(tx, actor, found.id, data);
    const c = await tx.customer.update({ where: { id: found.id }, data: sync });
    return { status: 200, body: publicCustomer(c) };
  });
  try { return await run(); } catch (e) { if (isUniqueViolation(e)) return run(); throw e; } // two syncs raced: the second becomes an update
}

export async function findCustomer(ext: string) {
  const c = await prisma.customer.findUnique({ where: { socialSellAccountId: ext, companyId: null } });
  if (!c) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'No customer has this external ID. Sync the customer first.');
  return c;
}

/** A ticket is only ever found together with the customer who owns it. `ref` is either side's ticket ID. */
export async function findTicket(ext: string, ref: string) {
  const t = await prisma.ticket.findFirst({ where: { companyId: null, customer: { socialSellAccountId: ext }, OR: [{ number: ref }, { externalRef: ref }] }, select: publicTicketSelect });
  if (!t) throw notFound('Ticket');
  return t;
}

export async function submitTicket(client: ApiClient, input: z.output<typeof ticketInput>): Promise<Result> {
  const { externalTicketId, customer, ...rest } = input;
  const existing = async (): Promise<Result | null> => {
    const t = await prisma.ticket.findUnique({ where: { externalRef: externalTicketId, companyId: null }, select: publicTicketSelect });
    if (!t) return null;
    if (t.customer.socialSellAccountId !== customer.externalId) throw conflict('This external ticket ID belongs to another customer.', 'DUPLICATE_EXTERNAL_ID');
    return { status: 200, body: { ...publicTicket(t), duplicate: true } };
  };
  const before = await existing();
  if (before) return before;
  if (!(await prisma.customer.findUnique({ where: { socialSellAccountId: customer.externalId, companyId: null }, select: { id: true } }))) {
    if (!customer.name || !customer.email) throw new AppError(404, 'CUSTOMER_NOT_FOUND', 'Unknown customer. Sync the customer first, or include customer.name and customer.email.');
    const { externalId: ext, ...details } = customer;
    await syncCustomer(client, ext, { ...details, name: customer.name, email: customer.email });
  }
  const c = await findCustomer(customer.externalId);
  try {
    const id = await transaction(async (tx) => (await tickets.createTicket(tx, asCustomer(c.name), { ...rest, customerId: c.id, source: 'SOCIALSELL', externalRef: externalTicketId })).id);
    return { status: 201, body: publicTicket(await prisma.ticket.findUniqueOrThrow({ where: { id }, select: publicTicketSelect })) };
  } catch (e) {
    const raced = isUniqueViolation(e) ? await existing() : null;
    if (raced) return raced;
    throw e;
  }
}

export async function customerReply(ext: string, ref: string, input: z.output<typeof replyInput>, files: StoredFile[] = []): Promise<Result & { created: boolean }> {
  const c = await findCustomer(ext);
  const t = await findTicket(ext, ref);
  const seen = async () => input.externalReplyId ? prisma.ticketReply.findFirst({ where: { ticketId: t.id, externalRef: input.externalReplyId }, include: { attachments: true } }) : null;
  const before = await seen();
  if (before) return { status: 200, body: publicReply(before), created: false };
  try {
    const r = await transaction(async (tx) => {
      const x = await tickets.addReply(tx, asCustomer(c.name), t.id, { body: input.body, externalRef: input.externalReplyId, fromCustomer: true, files });
      return tx.ticketReply.findUniqueOrThrow({ where: { id: x.id }, include: { attachments: true } });
    });
    return { status: 201, body: publicReply(r), created: true };
  } catch (e) {
    const raced = isUniqueViolation(e) ? await seen() : null;
    if (raced) return { status: 200, body: publicReply(raced), created: false };
    throw e;
  }
}

export async function ticketAction(ext: string, ref: string, action: 'close' | 'reopen'): Promise<Result> {
  const c = await findCustomer(ext);
  const t = await findTicket(ext, ref);
  await transaction((tx: Tx) => (action === 'close' ? tickets.changeStatus(tx, asCustomer(c.name), t.id, 'CLOSED') : tickets.reopenTicket(tx, asCustomer(c.name), t.id)));
  return { status: 200, body: publicTicket(await findTicket(ext, ref)) };
}

const proposalInclude = { customer: { select: { socialSellAccountId: true } }, ticket: { select: { number: true, externalRef: true } } } as const;
export async function listProposals(ext: string) {
  const c = await findCustomer(ext);
  const l = await prisma.proposal.findMany({ where: { customerId: c.id, status: { not: 'DRAFT' }, sentAt: { not: null }, deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 100, include: proposalInclude });
  return l.map(publicProposal);
}
export async function decideProposal(ext: string, number: string, decision: 'accepted' | 'rejected'): Promise<Result> {
  const c = await findCustomer(ext);
  const p = await prisma.proposal.findFirst({ where: { number, customerId: c.id, status: { not: 'DRAFT' }, sentAt: { not: null }, deletedAt: null } });
  if (!p) throw notFound('Proposal');
  const to = decision === 'accepted' ? 'ACCEPTED' : 'REJECTED';
  await transaction((tx) => setProposalStatus(tx, asCustomer(c.name), p.id, to));
  return { status: 200, body: publicProposal(await prisma.proposal.findUniqueOrThrow({ where: { id: p.id }, include: proposalInclude })) };
}

