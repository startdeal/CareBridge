# SocialSell webhook: audit and plan

Written before implementation, 8 December 2026. The finished contract is in [WEBHOOK.md](WEBHOOK.md).

## What exists

| Area | Found |
|---|---|
| Database | PostgreSQL 18.7, one private local cluster (port 5544), through Prisma 7. `max_connections` 100, `fsync` and `synchronous_commit` on |
| Backend | Node 26, Express 5, TypeScript. One process serves the API and runs a background loop |
| Other infrastructure | None. No Redis, no message broker, no Docker |
| Staff sign-in | Session cookies, stored hashed; permissions checked by the API |
| SocialSell access | `ApiKey`: key hashed with SHA-256, signing secret encrypted with AES-256-GCM |
| Outbound updates | `OutboundEvent` and `WebhookDelivery`, written in the same transaction as the change: already a transactional outbox |
| Inbound webhook | `POST /api/integration/v1/webhooks/socialsell`, for one SocialSell only |
| Real data | 2 users, 7 services. No customers, tickets or API keys yet |

## Gaps

| # | Gap | Effect with several companies |
|---|---|---|
| 1 | No company record. `Customer.socialSellAccountId` and `Ticket.externalRef` are unique across the whole system | Two companies that both use customer ID `1` would share one customer |
| 2 | Any API key can read any customer; `/events` returns every event; every outbound webhook receives every event | One company could see another's tickets |
| 3 | The existing webhook does the work before it answers | Slow under load, and a failure is returned to SocialSell instead of being retried here |
| 4 | Rate limits are counted in each process's memory | With several API servers the real limit is multiplied |
| 5 | The worker always runs inside the API process | They cannot be scaled separately |
| 6 | Creating a ticket locks the ticket-number counter until the whole transaction ends | Ticket creation runs one at a time, however many workers there are |
| 7 | Nothing measures inbound requests or the queue | |

## Decisions

- **PostgreSQL is the queue** (`FOR UPDATE SKIP LOCKED`, which the outbound worker already uses). No new technology, and the event and the ticket it creates commit together.
- **Additive migration only**: new tables and empty columns. No existing column or row changes.
- **External IDs are unique per installation.** A database trigger derives the company from the customer, so a ticket cannot end up in another company even if application code is wrong.
- **Two secrets per installation**: a key stored only as a hash, and a signing secret. A signing secret cannot be stored as a hash, because checking an HMAC needs the secret itself; it is encrypted with a key kept outside the database.
- **Unknown fields are refused.** Anything not in the contract, including a company ID, catalogue or token field, is rejected instead of stored.
- The existing integration API stays, limited to records that do not belong to a company.

## Phases

1. **Database**: companies, installations, credentials, inbound events, metrics.
2. **Credentials**: issue, regenerate, revoke, audit.
3. **Endpoint**: authenticate, limit, validate, store, answer 202.
4. **Queue**: workers, retries, backoff, failed events, separate worker process.
5. **Isolation**: close gaps 1 and 2. Fix gap 6.
6. **Monitoring**: figures and a screen.
7. **Tests**: automated tests, failure recovery, load test, final contract.

SocialSell itself is not modified.
