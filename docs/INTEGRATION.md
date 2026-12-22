# Connecting SocialSell

> **Connecting several companies? Use [WEBHOOK.md](WEBHOOK.md) instead.** The API below is for a single SocialSell and cannot reach companies' records.

The Control Center side is built and tested. SocialSell has not been changed and nothing is connected yet. This document is for whoever connects it.

```
SocialSell server ── customers, tickets, replies ──▶ Control Center
SocialSell server ◀── status, priority, replies ──── Control Center
```

All calls are between servers. **Never put the API key in SocialSell's browser code.** SocialSell checks who its customer is, then calls the Control Center with that customer's ID.

## Steps

1. This older integration no longer has a screen. New connections use **Settings → Companies** ([WEBHOOK.md](WEBHOOK.md)). To use this one, an Admin creates an API key with `POST /api/settings/api-keys` ([API.md](API.md)). Copy the key and the signing secret; they are shown once.
2. In SocialSell's server configuration, add the address and secrets. For example:

   ```
   CONTROL_CENTER_URL=https://control.example.com/api/integration/v1
   CONTROL_CENTER_API_KEY=...
   CONTROL_CENTER_WEBHOOK_SECRET=...
   ```

3. Check the connection with `GET /ping`.
4. Send existing customers once with `POST /customers/bulk`. After that, call `PUT /customers/:externalId` whenever one signs up or changes.
5. Add a support page to SocialSell that uses the endpoints below.
6. To receive updates, build an endpoint in SocialSell, then add its address under **Webhooks**. Put that secret in `CONTROL_CENTER_WEBHOOK_SECRET`. Or poll `GET /events` instead.

Choose only the scopes you need. A support page needs `customers:write`, `tickets:read` and `tickets:write`, plus `proposals:read` and `proposals:write` if customers answer proposals there.

## Endpoints

Base path `/api/integration/v1`, with the header `Authorization: Bearer <API key>`. Limit: 300 requests a minute per key.

`:externalId` is SocialSell's customer ID. `:ref` is the ticket number or SocialSell's own ticket ID. A ticket is only found together with the customer who owns it.

| Endpoint | Scope | Purpose |
|---|---|---|
| `GET /ping` | | Check the key |
| `PUT /customers/:externalId` | `customers:write` | Create or update a customer |
| `POST /customers/bulk` | `customers:write` | Up to 500: `{ "customers": [{ "externalId": "...", ... }] }` |
| `GET /customers/:externalId` | `customers:read` | Read a customer |
| `POST /tickets` | `tickets:write` | Submit a ticket |
| `GET /customers/:externalId/tickets` | `tickets:read` | List a customer's tickets |
| `GET /customers/:externalId/tickets/:ref` | `tickets:read` | One ticket with its conversation |
| `POST /customers/:externalId/tickets/:ref/replies` | `tickets:write` | `body`, `externalReplyId`; files as `multipart/form-data`, field `files` |
| `POST /customers/:externalId/tickets/:ref/status` | `tickets:write` | `{ "action": "close" }` or `"reopen"` |
| `GET /customers/:externalId/tickets/:ref/attachments/:fileId` | `tickets:read` | Download a file |
| `GET /customers/:externalId/proposals` | `proposals:read` | Proposals sent to the customer |
| `POST /customers/:externalId/proposals/:number/decision` | `proposals:write` | `{ "decision": "accepted" }` or `"rejected"` |
| `GET /events?after=0&limit=100` | `events:read` | Updates since a point. Pass the returned `next` as `after` |

### Customer

```json
{
  "name": "Leena Thomas", "email": "leena@example.com", "company": "Bloom & Bark", "phone": "+91 98450 11000",
  "plan": "Growth", "status": "ACTIVE", "purchaseDate": "2026-01-04",
  "updatedAt": "2026-12-08T10:00:00Z", "emailVerified": true
}
```

Only `name` and `email` are required. `updatedAt` stops an old update that arrives late from replacing a newer one. Set `emailVerified` only if SocialSell has confirmed the address: it allows linking to a customer your team added by hand with the same email.

