# API reference

The API used by the web app. For SocialSell, see [INTEGRATION.md](INTEGRATION.md).

## Basics

- Base path: `/api`. JSON in and out, except file uploads (`multipart/form-data`, field `files`).
- Sign-in sets a session cookie, which is required everywhere except `/health` and `/auth/login`.
- Every `POST`, `PUT`, `PATCH` and `DELETE` needs the header `x-sscc-request: 1`.
- Lists accept `page` and `pageSize` (25, at most 100) and return `{ items, total, page, pageSize }`.
- Date filters are `from` and `to`, as a date or an ISO time.
- Errors look like `{ "error": { "code": "VALIDATION", "message": "...", "details": { "field": "..." } } }`.

| Status | Meaning |
|---|---|
| 400 | Something in the request is wrong |
| 401 | Not signed in |
| 403 | Signed in, without the permission |
| 404 | Does not exist, or is outside what you may see |
| 409 | Conflicts with the current state |
| 422 | Understood, but not possible as things are; `code` says why |
| 429 | Too many requests |

## Sign-in

| Endpoint | Body | Notes |
|---|---|---|
| `POST /auth/login` | `email`, `password` | |
| `POST /auth/logout` | | |
| `GET /auth/me` | | You, your role, `roleType`, permissions and `isAdmin` (whether your role is Admin); `mustChangePassword`; and `settings`, the workspace settings the app shows |
| `PATCH /auth/me` | `name` | |
| `POST /auth/change-password` | `currentPassword`, `newPassword` | |

## Customers (`customers.view`)

| Endpoint | Permission | Body or filters |
|---|---|---|
| `GET /customers` | | `q`, `status`, `plan`, `sort`, `dir` (`asc`, `desc`), `from`, `to`, `followUp` (`due`, or a kind that is planned) |
| `POST /customers` | `customers.create` | `name`, `email`, `company`, `phone`, `socialSellAccountId`, `purchaseDate`, `plan`, `status`, `notes`, `accountManagerId` (**Admin only**: `403` for anyone else; leave it out to add the customer without one). `phone` here and on leads is 10 digits, or empty: spaces and a `+91` or `91` before the 10 digits are removed, and anything else is refused; a number saved before that rule stays until it is changed |
| `GET /customers/:id` | | Includes tickets and proposals you may see; `followUps` (with `leads.edit`); and for a Sales role `progress`: the number, title and status of requests and sent proposals, nothing more |
| `POST /customers/:id/follow-ups` | `leads.edit` | `kind` (`ONBOARDING`, `RENEWAL`, `SATISFACTION`, `GENERAL`), `dueAt`, `note` |
| `PATCH /customers/:id/follow-ups/:followUp` | `leads.edit` | `dueAt`, `note`, or `done: true` with `outcome` |
| `PATCH /customers/:id` | `customers.edit` | Any of the fields above. Changing `accountManagerId` is **Admin only** (`403` otherwise; sending the current value is not a change): the account manager sees the customer and all its tickets |
| `GET /customers/managers` | Admin | `[{ id, name }]`: the active people who can be an account manager (they have `customers.view`) |
| `DELETE /customers/:id` | `customers.delete` | Refused if there are tickets or proposals |
| `GET /customers/:id/timeline` | | |
| `GET`, `POST /customers/:id/notes` | `customers.internal_notes` | `body` |

## Leads and sales (`leads.view`)

People see the leads they own or created; `leads.view_all` opens every lead. Lead counts follow the same rule. Targets, revenue and the performance report are always one's own for a Sales role; the Admin, and other roles with `leads.view_all`, get the team's.

