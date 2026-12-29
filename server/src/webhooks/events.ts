// What SocialSell may send. Every object is strict: a field that is not listed here is refused, never stored.
// That includes company IDs (the key decides the company) and anything that is not support information.
import { z } from 'zod';
import { PRIORITIES, REQUEST_TYPES, TICKET_CATEGORIES } from '@sscc/shared';
import { sha256 } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { emailField, parse, required, text } from '../lib/http.ts';

export const MAX_BODY_BYTES = 64 * 1024;

const id = z.string().trim().min(1).max(100);
/**
 * What the customer wants done, on a ticket or update request: a service from CareBridge's catalogue (`serviceId`, the
 * `service.id` of service.updated) or "Other / Custom Service" (`customService`), never both. A price is never accepted.
 * SocialSell sends the same choice as one `service` object (its docs/carebridge-services.md); it is turned into the two.
 */
const requestedService = {
  serviceId: id.nullable().optional(),
  customService: z.strictObject({ name: required(160, 'name'), description: text(5000).default('') }).nullable().optional(),
  service: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('catalogue'), id: z.string().trim().min(1).max(200).optional(), name: text(200).optional() }),
    z.strictObject({ kind: z.literal('custom'), name: required(160, 'name'), description: text(5000).default('') }),
  ], { error: (i) => (i.code === 'invalid_union' ? 'service.kind must be "catalogue" or "custom"' : undefined) }).nullable().optional(),
};
type Choice = { [K in keyof typeof requestedService]?: z.output<(typeof requestedService)[K]> };
const oneService = (d: Choice) => [d.serviceId, d.customService, d.service].filter(Boolean).length < 2;
const ONE_SERVICE = { message: 'Send only one of serviceId, customService and service', path: ['customService'] };
/** Without a service, or one CareBridge has no ID for, the choice is still in the description, where SocialSell writes it too. */
function namedService<T extends Choice>({ service, ...d }: T): Omit<T, 'service'> {
  if (service === undefined) return d;
  return service?.kind === 'custom' ? { ...d, serviceId: null, customService: { name: service.name, description: service.description } } : { ...d, serviceId: service?.id ?? null, customService: null };
}
/** Optional: what the customer raised. Without it CareBridge works it out (services/request-type.ts). */
const requestType = z.enum(REQUEST_TYPES).optional();
const ticketCreated = z.strictObject({
  ticketId: id,
  requester: z.strictObject({ id, name: required(160, 'name'), email: emailField, phone: text(40).default('') }),
  subject: required(200, 'subject'),
  description: required(20_000, 'description'),
  category: z.enum(TICKET_CATEGORIES).default('SUPPORT'),
  priority: z.enum(PRIORITIES).default('NORMAL'),
  module: text(100).default(''),
  requestType,
  ...requestedService,
}).refine(oneService, ONE_SERVICE).transform(namedService);
const replyAdded = z.strictObject({ ticketId: id, replyId: id, requesterId: id, body: required(20_000, 'body') });
const ticketAction = z.strictObject({ ticketId: id, requesterId: id });
/** Every editable field with its current value, so applying it twice changes nothing. */
const ticketUpdated = z.strictObject({
  ticketId: id,
  subject: required(200, 'subject'),
  description: required(20_000, 'description'),
  category: z.enum(TICKET_CATEGORIES),
  priority: z.enum(PRIORITIES),
  module: text(100),
  requestType,
  ...requestedService,
  updatedAt: z.iso.datetime({ offset: true }),
}).refine(oneService, ONE_SERVICE).transform(namedService);
const ticketDeleted = z.strictObject({ ticketId: id, deletedAt: z.iso.datetime({ offset: true }) });
/**
 * A reply on a ticket or update request, in the same shape as the replies CareBridge sends back (section 9). It is the
 * requester's, unless `authorRole` says SocialSell's own support team wrote it. SocialSell may not know a support
 * author's email, and then sends it empty.
 */
const reply = { id, message: required(20_000, 'message'), createdAt: z.iso.datetime({ offset: true }) };
const replyAuthor = { id, name: required(160, 'name') };
const replyCreated = z.strictObject({
  ticketId: id,
  reply: z.discriminatedUnion('authorRole', [
    z.strictObject({ ...reply, author: z.strictObject({ ...replyAuthor, email: emailField }), authorRole: z.literal('customer').optional() }),
    z.strictObject({ ...reply, author: z.strictObject({ ...replyAuthor, email: z.literal('').or(emailField) }), authorRole: z.literal('support') }),
  ], { error: (i) => (i.code === 'invalid_union' ? 'authorRole must be "customer" or "support"' : undefined) }),
});
/**
 * The customer's response to a proposal CareBridge sent (section 9): `proposalId` is CareBridge's ID from
 * `proposal.sent`. SocialSell repeats the proposal as the customer saw it (title, amount, ...) and names its own
 * ticket or request (`ticketId`) and the person who acted; the handler checks them against the proposal.
 */