### Ticket

```js
const res = await fetch(`${process.env.CONTROL_CENTER_URL}/tickets`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${process.env.CONTROL_CENTER_API_KEY}`,
    'idempotency-key': request.id,
  },
  body: JSON.stringify({
    externalTicketId: request.id,
    customer: { externalId: customer.id, name: customer.name, email: customer.email },
    subject: request.subject,
    description: request.description,
    priority: 'NORMAL',      // LOW, NORMAL, HIGH, URGENT
    category: 'SUPPORT',     // see API.md
    module: 'Inbox',
  }),
});
const { ticketNumber } = await res.json();   // "SS-2026-00001"
```

### Retrying safely

Retry on network errors, 409 `IN_PROGRESS`, 429 and 5xx. Repeats do not create duplicates as long as you send the same `externalTicketId`, `externalReplyId` or `Idempotency-Key` again. Reusing an `Idempotency-Key` for a different request is refused.

## Receiving updates in SocialSell

Events: `ticket.created`, `ticket.assigned`, `ticket.status_changed`, `ticket.priority_changed`, `ticket.reply_added`, `proposal.sent`, `proposal.status_changed`.

```json
{
  "id": "…", "sequence": "42", "type": "ticket.status_changed", "createdAt": "2026-12-08T10:00:00.000Z",
  "data": { "ticket": { "ticketNumber": "SS-2026-00001", "externalTicketId": "…", "customerExternalId": "…", "status": "IN_PROGRESS" }, "previousStatus": "ASSIGNED" }
}
```

`data` holds the complete ticket or proposal as the customer may see it, never internal notes. The events include tickets and replies that SocialSell itself sent, so match them by external ID.

Check the signature before trusting an event:

```js
import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

app.post('/webhooks/control-center', express.raw({ type: 'application/json' }), async (req, res) => {
  const ts = req.get('x-sscc-timestamp') ?? '';
  const expected = Buffer.from('v1=' + createHmac('sha256', process.env.CONTROL_CENTER_WEBHOOK_SECRET)
    .update(`${ts}.`).update(req.body).digest('hex'));
  const given = Buffer.from(req.get('x-sscc-signature') ?? '');
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300;
  if (!fresh || given.length !== expected.length || !timingSafeEqual(given, expected)) return res.sendStatus(401);

  const event = JSON.parse(req.body);
  await handleOnce(event.id, event);   // the same event can arrive twice, or out of order
  res.sendStatus(200);
});
```

Answer within 10 seconds with a 2xx status. Anything else is tried again, up to 8 times over about two days. Failed deliveries are listed in Settings and can be sent again. After a long outage, catch up with `GET /events`.

## Alternative: one signed endpoint

Instead of the REST calls, SocialSell can post events to `POST /webhooks/socialsell`:

```json
{ "id": "unique-event-id", "type": "ticket.reply_added", "data": { "customerExternalId": "…", "ticketRef": "SS-2026-00001", "body": "Thanks!", "externalReplyId": "…" } }
```

Send `X-SSCC-Key` (the key's public prefix), `X-SSCC-Timestamp` (Unix seconds) and `X-SSCC-Signature`: `v1=` plus the HMAC-SHA256, in hex, of `<timestamp>.<body>` using the signing secret.

| Type | `data` |
|---|---|
| `customer.upserted` | A customer, plus `externalId` |
| `ticket.created` | A ticket, as above |
| `ticket.reply_added` | `customerExternalId`, `ticketRef`, `body`, `externalReplyId` |
| `ticket.closed`, `ticket.reopened` | `customerExternalId`, `ticketRef` |
| `proposal.accepted`, `proposal.rejected` | `customerExternalId`, `proposalNumber` |

## Security

- Use a separate key for each environment, and revoke any that leaks. Revoking takes effect at once.
- To replace a key: create a new one, switch SocialSell to it, revoke the old one.
- Webhook addresses must use HTTPS and cannot point at private networks in production.