| Endpoint | Permission | Body or filters |
|---|---|---|
| `GET /leads` | | `q`, `stage`, `source`, `kind`, `owner`, `followUp`, `closedFrom`, `closedTo` (converted or lost between), `sort`, `dir` |
| `GET /leads/board` | | Same filters. One column per stage: `total`, `value` (expected, per currency), `items` |
| `POST /leads` | `leads.create` | Contact details, `source`, `interestedIn`, `expectedValue`, `currency`. With `customerId` and `kind` (`ADDITIONAL_SERVICE`, `CUSTOM_DEVELOPMENT`) it is a further sale to a customer you can see |
| `PATCH /leads/:ref` | `leads.edit` | Any of those (`409 LEAD_CONVERTED` for another `ownerId` on a converted lead), `stage` (`NEW`, `CONTACTED`, `INTERESTED`, `FOLLOW_UP`, `LOST`, which needs `lostReason`; `WON` only by converting), `nextFollowUpAt`, `followUpNote`, `followUpDone: true` (completes the planned follow-up; the next one can be given with it). Leads at a stage from before `FOLLOW_UP` (`MEETING`, `NEGOTIATION`, `PROPOSAL_SENT`) are given out, filtered and counted as `FOLLOW_UP`. 409 `DUPLICATE_LEAD` if another open lead has the contact, also when reopening |
| `POST /leads/bulk-assign` | Admin | `{ leadIds: [up to 100], ownerId }`: gives the leads to one sales person (someone who can own leads). Each lead is assigned as with `PATCH ownerId` (history, `lead.assign` audit entry); converted leads are skipped (they keep the sales person who converted them); one `lead.bulk_assign` audit entry and one `LEADS_BULK_ASSIGNED` notification to the sales person. Returns `owner`, counts (`assigned`, `unchanged`, `skipped`, `failed`) and per-lead `results` (`outcome`, `from` name, `error`) |
| `DELETE /leads/:ref` | `leads.delete` | Deletes one lead for good, with its history. Only one's own, and not converted (403 otherwise); any lead for Admin. Customers stay |
| `POST /leads/bulk-delete` | `leads.delete` | `{ leadIds: [up to 1,000] }`, under the same rule for each lead. Returns `deleted` and `kept` (`leadId`, `number`, `reason`); 403 if none may be deleted. One `lead.bulk_delete` audit entry (`lead.delete` for a single lead) |
| `GET /leads/deletable` | `leads.delete` | For Select all: `ids` (the newest 1,000) and `total` of the leads the person may delete, with the filters of `GET /leads`. Converted leads are never included |
| `POST /leads/imports/read` | `leads.import` | Multipart, field `file`: one .xlsx, .xls or .csv, up to 10 MB; `sheet` picks a worksheet (the first otherwise). Returns `sheets`, the sheet's `rows` as text, `total`, and `columns`: which column looks like what. Stores nothing |
| `POST /leads/imports/check` | `leads.import` | `rows` (up to 1,000: `row`, `excluded`, `name`, `phone`, `email`, `place`, `company`, `source`, `service`, `executive`) and `assign`: `{ mode: "one", ownerId }` or `{ mode: "file" }` (by `executive`: a name or email address of someone who can own leads). Gives each row a `status` (`ready`, `invalid`, `duplicate`, `excluded`), `errors` and `warnings`. A phone number loses its spaces, dashes, dots, brackets, +91 and leading 0 when that leaves 10 digits, and a warning gives the number that will be saved. Changes nothing |
| `POST /leads/imports` | `leads.import` | The same with `fileName` and `sheetName`. Checks again and adds the `ready` rows as leads, all or none; 422 `NOTHING_TO_IMPORT` if there are none. Only Admin can import for others or leave leads unassigned; everyone else sends their own ID as `ownerId` (403 otherwise, also with `leads.assign`). A phone number or email address of any lead there is, in any stage, is a duplicate |
| `GET /leads/imports`, `/:ref` | `leads.import` | Past imports: one's own, or everyone's for Admin (404 for somebody else's); one of them with its leads (`kept`: why it cannot be deleted) and `deletions` |
| `DELETE /leads/imports/:ref/leads` | `leads.import` | One's own import, or any for Admin. Deletes its leads, or only `leadIds`. Converted, changed or worked-on leads stay and are returned as `kept`, as do those now assigned to somebody else unless Admin deletes them |
| `POST /leads/:ref/interactions` | `leads.edit` | How a call went: `kind: CALL`, `outcome` (`CONNECTED`, `NOT_ANSWERED`, `BUSY`, `CALL_LATER`), an optional `body` and a `requestId` for that call; saving the same `requestId` again adds nothing. Other kinds are no longer taken; those recorded before stay in the lead's `history` |
| `POST /leads/:ref/convert` | `leads.convert` | The only way to `WON` (shown as Converted). Optional `customerId` (a customer the person can open). Otherwise the customer with the lead's email is reused, or a new one is made. Returns `{ customerId, customerName, reused, visible }`. A **new** customer gets the lead's owner as account manager; an **existing** one keeps its account manager, or stays without one, and is not opened to the person converting: `visible: false` and `customerName: null` when they cannot already open it, and `GET /leads/:ref` then gives only its ID |
| `GET /leads/performance`, `/export` (CSV) | | `month` (`2026-12`), `tz` |
| `PUT /leads/targets` | `leads.targets_create`, `leads.targets_edit`: the first when someone has no target that month, the second when someone has one, both when it is mixed | The same target for every active person with a Sales role, saved as one target each (all or none), replacing what they had for that `month`. `month`, `revenue` (required), `currency`, `conversions`. Returns `updated`, how many people got it. Each can be changed afterwards with the next one |
| `PUT /leads/targets/:userId` | `leads.targets_create` to add one, `leads.targets_edit` to change one, `leads.targets_delete` to delete one. General roles only; Admin has all three | For someone with a Sales role. `month`, `revenue` (`null` deletes the target), `currency`, `conversions` |

Revenue is payments received less refunds, credited to the owner of the customer's latest lead converted by the time of payment. Only live payments count in production; elsewhere test ones do, and `includesTest` is true. A conversion target is compared with `customers`: customers won that month, without further sales to existing ones. `GET /dashboard/sales` gives `money.mine`, the person's own target and progress. Expected values are never counted as revenue, and currencies are never added together.

## Tickets (`tickets.view`)

`:ref` is a ticket number (`SS-2026-00001`) or its internal ID.

| Endpoint | Permission | Body or filters |
|---|---|---|
| `GET /tickets` | | `q`, `status`, `priority`, `category` (comma-separated), `assignee` (ID, `me`, `none`), `customerId`, `installation` (ID: only tickets raised in that SocialSell), `requestType` (comma-separated: `TECHNICAL_SUPPORT`, `SERVICE_REQUEST`, `UPDATE_REQUEST`), `module` (exact, e.g. `Update requests`), `open` (`1`/`0`), `deleted` (`1`: only tickets deleted in SocialSell, which are otherwise left out), `awaiting` (`reply`: open tickets where the requester wrote last), `sla` (`overdue` or `due_soon`: open tickets past their deadline or within the due-soon window; tickets on hold are left out), `sort` (`newest`, `oldest`, `priority`, `activity`), `from`, `to` |
| `GET /tickets/queues` | | Counts for the queue tabs, including `services` (open service requests), `requests` (open update requests), `deleted`, `overdue` and `dueSoon` |
| `GET /tickets/bulk-assign/options` | `tickets.assign`, **Admin or a Developer role** | `{ people: [{ id, name, role }], roles: [{ id, name, people }], max }`: who tickets can be bulk-assigned to, read from the database. A Developer gets the other active Developers and no roles. Any other role gets 403 |
| `POST /tickets/bulk-assign` | `tickets.assign`, **Admin or a Developer role** | A Developer can only give tickets assigned to them to another Developer (`userId`); other tickets come back as failed. For an Admin: `{ ticketIds: [1–100 IDs], userId }` assigns them all to one person; `{ ticketIds, roleId }` shares them among the role's active people, fewest open tickets first (a ticket already with someone in the role stays). Each ticket is assigned like a single assignment, with its history. Each new assignee gets **one** notification for the whole batch (type `TICKETS_BULK_ASSIGNED`, e.g. "6 new tickets have been assigned to you by Ada", listing the ticket numbers) instead of one per ticket; someone a ticket was taken from is still told per ticket. Answers `{ assigned, unchanged, failed, results: [{ ticketId, number, outcome, assignee?, error? }] }`; finished, deleted or unknown tickets are reported as failed and the rest are still assigned. Any other role gets 403, even one with `tickets.assign` |
| `GET /tickets/installations` | | The SocialSell installations (`id`, `name`, `company.name`) that the tickets the person can open came from. Each ticket in `GET /tickets` and `GET /tickets/:ref` has the same as `installation`, `null` for one made in CareBridge |
| `GET /tickets/assignees` | `tickets.assign`, or any of `tickets.view_all`, `tickets.create`, `customers.view` | People a ticket can be assigned to |
| `POST /tickets` | `tickets.create` | `customerId`, `subject`, `description`, `category`, `priority`, `module`, `assigneeId`, `clientRequestId`, `files`. For files send multipart, with `files` repeated for each one: up to 5, 10 MB each, checked as for attachments below. One refused file refuses the ticket (`400 UPLOAD`, naming the file) and nothing is stored |
| `GET /tickets/:ref` | | Notes are included only with `tickets.internal_notes`. `deletedAt` is set when the ticket was deleted in SocialSell: every change except an internal note then answers 409 `TICKET_DELETED` |
| `PATCH /tickets/:ref` | `tickets.edit` | `subject`, `description`, `category`, `module`, `resolution` |
| `PUT /tickets/:ref/assignee` | `tickets.assign` | `assigneeId`, or `null` to unassign |
| `PUT /tickets/:ref/priority` | `tickets.change_priority` | `priority` |
| `PUT /tickets/:ref/status` | `tickets.change_status` | `status`, `resolution` (required for `COMPLETED`) |
| `POST /tickets/:ref/reopen` | `tickets.change_status` | |
| `POST /tickets/:ref/replies` | `tickets.reply` | `body`, `fromCustomer` (logs a message the customer sent elsewhere), `files` (the web app offers files only on tickets not from SocialSell, which does not show files on replies). Returns `delivery`: `QUEUED` (on its way to SocialSell) or `NOT_SENT` (only saved here: a manual ticket, or no update address), and `null` for a customer's message. `GET /tickets/:ref` gives it for every reply, later also `DELIVERED` (SocialSell has it) or `FAILED` (given up), and `recordedBy` (`id`, `name`): the team member who logged a customer's message, `null` for messages the customer sent, and `fromSocialSell`: `true` for a reply SocialSell's own support team wrote there (its `delivery` is `null`). Logging a customer's message sends nothing to the customer, notifies the assignee and the account manager (without a working assignee, whoever oversees tickets), reopens a `COMPLETED` ticket and moves a `WAITING_FOR_CUSTOMER` one on |
| `POST /tickets/:ref/notes` | `tickets.internal_notes` | `body`, `files` |
| `POST /tickets/:ref/attachments` | `tickets.edit` | Not used by the web app (customer files arrive from SocialSell, WEBHOOK.md section 11); kept for API clients. `files` (multipart, repeated for each file, up to 5, 10 MB each; PNG, JPG, GIF, WebP, AVIF, PDF, DOC, DOCX, XLS, XLSX, PPTX, TXT, CSV, LOG or ZIP, checked against the content). Each file is stored once: the same content twice in one upload, or already attached to the ticket's request, is skipped. `201 { ok, added: [names], skipped: [names] }`; `409 ALREADY_ATTACHED` if every file was already there |
| `GET /tickets/:ref/attachments/:fileId` | | Downloads the file (always as a download, with its stored type). Files on internal notes need `tickets.internal_notes` |

Priorities: `LOW`, `NORMAL`, `HIGH`, `URGENT`.
Statuses: `NEW`, `UNDER_REVIEW`, `ASSIGNED`, `IN_PROGRESS`, `WAITING_FOR_CUSTOMER`, `PROPOSAL_SENT`, `AWAITING_APPROVAL`, `FIXED`, `COMPLETED`, `REJECTED`, `CLOSED`, `REOPENED`. SocialSell sees Fixed and Reopened as In progress, or Under review while nobody is assigned (WEBHOOK.md).
Categories: `SUPPORT`, `BUG`, `FEATURE_REQUEST`, `CUSTOM_DEVELOPMENT`, `INTEGRATION`, `BILLING`, `TRAINING`, `OTHER`.
Files: at most 5, 10 MB each: images, PDF, text, CSV, Office documents, ZIP.

**Deadlines (SLA), staff only.** Each ticket in `GET /tickets` and `GET /tickets/:ref` has `sla`: `{ dueAt, state, targetHours }`, or null for a ticket deleted in SocialSell or finished without being resolved after tracking started. Nothing is stored on the ticket: the clock starts at the latest of when the ticket was created, when tracking started (`settings.sla.startedAt`) and when it was last reopened, and the deadline is that plus the target for its current priority, so a priority or target change moves it. `state` is `on_track`, `due_soon`, `overdue`, `on_hold` (Waiting for Customer, Proposal Sent, Awaiting Approval, Fixed: the clock keeps running, but no reminders), or, once finished, `met` or `missed` (resolved by the deadline or not). The background worker sends a `TICKET_DUE_SOON` notification to the assignee (nobody assigned: those who assign tickets) and a `TICKET_OVERDUE` one to the assignee and those who assign tickets, once per clock, recorded in the audit log as `ticket.sla_due_soon` and `ticket.sla_overdue`. Deadlines are never sent to SocialSell, webhooks or the integration API.

## Services and proposals (`services.view`)

| Endpoint | Permission | Body or filters |
|---|---|---|
| `GET /services` | | |
| `POST /services`, `PATCH`, `DELETE /services/:id` | `services.manage` | `name`, `category`, `description`, `basePrice`, `currency` (the default currency if left out on creation; later changes of the default do not affect it), `estimatedDays`, `isActive`. `409` for a name already used, whatever its capitals or spacing. `DELETE` is `409` while a proposal or ticket uses the service: deactivate it instead. Every change is sent to SocialSell (WEBHOOK.md, "Service catalogue") |
| `POST /services/sync-socialsell` | `services.sync` (Admin) | Sends every service as it is now to every connected installation. Returns `{ services, installations, queued }`. Safe to repeat |
| `GET /services/sync-socialsell` | `services.sync` (Admin) | How far each connected installation is: `{ services, installations: [{ id, name, confirmed, waiting, failed: [{ name, error }], notSent }] }`. Only what SocialSell said it saved is `confirmed` |
| `GET /proposals` | | `q`, `status`, `payment` (`paid`: has a verified, `SUCCESSFUL` payment; `unpaid`: accepted or later with a price, and no successful or refunded payment, whether pending, failed or not started), `customerId`, `sort`, `deleted=true` (only deleted ones; they are left out otherwise) |
| `POST /proposals` | `services.create`, or `tickets.propose` for a ticket assigned to you (`ticketId` required) | `customerId`, `title`, `ticketId`, `serviceId` (an active service) or `customServiceName` (a service outside the catalogue), `description`, `estimatedPrice`, `currency`, `estimatedDays`, `internalNotes` |
| `GET /proposals/:id` | | Includes `socialSell`: whether the customer can receive proposals through SocialSell, each update sent with its delivery state (`PENDING`, `DELIVERED`, `FAILED`, attempts, last error), `viewedAt`, and the decision with who made it (`customer` or `staff`) |
| `POST /proposals/:id/resend` | `services.manage`, or its creator | Sends a Sent proposal to the customer's SocialSell installation again with its current details. `409 PROPOSAL_NOT_OPEN` unless Sent; `409 NOT_CONNECTED` for customers added in CareBridge |
| `PATCH /proposals/:id` | `services.manage`, or its creator (with `tickets.propose`, while the ticket is assigned to them; the ticket cannot change) | Any of the fields above except `customerId`. Changing from a catalogue service to a custom one without a price clears the price |
| `PUT /proposals/:id/status` | `services.manage`, or its creator | `status`. `422 PROPOSAL_INCOMPLETE` for `SENT` without a final price (and, for a SocialSell customer, a description); `409 PROPOSAL_DELETED` once deleted; `409 PROPOSAL_PAID` for going back to `DRAFT` after a payment. Cancelling closes an unfinished payment. Returns `{ ok, id, number, created }`: `DRAFT` for a proposal decided by a SocialSell customer leaves it as it is and makes a new draft with the same details (`created: true`, with the new `id`), or returns the draft made before; where that is not possible, `409 PROPOSAL_DECIDED` |
| `DELETE /proposals/:id` | Admin; or, with `services.create` or `services.manage`, its creator or the assignee of its ticket | `{ "confirm": true, "reason"?: "…" }`. Archives it (`deletedAt`, `deletedByName`): kept with its history, audit entries and payments, left out of every list, frozen, and removed from the customer's SocialSell. Not the same as cancelling. `409 PROPOSAL_PAID` if it has a completed payment; an unfinished payment is closed (a late capture is still recorded). `GET /proposals/:id` returns `deletable` |
| `POST /proposals/sync-socialsell` | Admin | `{ "dryRun": true }` (default) lists, `false` sends: every sent, not deleted proposal of a SocialSell customer that its installation never received (or whose copy is being refused), followed by its current status, and any later status it missed. One with no ticket that was delivered before SocialSell supported those is sent once more. One withdrawn and sent again is sent if that last copy did not arrive. Returns `{ checked, queued[], waiting[], skipped[] }`: `waiting` needs nothing, it is still being delivered; an empty `queued` means there is nothing to send. Safe to repeat. Also `npm run sync:proposals [-- --apply]` |
| `GET /payments` | Admin or `services.manage` | `status` (comma-separated: `PAID` (nothing refunded), `PARTIALLY_REFUNDED`, `REFUNDED`, `PENDING`, `FAILED`, or `SUCCESSFUL` for paid whether partly refunded or not), `from`/`to` (a date or timestamp: payments received, refunded, or started/failed if never received, in that period), `provider` (`mock`, `razorpay`), `mode` (`test`, `live`), `kind` (`proposal`, `fee`), `page`. Payments for proposals and for fees on tickets you can see: `kind`, `customer`, `ticket`, `proposal` or `fee`, provider, mode, order and payment IDs, `method`, `bank`, amount, currency, status, times. `enabled` says whether payment is ready. `GET /proposals/:id` includes `payments` and `paymentsEnabled`. Admins also get `summary`: per currency and mode, `collected` (amounts received in the period, by payment date), `refunded` (refunds made in it, by each refund's own date), `net`, `successful` and `refundedPayments` counts; pending and failed payments never count. `null` when over 20,000 payments match without a period |
| `POST /payments/sync-socialsell` | Admin | `{ "dryRun": true }` (default) lists, `false` sends the current record of every completed or refunded payment to SocialSell again. No order, charge or change here. Returns `{ checked, queued: [{ number, status, amount, currency }], waiting, skipped }` |
| `GET /payments/export` | Admin | The same filters (plus `tz`) as CSV: payment ID, order ID, customer, payment type, reference, provider, mode, status (with Partially refunded), payment date, currency, amount, refunded amount, remaining collected, last refund date, and collected/refunded/net in the period, then one total row per currency and mode matching `summary`. Audited as `report.export`. `422 REPORT_TOO_LARGE` over 20,000 payments |
| `GET /payments/settings` | Admin | The payment setup (docs/PAYMENTS.md): `provider`, `mode`, `ready`, `problems`, `warnings`, each provider with whether its secrets are set (never their values), the webhook URL and events, and counts by status |
| `POST /payments/:id/refund` | Admin | Refunds a completed payment (proposal or fee) in full through the provider that took it. `{ status: "processed" or "pending", refundId }`. `409 PAYMENT_NOT_PAID`, `409 PAYMENT_PROVIDER_CHANGED` (refund it in that provider's dashboard), `409 REFUND_IN_PROGRESS` (one is already under way or waiting for the provider), `502` when the provider refuses or does not answer (the payment is not marked refunded; see PAYMENTS.md section 13) |
| `GET /payments/fees` | `settings.manage` (all) or `services.create` (active only) | The fixed-fee list: `id`, `name`, `description`, `amount`, `currency`, `isActive`, `_count.ticketFees` |
| `POST /payments/fees`, `PATCH /payments/fees/:id` | `settings.manage` | `{ name, amount, currency?, description?, isActive? }`. `409` for a duplicate name. Audited (`fee.create`, `fee.update`). Fees are never deleted |
| `POST /payments/:id/simulate-refund` | Admin | Mock payments only, while the mock is the provider: refunds a completed payment through the mock's signed webhook. `409 MOCK_PAYMENTS_OFF`, `409 PAYMENT_NOT_PAID` |

**Technical proposals (`tickets.propose`, for Developer roles; off until an Admin ticks "Send technical proposals" on the role).** Without `services.view`, the person may create proposals for tickets assigned to them, and open, edit and send only the ones they made, while the ticket is still theirs. They may move them `DRAFT` → `SENT`, back to `DRAFT`, or to `CANCELLED` before the customer decides; recording a decision, the stages after it and deleting are refused (`403`). `GET /proposals/:id` returns `payments: null` and no payment history for them, `GET /services` lists only active services, and `GET /tickets/:ref` includes only their own proposals. `GET /proposals`, `/payments`, fees and estimates stay closed. Sending one notifies Admins and people who manage every proposal (`PROPOSAL_SENT`). `next` in `GET /proposals/:id` lists the statuses the caller may choose. Sales roles can never hold this permission.

Proposal statuses: `DRAFT` → `SENT` → `ACCEPTED` → `IN_PROGRESS` → `DELIVERED`. A sent one may become `REJECTED` or go back to `DRAFT` (for a SocialSell customer, a decided one is revised as a new proposal instead); most can be `CANCELLED`. Deleting is separate from every status.

Ticket fees: `POST /tickets/:ref/fees` (`services.create` and access to the ticket) with `{ supportFeeId }` applies a fee from the list and returns it as saved (`201`, the same shape as an item of the ticket's `fees`: `id`, `number`, `ticketId`, `supportFeeId`, `name`, `description`, `amount` as a 2-decimal string, `currency`, `status`, `createdById`, `createdByName`, `cancelledAt`, `cancelledBy`, `createdAt`, `updatedAt`, `payments: []`); `{ fixedPrice: true }` charges the fixed price of the service the customer chose (once per ticket; `422 NO_FIXED_PRICE`). `{ description, amount, currency? }` adds a charge of one's own: Admin only, `403` for others. Fees also have `kind` (`FIXED_PRICE`, `ADDITIONAL`), `serviceId`, `approval` (`PENDING`, `APPROVED`, `DECLINED`), `approvalAt`, `approvalBy` and `includedIn`. `422 FEE_NOT_PAYABLE_HERE` for tickets not raised in SocialSell, `409 FEE_ALREADY_APPLIED`. `POST /tickets/:ref/fees/:feeId/cancel` (whoever applied it, or `services.manage`) cancels an unpaid fee; `409 FEE_PAID`. `GET /tickets/:ref` returns `fees` (each with its `payments`), `feesAllowed`, `fixedPriceOffer`, `balance` (docs/PAYMENTS.md section 20; `null` without `services.view`) and `paymentsEnabled`.

Request type: `PATCH /tickets/:ref` (`tickets.edit`) accepts `requestType`. Once corrected by staff, edits in SocialSell no longer change it.

Fees inside a quotation: `POST /proposals` and `PATCH /proposals/:id` accept `includedFeeIds`, the ticket's unpaid fees the price already contains. `GET /proposals/fees?ticketId=` lists what the ticket charges (without `services.view`, only the fixed price). Refused with `409`: `FEE_PAID`, `FEE_CANCELLED`, `FEE_INCLUDED_ELSEWHERE`, and when sending `FEE_CURRENCY`, `INCLUDED_FEES_EXCEED_PRICE`, `FIXED_PRICE_CHARGED_TWICE`.

**Amounts** in a currency without decimals (JPY, KRW, VND and others) must be whole: prices of services and proposals, and fees, answer `400 VALIDATION` otherwise, and a proposal or fee saved earlier with decimals cannot be sent or applied until corrected.

**A proposal is the only quotation.** Its `estimatedPrice` is the final price the customer accepts and pays. A price is never filled in by the server: not from the catalogue, and not for a custom service.

Requested service: for a ticket or update request from SocialSell, `GET /tickets/:ref` returns `service` (`{ id, name, isActive }` or `null`), `customServiceName` and `customServiceDescription`.

Ticket cost estimates are retired: `PUT /tickets/:ref/estimate` answers `410 ESTIMATES_RETIRED`. Those made before are kept, and `GET /tickets/:ref` still returns `estimateAmount`, `estimateCurrency`, `estimateNote`, `estimateUpdatedAt`, `estimateUpdatedBy`.

## Overview

| Endpoint | Permission | Filters |
|---|---|---|
| `GET /dashboard` | `dashboard.view` | With `services.view`, `proposals`: `total` (not deleted, drafts included), `sent` (status `SENT`, waiting for the customer), `paid` and `unpaid` (as the `payment` filter of `GET /proposals`), and `fees` `{ paid, unpaid }` for ticket fees on tickets you can see. Counted from the records; a refunded one is neither paid nor unpaid |
| `GET /dashboard/developer` | `dashboard.view`, `tickets.view` | The dashboard of Developer roles: tickets you can see |
| `GET /dashboard/sales` | `dashboard.view`, `leads.view` | The dashboard of Sales roles: leads you can see (see Leads and sales) |
| `GET /reports` | `reports.view` | `from`, `to`, `tz`. `urgentPending` lists the oldest 20 urgent open tickets; `urgentCount` counts them all. `deadlines`: `met` and `missed` (tickets resolved in the period, on time or late), `overdue` (open now), `startedAt`. Each row of `managers` also has `overdue`, `slaMet`, `slaMissed`; its open, urgent and overdue counts are as of now, whatever the period, assigned and completed are for tickets created in the period, and met and missed for tickets resolved in it |
| `GET /reports/export` | `reports.view` | `kind` (`tickets`, `customers`, `managers`, `customer-requests`), `from`, `to`. Returns CSV. Tickets include Deadline and Deadline status; managers include Overdue now, Resolved on time and Resolved late. `422 REPORT_TOO_LARGE` over 20,000 tickets or customers: choose a shorter period |
| `GET /audit` | `audit.view` | `q`, `entityType` (e.g. `Ticket`, `Attendance`, `EarlyCheckout`, `LeaveRequest`, `AttendanceRule`; `Settings` includes the office location and working hours), `actorId`, `from`, `to`. Entries about people's attendance, early checkouts and leave only for those with `attendance.view_all` (Admin); the same goes for `GET /users/:id/activity` |
| `GET /notifications` | | `unread=1`. People are told about a ticket only if they may open it. `ticket`, `proposal`, `customer` and `conversation` are null once the person can no longer open them (for example, a ticket given to someone else, or a group they were removed from). Admins also get `INTEGRATION_FAILED` (an update to or from SocialSell failed for good) and `PAYMENT_MISMATCH` (a payment's amount or currency is not what was asked for) |
| `GET /notifications/unread-count` | | |
| `GET /notifications/stream` | | Server-Sent Events. Sends `event: notifications` with `{ unread }` on connect and whenever your notifications or read state change (from any API server or the background worker, through Postgres `NOTIFY`); to Admins also `event: attendance` with `{}` when someone punches in or out, asks to leave early, or a leave request is made, changed, withdrawn or decided, and to an employee when their early checkout or leave is decided or the attendance times change (reload the attendance and leave requests in use; no details are sent); `event: access` with `{}` when your role or its permissions change (reload `/auth/me`); `event: ticket` with `{ id }` when a file is added to or removed from a ticket you may open, in SocialSell (reload that ticket and the ticket lists in use); `event: message` with `{ id }`, a conversation of yours, when something was written, read or changed in it (reload that conversation, the list and the unread count; no text is sent); a `: ping` comment every 25 s; `retry: 5000`. Closed when your session ends. 503 `LIVE_UNAVAILABLE` if live updates are down: use the endpoints above, which the web app polls every 20 s whenever the stream is not connected |
| `PATCH /notifications/:id` | | `read` |
| `POST /notifications/read-all` | | |

Figures cover only the records the person may see.

## Internal messages

Between team members only. They are kept apart from ticket replies, ticket notes and SocialSell: nothing here is sent to customers or to an installation, and the integration API cannot read it. Every signed-in person can write to any active colleague. A conversation is open only to the people in it, Admins included; to anyone else it is `404`.

| Endpoint | Permission | Notes |
|---|---|---|
| `GET /messages/unread-count` | | `count`: unread messages in all your conversations |
| `GET /messages/people` | | Active colleagues: name, role and role type, no email address |
| `GET /messages/conversations` | | Yours, latest first, with `unread`. Filter: `q` (title or person) |
| `GET /messages/conversations/:id` | | `kind` `DIRECT`, `GROUP` or `ANNOUNCEMENT`; `canPost`, `canManage`; `members` of a group |
| `GET /messages/conversations/:id/messages` | | Newest first, 40 at a time. `before`: a message's `seq`, for older ones. `around`: opens at a found message. `read` (`by`, `of`) is on your own messages |
| `GET /messages/conversations/:id/messages/:messageId/readers` | | Who has read it. The sender only |
| `POST /messages/conversations/:id/read` | | `seq`: read up to here. Never goes back |
| `GET /messages/search` | | `q`, at least 2 characters: text and file names in your conversations |
| `GET /messages/files/:id` | | For people in the conversation |
| `POST /messages/direct` | | `userId`. Opens the one conversation the two of you have |
| `POST /messages/conversations/:id/messages` | | JSON or multipart: `body` (up to 5,000 characters), `files` (as on tickets), `replyToId`, `clientId`. `replyToId` is a message of this conversation or, in a direct one, of a bulk message you got from the other person. In a bulk message only its sender may write, while they have the permission |
| `PATCH /messages/conversations/:id/messages/:messageId` | | `body`. Changes the text of your own message; `editedAt` then says when. Its files, replies and read status stay, and nobody is notified again. In a bulk message this needs `messages.bulk`. 403 for someone else's message, Admins included; 409 once deleted |
| `DELETE /messages/conversations/:id/messages/:messageId` | | Deletes your own message for everyone: it stays in its place as `deleted: true` without text, files or what it answered, is not found by the search, and its files are `404`. It stays stored |
| `POST /messages/groups` | `messages.bulk` | `name`, `userIds`, `clientId` |
| `PATCH /messages/groups/:id`, `POST …/members`, `DELETE …/members/:userId` | `messages.bulk` | `name`; `userIds`. Only for a group you are in. Someone removed loses access at once; what they wrote stays |
| `POST /messages/announcements` | `messages.bulk` | JSON or multipart: `title`, `body`, `files`, `clientId`, `audience` (`EVERYONE`, `DEVELOPERS`, `SALES` or `SELECTED` with `userIds`, separated by commas). Goes to the active people in the audience at that moment, each once |

`clientId` is an ID you make up for each new message (16 to 64 letters, digits, `-` or `_`). Sending the same one again returns the first message (200 instead of 201) and stores nothing.

## Team and roles

| Endpoint | Permission | Body |
|---|---|---|
| `GET /users` | `users.view` | Filter: `q` |
| `POST /users` | `users.create` | `name`, `email`, `roleId`, `password` (must be changed at first sign-in) |
| `GET /users/:id`, `/users/:id/activity` | `users.view` | `GET /users/:id` includes `editable`: whether you may change this person (you have `users.manage`, and they have no more access than you) |
| `PATCH /users/:id` | `users.manage` | `name`, `email`, `roleId`, `isActive` |
| `PUT /users/:id/bulk-messaging` | `roles.manage` (Admin only) | `allowed`: whether this person may create groups and send bulk messages, whatever their role allows. `GET /users` and `GET /users/:id` show it as `bulkMessaging`, and whether their role gives the same as `role.bulkMessaging`. 409 for an Admin, who always may |
| `POST /users/:id/reset-password` | `users.manage` | `password`. Ends that person's sessions |
| `GET /roles` | `roles.manage` or `users.view` | `kept`: permissions stored for the role that have no effect now |
| `POST /roles`, `PATCH`, `DELETE /roles/:id` | `roles.manage` (Admin only) | `name`, `description`, `type`, `permissions`. `PATCH` also takes `seen` (optional: the `updatedAt` you were looking at; `409 ROLE_CHANGED` if the role was changed since). Stored permissions this version does not know are kept |
| `GET /roles/permissions` | `roles.manage` (Admin only) | Every permission with its module, feature and action, `isNew`, and the `retired` ones. See [PERMISSIONS.md](PERMISSIONS.md) |
| `POST /roles/permissions/review` | `roles.manage` (Admin only) | `keys`. Takes the New mark off |

## Attendance and leave (Sales Executives and Developers)

Kept apart from tickets and leads, and never sent to SocialSell. An **Employee** here is anyone whose role has the Sales or Developer type (never Admin); they reach only their own records. **Admin** (the built-in role) reaches everyone's. Nobody else, whatever their permissions, gets anything but `403`. Times are the server's clock; the device's own times are ignored. Days and clock times are always in the **company's time zone** (`hours.timeZone`, India time `Asia/Kolkata` until Admin saves another): it decides the day, the punch-in result, when punching out is allowed, Sundays and past dates, whatever a device says. A `tz` sent to the other endpoints by older pages is accepted and not used.

| Endpoint | Who | Body or filters |
|---|---|---|
| `GET /attendance/me` | Employee | Today: `state` (`not_started`, `working`, `completed`, `on_leave`, `weekly_holiday`: a Sunday without a punch, also within approved leave), the record, approved leave covering today, `canPunchIn`, `canPunchOut`, `hours` (`start`, `end`, `timeZone`), pending leave count. While working, `checkout`: `endsAt` (end of the working hours, or their middle with the second half of the day off), `from` (from when punching out is allowed) and `canRequest` |
| `POST /attendance/early-checkout` | Employee | `leaveAt` (ISO time, now or later and before the working hours end), `reason` (3 characters or more). Only while punched in and once a day: `409 EARLY_CHECKOUT_EXISTS`. Admins are notified |
| `GET /attendance/me/history` | Employee | `page`, `pageSize`. Newest day first |
| `POST /attendance/capture` | Employee | `kind` (`IN`, `OUT`). A signed token, valid 3 minutes, sent with the punch |
| `POST /attendance/punch-in`, `/punch-out` | Employee | Multipart: `photo` (a JPEG from the camera, up to 2 MB; metadata such as Exif is removed before it is stored, except which way up the photo goes), `token`, `tz` (the device's time zone; only noted in the audit log, when it shows another time than the company's), and either `latitude`, `longitude`, `accuracy` (metres), `locationAge` (milliseconds since the reading, measured on the device: at most 5 minutes; the device's clock is never compared with the server's) or `locationError` (`denied`, `unavailable`, `timeout`, `unsupported`). `409`: `ALREADY_PUNCHED_IN`, `ATTENDANCE_DONE` (today already completed), `NOT_PUNCHED_IN`, `PUNCH_IN_EXPIRED` (the day has closed, see below), `ALREADY_PUNCHED_OUT`. `422`: `PHOTO_REQUIRED`, `PHOTO_INVALID`, `CAPTURE_INVALID`, `CAPTURE_EXPIRED`, `LOCATION_STALE` |
| `POST /attendance/location-check` | Employee | `latitude`, `longitude`, `accuracy`. Before the photo: `{ required: false }` when no office is set, otherwise `inside`, `accurate`, `distance`, `radius`, `maxAccuracy` and `needed` (metres; the accuracy this reading must have). Advice only; the punch is checked again |
| `POST /attendance/location-report` | Employee | `reason` (`denied`, `unavailable`, `timeout`, `unsupported`, `inaccurate`, `outside`), `readings`, `seconds` and optionally `accuracy`, `firstAccuracy`, `needed`, `distance`. The screen gave up finding a good enough location: written to the server's log, nothing is stored |
| `GET /attendance/map` | Employee, or Admin | The map provider from the server's `MAP_*` settings: `tileUrl` (null when off), `attribution`, `attributionUrl`, `linkUrl`, `maxZoom` |
| `GET /attendance/punches/:id/photo` | Its owner, or Admin | The photo (decrypted, `no-store`). Anyone else gets `404` |
| `GET /attendance` | Admin | `from`, `to` (`YYYY-MM-DD`, default today, at most 93 days), `userId`, `role` (`SALES`, `DEVELOPER`), `status` (also `incomplete`: never punched out), `timing` (`ON_TIME`, `LATE`, `HALF_DAY`), `page`. Every record, plus a `not_started`, `on_leave` or (on Sundays) `weekly_holiday` row for each active employee without one, up to today (a half day off is not `on_leave`; it is in the row's `leave`); `counts` per status and `timings` per punch-in result |
| `GET /attendance/rules` | Admin | The punch-in time rules, newest first, each `in_force`, `upcoming` or `ended`, the `standard` times, and the company's `today` and `timeZone` |
| `POST /attendance/rules`, `PUT /attendance/rules/:id` | Admin | `startDate` (today or later, one rule per day), `onTimeUntil` and `lateUntil` (`HH:MM`, 24-hour, late after on time). A rule in force keeps its start date; one that has ended can only be deleted (`409 RULE_ENDED`). Returns the list |
| `DELETE /attendance/rules/:id` | Admin | Returns the list |
| `GET /attendance/office`, `PUT /attendance/office` | Admin | `latitude`, `longitude`, `radius` (whole metres, 50 to 5,000) and `maxAccuracy` (required accuracy, whole metres, 50 to 300; left out, it stays as it is, 100 at first). The office area punches must be made in |
| `GET /attendance/hours`, `PUT /attendance/hours` | Admin | `start`, `end` (`HH:MM`, 24-hour, end after start), `tz` (the company's time zone; left out, it stays as it is). The working hours, Monday to Saturday. A new time zone judges today's punch-ins again; earlier days keep their results |
| `GET /attendance/early-checkouts` | Admin | Requests waiting from people at work now, earliest checkout time first |
| `POST /attendance/early-checkouts/:id/decision` | Admin | `decision` (`APPROVED`, `REJECTED`), `comment` (required to reject). Only once: `409 EARLY_CHECKOUT_DECIDED`; not after they have left: `409 EARLY_CHECKOUT_CLOSED`. The employee is notified |
| `GET /attendance/people` | Admin | Sales Executives and Developers, with their role, for the filters |
| `GET /attendance/summary` | Admin | Today's `date` and `timeZone` in the company, counts, pending leave requests and waiting early checkout requests |
| `GET /leave/me` | Employee | `page`. Their own requests |
| `POST /leave` | Employee | `type` (`CASUAL`, `SICK`, `EARNED`, `UNPAID`, `OTHER`), `startDate`, `endDate` (same day for one day; at most 60 calendar days; from today to a year ahead, `400 VALIDATION` for a past date. Today is the company's), `half` (optional: `FIRST` or `SECOND` for half a day off, on one day only; `days` is then `0.5`), `reason`. Sundays are holidays: `days` leaves them out, and dates that are only a Sunday are refused (`400 VALIDATION` on `startDate`). `409 LEAVE_OVERLAP` with their own pending or approved leave. Admins are notified |
| `PUT /leave/:id` | Employee | The same fields as `POST /leave`, for their own pending request. Days it already has may stay once they have passed; no other past days can be added. `409 LEAVE_ALREADY_DECIDED` once approved or rejected, `409 LEAVE_WITHDRAWN` once withdrawn. Admins are notified of a change |
| `POST /leave/:id/withdraw` | Employee | Withdraws their own pending request: its status becomes `WITHDRAWN` and it stays in the lists, but no longer counts as pending or blocks its dates. `409 LEAVE_ALREADY_DECIDED` or `409 LEAVE_WITHDRAWN` otherwise. Admins are notified |
| `GET /leave` | Admin | `status` (`PENDING`, `APPROVED`, `REJECTED`, `WITHDRAWN`, `CANCELLED`), `userId`, `role`, `page` |
| `POST /leave/:id/decision` | Admin | `decision` (`APPROVED`, `REJECTED`), `comment` (required to reject), `seen` (optional: the `updatedAt` you were looking at; `409 LEAVE_CHANGED` if the request was edited since). Only once: `409 LEAVE_ALREADY_DECIDED`; `409 LEAVE_WITHDRAWN` if the employee took it back. `422 LEAVE_NOT_REQUIRED` for approving a request made before Sundays were left out that covers only a Sunday. The employee is notified |
| `POST /leave/:id/cancel` | Admin | `reason` (optional). Cancels approved leave: its status becomes `CANCELLED`, with `cancelledBy`, `cancelledAt` and `cancelReason`; the approval stays on it. Its days count as working days again and can be asked for again; if it was the first half of a day already punched in, that day's punctuality is worked out again. `409 LEAVE_NOT_APPROVED` or `409 LEAVE_CANCELLED` otherwise. The employee is notified |

**Working day.** Which date a punch belongs to is read on the clock of the time zone the working hours were saved in, else that of the newest punch-in rule. The device's zone is used only while Admin has saved neither; a different one is noted in the audit log. A day not punched out of closes 3 hours before the next day's working hours start, at most 20 hours after the punch-in, and is then `incomplete`, so it never stops the next morning's punch-in. A punch-in less than 8 hours before that closing time (a night shift) stays open the full 20 hours. People whose account was turned off still appear for the days they were active.

**Punch-in times.** The rule in force on a day is the one with the latest start date up to that day; with none, the standard times apply (on time until 09:05, late until 09:30, half day after that). Whole minutes count, so 09:05:59 is on time. The server works out the result at punch-in, on the clock of the time zone Admin set the rule in (with no rule, that of the working day), and stores it on the record as `timing`, `onTimeUntil` and `lateUntil`. Adding, editing or deleting a rule works out the records of today and later again; earlier ones keep their result. Records from before time rules existed have `null`. With approved leave for the first half of the day, both times move by half the working hours (09:05 becomes 13:35 for 09:00 to 18:00), also when it is approved after the punch-in. The result is a label: it changes neither the time worked nor leave.

**Working hours.** 09:00 to 18:00 until Admin saves others. Punching out is allowed from the end time, on the day of the punch-in; before it the server refuses with `409 CHECKOUT_TOO_EARLY`, unless Admin approved that day's early checkout request, which allows it from the time asked for, or leave for the second half of that day, which allows it from the middle of the working hours (13:30 for 09:00 to 18:00). The hours are read on the clock of the time zone Admin saved them in (the standard ones: that of the working day). A new end time applies at once to everyone still punched in, never to finished days. An early checkout changes neither the punch-in result nor the time worked. Records carry the request as `earlyCheckout`: `reason`, `leaveAt`, `status`, `decidedBy`, `decidedAt`, `decisionComment`. A request nobody decided before the person left stays `PENDING` and can no longer be decided.

**Office area.** Until Admin sets an office location, punches are not limited to a place, and a punch without a location is accepted and flagged. Once it is set, every punch, in and out, needs a location reading within the radius and precise to the required accuracy Admin set (`maxAccuracy`, 100 m at first), measured by the server. Where Admin allows more than 100 m, for laptops without GPS, a reading less precise than 100 m must also fit inside the area with its whole uncertainty: distance plus accuracy at most the radius. A reading that does not say how precise it is (or says 0) is refused. Otherwise it is refused with `422`: `LOCATION_REQUIRED` (no reading: permission blocked or location off), `LOCATION_INACCURATE` or `OUTSIDE_OFFICE`. The message gives the radius and the approximate distance. Each refusal, and each `location-report`, is one line in the server's log starting `[attendance]`, with the reason, accuracy, distance, device and the person's id, but no position or name. `GET /attendance/me` then includes `geofence: { radius, maxAccuracy }`. The office's position is sent only to Admin; it is not among the settings every signed-in person receives. Days already recorded are not changed.

**Maps.** CareBridge requests no maps itself and uses no geocoding (address search). Admin's office screen shows map images loaded by the browser straight from the provider in `MAP_TILE_URL` (OpenStreetMap by default): only the images in view, each once (then from the browser cache), with the site as Referer, and with the provider's attribution. Another provider is a change to `server/.env` (see `.env.example`); the Content Security Policy allows that provider's images automatically. `MAP_TILE_URL=none` turns map images off.

Each punch and leave action is in the audit log, which says whether a location was captured (with a set office, how far from it), but never where. For leave it names the person, the dates and the action, never the type of leave, the reason or Admin's comment; those are on the request itself.

## Settings (`settings.manage`)

Only the built-in Admin role holds `settings.manage`. It cannot be given to another role, and is ignored if an older version stored it on one. Currencies must be real ISO 4217 codes.

The `api-keys`, `webhooks` and `webhook-deliveries` calls belong to the older integration ([INTEGRATION.md](INTEGRATION.md)). They have no screen; use Companies instead.

| Endpoint | Body |
|---|---|
| `GET`, `PUT /settings` | `companyName`, `currency`, `plans`, `modules`. `GET` also returns `sla` (ticket deadlines), which `PUT /settings` ignores |
| `PUT /settings/sla` | `targets` (`URGENT`, `HIGH`, `NORMAL`, `LOW`: whole hours to resolve, 1 to 8760), `dueSoonHours` (1 to 168). `startedAt` is set once, the first time deadlines are used, and cannot be changed. Audited as `settings.update` |
| `GET`, `POST /settings/api-keys` | `name`, `scopes`, `expiresAt` (today or later, UTC). Secrets are returned once |
| `POST /settings/api-keys/:id/revoke` | |
| `GET`, `POST /settings/webhooks` | `name`, `url`, `events`, `isActive`. The secret is returned once. A URL with a private, loopback or link-local IP address (IPv4 or IPv6) is refused unless `ALLOW_PRIVATE_WEBHOOKS` is on |
| `PATCH`, `DELETE /settings/webhooks/:id` | |
| `GET /settings/webhook-deliveries` | |
| `POST /settings/webhook-deliveries/:id/retry` | |

## Companies and webhook monitoring

All need `settings.manage`. The webhook itself is described in [WEBHOOK.md](WEBHOOK.md).

| Endpoint | Purpose |
|---|---|
| `GET /companies` | Companies with their installations and keys (never the secrets) |
| `POST /companies` | `name` |
| `PATCH /companies/:id` | `name`, `isActive` |
| `POST /companies/:id/installations` | `name`, `ratePerMinute`, `outboundUrl`. Returns the key and signing secret, once. If anything is refused, nothing is created |
| `PATCH /installations/:id` | `name`, `isActive`, `ratePerMinute`, `outboundUrl` (the update URL; empty or `null` stops updates) |
| `POST /installations/:id/updates-test` | Sends a signed `connection.test` to the update URL now. Returns `{ ok, status, error, ms }` |
| `POST /installations/:id/credentials` | New key. `keepOldHours` (0 to 168) keeps the current one working for a while |
| `POST /installations/:id/credentials/:credentialId/revoke` | Stop a key at once |
| `GET /webhook-monitor` | Requests, failures, backlog, processing time, workers |
| `GET /webhook-monitor/events` | Events, filtered by `status`; never their content |
| `POST /webhook-monitor/events/:id/retry`, `POST /webhook-monitor/events/retry-failed` | Try failed events again |
| `GET /webhook-monitor/deliveries` | Updates sent to installations, filtered by `status` (`PENDING`, `RETRYING`, `DELIVERED`, `FAILED`); never their content. `event.about` is the proposal, ticket or service; `confirmed`: SocialSell said it saved the service; `superseded`: a newer copy replaced this failed one (only listed without a filter) |
| `POST /webhook-monitor/deliveries/:id/retry`, `POST /webhook-monitor/deliveries/retry-failed` | Send failed updates again: unchanged with the same event ID, except a service, which goes out as it is now. The first also tries a waiting one now. 409 `DELIVERY_REPLACED` for one a newer copy replaced |