const at = z.iso.datetime({ offset: true });
const person = z.strictObject({ id: id.optional(), name: text(160).nullable().optional(), email: text(320).nullable().optional() });
const proposalShown = {
  proposalId: id,
  requesterId: id.optional(),
  ticketId: id.optional(),
  proposalNumber: text(100).optional(),
  version: z.number().int().min(1).max(100_000).optional(),
  title: text(200).optional(),
  description: text(20_000).optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/, 'Use a 3-letter currency code').optional(),
  amount: z.union([z.string().trim().regex(/^\d{1,14}(\.\d{1,4})?$/, 'Use a decimal amount'), z.number().nonnegative().max(99_999_999_999_999)]).optional(),
};
const proposalViewed = z.strictObject({ ...proposalShown, viewedAt: at.optional(), viewedBy: person.optional() });
const proposalAccepted = z.strictObject({ ...proposalShown, decision: z.literal('ACCEPTED').optional(), decidedAt: at.optional(), decidedBy: person.optional(), note: text(2000).optional() });
const proposalRejected = z.strictObject({ ...proposalShown, decision: z.literal('REJECTED').optional(), decidedAt: at.optional(), decidedBy: person.optional(), note: text(2000).optional(), reason: text(2000).optional() });
/** The customer's answer to an additional fee (`feeId` is `fee.id` of ticket.fee.updated). It carries what they were shown. */
const feeDecision = { ticketId: id, requesterId: id, feeId: id, amount: proposalShown.amount, currency: proposalShown.currency, decidedAt: at.optional(), decidedBy: person.optional(), note: text(2000).optional() };
const feeApproved = z.strictObject(feeDecision);
const feeDeclined = z.strictObject(feeDecision);

export interface EventData {
  'ticket.created': z.output<typeof ticketCreated>;
  'ticket.updated': z.output<typeof ticketUpdated>;
  'ticket.deleted': z.output<typeof ticketDeleted>;
  'ticket.reply_added': z.output<typeof replyAdded>;
  'ticket.reply.created': z.output<typeof replyCreated>;
  'ticket.closed': z.output<typeof ticketAction>;
  'ticket.reopened': z.output<typeof ticketAction>;
  'connection.test': Record<string, never>;
  'proposal.viewed': z.output<typeof proposalViewed>;
  'proposal.accepted': z.output<typeof proposalAccepted>;
  'proposal.rejected': z.output<typeof proposalRejected>;
  'ticket.fee.approved': z.output<typeof feeApproved>;
  'ticket.fee.declined': z.output<typeof feeDeclined>;
}
export type EventType = keyof EventData;
const schemas: Record<EventType, z.ZodType> = {
  'ticket.created': ticketCreated, 'ticket.updated': ticketUpdated, 'ticket.deleted': ticketDeleted,
  'ticket.reply_added': replyAdded, 'ticket.reply.created': replyCreated, 'ticket.closed': ticketAction, 'ticket.reopened': ticketAction, 'connection.test': z.strictObject({}),
  'proposal.viewed': proposalViewed, 'proposal.accepted': proposalAccepted, 'proposal.rejected': proposalRejected,
  'ticket.fee.approved': feeApproved, 'ticket.fee.declined': feeDeclined,
};
const envelope = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._:-]{8,100}$/, 'must be 8 to 100 letters, digits or . _ : -'),
  type: z.string().max(60),
  data: z.record(z.string(), z.unknown()),
});

// Customers sometimes paste secrets into a support request. Recognisable ones are removed before anything is stored.
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g, // JWT
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic
  /\bAIza[\w-]{35}/g, // Google
  /\b(?:EAA|IGQ)[A-Za-z0-9_-]{40,}/g, // Facebook, Instagram
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, // Telegram bot
  /\bcbs?_[\w-]{16,}(?:\.[\w-]{20,})?/g, // CareBridge's own keys
  /(?<=\bBearer )[\w.~+/-]{20,}=*/gi,
  /(?<=\b(?:password|passcode|api[ _-]?key|secret|access[ _-]?token) ?[:=] ?)\S{6,}/gi,
];
export const redact = (s: string) => SECRETS.reduce((t, r) => t.replace(r, '[removed: looked like a password or key]'), s);
const FREE_TEXT = ['subject', 'description', 'body', 'module', 'reason', 'note'];

export interface InboundMessage { eventId: string; type: EventType; payload: Record<string, unknown>; ticketRef: string | null; contentHash: string }

export function parseEvent(raw: Buffer): InboundMessage {
  let json: unknown;
  try {
    // PostgreSQL cannot store NUL characters or broken Unicode, so they are removed here instead of failing later.
    json = JSON.parse(raw.toString('utf8'), (_k, v: unknown) => (typeof v === 'string' ? v.replaceAll('\u0000', '').toWellFormed() : v));
  } catch { throw new AppError(400, 'INVALID_JSON', 'The body is not valid JSON.'); }
  const e = parse(envelope, json);
  if (!Object.hasOwn(schemas, e.type)) throw new AppError(422, 'UNKNOWN_EVENT', `Unknown event type "${e.type}".`);
  const type = e.type as EventType;
  const data = parse(z.object({ data: schemas[type] }), { data: e.data }).data as Record<string, unknown>;
  // Validated data always has its fields in the same order, so a resend hashes the same however it was formatted.
  const contentHash = sha256(JSON.stringify([type, data]));
  const payload = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, FREE_TEXT.includes(k) && typeof v === 'string' ? redact(v) : v]));
  const custom = payload.customService as EventData['ticket.created']['customService'];
  if (custom) payload.customService = { name: redact(custom.name), description: redact(custom.description) };
  if (type === 'ticket.reply.created') {
    const reply = payload.reply as EventData['ticket.reply.created']['reply'];
    payload.reply = { ...reply, message: redact(reply.message) };
  }
  return { eventId: e.id, type, payload, ticketRef: typeof data.proposalId === 'string' ? `proposal:${data.proposalId}` : (data.ticketId as string | undefined) ?? null, contentHash };
}
