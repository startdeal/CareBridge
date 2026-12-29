# SocialSell ⇄ CareBridge: integration contract

What CareBridge actually implements, checked against the code and against real requests on 9 December 2026. Use it to build the matching side in SocialSell. Do not assume an existing SocialSell connector follows it: compare field by field.

## At a glance

| Need | Status |
|---|---|
| SocialSell sends tickets, edits, deletions, replies, close and reopen to CareBridge, for many companies | **Implemented** (receiver A below) |
| SocialSell's update requests ("Request an update") on the same connection, with replies both ways | **Implemented**. See [Update requests](#update-requests) |
| A connection test that creates nothing | **Implemented** |
| Per-installation keys, HMAC signatures, replay protection, duplicate protection, rate limit | **Implemented** |
| Queue with automatic retries | **Implemented** |
| CareBridge sends staff replies, assignments and status changes back to the installation the ticket came from | **Implemented**. See [Updates back to SocialSell](#9-updates-back-to-socialsell) |
| SocialSell asks whether an event it sent was processed, or why it failed | **Missing** |
| Files the customer attaches to a ticket or request, sent from SocialSell and shown on the ticket | **Implemented**. See [Customer attachments](#11-customer-attachments) |
| Attachments from CareBridge to SocialSell, customer profile updates, proposal decisions through the webhook | **Missing** |
| Installations register themselves | **Missing**: a CareBridge administrator creates each one |

## 1. The receivers

CareBridge has **two** SocialSell webhook receivers. They are not compatible with each other.

| | **A. Company webhook** (use this) | B. Older single-SocialSell webhook |
|---|---|---|
| Endpoint | `POST /api/webhooks/socialsell` | `POST /api/integration/v1/webhooks/socialsell` |
| Code | `server/src/webhooks/` | `server/src/integration/router.ts` |
| Several companies | Yes, separated by key | No. All records share one space |
| Credentials | Installation key and signing secret, under **Settings → Companies** | API key, made with `POST /api/settings/api-keys` (no screen) |
| Headers | `Authorization`, `X-CareBridge-Timestamp`, `X-CareBridge-Signature` | `X-SSCC-Key`, `X-SSCC-Timestamp`, `X-SSCC-Signature` |
| Processing | Stored, answered 202, processed in the background | Processed before answering, 200 or 201 |
| Updates back to SocialSell | Signed webhooks to each installation's own URL | Outbound webhooks and an event feed |

Records created through A cannot be reached through B, and B's records are not visible to A. The rest of this document describes **A** unless it says otherwise. B is documented in [INTEGRATION.md](INTEGRATION.md).

Only `POST` is accepted. Any other method, or any other path under `/api/webhooks/`, returns 404 `NOT_FOUND`, except the direct calls under the same address: `…/socialsell/payments/*` (section 10) and `…/socialsell/attachments` (section 11). The one other route is `GET /api/webhooks/metrics`, for monitoring, not for SocialSell.

## 2. Registering an installation

An installation is one SocialSell deployment that sends for one company. There is no self-registration: a CareBridge user with the **Manage settings** permission creates it.

1. **Settings → Companies → Add company**, then enter the company's name.
2. On that company, click **Add installation**. Give it a name such as "SocialSell production", and a limit in requests a minute (default 300).
3. CareBridge shows two values **once**:

   | Value | Format | Example length |
   |---|---|---|
   | Installation key | `cb_` + 18 lowercase hex characters + `.` + 43 base64url characters | 65 |
   | Signing secret | `cbs_` + 43 base64url characters | 47 |

   The part before the dot (`cb_…`) is the key ID, which the screen keeps showing so you can tell keys apart. The rest cannot be recovered. If it is lost, create a new key.

4. Store both on SocialSell's server, for example:

   ```
   CAREBRIDGE_WEBHOOK_URL=https://<carebridge address>/api/webhooks/socialsell
   CAREBRIDGE_KEY=cb_…
   CAREBRIDGE_SIGNING_SECRET=cbs_…
   ```

Never put them in browser or mobile code, and never reuse one installation's values for another.

The same can be done through CareBridge's own API by a signed-in administrator: `POST /api/companies`, then `POST /api/companies/:id/installations` (see [API.md](API.md)). That API uses CareBridge staff sessions, so SocialSell cannot call it.

### Managing keys

| Action | Where | Effect |
|---|---|---|
| **New key** | Next to the installation | Issues a new key and secret. The old key stops at once, or keeps working for 24 hours or 7 days, as chosen |
| **Revoke** | Next to a key | That key stops at once |
| **Disable** | Installation or company | Requests are refused with 403 until enabled again |
| **Edit** | Installation | Name and requests a minute |

A new key belongs to the same installation, so customers, tickets and duplicate detection carry on unchanged.

## 3. Authentication and signature

Every request needs the key and a signature. The company is decided only by the key; nothing in the body can choose it.

How to compute the signature:

1. Serialise the event to JSON. These exact bytes become the body; do not change them after signing.
2. `timestamp` = current Unix time in whole seconds, as a 10-digit decimal string.
3. `message` = `timestamp` + `.` + body bytes.
4. `signature` = `v1=` + lowercase hex of HMAC-SHA256(key = signing secret as UTF-8 bytes, data = `message`).

**Test vector** to check your code. It is not a real secret.

| Input | Value |
|---|---|
| Signing secret | `cbs_test_secret_do_not_use_0123456789abcdefghijk` |
| Timestamp | `1796774400` |
| Body | `{"id":"evt_example_0001","type":"connection.test","data":{}}` |
| Signature | `v1=9490a4c982fe1ac650b460a14ed9040be5be86bda974c8e22031faa173f47657` |

What CareBridge checks:

- The key matches its stored SHA-256 hash, and is not revoked or expired.
- The timestamp is within **300 seconds** of CareBridge's clock, in either direction. Keep SocialSell's clock synchronised.
- The signature matches exactly, compared in constant time. Uppercase hex fails.
- The installation and its company are enabled.

Every failure of the first three gives the same 401, so the response never reveals which part was wrong. A request that is resent unchanged after 5 minutes fails the timestamp check. Sign each attempt again.

## 4. Request headers

| Header | Required | Value |
|---|---|---|
| `Content-Type` | yes | `application/json` (`; charset=utf-8` is accepted) |
| `Authorization` | yes | `Bearer <installation key>` |
| `X-CareBridge-Timestamp` | yes | 10-digit Unix seconds |
| `X-CareBridge-Signature` | yes | `v1=<64 lowercase hex characters>` |
| `Content-Encoding` | no | Must be absent. Compressed bodies are refused with 415 |

Header names are not case-sensitive. The body is at most **64 KB** (65,536 bytes), and must be UTF-8 JSON. Use HTTPS in production.

## 5. Payloads

Every body has exactly three fields:

```json
{ "id": "<event ID>", "type": "<event type>", "data": { } }
```

Every object is strict: **a field that is not listed is refused with 400**, at every level. That includes a company or installation ID. Text fields are trimmed, so a field of only spaces counts as empty.

### connection.test

Checks the key, signature and clock. It is queued like any event, then marked done; nothing is created.

```json
{
  "id": "evt_0f6b1c2e-test-0001",
  "type": "connection.test",
  "data": {}
}
```

### ticket.created

```json
{
  "id": "evt_7d1e9c40-2b6a-4c55-9f0e-3a8b1d2c4e01",
  "type": "ticket.created",
  "data": {
    "ticketId": "4821",
    "requester": {
      "id": "user-77",
      "name": "Leena Thomas",
      "email": "leena@example.com",
      "phone": "+91 98450 11000"
    },
    "subject": "Orders are not syncing",
    "description": "Since this morning no new orders appear in my dashboard.",
    "category": "BUG",
    "priority": "HIGH",
    "module": "Orders"
  }
}
```

| Field | Required | Rule |
|---|---|---|
| `ticketId` | yes | SocialSell's ticket ID, 1 to 100 characters. Unique within the installation |
| `requester.id` | yes | SocialSell's user ID, 1 to 100 characters |
| `requester.name` | yes | 1 to 160 characters |
| `requester.email` | yes | Valid address, up to 254 characters. Stored lower-case |
| `requester.phone` | no | Up to 40 characters |
| `subject` | yes | 1 to 200 characters |
| `description` | yes | 1 to 20,000 characters |
| `category` | no | `SUPPORT` (default), `BUG`, `FEATURE_REQUEST`, `CUSTOM_DEVELOPMENT`, `INTEGRATION`, `BILLING`, `TRAINING`, `OTHER` |
| `priority` | no | `LOW`, `NORMAL` (default), `HIGH`, `URGENT` |
| `module` | no | Up to 100 characters |
| `requestType` | no | `TECHNICAL_SUPPORT`, `SERVICE_REQUEST` or `UPDATE_REQUEST`. Left out, CareBridge works it out (see [Request types](#request-types)). Also accepted by `ticket.updated` |
| `serviceId` | no | The catalogue service the customer chose: the `service.id` of `service.updated` (section 9) |
| `customService` | no | `{ "name", "description" }` for **Other / Custom Service**: name 1 to 160 characters, description up to 5,000 (optional). Not together with `serviceId` |
| `service` | no | The same choice as one object, the way SocialSell sends it: `{ "kind": "catalogue", "id", "name" }` (`id` is the `service.id` above) or `{ "kind": "custom", "name", "description" }`. Send only one of `service`, `serviceId` and `customService` |

**The requested service** works the same on tickets and update requests. Staff see it on the ticket and start the final quotation (a proposal) from it. A price is never accepted here: a `price` field is refused with 400. A catalogue service's fixed price is charged from CareBridge's own catalogue (docs/PAYMENTS.md section 20); anything else is priced by staff in a quotation. A `serviceId` CareBridge no longer has is left out; the ticket is still created.

```json
"customService": { "name": "Loyalty wallet", "description": "Customers collect points on every order." }
```

Result, checked: ticket `SS-2026-00001`, status New, source SocialSell. The first time a `requester.id` appears, a customer is created in that company with this name, email and phone. **Later events do not update the customer's details.**

### ticket.updated

Sent when the ticket is edited in SocialSell. `data` holds **every** editable field with its current value, not only the changed ones.

```json
{
  "id": "6a1d2f0e-6a8f-4f0f-9d65-2f6f3c1c9b11",
  "type": "ticket.updated",
  "data": {
    "ticketId": "4821",
    "subject": "Orders are not syncing from Instagram",
    "description": "Since this morning no Instagram orders appear in my dashboard.",
    "category": "INTEGRATION",
    "priority": "URGENT",
    "module": "Orders",
    "updatedAt": "2026-12-10T09:41:07.512Z"
  }
}
```

| Field | Required | Rule |
|---|---|---|
| `ticketId` | yes | The `ticketId` sent in `ticket.created` |
| `subject`, `description` | yes | As in `ticket.created` |
| `category`, `priority` | yes | Same values as in `ticket.created`; no default here |
| `module` | yes | Up to 100 characters; `""` for none |
| `service`, `serviceId`, `customService` | no | As in `ticket.created`. Leave all out to keep what is there; send one to replace it, or `null` to remove it |
| `updatedAt` | yes | ISO 8601 time of the edit in SocialSell |

- The subject, description, category, priority and module are overwritten. The history shows "details updated" and "priority changed", by the customer.
- It is ignored if `updatedAt` is not later than the last edit applied, or if the ticket was deleted.
- `requester` is not sent and cannot change.

### ticket.deleted

Sent when the ticket is deleted in SocialSell.

```json
{ "id": "0c9f4b52-3f1e-4a4c-8a3e-77b0f5f7e2d4", "type": "ticket.deleted", "data": { "ticketId": "4821", "deletedAt": "2026-12-10T09:52:44.090Z" } }
```

A soft delete. The ticket keeps its number, conversation, notes and history. It leaves the ticket lists, queue counts, dashboard, reports and the customer's page, and appears under **Tickets → Deleted in SocialSell**. It still opens, read-only: replies, status, priority, assignment and edits answer 409 `TICKET_DELETED`; internal notes can still be added. A repeat does nothing.

Neither event sends an update back to SocialSell.

Both events find the ticket by installation and `ticketId` only, so they never reach another installation's ticket. One that arrives before its `ticket.created` has been processed waits for it, like a reply.

### ticket.reply.created

The requester's reply on a ticket or an update request, or one from SocialSell's own support team (see below). Same shape as the replies CareBridge sends back (section 9).

```json
{
  "id": "6f0f3c1a-2b6e-4f43-9d0e-6b1b8a7c2d11",
  "type": "ticket.reply.created",
  "data": {
    "ticketId": "4821",
    "reply": {
      "id": "b3d5e0a2-6c1f-4f7e-9a51-2d8c7e4f1a90",
      "message": "We are on Shopify Advanced, about 300 orders a day.",
      "createdAt": "2026-12-10T11:08:31.512Z",
      "author": { "id": "user-1", "name": "Sam", "email": "sam@shop.test" }
    }
  }
}
```

| Field | Rule |
|---|---|
| `ticketId` | The `ticketId` of the ticket's `ticket.created` |
| `reply.id` | 1 to 100 characters. The same `reply.id` on one ticket is only added once, whatever the event ID |
| `reply.message` | 1 to 20,000 characters; line breaks allowed. Anything that looks like a key or password is removed |
| `reply.createdAt` | ISO 8601 with offset. Kept as the reply's time (never later than when it arrives) |
| `reply.author` | `id`, `name`, `email`. `author.id` must be the `requester.id` that created the ticket; otherwise the event fails |
| `reply.authorRole` | Optional. `"customer"` (the default, also when left out) or `"support"`; anything else is a 400 |

`data` and `data.reply` accept only these keys: anything else is a 400.

- Added to the conversation as the customer, with the activity "Customer replied" and a notification to the assignee.
- A ticket that is **Waiting for customer** goes back to **Under review** (or **In progress** if it is assigned). A **Completed**, **Closed** or **Rejected** ticket is reopened, so the reply is never lost.
- Never sent back to SocialSell. A status change it causes is reported in section 9 as usual, with `updatedBy.type` `customer`.

#### Replies from SocialSell's support team

With `"authorRole": "support"` the reply was written by an administrator in SocialSell, who is the `author`:

```json
"reply": {
  "id": "0c7d6a1e-3a52-4a0e-8f0b-5d1f2f9f7a11",
  "message": "Please reconnect Instagram and tell us.",
  "createdAt": "2026-12-28T09:12:03.120Z",
  "author": { "id": "admin-1", "name": "Asha", "email": "asha@socialsell.test" },
  "authorRole": "support"
}
```

- `author.id` need not be the requester. The ticket must still be this installation's own. `author.email` may be `""`; it is checked but not stored.
- Added to the conversation under the author's name, marked **SocialSell support**, with its own time. It counts as an answer to the customer (first response, and no longer waiting for a reply). The ticket's followers are notified, and the audit log keeps `author.id`.
- The ticket's status does not change. On a finished ticket the reply is still added, because the customer has already received it.
- Never sent back to SocialSell. The same `reply.id` is added once.

### Request types

SocialSell's request form is used for services and for changes alike, and both arrive with `module` **Update requests**. CareBridge therefore works out what each ticket is, and keeps it as `requestType`:

| What arrives | `requestType` |
|---|---|
| An explicit `requestType` | As sent |
| A chosen service: from the catalogue (also one CareBridge no longer has) or **Other / Custom Service** | `SERVICE_REQUEST` |
| `module` "Update requests" with category `CUSTOM_DEVELOPMENT` or `INTEGRATION` | `SERVICE_REQUEST` |
| `module` "Update requests", any other category | `UPDATE_REQUEST` |
| Anything else | `TECHNICAL_SUPPORT` |

A `ticket.updated` that changes the module, category or service works it out again, unless staff corrected the type in CareBridge.

### Update requests

SocialSell's **Request an update** requests use this same connection: the same receiver, installation key, signing secret and Update URL. There is no second installation.

- A request arrives as an ordinary `ticket.created` with `module` **Update requests** and its own `ticketId` (the request's UUID). It becomes a ticket like any other.
- Staff find open ones under **Tickets → Service requests** and **Tickets → Update requests**. Each tab appears once there is one. `GET /tickets?requestType=UPDATE_REQUEST` lists one type; `?module=Update%20requests` still lists everything raised with the form.
- An update request costs nothing by itself. Additional work is charged only through an accepted quotation or a fee the customer approved.
- Edits arrive as `ticket.updated`, and the requester's replies as `ticket.reply.created`.
- Staff replies, status changes, assignment, closing and reopening go back through section 9, with `externalTicketId` set to the request's UUID. SocialSell applies them to the request.

### Other events

| `type` | `data` | Notes |
|---|---|---|
| `ticket.reply_added` | `ticketId`, `replyId` (1 to 100), `requesterId`, `body` (1 to 20,000) | Added to the conversation as the customer. The same `replyId` on one ticket is only added once. Fails if the ticket is closed: send `ticket.reopened` first |
| `ticket.closed` | `ticketId`, `requesterId` | Does nothing if it is already closed |
| `ticket.reopened` | `ticketId`, `requesterId` | Does nothing if it is still open |

`requesterId` must be the `requester.id` that created the ticket; otherwise the event fails.

### Proposal responses

The customer's response to a proposal CareBridge delivered with `proposal.sent` (section 9), in the bodies SocialSell sends (SocialSell `docs/carebridge-proposals.md` section 3). `proposalId` is CareBridge's ID from that event.

| `type` | `data` | What CareBridge does |
|---|---|---|
| `proposal.viewed` | `proposalId`; optional `viewedAt`, `viewedBy` (`id`, `name`, `email`) | Records "Customer viewed proposal" in its history, by `viewedBy.name`, once per sending. Changes nothing else |
| `proposal.accepted` | `proposalId`; optional `decision` (`ACCEPTED`), `decidedAt`, `decidedBy`, `note` (up to 2,000) | Proposal **Accepted** (as the customer); its ticket moves from Proposal Sent or Awaiting Approval to **In Progress**; staff are notified; the note is added to the history |
| `proposal.rejected` | `proposalId`; optional `decision` (`REJECTED`), `decidedAt`, `decidedBy`, `note` (the reason, up to 2,000) | Proposal **Rejected**; its ticket returns to **Under Review** unless another proposal on it is still with the customer; the reason is added to the history |

Every action may also repeat the proposal as the customer saw it, and name the ticket: `ticketId` (SocialSell's ticket or request ID, left out for a proposal without a ticket), `requesterId`, `proposalNumber`, `version`, `title`, `description`, `currency`, `amount`. Any other field is refused (`400`).

- Each is answered `202` and processed in the background, in order per proposal, like every other event.
- Sending the same decision again changes nothing.
- **Refused for good** (the event is marked failed and not retried):
  - a proposal not sent to this installation's customer, or never sent: `PROPOSAL_NOT_FOUND`
  - another ticket's or another person's proposal (`ticketId` or `requesterId` does not match): `NOT_OWNER`
  - a decision on a proposal that is no longer **Sent** (withdrawn, cancelled, or already decided, also by staff): `PROPOSAL_NOT_OPEN`
  - a decision on a price or currency the proposal no longer has (it was changed and sent again meanwhile): `PROPOSAL_CHANGED`. SocialSell already has the new version.
- `note` goes through the same key and password removal as ticket text.

### Answers to an additional fee

The customer's answer to a fee staff added (`kind: ADDITIONAL` in `ticket.fee.updated`). CareBridge collects such a fee only once it is approved.

| `type` | `data` | What CareBridge does |
|---|---|---|
| `ticket.fee.approved` | `ticketId` (SocialSell's), `requesterId`, `feeId`; optional `amount`, `currency` (as shown to the customer), `decidedAt`, `decidedBy`, `note` | The fee is approved and joins the balance; whoever added it is notified |
| `ticket.fee.declined` | the same | The fee is never charged (`status: CANCELLED`, `approval: DECLINED`). Staff can add another |

- Sending the same answer again changes nothing.
- **Refused for good:** `FEE_NOT_FOUND`; `NOT_OWNER`; `FEE_CHANGED` (another amount than the fee's); `FEE_CANCELLED`; `FEE_PAID` (declining a paid fee); `FEE_NOT_DECLINABLE` (the fixed price goes with the request).
- A SocialSell without these events keeps working: when the customer pays that one fee, choosing to pay it is recorded as the approval.

### What must never be sent

Only what the customer submitted, plus their name, email and phone. Never SocialSell passwords, social-media tokens, AI keys, product catalogues or conversations. Unknown fields are refused. Text that looks like a known key format, or follows `password:`, `api key=`, `secret:` and similar, is replaced before storage. That check is a safety net for common formats, not a guarantee.

## 6. Responses

These bodies were captured from real requests.

**Accepted.** HTTP 202 means stored durably, not yet processed:

```json
{"status":"accepted","eventId":"evt_7d1e9c40-2b6a-4c55-9f0e-3a8b1d2c4e01","duplicate":false}
```

**Already received.** Also 202; treat it as success:

```json
{"status":"accepted","eventId":"evt_7d1e9c40-2b6a-4c55-9f0e-3a8b1d2c4e01","duplicate":true}
```

**Failures** all have the form `{"error":{"code":"…","message":"…"}}`, sometimes with `details`.

| HTTP | Code | Real example message | Retry? |
|---|---|---|---|
| 400 | `VALIDATION` | `data.subject: Invalid input: expected string, received undefined`, with `"details":{"data.subject":"…"}` | No. Fix the event |
| 400 | `VALIDATION` | `data: Unrecognized key: "companyId"` | No |
| 400 | `VALIDATION` | `id: must be 8 to 100 letters, digits or . _ : -` | No |
| 400 | `INVALID_JSON` | `The body is not valid JSON.` | No |
| 401 | `INVALID_CREDENTIALS` | `The key, timestamp or signature is missing or invalid.` | No. Check the key, secret, signing code and clock |
| 403 | `INSTALLATION_DISABLED` | `This installation has been disabled in CareBridge.` | Not until it is re-enabled |
| 409 | `EVENT_ID_REUSED` | `This event ID was already used for different content.` | No |
| 413 | `TOO_LARGE` | `The request is too large.` | No |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | `Send JSON with Content-Type: application/json.` | No |
| 422 | `UNKNOWN_EVENT` | `Unknown event type "customer.upserted".` | No |
| 429 | `RATE_LIMITED` | `This installation may send 300 requests a minute. Wait, then retry.` Header `Retry-After` | Yes, after `Retry-After` seconds |
| 503 | `UNAVAILABLE` | `The event could not be stored. Send it again shortly.` Header `Retry-After: 5` | Yes |
| other 5xx, timeout, network error | | | Yes |

Checks run in this order, and the first failure is returned:

1. Key format, timestamp, signature header present (401).
2. Body size and content type (413, 415).
3. Key, revocation and signature (401).
4. Installation enabled (403).
5. Rate limit (429).
6. JSON and fields (400, 422).
7. Storage (409, 503).

So a badly signed request gets 401 whatever its content.

**Rate limit:** each installation may make up to its limit in requests (300 by default) at once, refilling steadily over a minute. Every authenticated request counts, including invalid ones. `Retry-After` is 60 ÷ limit, rounded up, and at least 1.

**On retrying:** use the same `id` and the same content, with a new timestamp and signature, waiting longer each time (for example 5 s, 10 s, 20 s, up to an hour). SocialSell should save each event in its own database and send it from a background job. Otherwise an event created while CareBridge is unreachable is lost.

## 7. Event IDs and duplicates

- `id` is chosen by SocialSell: 8 to 100 characters from `A–Z a–z 0–9 . _ : -`. A UUID with a prefix works well. Create it once per event and store it with the event.
- It must be unique **within the installation**. Other installations, even of the same company, have their own ID space.
- A repeat of an `id` with the same content returns 202 with `"duplicate": true` and has no further effect. "Same content" compares the validated `type` and `data`, so whitespace, key order and formatting do not matter.
- A repeat with different content returns 409 `EVENT_ID_REUSED` and changes nothing.
- Simultaneous copies are safe: one is stored, the others wait for it and get `"duplicate": true`.
- Event IDs are remembered for **30 days** after processing (failed ones for 90). After that, a resent old ID is treated as new. A resent `ticket.created` still does not create a second ticket, because `ticketId` is unique per installation. A resent `ticket.reply_added` or `ticket.reply.created` is still added only once, because the reply ID is unique per ticket. A resent `ticket.closed` or `ticket.reopened` would be applied again. A resent `ticket.updated` changes nothing unless its `updatedAt` is later than the last edit applied, and a resent `ticket.deleted` does nothing.

## 8. Background processing and retries

```
SocialSell ─▶ API server: check key, signature, limit, fields ─▶ store event ─▶ 202
                                                                      │
                                         worker ◀── queue (PostgreSQL)┘
                                           └─▶ customer, ticket, reply ─▶ event marked done (same transaction)
```

- The event is committed to PostgreSQL before 202 is sent. If storing fails, SocialSell gets 503, never 202.
- Workers take events with row locks, so any number can run without taking the same one. A taken event is leased for 2 minutes. If the worker dies, another takes it over when the lease ends.
- The ticket, reply or status change and the "done" mark commit together. A crash leaves both or neither, so nothing is applied twice.
- Events about the same `ticketId` are processed in the order received. A `ticket.created` may overtake, so a reply that arrives before its ticket waits for it.
- Once processed, the event's content is removed from the queue; the ticket holds it from then on.

| Outcome | When | What happens |
|---|---|---|
| Done | Succeeded | Finished |
| Retried | Ticket not found yet, or an unexpected error such as the database being unavailable | Tried again after 5 s, 10 s, 20 s… doubling up to 1 hour, ±20%. 12 attempts in all, over about 2½ hours |
| Failed at once | Cannot succeed: `requesterId` (or a reply's `author.id`) is not the ticket's owner, `ticketId` already belongs to another requester, a reply to a closed ticket, or a reply, close or reopen on a ticket deleted in SocialSell | Not retried |
| Failed after retries | 12 attempts used | Not retried |

Failed events stay for 90 days under **Settings → Webhook activity** in CareBridge, with the reason, and an administrator can retry them. **SocialSell is not told**: a 202 followed by a failure is only visible in CareBridge.

A reply waiting for a ticket that never arrives holds back later events for that ticket until it fails, after about 2½ hours.

## 9. Updates back to SocialSell

CareBridge sends staff replies, assignments and status changes to **the installation that created the ticket**, and to no other. This uses the same signing secret as the inbound webhook.

### Setting it up

1. In CareBridge: **Settings → Companies**, then **Edit** on the installation. Enter its **Update URL**, for example `https://shop.example.com/api/carebridge/updates`.
   - It must be `https` in production. Plain `http` and private addresses are allowed only while `ALLOW_PRIVATE_WEBHOOKS` is on, which is the default outside production.
   - Do not put a username or password in the URL.
2. Click **Send test**. CareBridge sends a signed `connection.test` straight away and shows what came back.

Leaving the URL empty stops updates. **Changes made while it is empty are never sent**, even after a URL is added. Changes made while the installation or company is disabled are held, and sent once it is enabled again.

### Request

`POST <update URL>`, with these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `CareBridge-Webhooks/1` |
| `X-CareBridge-Event` | The event type, the same as `type` in the body |
| `X-CareBridge-Event-Id` | The event ID, the same as `id` in the body. Use it to ignore repeats |
| `X-CareBridge-Delivery` | ID of this delivery in CareBridge, for support |
| `X-CareBridge-Attempt` | `1` on the first try, then `2`, `3`… |
| `X-CareBridge-Timestamp` | Unix seconds when this attempt was signed |
| `X-CareBridge-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<body>`, keyed with the installation's signing secret |

The signature is calculated exactly as in [section 3](#3-authentication-and-signature), in the other direction. One difference: while an old key is still allowed after **New key**, the header carries **one value per usable key, newest first**, separated by `, `:

```
X-CareBridge-Signature: v1=<with the new secret>, v1=<with the old secret>
```

Accept the request if any value matches your secret. Reject it if the timestamp is more than 300 seconds from your clock. A revoked key is never used.

The body:

```json
{ "id": "<event ID>", "type": "<event type>", "createdAt": "<ISO 8601>", "sequence": "<number as a string>", "data": { } }
```

- `id` is a UUID, unique per event. It stays the same on every retry, and so does the whole body.
- `createdAt` is when the change happened in CareBridge.
- `sequence` increases with every event CareBridge records. It has gaps, because other events share the counter. Compare numerically.
- The order of keys inside `data` is not fixed. Parse the JSON, and verify the signature against the raw bytes received.
- **Every event** carries `ticketId` (CareBridge's ID), `ticketNumber` (such as `SS-2026-00001`), `externalTicketId` (the `ticketId` SocialSell sent in `ticket.created`) and `status` (the ticket's status after this change).
- `…By` fields say who made the change: `type` is `agent` (CareBridge staff), `customer` (including changes SocialSell itself sent) or `system`, plus a display `name`.

### Events

| `type` | Sent when | Extra fields in `data` |
|---|---|---|
| `ticket.reply.created` | Staff reply to the customer | `reply: { id, message, createdAt, responder: { type: "agent", name } }` |
| `ticket.status.updated` | Any status change, including the ones below | `previousStatus`, `newStatus`, `updatedAt`, `updatedBy` |
| `ticket.assigned` | Assigned or reassigned to someone | `assignee: { id, name }`, `assignedAt`, `assignedBy` |
| `ticket.closed` | It moves from open to finished: `COMPLETED`, `REJECTED` or `CLOSED` | `resolution: { outcome, summary }`, `closedAt`, `closedBy` |
| `ticket.reopened` | It moves from finished back to open | `previousStatus`, `reopenCount`, `reopenedAt`, `reopenedBy` |
| `connection.test` | **Send test** is clicked | none: `data` is `{}` and `sequence` is `"0"` |
| `proposal.sent` | Staff click **Send to customer** (also after an edit), or **Send again to SocialSell** | the proposal (below), `sentBy` |
| `proposal.withdrawn` | A sent proposal is moved back to draft or cancelled before the customer decided | `proposalId`, the ticket fields and `requesterId` (below), `withdrawnAt`, `withdrawnBy` |

- **Statuses:** `NEW`, `UNDER_REVIEW`, `ASSIGNED`, `IN_PROGRESS`, `WAITING_FOR_CUSTOMER`, `PROPOSAL_SENT`, `AWAITING_APPROVAL`, `COMPLETED`, `REJECTED`, `CLOSED`. CareBridge's own Fixed and Reopened are sent as `IN_PROGRESS`, or `UNDER_REVIEW` while nobody is assigned; a change that looks the same outside is not sent as `ticket.status.updated`.
- **Closing and reopening:** each sends `ticket.status.updated` first, then `ticket.closed` or `ticket.reopened`.
  - Correcting the resolution of a finished ticket sends `ticket.closed` again with the new `resolution` and the original `closedAt`.
  - Moving from `COMPLETED` to `CLOSED` sends only `ticket.status.updated`.
  - A customer reply to a `COMPLETED` ticket reopens it, which sends both.
- **Assignment:** assigning a `NEW` ticket also moves it to `ASSIGNED`, so `ticket.status.updated` arrives just before `ticket.assigned`.
- **Proposals:** they go to the customer's own installation, in the fields SocialSell's receiver requires (SocialSell `docs/carebridge-proposals.md` section 2):
  - `proposalId` (CareBridge's ID; SocialSell keeps one proposal per ID, so sending again never adds a second), `proposalNumber`, `requesterId` (the person's `requester.id`)
  - For a ticket that came from this installation: `ticketId`, `ticketNumber`, `externalTicketId`. Any other proposal has `standalone: true` and none of the three: it is for the person in `requesterId`, and SocialSell shows it to that person only (SocialSell migration `047_standalone_proposals.sql` or later; an older SocialSell answers `200` but does not show it).
  - A ticket can be added to a standalone proposal, or taken off, while it is a draft. It is sent again under the same `proposalId`, so SocialSell still has one.
  - Once a proposal is decided, SocialSell keeps that decision for its `proposalId`. A revised offer is therefore a new proposal with its own ID. If staff had recorded the decision, the old one is sent as `proposal.withdrawn` when the new version is made.
  - `title`, `description`, `currency` (3 letters), `amount` (the final price as a decimal string, e.g. `"1500.00"`), `delivery.estimatedDays` (left out when there is none), `service` (the name of the catalogue or custom service, or `null`), `serviceId` (the catalogue service's ID, or `null`), `customService` (`{ "name" }`, or `null`), `sentAt`
  - A proposal needs a price and a description to be sent to SocialSell; **Send to customer** says so otherwise and changes nothing.
  - A decision staff record, In progress and Delivered are sent as `proposal.status.updated` (see "Later proposal events, estimates and payments"). A customer decision the other way afterwards is refused (`PROPOSAL_NOT_OPEN`).
  - Internal notes are never included. Customers added in CareBridge itself have no installation, so nothing is sent for their proposals.
  - **Send again to SocialSell** (`POST /api/proposals/:id/resend`, on a Sent proposal that has not reached SocialSell) queues a fresh `proposal.sent` with the current details. Earlier copies still being retried are marked failed ("Replaced by a new copy") so they no longer hold it up. Use it for proposals marked as sent before they were delivered to SocialSell.
- **Never sent:**
  - internal notes
  - attachments
  - priority and category changes
  - unassignment
  - the customer's own replies
  - `ticket.created`
  - anything about tickets staff created in CareBridge, because they have no installation

These are real requests, captured on 9 December 2026. Only the `data` key order is as received.

`ticket.reply.created`:

```http
POST /carebridge/updates HTTP/1.1
Content-Type: application/json
User-Agent: CareBridge-Webhooks/1
X-CareBridge-Event: ticket.reply.created
X-CareBridge-Event-Id: fa59afef-6382-46b6-8343-65ce7ce2783b
X-CareBridge-Delivery: 965e68a8-364c-4c85-9d7e-a89b6b33ce90
X-CareBridge-Attempt: 1
X-CareBridge-Timestamp: 1796794411
X-CareBridge-Signature: v1=e1ce1a09bc10a31941266596dc76ea4ced073e7ac41580f090737280734976e7

{
  "id": "fa59afef-6382-46b6-8343-65ce7ce2783b",
  "type": "ticket.reply.created",
  "createdAt": "2026-12-09T05:33:31.564Z",
  "sequence": "7",
  "data": {
    "reply": {
      "id": "d6f0ce84-90db-4533-9cb5-b0631199e30e",
      "message": "Thanks Leena. We found the cause and are fixing it now.",
      "createdAt": "2026-12-09T05:33:31.548Z",
      "responder": { "name": "Anita Rao", "type": "agent" }
    },
    "status": "ASSIGNED",
    "ticketId": "113e367b-a7ba-472a-8f74-fd8343576f9c",
    "ticketNumber": "SS-2026-00001",
    "externalTicketId": "4821"
  }
}
```

`ticket.status.updated`:

```json
{
  "id": "7615590e-1fcf-4e59-8ce4-0bc2b346b81b",
  "type": "ticket.status.updated",
  "createdAt": "2026-12-09T05:33:31.587Z",
  "sequence": "9",
  "data": {
    "status": "COMPLETED",
    "ticketId": "113e367b-a7ba-472a-8f74-fd8343576f9c",
    "newStatus": "COMPLETED",
    "updatedAt": "2026-12-09T05:33:31.587Z",
    "updatedBy": { "name": "Anita Rao", "type": "agent" },
    "ticketNumber": "SS-2026-00001",
    "previousStatus": "ASSIGNED",
    "externalTicketId": "4821"
  }
}
```

`ticket.assigned`:

```json
{
  "id": "ff5de6d8-efd4-4636-a4b9-e9646f9c4d2e",
  "type": "ticket.assigned",
  "createdAt": "2026-12-09T05:33:31.529Z",
  "sequence": "5",
  "data": {
    "status": "ASSIGNED",
    "assignee": { "id": "bdff5041-b6e6-4374-80e1-1bede6996e75", "name": "Anita Rao" },
    "ticketId": "113e367b-a7ba-472a-8f74-fd8343576f9c",
    "assignedAt": "2026-12-09T05:33:31.529Z",
    "assignedBy": { "name": "Anita Rao", "type": "agent" },
    "ticketNumber": "SS-2026-00001",
    "externalTicketId": "4821"
  }
}
```

`ticket.closed`:

```json
{
  "id": "b9cccbc2-c798-47c7-ad60-434de7b90fd6",
  "type": "ticket.closed",
  "createdAt": "2026-12-09T05:33:31.587Z",
  "sequence": "10",
  "data": {
    "status": "COMPLETED",
    "closedAt": "2026-12-09T05:33:31.587Z",
    "closedBy": { "name": "Anita Rao", "type": "agent" },
    "ticketId": "113e367b-a7ba-472a-8f74-fd8343576f9c",
    "resolution": {
      "outcome": "COMPLETED",
      "summary": "Order sync restored in release 4.2. Missing orders were re-imported."
    },
    "ticketNumber": "SS-2026-00001",
    "externalTicketId": "4821"
  }
}
```

`ticket.reopened`:

```json
{
  "id": "ba4f4574-890d-4a98-b3d4-95837eae29b6",
  "type": "ticket.reopened",
  "createdAt": "2026-12-09T05:33:31.614Z",
  "sequence": "13",
  "data": {
    "status": "IN_PROGRESS",
    "ticketId": "113e367b-a7ba-472a-8f74-fd8343576f9c",
    "reopenedAt": "2026-12-09T05:33:31.614Z",
    "reopenedBy": { "name": "Anita Rao", "type": "agent" },
    "reopenCount": 1,
    "ticketNumber": "SS-2026-00001",
    "previousStatus": "COMPLETED",
    "externalTicketId": "4821"
  }
}
```

`connection.test`:

```json
{ "id": "3d07d8b0-e433-46b9-8311-d67370f8ba8a", "type": "connection.test", "createdAt": "2026-12-09T05:33:31.627Z", "sequence": "0", "data": {} }
```

### Later proposal events, estimates and payments

All go only to the customer's own installation, carry the same proposal references as `proposal.sent` (`proposalId`, `requesterId`, and `ticketId`/`ticketNumber`/`externalTicketId` when the proposal is for that installation's ticket), and never internal notes.

| Event | When | `data` besides the references |
|---|---|---|
| `proposal.status.updated` | Staff change a sent proposal's status after the customer could see it: a decision they record for the customer, `IN_PROGRESS`, `DELIVERED`, or `CANCELLED` after a decision. The customer's own decision made in SocialSell is not echoed. A sent proposal cancelled before a decision is `proposal.withdrawn` as before | `previousStatus`, `status`, `updatedAt`, `updatedBy` |
| `proposal.deleted` | The proposal was deleted (archived) in CareBridge; one the customer could see is first sent as `proposal.withdrawn`, which SocialSell acts on | `deletedAt`, `deletedBy` |
| `proposal.payment.updated` | A Razorpay payment for it started, succeeded, failed or was refunded | `payment`: `{ id, provider: "razorpay", status: PENDING / SUCCESSFUL / FAILED / REFUNDED, amount, currency, orderId, paymentId, refundedAmount, failureReason, paidAt, failedAt, refundedAt, updatedAt }`. Apply only when `updatedAt` is newer than what you have |
| `ticket.estimate.updated` | **No longer sent.** Staff cannot make indicative estimates any more; the proposal is the only quotation. Copies already received can stay | `ticketId`, `ticketNumber`, `externalTicketId`, `status`, `estimate`: `{ indicative: true, amount, currency, note, updatedAt, updatedBy }` or `null` when removed. Not a quote or an amount to pay |
| `ticket.fee.updated` | A fee on the ticket was added, approved, declined or cancelled, or its charging changed | `ticketId`, `ticketNumber`, `externalTicketId`, `status`, `fee`: `{ id, number, name, description, amount, currency, status: OPEN / CANCELLED, kind: FIXED_PRICE / ADDITIONAL, serviceId, approval: PENDING / APPROVED / DECLINED, approvedAt, includedIn: { proposalId, proposalNumber } or null, appliedAt, appliedBy: { type: "agent" or "system", name }, cancelledAt, updatedAt }`. `status` is what to act on: an unpaid fee that is not charged now (part of a quotation, or its request was rejected) is `CANCELLED`, and `OPEN` again if that changes. Apply only when `updatedAt` is newer |
| `ticket.fee.payment.updated` | A payment for a ticket fee started, succeeded, failed or was refunded | `ticketId`, `ticketNumber`, `externalTicketId`, `status`, `feeId`, `feeNumber`, `payment` (as in `proposal.payment.updated`). Does not change the ticket's status |

Every `payment` object (proposal or fee) is `{ id, provider, mode, status, amount, currency, orderId, paymentId, combined (one of several charges paid with this order), method, bank, refundedAmount, failureReason, paidAt, failedAt, refundedAt, updatedAt }`. `method` is `upi`, `card`, `netbanking`, `wallet` (or another Razorpay method), `bank` the bank code for net banking; no card or account details exist to send.

### Service catalogue

CareBridge is the master catalogue. It is the same for every company, so each change goes to every active installation with an Update URL. These events carry no customer, ticket or proposal.

| Event | When |
|---|---|
| `service.updated` | A service was added, changed, activated or deactivated; an Admin clicked **Services → Service catalogue → Sync to SocialSell**; or the installation started receiving updates (new Update URL, or switched on again), which sends the whole catalogue |
| `service.deleted` | A service was deleted (only possible while no proposal or ticket uses it). `serviceId` and `deletedAt` are at the top level and inside `service`; `isActive` is `false`. It also waits for an installation that knew the service and is switched off; one that was given up on is sent again by **Sync to SocialSell** |

```json
{ "service": { "id": "5a3b…", "name": "Chatbot setup", "description": "A bot for orders", "category": "Automation", "basePrice": "15000.00", "price": "15000.00", "currency": "INR", "estimatedDays": 7, "deliveryDays": 7, "isActive": true, "updatedAt": "2026-12-28T09:12:44.120Z", "deletedAt": null } }
```

- Every event has every field with its current value. `basePrice` is the fixed price as a decimal string, or `null` when it is priced per request; `estimatedDays` may be `null`; `price` and `deliveryDays` are their earlier names and always equal to them; `description` and `category` may be `""`.
- **Keep one record per `service.id`** and update it. Never match by name: names can change.
- **Apply an event only if `service.updatedAt` is the same as or newer than what you have.** The same time means it was sent again on purpose.
- With `isActive: false` (or `service.deleted`), stop offering the service, but keep it on what already refers to it.
- "Other / Custom Service" is SocialSell's own choice, not a catalogue record. It has no price.
- **Confirmation.** A catalogue update counts as delivered only when the 2xx answer says the service was saved: `{ "saved": true, "outcome": "service_added", "serviceId": "5a3b…" }` (SocialSell docs/carebridge-services.md, "Acknowledgement"). A plain `{ "received": true }` does not count.

  | Answer | CareBridge does |
  |---|---|
  | `2xx` with `saved: true` for that service, or `service_not_found` for a deletion | Marks it delivered ("Saved by SocialSell" in the log) |
  | `2xx` without `saved`, `saved: false`, or another `serviceId` | Tries again later, like a failed delivery |
  | `2xx` with `outcome: "older_update"` | Fails at once: SocialSell has a newer version |
  | `400` or `422` | Fails at once and tells the Admins: the same values would be refused again |
  | Anything else (`503 service_not_saved`, no answer, …) | Tries again later |

- **Old values are never replayed.** Whenever a service is queued, its earlier copies that failed or wait for a later retry are marked *Replaced*. **Retry** on a failed one sends the service as it is now, as a new event.
- **Services → Service catalogue** shows Admins how many of the current services SocialSell confirmed. Updates delivered before CareBridge read confirmations count as not confirmed; one **Sync to SocialSell** settles them.

## 10. Paying an accepted proposal or a ticket fee

CareBridge chooses the payment provider (mock or Razorpay, test or live; docs/PAYMENTS.md) and holds its secrets.
SocialSell never sees a secret. All five calls are signed exactly like events (installation key,
`X-CareBridge-Timestamp`, `X-CareBridge-Signature`), answered at once, and safe to repeat. Every body names exactly
one thing to pay: `proposalId` or `feeId` (CareBridge's ids), optionally `ticketId` (SocialSell's ticket id) and
`requesterId`. Both must belong to the calling installation's customer and ticket. Instead of one of them,
`"combined": true` with `ticketId` and `requesterId` means everything the customer can pay on that ticket now, with one
order. `balance` says what that is, and why when it is nothing (docs/PAYMENTS.md section 20).

| Call | Body (besides the proposal) | Answer |
|---|---|---|
| `POST /api/webhooks/socialsell/payments/order` | | The payment to open checkout with: `{ paymentId, status, provider: "mock" or "razorpay", mode: "test" or "live", keyId, checkoutOptions, orderId, providerPaymentId, amount, amountMinor, currency, kind: "proposal" or "fee", reference, proposalNumber or feeNumber, description, method, bank, failureReason, paidAt, updatedAt }`. `keyId` is the provider's public key. `checkoutOptions` is what to open the checkout with: for Razorpay `{ config: { display: { blocks, sequence, preferences } }, retry }` (merge into Checkout's options), for the mock `{ methods }`. One open order per proposal or fee; a retry after a failure gets the same order |
| `POST …/payments/verify` | `orderId`, `providerPaymentId`, `signature` (the checkout's result) | The payment as recorded. Recorded as paid only if the provider confirms the signature, order, amount and currency |
| `POST …/payments/status` | | `{ payment, balance }` (the latest payment, or `null`) |
| `POST …/payments/balance` | `ticketId` alone is enough | What is charged, paid and still to pay, and whether it can be paid now |
| `POST …/payments/mock-checkout` | `orderId`, `outcome: "success" or "failure"`, optionally `method` (one of the offered methods) and `bank` | Mock payments only, for a pending order. `success`: `{ outcome, result: { orderId, paymentId, signature } }` to send to `verify`. `failure`: `{ outcome, reason, payment }`, already recorded as failed |

Refusals: `409 REQUEST_REJECTED`, `PROPOSAL_NOT_ACCEPTED`, `PROPOSAL_DELETED`, `NO_AMOUNT`, `FEE_CANCELLED`, `TICKET_DELETED`, `ALREADY_PAID` (with the payment),
`PAYMENT_NOT_PENDING`, `PAYMENT_PROVIDER_CHANGED` (the settings changed since the order: start again),
`MOCK_PAYMENTS_OFF`; `400 METHOD_NOT_OFFERED`; `404 PROPOSAL_NOT_FOUND`, `FEE_NOT_FOUND`, `PAYMENT_NOT_FOUND`; `403 NOT_OWNER`; `400 INVALID_PAYMENT_SIGNATURE`;
`503 PAYMENTS_NOT_CONFIGURED`; `502` when the provider is unreachable.

Provider webhooks: `POST /api/webhooks/razorpay` (the address Razorpay is set up with; also
`/api/webhooks/payments/razorpay`) and `/api/webhooks/payments/mock`. Each provider checks its own signature on the
raw body; each event ID is applied once; events for orders CareBridge did not make are acknowledged and ignored.

Every change is sent to SocialSell as `proposal.payment.updated` or `ticket.fee.payment.updated` (its `payment`
carries `provider`, `mode`, `method` and `bank`). The proposal's or fee's amount, and the proposal's and ticket's
status, are never changed by a payment.

### What SocialSell must answer

| SocialSell answers | CareBridge does |
|---|---|
| Any `2xx` within 10 seconds | Marks it delivered. The response body is ignored, except for `service.updated` and `service.deleted` (see "Service catalogue") |
| Anything else: `3xx` (redirects are not followed), `4xx`, `5xx`, no answer within 10 seconds, or a network error | Tries again later |

Answer `2xx` for an event ID you have already handled; otherwise it is sent again. Answer as soon as the event is safely stored, and do the work afterwards.

### Retries, order and duplicates

- **Retries:** 8 attempts. The waits between them are 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h, about 1.8 days in all. After that the delivery is **Failed**.
- **Failed deliveries:** they are listed under **Settings → Webhook activity → Updates sent to SocialSell**, with the last HTTP status or error, including the receiver's own reason when it gave one (its `error.message`, e.g. `The server answered 400: The proposal is not valid: data.title is required.`). Each attempt is also logged by the server as one `[updates]` line, without headers, body or secrets. **Retry** or **Retry all failed** starts them again from attempt 1. **Retrying** lists those refused or unanswered at least once that will be tried again by themselves; the button tries one now.
- **Replaced deliveries:** a failed update that a newer copy took over (a proposal, payment or service sent again) is kept in the log as *Replaced*. It is not counted as failed, and **Retry all failed** leaves it alone.
- **Order:** updates about one ticket are delivered one at a time, in order; so are updates about one proposal. A ticket's updates never wait for a proposal's, or the other way round. If one keeps failing, later updates about that ticket wait behind it until it is delivered or fails; other tickets are not held up.
  - A failed update that is retried by hand arrives after later ones. Ignore a status change whose `sequence` is lower than the last one you applied to that ticket.
- **At least once:** each update is sent by one worker at a time, and its outcome is recorded only by the worker that sent it. If CareBridge stops after SocialSell answered but before recording it, the update is sent again. The `id` and the body are the same, so store `id` and skip repeats.
- **Isolation:**
  - The installation is taken from the ticket, never from the event. For a proposal, it is the installation its customer came from.
  - The database refuses any delivery whose ticket came from a different installation, and any proposal delivery to an installation its customer does not belong to.
  - A second installation of the same company does not receive the first one's tickets.
  - The older webhooks (`/api/settings/webhooks`, no screen) never receive company tickets.
- **Secrets:** the signing secret is stored encrypted and is only decrypted to sign. It never appears in the body, in any CareBridge screen or API response, or in the logs. Errors are recorded without request headers.

### Example receiver

Node 18 or newer, no packages. Tested against CareBridge.

```js
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const SECRET = process.env.CAREBRIDGE_SIGNING_SECRET;
const seen = new Set();          // use a database table with a unique event ID in production

function verified(req, raw) {
  const ts = String(req.headers['x-carebridge-timestamp'] ?? '');
  if (!/^\d{10}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const expected = Buffer.from('v1=' + createHmac('sha256', SECRET).update(`${ts}.${raw}`).digest('hex'));
  return String(req.headers['x-carebridge-signature'] ?? '').split(',').some((value) => {
    const given = Buffer.from(value.trim());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

async function handle(event) {
  if (seen.has(event.id)) return; // a repeat: already handled
  seen.add(event.id);
  const d = event.data;
  console.log(event.sequence, event.type, d.externalTicketId, d.newStatus ?? d.status, d.reply?.message ?? '');
}

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.method !== 'POST' || !verified(req, raw)) return res.writeHead(401).end();
    await handle(JSON.parse(raw));
    res.writeHead(200).end();
  });
}).listen(Number(process.env.PORT ?? 3000));
```

### Checklist for the receiving side

- [ ] An HTTPS endpoint per installation, entered as its **Update URL**.
- [ ] Verify the signature against the raw body, accepting any of the comma-separated values, and check the timestamp.
- [ ] Store each `id`, answer `2xx` for repeats, and answer within 10 seconds.
- [ ] Find the ticket by `externalTicketId` in this installation only.
- [ ] Ignore a status change whose `sequence` is lower than the last one applied to that ticket.
- [ ] When the change was made by `type: "customer"`, treat it as SocialSell's own change.
- [ ] Keep the signing secret on the server, and update it after **New key** before the old one stops.

### What receiver B offers (single SocialSell only)

For completeness, this is what exists on the older path. It only covers records that do not belong to a company.

| Feature | Detail |
|---|---|
| Outbound webhooks | `POST` to a URL set with `/api/settings/webhooks`, for `ticket.created`, `ticket.assigned`, `ticket.status_changed`, `ticket.priority_changed`, `ticket.reply_added` (staff replies), `proposal.sent`, `proposal.status_changed` |
| Their body | `{ "id", "sequence", "type", "createdAt", "data" }`, where `data` holds the customer-visible ticket or proposal |
| Their headers | `X-SSCC-Event`, `X-SSCC-Delivery`, `X-SSCC-Timestamp`, `X-SSCC-Signature` (`v1=` HMAC-SHA256 of `<timestamp>.<body>` with that webhook's `whsec_…` secret) |
| Their delivery | Needs a 2xx within 10 seconds. 8 attempts, waiting 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, then 24 h |
| Polling | `GET /api/integration/v1/events?after=<sequence>` with a Bearer API key |

Details are in [INTEGRATION.md](INTEGRATION.md). Do not use B for several companies: its keys are not tied to a company.

## 11. Customer attachments

Files the customer attaches to a ticket or update request in SocialSell (screenshots, images, documents) are sent
to CareBridge one by one, linked to the ticket made from it, and shown on the ticket's request as **From the
customer**, where anyone who can open the ticket can preview images and download every file. Internal notes and
files added by staff are never sent to SocialSell.

`POST /api/webhooks/socialsell/attachments`, signed exactly like events (installation key,
`X-CareBridge-Timestamp`, `X-CareBridge-Signature` over the raw body), `Content-Type: application/json`:

```json
{
  "ticketId": "<SocialSell's ticket or request ID, as sent in ticket.created>",
  "requesterId": "<the person who raised it, as requester.id in ticket.created>",
  "attachment": { "id": "<SocialSell's file ID>", "fileName": "Screenshot 2026-12-18 114246.png", "contentType": "image/png",
                  "size": 351191, "sha256": "<hex of the bytes>", "content": "<the bytes, base64>" }
}
```

- Up to 10 MB a file (about 13.4 MB as base64). Accepted: PNG, JPEG, GIF, WebP, AVIF, PDF, Word (`.docx`, `.doc`),
  Excel (`.xlsx`, `.xls`), PowerPoint (`.pptx`), text, CSV, log and ZIP.
- CareBridge checks the size and SHA-256 against the bytes, and that the content really is the declared type
  (`contentType` only picks the file extension when the name's own does not match: a JPEG named `photo.png` is
  stored as `photo.png.jpg`). Files are stored under a random name outside any web root and always downloaded,
  never opened as a page.
- Only the calling installation's own ticket can be reached, and only for its requester.
- The same content is stored once per ticket: sending a file again is answered with the file already there.

| Answer | Meaning | SocialSell should |
|---|---|---|
| `201 { status: "stored", attachmentId, fileName, ticketId, ticketNumber }` | Stored and linked | Mark it sent |
| `200 { status: "duplicate", … }` | Already there | Mark it sent |
| `404 TICKET_NOT_FOUND` | The ticket's `ticket.created` is still being processed | Retry shortly |
| `408`, `429` (`Retry-After`), `5xx`, no answer | Temporary | Retry with back-off |
| `422 UPLOAD` | Refused: type, content, size or SHA-256 | Do not retry; show the reason |
| `403 NOT_OWNER`, `409 TICKET_DELETED`, `401` | Wrong person, deleted ticket, credentials | Do not retry |

The ticket's history gets "*Customer* attached *file* to SS-… in SocialSell". Nothing is sent back to SocialSell.

### Removing a file

When the customer removes a file in SocialSell, it is removed here too: `POST /api/webhooks/socialsell/attachments/remove`,
signed the same way:

```json
{
  "ticketId": "<SocialSell's ticket or request ID>",
  "requesterId": "<requester.id from ticket.created>",
  "attachment": { "id": "<SocialSell's file ID>", "careBridgeId": "<attachmentId CareBridge answered when the file was stored>",
                  "sha256": "<hex of the file's bytes>" }
}
```

- `careBridgeId` is optional: without it (the file was removed before SocialSell learned it), the file is found by its
  SHA-256, which is unique per ticket because the same content is stored once. It is never found by name.
- Only a customer file on the ticket's request can be removed (no uploader, not on a reply or note): files staff
  added are never reached. With `careBridgeId`, the file must belong to this ticket and have this SHA-256.
- The file is deleted with its stored bytes; it leaves the ticket and can no longer be previewed or downloaded. The
  history gets "*Customer* removed *file* from SS-… in SocialSell".
- A file that is not (or no longer) there is answered `already_removed`, so a repeated removal is harmless.
- `attachment.id` must be the file's own ID, as when it was sent. CareBridge keeps it (in the audit log) and answers
  `already_removed` without touching anything when the copy it holds has since been attached again under another ID: a
  late removal of the old file cannot take the new one. Files received before this was kept are matched without it.
- CareBridge never works out removals itself. A file SocialSell removed without sending one (before it could) stays here
  until SocialSell sends its removal, with the same fields. If SocialSell no longer has them, the customer can attach the
  same file again (answered `duplicate`, with the `attachmentId`) and remove it.

A ticket open in CareBridge shows a file added or removed here within a second or so: the change is announced on the
staff's live stream (`event: ticket` with the ticket's ID, in API.md), to those who may open the ticket.

| Answer | Meaning | SocialSell should |
|---|---|---|
| `200 { status: "removed", attachmentId, fileName, ticketId, ticketNumber }` | Removed | Mark it removed |
| `200 { status: "already_removed", … }` | Not there (removed before, or never stored) | Mark it removed |
| `404 TICKET_NOT_FOUND` | The ticket's `ticket.created` is still being processed | Retry shortly |
| `408`, `429` (`Retry-After`), `5xx`, no answer | Temporary | Retry with back-off |
| `409 ATTACHMENT_MISMATCH` | `careBridgeId` names a staff file or a file with other content | Do not retry |
| `403 NOT_OWNER`, `409 TICKET_DELETED`, `400`, `401` | Wrong person, deleted ticket, bad body, credentials | Do not retry |

## Missing functionality

| Missing | Effect for SocialSell |
|---|---|
| Event status lookup or failure callback | A processed-then-failed event is invisible to SocialSell |
| Attachments from CareBridge | Files staff add (on replies or the request) are not sent to SocialSell; customer files are, and removing one in SocialSell removes it here (section 11) |
| Priority changes, unassignment and new-ticket confirmations | Not sent back. Every update carries the ticket number, so the first one tells SocialSell it |
| Catch-up | Changes made while an installation has no update URL are never sent |
| Updating a customer's details | Name, email or phone changes after the first ticket are ignored |
| Proposals | Customers cannot accept, reject or pay proposals through A |
| Self-registration | An administrator copies credentials by hand |
| A limit on unauthenticated requests | Must be set in the reverse proxy |

## Example sender

Node 18 or newer, no packages. CareBridge has run this code unchanged, as two companies.

```js
import { createHmac, randomUUID } from 'node:crypto';

export async function sendToCareBridge(event) {
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = 'v1=' + createHmac('sha256', process.env.CAREBRIDGE_SIGNING_SECRET)
    .update(`${timestamp}.${body}`).digest('hex');

  const res = await fetch(process.env.CAREBRIDGE_WEBHOOK_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.CAREBRIDGE_KEY}`,
      'X-CareBridge-Timestamp': timestamp,
      'X-CareBridge-Signature': signature,
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 202) return { ok: true };
  return { ok: false, retry: res.status === 429 || res.status >= 500, problem: await res.text() };
}

await sendToCareBridge({
  id: randomUUID(),              // save this with the event and reuse it when retrying
  type: 'ticket.created',
  data: {
    ticketId: '4821',
    requester: { id: 'user-77', name: 'Leena Thomas', email: 'leena@example.com' },
    subject: 'Orders are not syncing',
    description: 'Since this morning no new orders appear.',
    priority: 'HIGH',
    category: 'BUG',
    module: 'Orders',
  },
});
```

### Checklist for the SocialSell side

- [ ] Configuration per installation: URL, key, signing secret, on the server only.
- [ ] Signing code passes the test vector.
- [ ] Clock synchronised (NTP).
- [ ] Each event saved with its own `id` before sending, and sent by a background job.
- [ ] 202 marks it sent. 429, 5xx and network errors are retried with backoff and a fresh signature. Other errors are logged and not retried.
- [ ] Only listed fields are sent; nothing private or unrelated.
- [ ] `ticket.reopened` is sent before a reply to a closed ticket.
- [ ] Unique `ticketId` and `replyId` values within the installation.
- [ ] A "test connection" button that sends `connection.test`.

## Running CareBridge

By default `npm run dev` and `npm start` run the API and a worker together. To scale them separately:

| Process | Command | Setting |
|---|---|---|
| API servers, behind a load balancer | `npm start` | `RUN_WORKER=false` |
| Workers, as many as needed | `npm run start:worker` | |

| Variable | Default | Meaning |
|---|---|---|
| `RUN_WORKER` | `true` | Whether an API process also runs a worker |
| `WORKER_CONCURRENCY` | 5 | Events each worker handles at a time |
| `DB_POOL_MAX` | 20 | Database connections per process. The total must stay below PostgreSQL's `max_connections` (100 by default) |
| `METRICS_TOKEN` | off | Turns on `GET /api/webhooks/metrics` for an external monitor: `Authorization: Bearer <token>` |

## Measured performance

Measured on 8 December 2026 with `scripts/webhook-loadtest.mjs` on one laptop: Intel i5-8350U (4 cores, 8 threads), 16 GB, Windows 11, PostgreSQL 18 with full durability. The load generator, API, workers and database all shared it. A production server has not been tested.

20 companies, about 900 bytes a request, one in twenty a resend.

| | 1 API, 1 worker | 2 APIs, 3 workers |
|---|---|---|
| **1,000 requests at once** (3 rounds) | | |
| Errors | 0 | 0 |
| All answered within | 1.28 to 1.38 s | 0.94 to 1.25 s |
| **1,000 always in flight, 30 s, workers busy** | | |
| Accepted per second | 451 | 628 |
| Response time: median / 95% / 99% / longest | 2.1 / 2.7 / 3.3 / 3.7 s | 1.5 / 2.4 / 2.9 / 3.1 s |
| Errors | 0 of 13,967 | 0 of 19,249 |
| CPU cores used: API / workers / database | 1.0 / 1.0 / 1.7 | 1.7 / 1.8 / 2.6 |
| Peak memory: API / workers / database | 416 / 266 / 253 MB | 672 / 787 / 381 MB |
| **Clearing the backlog afterwards** | | |
| Tickets created per second | 116 | 247 |

With 50 requests in flight instead of 1,000 (1 API, 1 worker): 577 accepted per second, median 85 ms, 99% under 126 ms.

**Crash test** (2 APIs, 2 workers, 1,000 in flight): one API and one worker were killed without warning. 2,321 requests got connection errors, because the test sent them straight to the dead API with no load balancer. Of the 24,096 events answered with 202, none was lost, duplicated or put in the wrong company. Five that the dead worker was handling were finished by the other one, after a two-minute wait.

Requests are accepted faster than tickets are created. Sustained load above what the workers process queues up until it eases or workers are added: nothing is lost, but tickets appear later.
