# Payments: CareBridge ↔ SocialSell integration

This document describes the payment integration exactly as it is implemented in CareBridge. Every endpoint, field,
error code and example here comes from the code (`server/src/services/payments.ts`, `server/src/webhooks/router.ts`,
`server/src/webhooks/outbound.ts`, `server/src/services/payment-providers/`, `server/src/services/fees.ts`,
`server/src/routes/services.ts`, `server/src/routes/tickets.ts`). The JSON examples were captured from a running
CareBridge (mock provider, test data). Anything not implemented is marked **NOT AVAILABLE**.

Contents:

1. [Overview](#1-overview)
2. [Two separate applications](#2-two-separate-applications)
3. [Authentication and security](#3-authentication-and-security)
4. [Endpoints](#4-endpoints)
5. [Data formats and amount units](#5-data-formats-and-amount-units)
6. [SocialSell → CareBridge payment calls](#6-socialsell--carebridge-payment-calls)
7. [CareBridge → SocialSell payment events](#7-carebridge--socialsell-payment-events)
8. [Opening the checkout in SocialSell](#8-opening-the-checkout-in-socialsell)
9. [Mock payment workflow](#9-mock-payment-workflow)
10. [Razorpay test mode and live mode](#10-razorpay-test-mode-and-live-mode)
11. [Ticket fixed-fee payment workflow](#11-ticket-fixed-fee-payment-workflow)
12. [Accepted proposal payment workflow](#12-accepted-proposal-payment-workflow)
13. [History, retries, duplicate prevention and refunds](#13-history-retries-duplicate-prevention-and-refunds)
14. [Error codes](#14-error-codes)
15. [Configuration](#15-configuration)
16. [What SocialSell must implement](#16-what-socialsell-must-implement)
17. [Not available](#17-not-available)
18. [Staff API in CareBridge (not for SocialSell)](#18-staff-api-in-carebridge-not-for-socialsell)
19. [Tests](#19-tests)
20. [Balance, fixed prices, additional fees and combined payment](#20-balance-fixed-prices-additional-fees-and-combined-payment)

---

## 1. Overview

Customers pay, from SocialSell, for two kinds of thing:

| Kind | What it is | Amount | Reference format |
|---|---|---|---|
| **Accepted proposal** (`kind: "proposal"`) | Custom work. Staff assess the ticket, then send a proposal with the final price. It can be paid once the customer has accepted it. | The proposal's own price | `SP-2026-00018` |
| **Ticket fee** (`kind: "fee"`) | Fixed-price support. Admins keep a list of fixed fees; staff apply one to a support ticket raised in SocialSell. | The fee's own amount, copied when applied | `SF-2026-00003` |

CareBridge runs every payment. It chooses the provider (mock, or Razorpay in test or live mode), holds the provider's
secrets, creates the order for the exact amount, verifies the result with the provider, records it and tells
SocialSell. SocialSell opens the provider's checkout in the customer's browser and passes the result to CareBridge.
The same workflow, endpoints and payloads are used for Mock, Razorpay Test and Razorpay Live.

Rules that hold for every payment:

- **Never trusted from the browser.** A payment becomes `SUCCESSFUL` only when CareBridge has verified a checkout
  result signed with the provider's secret, for the exact order, amount and currency, or when a signed provider
  webhook reports the capture. A checkout's "success" callback in the browser is not a payment confirmation.
- **Payment never changes work status.** Paying a proposal does not mark it delivered; paying a fee does not
  complete or close the ticket. (The ticket status changes seen around proposals, such as `PROPOSAL_SENT` and
  `IN_PROGRESS`, come from sending and accepting the proposal, not from payment.)
- **Isolation.** An installation can only reach proposals and fees of its own customers and tickets.

## 2. Two separate applications

SocialSell and CareBridge are separate applications with separate databases, deployed and run independently. They
communicate only through HTTP APIs:

```
SocialSell browser ──(SocialSell's own API)──▶ SocialSell server ──(signed HTTPS calls)──▶ CareBridge
                                                       ▲                                       │
                                                       └──────(signed webhook events)──────────┘
Customer's browser ─────────────(provider's checkout: Razorpay Checkout)──────────────▶ Razorpay
Razorpay ────────────────────────(signed provider webhooks)────────────────────────────▶ CareBridge
```

- The SocialSell **browser** never calls CareBridge. It calls SocialSell's own server, which calls CareBridge.
- CareBridge never calls the SocialSell browser. It sends events to the SocialSell installation's update URL.
- Neither application reads the other's database.
- Payment secrets (Razorpay key secret, webhook secret, mock secrets) exist only in CareBridge.

## 3. Authentication and security

### SocialSell → CareBridge

Every call from SocialSell's server to `/api/webhooks/socialsell/...` (events and payment calls alike) is authenticated
with the installation's credentials, issued in CareBridge under **Settings → Companies** (shown once, when the
installation is added or a **New key** is created):

| Header | Value |
|---|---|
| `Content-Type` | `application/json` (anything else: `415 UNSUPPORTED_MEDIA_TYPE`) |
| `Authorization` | `Bearer <installation key>`. The key looks like `cb_<18 hex>.<43 base64url chars>` |
| `X-CareBridge-Timestamp` | Unix time in seconds, 10 digits. Must be within 300 seconds of CareBridge's clock |
| `X-CareBridge-Signature` | `v1=` + lowercase hex HMAC-SHA256 of `<timestamp>.<raw body bytes>`, keyed with the installation's signing secret |

```js
import { createHmac } from 'node:crypto';
const body = JSON.stringify(data);                       // send exactly these bytes
const ts = String(Math.floor(Date.now() / 1000));
const signature = 'v1=' + createHmac('sha256', SIGNING_SECRET).update(`${ts}.${body}`).digest('hex');
```

- The installation is taken from the key only; nothing in the body can choose another installation or company.
- A missing or wrong key, a stale timestamp or a wrong signature gets one answer: `401 INVALID_CREDENTIALS`.
- A revoked key: `401 INVALID_CREDENTIALS`. A disabled installation or company: `403 INSTALLATION_DISABLED`.
- Each installation has a request rate (requests per minute, set in CareBridge). Over it: `429 RATE_LIMITED` with
  `Retry-After` (seconds).
- Bodies are limited to 64 KB. Unknown fields are refused (`400 VALIDATION`).
- The key and signing secret must stay on SocialSell's server. They are never sent to a browser.

### CareBridge → SocialSell

Events are POSTed to the installation's **update URL** (Settings → Companies → edit the installation → Update URL;
SocialSell's receiver is `/api/integrations/support/events`). Each delivery carries:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `CareBridge-Webhooks/1` |
| `X-CareBridge-Event` | The event type, e.g. `ticket.fee.payment.updated` |
| `X-CareBridge-Event-Id` | The event ID (UUID), the same on every retry |
| `X-CareBridge-Delivery` | The delivery ID |
| `X-CareBridge-Attempt` | `1`, `2`, ... |
| `X-CareBridge-Timestamp` | Unix seconds |
| `X-CareBridge-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<raw body>`, with the same installation signing secret |

SocialSell must verify the signature on the raw body (constant-time comparison) and reject stale timestamps before
using anything. See `docs/WEBHOOK.md` for delivery, retries and an example receiver.

### What never crosses

- To SocialSell: only the provider's public key ID (`rzp_test_…` / `rzp_live_…`, or `mock_test_public`), order IDs,
  payment IDs, amounts, statuses, the payment method (`upi`, `card`, `netbanking`, `wallet`, …) and the bank code
  for net banking. Never the Razorpay key secret, webhook secret, card numbers, UPI IDs or bank account details.
  CareBridge does not store card, UPI ID or account details at all.
- Internal notes and staff-only information are never included in payment calls or events.

## 4. Endpoints

Base URL: the CareBridge API origin, e.g. `https://carebridge.example.com`. All paths below are complete paths on it.

### Called by SocialSell's server (installation key + signature)

| Method | Complete URL | Purpose |
|---|---|---|
| `POST` | `/api/webhooks/socialsell/payments/order` | Get the order to open the checkout with (creates it once) |
| `POST` | `/api/webhooks/socialsell/payments/verify` | Forward the checkout's signed result for verification |
| `POST` | `/api/webhooks/socialsell/payments/status` | Read the latest payment for a proposal or fee |
| `POST` | `/api/webhooks/socialsell/payments/balance` | What is charged, paid and still to pay on a ticket, and whether it can be paid now (section 20) |
| `POST` | `/api/webhooks/socialsell/payments/mock-checkout` | Mock provider only: the simulated checkout (success or failure) |
| `POST` | `/api/webhooks/socialsell` | Ticket and proposal events, e.g. `proposal.accepted` (see `docs/WEBHOOK.md`) |

### Called by CareBridge (to SocialSell)

| Method | URL | Purpose |
|---|---|---|
| `POST` | the installation's update URL (SocialSell: `/api/integrations/support/events`) | Events: `proposal.payment.updated`, `ticket.fee.updated`, `ticket.fee.payment.updated`, and the existing ticket and proposal events |

### Called by payment providers (to CareBridge)

| Method | Complete URL | Purpose |
|---|---|---|
| `POST` | `/api/webhooks/razorpay` | Razorpay webhooks (the URL to configure in Razorpay) |
| `POST` | `/api/webhooks/payments/razorpay` | The same handler, alternative path |
| `POST` | `/api/webhooks/payments/mock` | Mock provider webhooks. Internal: signed with a secret derived from CareBridge's `ENCRYPTION_KEY`. SocialSell never calls it |

### Called by CareBridge staff (session cookie)

Listed in [section 18](#18-staff-api-in-carebridge-not-for-socialsell). SocialSell does not call these.

## 5. Data formats and amount units

| Field | Type | Meaning |
|---|---|---|
| `amount` | string, decimal with 2 places, major units | `"499.00"` = ₹499. Always 2 places in payment responses and events |
| `amountMinor` | integer | The amount in the currency's smallest unit (paise for INR): `49900`. This is what Razorpay Checkout's `amount` takes. 2 decimals for most currencies, 0 for e.g. JPY, 3 for e.g. KWD |
| `refundedAmount` | string, 2 places, major units | Refunded so far: `"0.00"` up to the full amount |
| `currency` | string | ISO 4217, upper case: `"INR"` |
| `status` (payment) | string | `PENDING`, `SUCCESSFUL`, `FAILED`, `REFUNDED` |
| `provider` | string | `mock` or `razorpay` |
| `mode` | string | `test` or `live`. The mock is always `test` |
| `method` | string or null | `upi`, `card`, `netbanking`, `wallet`, or another method Razorpay reports; `null` until paid |
| `bank` | string or null | Bank code, only for `netbanking` (e.g. `HDFC`); otherwise `null` |
| `paymentId` (CareBridge's) | UUID | CareBridge's payment record |
| `orderId` | string | The provider's order ID: `order_…` |
| `providerPaymentId` / event `payment.paymentId` | string or null | The provider's payment ID: `pay_…` |
| Times | string | ISO 8601 UTC, e.g. `"2026-12-17T09:53:36.191Z"` |
| `proposalId`, `feeId` | UUID | CareBridge's IDs, received in `proposal.sent` and `ticket.fee.updated` |
| `ticketId` in calls to CareBridge | string | **SocialSell's** ticket ID (the `externalTicketId` CareBridge sends) |
| `ticketId` in events from CareBridge | UUID | **CareBridge's** ticket ID; SocialSell's is `externalTicketId` |
| `requesterId` | string | SocialSell's user ID of the customer who raised the ticket |

Errors from every endpoint have one shape:

```json
{ "error": { "code": "FEE_CANCELLED", "message": "Fee SF-2026-00004 was cancelled by the team and can no longer be paid." } }
```

Some include `details` (validation fields, or the existing payment for `ALREADY_PAID`).

## 6. SocialSell → CareBridge payment calls

All four calls:

- are `POST` with a JSON body, signed as in section 3, and answered at once (`200` with JSON);
- name **exactly one** subject: `proposalId` **or** `feeId` (both or neither: `400 VALIDATION`);
- may also name `ticketId` (SocialSell's ticket ID) and `requesterId` (SocialSell's user ID). When given, CareBridge
  checks them and refuses a mismatch with `403 NOT_OWNER`. SocialSell should always send them;
- are safe to repeat.

Common body fields:

| Field | Type | Required | Rule |
|---|---|---|---|
| `proposalId` | UUID | one of the two | CareBridge's proposal ID |
| `feeId` | UUID | one of the two | CareBridge's ticket fee ID |
| `ticketId` | string, 1–200 | no | SocialSell's ticket ID |
| `requesterId` | string, 1–200 | no | SocialSell's user ID of the customer |

### 6.1 `POST /api/webhooks/socialsell/payments/order`

Returns the payment to open the checkout with. The first call creates the provider order; later calls return the
same pending order. After a failure, the same order is reopened for the retry.

Request (ticket fee):

```json
{
  "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b",
  "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
  "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056"
}
```

Response `200` (mock provider):

```json
{
  "paymentId": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c",
  "status": "PENDING",
  "provider": "mock",
  "mode": "test",
  "keyId": "mock_test_public",
  "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
  "orderId": "order_MockWPSAfE563Lqu",
  "providerPaymentId": null,
  "amount": "499.00",
  "amountMinor": 49900,
  "currency": "INR",
  "kind": "fee",
  "reference": "SF-2026-00003",
  "feeNumber": "SF-2026-00003",
  "description": "SF-2026-00003: Priority support 5965 (ticket SS-2026-00030)",
  "method": null,
  "bank": null,
  "failureReason": null,
  "paidAt": null,
  "updatedAt": "2026-12-17T09:53:36.053Z"
}
```

Request (accepted proposal):

```json
{
  "proposalId": "2c49240d-d2be-4c12-910f-af666e3bb2b6",
  "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
  "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056"
}
```

Response `200` (mock provider):

```json
{
  "paymentId": "dd0f1dd8-1358-4ec7-9869-8116094ca019",
  "status": "PENDING",
  "provider": "mock",
  "mode": "test",
  "keyId": "mock_test_public",
  "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
  "orderId": "order_MockUuia4mqhvH",
  "providerPaymentId": null,
  "amount": "2500.00",
  "amountMinor": 250000,
  "currency": "INR",
  "kind": "proposal",
  "reference": "SP-2026-00018",
  "proposalNumber": "SP-2026-00018",
  "description": "SP-2026-00018: Mobile checkout rebuild",
  "method": null,
  "bank": null,
  "failureReason": null,
  "paidAt": null,
  "updatedAt": "2026-12-17T09:53:37.616Z"
}
```

With Razorpay, `provider` is `"razorpay"`, `mode` is `"test"` or `"live"`, `keyId` is the Razorpay key ID and
`checkoutOptions` is (with the default `PAYMENT_METHODS`):

```json
{
  "config": {
    "display": {
      "blocks": {
        "upi": { "name": "UPI (QR or app)", "instruments": [{ "method": "upi" }] },
        "card": { "name": "Credit or debit card", "instruments": [{ "method": "card" }] },
        "netbanking": { "name": "Net banking", "instruments": [{ "method": "netbanking" }] }
      },
      "sequence": ["block.upi", "block.card", "block.netbanking"],
      "preferences": { "show_default_blocks": false }
    }
  },
  "retry": { "enabled": true, "max_count": 4 }
}
```

Response fields:

| Field | Type | Notes |
|---|---|---|
| `paymentId` | UUID | CareBridge's payment record |
| `status` | string | `PENDING` for an order to pay |
| `provider`, `mode` | string | Which checkout to open |
| `keyId` | string or null | The provider's public key. `null` only for a payment made under payment settings no longer in use (possible in `status` and `ALREADY_PAID` answers) |
| `checkoutOptions` | object or null | Razorpay: `config` and `retry` (merge into Checkout options). Mock: `{ methods }`. `null` like `keyId` |
| `orderId` | string | The provider's order |
| `providerPaymentId` | string or null | Set once paid |
| `amount`, `amountMinor`, `currency` | | See section 5 |
| `kind` | `"proposal"` or `"fee"` | |
| `reference` | string | The proposal or fee number |
| `proposalNumber` / `feeNumber` | string | Only the one matching `kind` |
| `description` | string, ≤ 255 | `"<number>: <title>"` for showing in the checkout |
| `method`, `bank` | string or null | How it was paid |
| `failureReason` | string or null | The last failure. After a failed attempt the order is reopened as `PENDING` and still carries the previous failure's reason until it is paid |
| `paidAt` | string or null | |
| `updatedAt` | string | |

Errors: `409 PROPOSAL_NOT_ACCEPTED`, `409 PROPOSAL_DELETED`, `409 NO_AMOUNT`, `409 FEE_CANCELLED`,
`409 TICKET_DELETED`, `409 ALREADY_PAID` (with the payment in `details.payment`), `404 PROPOSAL_NOT_FOUND`,
`404 FEE_NOT_FOUND`, `403 NOT_OWNER`, `503 PAYMENTS_NOT_CONFIGURED`, `502 PAYMENT_PROVIDER_UNAVAILABLE`,
`502 PAYMENT_PROVIDER_ERROR`. Example of `ALREADY_PAID`:

```json
{
  "error": {
    "code": "ALREADY_PAID",
    "message": "Fee SF-2026-00003 is already paid.",
    "details": {
      "payment": {
        "paymentId": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c", "status": "SUCCESSFUL", "provider": "mock", "mode": "test",
        "keyId": "mock_test_public", "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
        "orderId": "order_MockWPSAfE563Lqu", "providerPaymentId": "pay_Mock1yMOrwWIeMk5",
        "amount": "499.00", "amountMinor": 49900, "currency": "INR", "kind": "fee",
        "reference": "SF-2026-00003", "feeNumber": "SF-2026-00003",
        "description": "SF-2026-00003: Priority support 5965 (ticket SS-2026-00030)",
        "method": "netbanking", "bank": "HDFC", "failureReason": null,
        "paidAt": "2026-12-17T09:53:36.191Z", "updatedAt": "2026-12-17T09:53:36.193Z"
      }
    }
  }
}
```

### 6.2 `POST /api/webhooks/socialsell/payments/verify`

Forwards the checkout's result. CareBridge checks it with the provider and records the outcome. Additional fields:

| Field | Type | Rule |
|---|---|---|
| `orderId` | string | `^[A-Za-z0-9_-]{1,80}$`. Razorpay: `razorpay_order_id` |
| `providerPaymentId` | string | `^[A-Za-z0-9_-]{1,80}$`. Razorpay: `razorpay_payment_id` |
| `signature` | string | 64 lowercase hex characters. Razorpay: `razorpay_signature` |

Request:

```json
{
  "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b",
  "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
  "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056",
  "orderId": "order_MockWPSAfE563Lqu",
  "providerPaymentId": "pay_Mock1yMOrwWIeMk5",
  "signature": "1cdcf95b9bd1a7b86adb00758cdf951d04f24ff1dbe2c05618163aba7520bf7d"
}
```

Response `200`: the payment as recorded (same shape as `order`):

```json
{
  "paymentId": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c",
  "status": "SUCCESSFUL",
  "provider": "mock",
  "mode": "test",
  "keyId": "mock_test_public",
  "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
  "orderId": "order_MockWPSAfE563Lqu",
  "providerPaymentId": "pay_Mock1yMOrwWIeMk5",
  "amount": "499.00",
  "amountMinor": 49900,
  "currency": "INR",
  "kind": "fee",
  "reference": "SF-2026-00003",
  "feeNumber": "SF-2026-00003",
  "description": "SF-2026-00003: Priority support 5965 (ticket SS-2026-00030)",
  "method": "netbanking",
  "bank": "HDFC",
  "failureReason": null,
  "paidAt": "2026-12-17T09:53:36.191Z",
  "updatedAt": "2026-12-17T09:53:36.193Z"
}
```

What CareBridge does:

1. The order must belong to this proposal or fee (`404 PAYMENT_NOT_FOUND` otherwise).
2. The signature must equal HMAC-SHA256(`<orderId>|<providerPaymentId>`) with the provider's secret and the order
   must match (`400 INVALID_PAYMENT_SIGNATURE` otherwise; nothing is recorded).
3. Razorpay only: the payment is read back from Razorpay, must belong to the order, and is captured if only
   authorised.
4. The amount and currency must equal the order's. A different amount is never recorded as paid.
5. Captured → `SUCCESSFUL`; failed → `FAILED`; otherwise it stays `PENDING` (Razorpay's webhook will settle it).

`status` in the answer can therefore be `SUCCESSFUL`, `FAILED` or `PENDING`. Only `SUCCESSFUL` means paid. Repeating
the call with the same result returns the same recorded payment and changes nothing.

Errors: `400 INVALID_PAYMENT_SIGNATURE`, `404 PAYMENT_NOT_FOUND`, `404 PROPOSAL_NOT_FOUND`, `404 FEE_NOT_FOUND`,
`403 NOT_OWNER`, `409 PAYMENT_PROVIDER_CHANGED`, `503 PAYMENTS_NOT_CONFIGURED`, `502 PAYMENT_PROVIDER_*`.

```json
{ "error": { "code": "INVALID_PAYMENT_SIGNATURE", "message": "The payment could not be verified." } }
```

### 6.3 `POST /api/webhooks/socialsell/payments/status`

The latest payment for a proposal or fee, or `null` if none was started. Works even while payments are turned off
(then `keyId` and `checkoutOptions` are `null`).

Request:

```json
{ "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b", "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe", "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056" }
```

Response `200`:

```json
{
  "payment": {
    "paymentId": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c",
    "status": "SUCCESSFUL",
    "provider": "mock",
    "mode": "test",
    "keyId": "mock_test_public",
    "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
    "orderId": "order_MockWPSAfE563Lqu",
    "providerPaymentId": "pay_Mock1yMOrwWIeMk5",
    "amount": "499.00",
    "amountMinor": 49900,
    "currency": "INR",
    "kind": "fee",
    "reference": "SF-2026-00003",
    "feeNumber": "SF-2026-00003",
    "description": "SF-2026-00003: Priority support 5965 (ticket SS-2026-00030)",
    "method": "netbanking",
    "bank": "HDFC",
    "failureReason": null,
    "paidAt": "2026-12-17T09:53:36.191Z",
    "updatedAt": "2026-12-17T09:53:36.193Z"
  }
}
```

Errors: `404 PROPOSAL_NOT_FOUND`, `404 FEE_NOT_FOUND`, `403 NOT_OWNER`.

### 6.4 `POST /api/webhooks/socialsell/payments/mock-checkout`

Only while the mock provider is in use, and only for a `PENDING` mock order. Additional fields:

| Field | Type | Required | Rule |
|---|---|---|---|
| `orderId` | string | yes | The order from `order` |
| `outcome` | `"success"` or `"failure"` | yes | What the simulated customer did |
| `method` | `upi`, `card`, `netbanking` or `wallet` | no | Must be in `PAYMENT_METHODS` (`400 METHOD_NOT_OFFERED`) |
| `bank` | string | no | `^[A-Z0-9_]{2,20}$`, kept only with `netbanking` |

Success request and response. Nothing is recorded yet; the result must be sent to `verify`:

```json
{ "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b", "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe", "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056", "orderId": "order_MockWPSAfE563Lqu", "outcome": "success", "method": "netbanking", "bank": "HDFC" }
```

```json
{ "outcome": "success", "result": { "orderId": "order_MockWPSAfE563Lqu", "paymentId": "pay_Mock1yMOrwWIeMk5", "signature": "1cdcf95b9bd1a7b86adb00758cdf951d04f24ff1dbe2c05618163aba7520bf7d" } }
```

Failure request and response. Already recorded as `FAILED`, via a signed mock webhook, as Razorpay reports failures:

```json
{ "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b", "ticketId": "fec10dd7-ba49-412e-9faf-5af1281604fe", "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056", "orderId": "order_MockWPSAfE563Lqu", "outcome": "failure" }
```

```json
{
  "outcome": "failure",
  "reason": "Test payment declined (simulated failure).",
  "payment": {
    "paymentId": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c", "status": "FAILED", "provider": "mock", "mode": "test",
    "keyId": "mock_test_public", "checkoutOptions": { "methods": ["upi", "card", "netbanking"] },
    "orderId": "order_MockWPSAfE563Lqu", "providerPaymentId": null, "amount": "499.00", "amountMinor": 49900,
    "currency": "INR", "kind": "fee", "reference": "SF-2026-00003", "feeNumber": "SF-2026-00003",
    "description": "SF-2026-00003: Priority support 5965 (ticket SS-2026-00030)", "method": null, "bank": null,
    "failureReason": "Test payment declined (simulated failure).", "paidAt": null, "updatedAt": "2026-12-17T09:53:36.088Z"
  }
}
```

Errors: `409 MOCK_PAYMENTS_OFF` (the mock is not the provider, or the order was not made with it),
`409 PAYMENT_NOT_PENDING`, `400 METHOD_NOT_OFFERED`, `404 PAYMENT_NOT_FOUND`, `404 PROPOSAL_NOT_FOUND`,
`404 FEE_NOT_FOUND`, `403 NOT_OWNER`.

## 7. CareBridge → SocialSell payment events

Events go only to the installation the ticket (fee) or customer (proposal) came from. Every delivery has the envelope:

```json
{ "id": "<event UUID>", "type": "<event type>", "createdAt": "<ISO time>", "sequence": "<number as string>", "data": { } }
```

### The `payment` object (in both payment events)

| Field | Type | Notes |
|---|---|---|
| `id` | UUID | CareBridge's payment ID |
| `provider` | `mock` or `razorpay` | |
| `mode` | `test` or `live` | |
| `status` | `PENDING`, `SUCCESSFUL`, `FAILED`, `REFUNDED` | |
| `amount` | string, 2 places | |
| `currency` | string | |
| `orderId` | string | |
| `paymentId` | string or null | The provider's payment ID |
| `method`, `bank` | string or null | |
| `refundedAmount` | string, 2 places | |
| `failureReason` | string or null | |
| `paidAt`, `failedAt`, `refundedAt` | string or null | |
| `updatedAt` | string | **Apply only when newer than the stored one** (events can arrive out of order) |

### `ticket.fee.updated`: a fee applied or cancelled

```json
{
  "id": "fbb0504c-5e23-4c95-bc9b-14e291cb8f59",
  "type": "ticket.fee.updated",
  "createdAt": "2026-12-17T09:53:36.026Z",
  "sequence": "234",
  "data": {
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116",
    "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
    "status": "NEW",
    "fee": {
      "id": "6d48689a-1f69-4945-88e6-07244ee3f52b",
      "number": "SF-2026-00003",
      "name": "Priority support 5965",
      "description": "Same-day fix for one issue",
      "amount": "499.00",
      "currency": "INR",
      "status": "OPEN",
      "appliedAt": "2026-12-17T09:53:36.015Z",
      "appliedBy": { "type": "agent", "name": "Demo Admin" },
      "cancelledAt": null,
      "updatedAt": "2026-12-17T09:53:36.015Z"
    }
  }
}
```

`fee.status` is `OPEN` or `CANCELLED`. `fee.description` may be `null`. `data.status` is the CareBridge ticket's
status, for information only. Cancelled, as captured:

```json
{
  "id": "917558a1-90b4-4a19-8dca-f7638b1a5d8e",
  "type": "ticket.fee.updated",
  "createdAt": "2026-12-17T09:53:36.446Z",
  "sequence": "243",
  "data": {
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116",
    "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
    "status": "NEW",
    "fee": {
      "id": "067967c9-0d85-4672-9d7b-e6f0d9dfc6b6", "number": "SF-2026-00004", "name": "Setup check 6358",
      "description": null, "amount": "250.00", "currency": "INR", "status": "CANCELLED",
      "appliedAt": "2026-12-17T09:53:36.380Z", "appliedBy": { "type": "agent", "name": "Demo Admin" },
      "cancelledAt": "2026-12-17T09:53:36.433Z", "updatedAt": "2026-12-17T09:53:36.441Z"
    }
  }
}
```

### `ticket.fee.payment.updated`: a fee's payment changed

Sent when the payment starts (`PENDING`), fails, is reopened for a retry (`PENDING`), succeeds or is refunded.
Successful, as captured:

```json
{
  "id": "55302c22-30c1-433b-b98c-372762e84259",
  "type": "ticket.fee.payment.updated",
  "createdAt": "2026-12-17T09:53:36.213Z",
  "sequence": "238",
  "data": {
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116",
    "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
    "status": "NEW",
    "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b",
    "feeNumber": "SF-2026-00003",
    "payment": {
      "id": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c",
      "provider": "mock",
      "mode": "test",
      "status": "SUCCESSFUL",
      "amount": "499.00",
      "currency": "INR",
      "orderId": "order_MockWPSAfE563Lqu",
      "paymentId": "pay_Mock1yMOrwWIeMk5",
      "method": "netbanking",
      "bank": "HDFC",
      "refundedAmount": "0.00",
      "failureReason": null,
      "paidAt": "2026-12-17T09:53:36.191Z",
      "failedAt": "2026-12-17T09:53:36.088Z",
      "refundedAt": null,
      "updatedAt": "2026-12-17T09:53:36.193Z"
    }
  }
}
```

(`failedAt` is kept from the earlier failed attempt on the same order.) Failed:

```json
{
  "id": "b4c37373-1e24-4cab-856f-dcf85fcc488b",
  "type": "ticket.fee.payment.updated",
  "createdAt": "2026-12-17T09:53:36.094Z",
  "sequence": "236",
  "data": {
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116", "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe", "status": "NEW",
    "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b", "feeNumber": "SF-2026-00003",
    "payment": {
      "id": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c", "provider": "mock", "mode": "test", "status": "FAILED",
      "amount": "499.00", "currency": "INR", "orderId": "order_MockWPSAfE563Lqu", "paymentId": null,
      "method": null, "bank": null, "refundedAmount": "0.00",
      "failureReason": "Test payment declined (simulated failure).",
      "paidAt": null, "failedAt": "2026-12-17T09:53:36.088Z", "refundedAt": null, "updatedAt": "2026-12-17T09:53:36.088Z"
    }
  }
}
```

Refunded:

```json
{
  "id": "cb1dcc21-be7a-4b4c-bef2-e46f397e50af",
  "type": "ticket.fee.payment.updated",
  "createdAt": "2026-12-17T09:53:36.342Z",
  "sequence": "239",
  "data": {
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116", "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe", "status": "NEW",
    "feeId": "6d48689a-1f69-4945-88e6-07244ee3f52b", "feeNumber": "SF-2026-00003",
    "payment": {
      "id": "2e2c9ba7-112a-4a79-a749-e56460ca3a4c", "provider": "mock", "mode": "test", "status": "REFUNDED",
      "amount": "499.00", "currency": "INR", "orderId": "order_MockWPSAfE563Lqu", "paymentId": "pay_Mock1yMOrwWIeMk5",
      "method": "netbanking", "bank": "HDFC", "refundedAmount": "499.00", "failureReason": null,
      "paidAt": "2026-12-17T09:53:36.191Z", "failedAt": "2026-12-17T09:53:36.088Z",
      "refundedAt": "2026-12-17T09:53:36.333Z", "updatedAt": "2026-12-17T09:53:36.335Z"
    }
  }
}
```

A pending payment closed because the fee was cancelled arrives as `FAILED` with
`"failureReason": "Cancelled: the fee was cancelled"`.

### `proposal.payment.updated`: a proposal's payment changed

Carries the proposal references (as in `proposal.sent`) instead of fee fields. Successful, as captured:

```json
{
  "id": "6c3a209e-f538-469c-bfff-75caf77cf728",
  "type": "proposal.payment.updated",
  "createdAt": "2026-12-17T09:53:37.659Z",
  "sequence": "252",
  "data": {
    "proposalId": "2c49240d-d2be-4c12-910f-af666e3bb2b6",
    "ticketId": "ea171a6e-d82e-4ac7-a2c1-cf8f513ba116",
    "ticketNumber": "SS-2026-00030",
    "externalTicketId": "fec10dd7-ba49-412e-9faf-5af1281604fe",
    "requesterId": "f4ee9e94-93b8-47c6-a480-cc54562c2056",
    "payment": {
      "id": "dd0f1dd8-1358-4ec7-9869-8116094ca019",
      "provider": "mock",
      "mode": "test",
      "status": "SUCCESSFUL",
      "amount": "2500.00",
      "currency": "INR",
      "orderId": "order_MockUuia4mqhvH",
      "paymentId": "pay_Mockz1wg6Mslay4u",
      "method": "upi",
      "bank": null,
      "refundedAmount": "0.00",
      "failureReason": null,
      "paidAt": "2026-12-17T09:53:37.647Z",
      "failedAt": null,
      "refundedAt": null,
      "updatedAt": "2026-12-17T09:53:37.647Z"
    }
  }
}
```

`ticketId`, `ticketNumber` and `externalTicketId` are present only when the proposal is for a ticket from this
installation; a proposal without one is identified by `proposalId` and `requesterId`. Pending, failed and refunded
look the same with the matching `status` and times.

### Delivery

- SocialSell answers any `2xx` within 10 seconds to acknowledge. Anything else (including redirects) is retried:
  8 attempts in all, waiting 1 min, 5 min, 30 min, 2 h, 6 h, 12 h and 24 h between them.
- At least once: the same event (same `id`, same body) can arrive again. Store the event `id` and skip repeats.
- Order is not guaranteed across event streams. Use the payment's `updatedAt` (and the fee's `updatedAt`) to keep the
  newest state.
- Failed deliveries are listed in CareBridge under **Settings → Webhook activity** and can be retried there.

## 8. Opening the checkout in SocialSell

1. The customer clicks Pay. SocialSell's browser calls SocialSell's own server.
2. SocialSell's server checks the user may pay (its own rules: see section 16), then calls
   `POST /api/webhooks/socialsell/payments/order`.
3. SocialSell's server returns to the browser only what the checkout needs: `provider`, `mode`, `keyId`, `orderId`,
   `amountMinor`, `currency`, `description` and `checkoutOptions`. Never the installation key or signing secret.
4. The browser opens the checkout for `provider`:
   - **`razorpay`**: load `https://checkout.razorpay.com/v1/checkout.js` and open Razorpay Checkout:

     ```js
     const rzp = new Razorpay({
       key: checkout.keyId,                 // public key ID from CareBridge
       order_id: checkout.orderId,
       amount: checkout.amountMinor,        // smallest unit (paise)
       currency: checkout.currency,
       name: 'SocialSell',
       description: checkout.description,
       prefill: { name, email },            // optional, from SocialSell's user
       ...checkout.checkoutOptions,         // config (methods to show) and retry, from CareBridge
       handler: (r) => sendToServer({ orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, signature: r.razorpay_signature }),
       modal: { ondismiss: () => { /* closed without paying */ } },
     });
     rzp.on('payment.failed', (e) => { /* show e.error.description; CareBridge records the failure from Razorpay */ });
     rzp.open();
     ```

     The customer chooses UPI (QR code or UPI app), card, net banking (with the bank list) or wallet inside
     Razorpay Checkout, among the methods CareBridge sends and the account is activated for.
   - **`mock`**: show SocialSell's own simulated checkout, clearly labelled **TEST PAYMENT**, offering
     `checkoutOptions.methods`. Its buttons call SocialSell's server, which calls
     `POST /api/webhooks/socialsell/payments/mock-checkout`. Never present it as Razorpay.
5. The checkout's result goes to SocialSell's server, which calls `POST /api/webhooks/socialsell/payments/verify`
   (Razorpay's `razorpay_payment_id` becomes `providerPaymentId`).
6. Show the customer the status in CareBridge's answer. Treat only `SUCCESSFUL` as paid. If it is `PENDING`, show
   "being confirmed" and wait for the payment event (or call `status`).
7. Keep the shown state current from `proposal.payment.updated` / `ticket.fee.payment.updated` events. A customer who
   closes the page after paying is still recorded: Razorpay's webhook reaches CareBridge, which sends the event.

## 9. Mock payment workflow

For development and testing. No money moves. Every mock payment has `provider: "mock"` and `mode: "test"` and must be
labelled **TEST PAYMENT** in both applications.

```
SocialSell server                               CareBridge (mock provider)
POST …/payments/order ──────────────────────▶   creates order_Mock…, Payment PENDING ──▶ *.payment.updated PENDING
◀─── { provider: "mock", orderId, … }
simulated checkout, customer picks a method
POST …/payments/mock-checkout outcome=failure ▶ signed mock webhook → Payment FAILED ───▶ *.payment.updated FAILED
◀─── { outcome: "failure", reason, payment }
POST …/payments/order (retry) ──────────────▶   same order reopened → PENDING ─────────▶ *.payment.updated PENDING
POST …/payments/mock-checkout outcome=success ▶ returns a signed result (records nothing)
◀─── { outcome: "success", result: { orderId, paymentId, signature } }
POST …/payments/verify (that result) ────────▶  signature checked → Payment SUCCESSFUL ─▶ *.payment.updated SUCCESSFUL
◀─── { status: "SUCCESSFUL", method, … }
```

- Simulated success returns a result signed with the mock's secret; it is verified like a Razorpay result. A forged
  signature is refused (`400 INVALID_PAYMENT_SIGNATURE`).
- Simulated failure is recorded through a signed mock webhook, the way Razorpay reports failures.
- The method (and bank) chosen in the simulated checkout is recorded when the success is verified.
- Mock refunds: an admin's **Refund** in CareBridge (section 13) refunds at once and sends `REFUNDED`.
- The mock only runs in test mode, and is refused in production unless `PAYMENT_ALLOW_MOCK_IN_PRODUCTION=true`.

## 10. Razorpay test mode and live mode

The same endpoints and payloads as the mock. What differs is inside CareBridge:

| | Test mode | Live mode |
|---|---|---|
| `PAYMENT_PROVIDER` / `PAYMENT_MODE` | `razorpay` / `test` | `razorpay` / `live` |
| Keys | `rzp_test_…` key pair | `rzp_live_…` key pair |
| `RAZORPAY_WEBHOOK_SECRET` | Recommended (without it, a warning, and webhooks are refused) | Required (payment is turned off without it) |
| Money | None; Razorpay's test cards and UPI IDs | Real |
| `mode` sent to SocialSell | `test` (show **TEST PAYMENT · Razorpay test mode**) | `live` |

How CareBridge uses Razorpay:

- **Orders**: `POST https://api.razorpay.com/v1/orders` with `amount` (smallest unit), `currency`, `receipt` and
  `notes` (`proposalId` + `proposalNumber`, or `feeId` + `feeNumber`). Basic authentication with the key pair, server
  side only. Razorpay requires a unique receipt of at most 40 characters: the first order of a proposal or fee uses its
  number (`SP-2026-00018`), a later one (after the amount or the payment settings changed) `SP-2026-00018-2`, and so on.
- **Capture**: follows the account's capture setting, which is **automatic** by default (Razorpay Dashboard → Account &
  Settings → Capture settings). Keep it automatic. A payment still only authorised when its checkout result is verified
  is captured by CareBridge then. A payment Razorpay never captures is refunded to the customer automatically by
  Razorpay after a few days.
- **Checkout result**: signature = HMAC-SHA256(key secret, `order_id|payment_id`). The payment is then read from
  `GET /v1/payments/:id`, must belong to the order, and is captured (`POST /v1/payments/:id/capture`) if authorised.
- **Webhooks** (`POST /api/webhooks/razorpay`): `X-Razorpay-Signature` = HMAC-SHA256(webhook secret, raw body),
  `X-Razorpay-Event-Id` identifies the event. Used events:
  - `payment.captured` and `order.paid`: recorded as `SUCCESSFUL`, with method and bank, if the amount matches;
  - `payment.failed`: recorded as `FAILED` while pending, with Razorpay's error description;
  - `refund.processed`: the refunded total is read back from Razorpay and recorded. If it arrives before the payment's
    own event, the payment is recorded first (found by its order, amount checked), then the refund.

  Other events are acknowledged and ignored. Each event ID is applied once. CareBridge answers
  `200 { "status": "ok", "outcome": "<outcome>" }`, where `outcome` is `recorded`, `already_recorded`, `duplicate`,
  `ignored`, `unknown_payment`, `amount_mismatch`, `payment_on_another_order` or `not_pending`. A wrong signature
  gets `400 INVALID_SIGNATURE`. While Razorpay is not the configured provider, `503 PAYMENTS_NOT_CONFIGURED` (Razorpay
  retries later).
- **Refunds**: `POST /v1/payments/:id/refund` with the amount, from an admin's Refund in CareBridge.
- **Methods**: Checkout's `config.display` shows one block per method in `PAYMENT_METHODS`. Razorpay shows only
  methods the merchant account is activated for. UPI QR and UPI intent apps depend on the account and device.
- **Test vs live are never mixed.** A payment is confirmed or refunded only by the provider and mode it was made with.
  After switching provider or mode, a pending order is closed as `FAILED` ("Replaced: the payment settings changed")
  at the customer's next `order` call, which starts a new order.

> **Status: the Razorpay integration has been tested only against a local imitation of Razorpay's API, not
> against Razorpay's servers.** Real Razorpay test mode (keys, checkout in the browser, webhooks over the internet) is
> not yet verified. Do it with the steps below before relying on it, and before going live.

### Going live with Razorpay

1. Test mode first: `PAYMENT_PROVIDER=razorpay`, `PAYMENT_MODE=test`, the test key pair from Razorpay Dashboard →
   Account & Settings → API Keys.
2. Dashboard → Account & Settings → Webhooks: URL `https://<CareBridge>/api/webhooks/razorpay`, events
   `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`, and a secret; put that secret in
   `RAZORPAY_WEBHOOK_SECRET`. A local CareBridge needs a public tunnel for Razorpay to reach it.
3. Restart the API. Settings → Payments should say Razorpay, Test, Ready, with no warnings.
4. Pay an accepted proposal and a ticket fee from SocialSell with Razorpay's test methods. Check both show Paid in
   both apps, with the method, and that the webhooks arrived (Razorpay Dashboard → Webhooks). Refund one from
   CareBridge and check both apps show Refunded.
5. Live: switch Razorpay to live mode, generate the live key pair, set up the live webhook (separate from the test
   one), then set `PAYMENT_MODE=live` and the live values, and restart.

Live Mode requirements outside the code (from Razorpay's documentation):

- **Account activated** (KYC completed) in Razorpay, so Live Mode and live keys are available.
- **Website registered and approved.** Razorpay asks for the website where payments are collected before it issues
  live keys, and verifies it (it says up to 3 working days). Checkout opens on **SocialSell's** pages, so register
  SocialSell's public domain, and keep it whitelisted if it changes.
- **Live keys** (`rzp_live_…`) in CareBridge's `server/.env` only, with `PAYMENT_MODE=live`. Never in SocialSell or a
  browser. CareBridge refuses to start payments with test keys in live mode, or without `RAZORPAY_WEBHOOK_SECRET`.
- **Live webhook** to `https://<CareBridge>/api/webhooks/razorpay` with the four events and its own secret.
  It must be a public URL, preferably HTTPS (Razorpay requires TLS 1.2 or later). Razorpay expects a 2xx answer within
  5 seconds, retries for 24 hours, then **disables the webhook** until it is re-enabled in the Dashboard: watch
  Dashboard → Webhooks after going live.
- **Capture settings**: automatic (the default).
- **CareBridge in production**: `NODE_ENV=production`, public HTTPS URLs for both CareBridge and SocialSell, and
  SocialSell's installation update URL set, so payment events reach SocialSell.
- **A first real payment of a small amount** by an authorised person, then a refund of it from CareBridge, before
  opening payments to customers. Real payments are not confirmed to work until that has been done.

## 11. Ticket fixed-fee payment workflow

1. **Fee list (CareBridge admins).** Settings → Payments → Ticket fees: name, amount, currency, description, active.
   Fees are never deleted, only deactivated. Changing a fee does not change fees already applied.
2. **Apply (CareBridge staff with `services.create` who can open the ticket).** Ticket → Fees → Apply fee: a fee from
   the list or, for an Admin only, **Other amount** with a description and an amount. Without an active fee in the list,
   the dialog tells everyone else so and offers no Apply button. The fee is copied onto the ticket with its own number
   (`SF-YYYY-NNNNN`). It is collected only once the customer approved it (section 20). Refused
   (`422 FEE_NOT_PAYABLE_HERE`) for tickets made in CareBridge or whose installation has no update URL; refused (`409 FEE_ALREADY_APPLIED`) when the same fee is already open and unpaid on the ticket.
3. **Sync.** CareBridge sends `ticket.fee.updated` (`OPEN`) to the ticket's own installation only.
4. **Pay (SocialSell).** The customer pays from the ticket. SocialSell calls `order` with `feeId` (+ `ticketId` =
   SocialSell's ticket ID, `requesterId`), opens the checkout, then `verify`.
5. **Status.** CareBridge sends `ticket.fee.payment.updated` for `PENDING`, `FAILED`, `SUCCESSFUL`, `REFUNDED`. The
   ticket's status is not changed by payment.
6. **Cancel (CareBridge: whoever applied it, or `services.manage`).** Only while unpaid (`409 FEE_PAID` otherwise).
   A pending payment becomes `FAILED` ("Cancelled: the fee was cancelled"); `ticket.fee.updated` (`CANCELLED`) is
   sent; further `order` calls get `409 FEE_CANCELLED`.

## 12. Accepted proposal payment workflow

1. Staff assess the ticket. Indicative estimates are no longer made; those from before cannot be paid.
2. Staff send a proposal with the final price (`proposal.sent`, with `proposalId`, `amount`, `currency`).
3. The customer accepts in SocialSell, which sends `proposal.accepted` to `POST /api/webhooks/socialsell`.
4. Only proposals in `ACCEPTED`, `IN_PROGRESS` or `DELIVERED` with a price above 0, and not deleted, can be paid
   (`409 PROPOSAL_NOT_ACCEPTED`, `NO_AMOUNT`, `PROPOSAL_DELETED`).
5. SocialSell calls `order` with `proposalId` (+ `ticketId`, `requesterId`), opens the checkout, then `verify`.
6. CareBridge sends `proposal.payment.updated` for each change. The proposal's status and amount are not changed by
   payment. A proposal with a completed payment cannot be deleted or moved back to draft in CareBridge.

A proposal payment records its proposal, ticket and customer; a fee payment records its fee, ticket and customer.

## 13. History, retries, duplicate prevention and refunds

### Records

Each `Payment` row has exactly one subject (a proposal **or** a ticket fee, enforced by a database check), plus the
ticket, customer, installation, provider, mode, order ID, provider payment ID, method, bank, amount, currency,
status, failure reason, refunded amount, and paid / failed / refunded times. Existing proposal payments were kept;
the migration `20261219090000_ticket_fees` added their ticket and customer.

### History

- CareBridge staff: **Services → Payments** (`GET /api/payments`), filterable by status, provider, mode and kind;
  each proposal and each ticket fee shows its own payments.
- SocialSell: **NOT AVAILABLE** as a list endpoint. SocialSell keeps its own history from the payment events, and can
  read the **latest** payment of one proposal or fee with `status`.

### Retries

- After a failure, calling `order` again reopens the **same** order as `PENDING` (Razorpay allows several attempts per
  order). One payment record per order.
- Razorpay Checkout itself offers up to 4 retries in the same window (`retry.max_count: 4`).

### Sending payment records again

**Services → Payments → Sync to SocialSell** (Admin; `POST /api/payments/sync-socialsell`, `{ "dryRun": true }` by default)
sends the current record of every completed or refunded payment again, as `proposal.payment.updated` or
`ticket.fee.payment.updated`. It only reads payments: no order is made, the provider is not contacted, and no amount,
status or date changes. SocialSell keeps one record per payment ID and applies it only when `updatedAt` is newer. A
payment SocialSell did not know may be announced to the customer.

SocialSell can also catch up by itself, without announcing anything: Admin panel → Support tickets → **Reconcile
payments** reads `payments/status` for each unpaid accepted proposal and open fee. Either one is enough.

### Duplicate prevention

- One `PENDING` payment per proposal and per fee (partial unique indexes). Two simultaneous `order` calls return the
  same order (the proposal or fee is locked during the call).
- A paid (or refunded) proposal or fee is never charged again: `order` answers `409 ALREADY_PAID`.
- Each provider payment ID is recorded once; a payment reported on another order is not applied.
- Each provider webhook event ID is applied once, in the same transaction as its effect. The event ID header is not
  covered by the signature, so the same signed body sent again under a new event ID is also answered as a duplicate
  (a replay); the provider's real events always differ in their body.
- An order that is closed because a newer one replaced it, or because its proposal was cancelled or deleted, is sent to
  SocialSell as `FAILED` (with the reason), so its checkout is no longer offered there either.
- A repeated `verify` returns the recorded payment and changes nothing.

### Late captures (marked for review)

A customer can complete a checkout that was already closed: the order was replaced, or the proposal or fee was
cancelled, withdrawn or repriced, or another order already paid it. The money was taken, so the capture is always
recorded as `SUCCESSFUL`, but its `failureReason` starts with **"Needs review:"** and says what to do (for example
"it was already paid by order order_…; refund one of the two payments"). Admins and the people who see payments get a
"Payment received: needs review" notification, and the note shows in red on the payment. A full refund clears it.

### Refunds

- **From CareBridge (admins only):** Refund on a `SUCCESSFUL` payment (Services → Payments, the proposal, or the
  ticket's fee) → `POST /api/payments/:id/refund`. CareBridge refunds the **whole remaining amount** through the
  provider that took the payment, writes an audit entry (`payment.refund`) and, when the provider reports it
  processed, records `REFUNDED` and sends the payment event. If Razorpay reports the refund as pending, it is recorded
  when `refund.processed` arrives. Response: `{ "status": "processed", "refundId": "rfnd_…" }` (or `"pending"`).
- **Refunds made in the Razorpay dashboard** are recorded from the `refund.processed` webhook. A partial refund there
  updates `refundedAmount` while the status stays `SUCCESSFUL`; the status becomes `REFUNDED` when fully refunded.
- A payment made under a provider or mode that is no longer the setting gets `409 PAYMENT_PROVIDER_CHANGED`: refund it
  in that provider's dashboard.
- A second refund of the same payment gets `409 PAYMENT_NOT_PAID`.
- **How a refund is processed.** No database transaction or lock is held while the provider is called:
  1. A short transaction checks the payment and marks the refund as under way, as a `refund:<paymentId>:<refunded so
     far>` row in the payment event ledger (`PaymentWebhookEvent`). Another refund of the same payment, from a second
     click or a second Admin, gets `409 REFUND_IN_PROGRESS` meanwhile.
  2. The provider is asked to refund.
  3. A short transaction writes the `payment.refund` audit entry and, if the provider reports it processed, records it
     (status, refunded amount, timeline, audit, payment event to SocialSell), exactly as before.
- **When the provider call fails, the payment is never marked refunded.**
  - **Refused** (`502 PAYMENT_PROVIDER_ERROR`): the mark is cleared, so it can be tried again at once.
  - **No answer** (`502 PAYMENT_PROVIDER_UNAVAILABLE`): the money may have moved, so the mark stays for 15 minutes,
    and a retry in that time gets `409 REFUND_IN_PROGRESS`. If the refund did go through, the `refund.processed`
    webhook records it; otherwise it can be tried again after 15 minutes. The provider also refuses to refund more
    than was paid.
  - **Pending** (Razorpay): the payment stays `SUCCESSFUL` and a second request gets `409 REFUND_IN_PROGRESS` until
    the webhook records it, or for 15 minutes.
- Partial refunds from CareBridge and refund requests from SocialSell are **NOT AVAILABLE**.

## 14. Error codes

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION` | Body fails validation: both or neither of `proposalId`/`feeId`, malformed IDs, unknown fields. `details` maps field → message |
| 400 | `BAD_REQUEST` | Body is not valid JSON |
| 400 | `INVALID_PAYMENT_SIGNATURE` | The checkout result's signature or order does not match. Nothing recorded |
| 400 | `METHOD_NOT_OFFERED` | Mock checkout with a method not in `PAYMENT_METHODS` |
| 400 | `INVALID_SIGNATURE` | (Provider webhooks) the provider's webhook signature is wrong |
| 401 | `INVALID_CREDENTIALS` | Missing or wrong key, stale timestamp, wrong signature, revoked key |
| 403 | `INSTALLATION_DISABLED` | The installation or company is disabled in CareBridge |
| 403 | `NOT_OWNER` | `requesterId` or `ticketId` does not match the proposal or fee |
| 404 | `PROPOSAL_NOT_FOUND` | No such proposal sent to this installation |
| 404 | `FEE_NOT_FOUND` | No such fee on a ticket from this installation |
| 404 | `PAYMENT_NOT_FOUND` | The order is not this proposal's or fee's |
| 409 | `PROPOSAL_NOT_ACCEPTED` | The proposal is not accepted (or later) |
| 409 | `PROPOSAL_DELETED` | The proposal was deleted (withdrawn) in CareBridge |
| 409 | `NO_AMOUNT` | The proposal has no price |
| 409 | `FEE_CANCELLED` | The fee was cancelled or declined, or is part of a quotation's price |
| 409 | `TICKET_DELETED` | The ticket was deleted |
| 409 | `REQUEST_REJECTED` | The request was rejected: nothing unpaid is charged. It is again if staff reopen it |
| 409 | `FEE_APPROVAL_REQUIRED`, `QUOTATION_PENDING`, `QUOTATION_REJECTED`, `FEE_DECLINED`, `AWAITING_QUOTATION`, `NO_APPROVED_CHARGE`, `NO_CHARGE`, `TEAM_REVIEW` | Combined order with nothing to pay (section 20). `details.balance` is the balance |
| 409 | `ALREADY_PAID` | Already paid or refunded; `details.payment` is the payment |
| 409 | `PAYMENT_NOT_PENDING` | Mock checkout for an order that is not pending |
| 409 | `PAYMENT_PROVIDER_CHANGED` | The payment was made under other payment settings. Call `order` again |
| 409 | `MOCK_PAYMENTS_OFF` | Mock checkout while the mock is not the provider |
| 413 | `TOO_LARGE` | Body over 64 KB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Not `application/json` |
| 429 | `RATE_LIMITED` | Over the installation's rate; see `Retry-After` |
| 502 | `PAYMENT_PROVIDER_UNAVAILABLE` | Razorpay could not be reached |
| 502 | `PAYMENT_PROVIDER_ERROR` | Razorpay refused the request, or made an order for a different amount |
| 503 | `PAYMENTS_NOT_CONFIGURED` | Payment is off or misconfigured (message: "Online payment is not set up in CareBridge yet."). The reasons are shown only to CareBridge admins. SocialSell should show the customer that online payment is not available yet |

Examples, as captured:

```json
{ "error": { "code": "VALIDATION", "message": "proposalId: Name either proposalId or feeId.", "details": { "proposalId": "Name either proposalId or feeId." } } }
{ "error": { "code": "INVALID_CREDENTIALS", "message": "The key, timestamp or signature is missing or invalid." } }
{ "error": { "code": "NOT_OWNER", "message": "This fee belongs to a different person." } }
{ "error": { "code": "NOT_OWNER", "message": "This fee was not applied to this ticket." } }
{ "error": { "code": "FEE_NOT_FOUND", "message": "No fee with this ID was sent to this installation." } }
{ "error": { "code": "PROPOSAL_NOT_ACCEPTED", "message": "Proposal SP-2026-00018 can only be paid once it is accepted." } }
{ "error": { "code": "PAYMENT_NOT_PENDING", "message": "This payment is not waiting to be paid. Start the payment again." } }
{ "error": { "code": "METHOD_NOT_OFFERED", "message": "This payment method is not offered." } }
```

## 15. Configuration

All payment configuration is in CareBridge's `server/.env`; restart the API after changing it. SocialSell has no
payment settings beyond its existing CareBridge connection (`CAREBRIDGE_WEBHOOK_URL`, `CAREBRIDGE_KEY`,
`CAREBRIDGE_SIGNING_SECRET`).

| Variable | Needed for | Notes |
|---|---|---|
| `PAYMENT_PROVIDER` | all | `none`, `mock` or `razorpay`. Unset: `razorpay` if Razorpay keys are set, else `mock` in development and `none` in production |
| `PAYMENT_MODE` | all | `test` (default) or `live` |
| `PAYMENT_METHODS` | optional | Methods the checkout shows, in order, from `upi`, `card`, `netbanking`, `wallet`. Default `upi,card,netbanking`. Unknown values stop the API from starting |
| `PAYMENT_ALLOW_MOCK_IN_PRODUCTION` | mock in production | `true` allows the mock with `NODE_ENV=production`. Private test deployments only |
| `RAZORPAY_KEY_ID` | razorpay | `rzp_test_…` or `rzp_live_…`, matching `PAYMENT_MODE`. Public |
| `RAZORPAY_KEY_SECRET` | razorpay | Secret. Never leaves CareBridge |
| `RAZORPAY_WEBHOOK_SECRET` | razorpay (required for live) | Secret. Verifies Razorpay webhooks |
| `RAZORPAY_API_URL` | optional | Default `https://api.razorpay.com`. For tests only |

The mock's secrets are derived from `ENCRYPTION_KEY`; nothing to set.

CareBridge refuses to offer payment (`503 PAYMENTS_NOT_CONFIGURED`), logs why at start-up (`[payments] Payment is
OFF: …`) and shows the reasons to admins under **Settings → Payments** when:

- the mock is set to live mode, or runs in production without `PAYMENT_ALLOW_MOCK_IN_PRODUCTION=true`;
- Razorpay lacks its key ID or key secret;
- the key kind does not match the mode (`rzp_live_` with `test`, or the reverse);
- live mode has no `RAZORPAY_WEBHOOK_SECRET`.

Webhook configuration:

| Direction | Where | What |
|---|---|---|
| Razorpay → CareBridge | Razorpay Dashboard → Webhooks | URL `https://<CareBridge>/api/webhooks/razorpay`; events `payment.captured`, `payment.failed`, `order.paid`, `refund.processed`; secret = `RAZORPAY_WEBHOOK_SECRET`. Separate webhooks for test and live |
| CareBridge → SocialSell | CareBridge Settings → Companies → edit installation → Update URL | `https://<SocialSell>/api/integrations/support/events`; signed with the installation's signing secret |
| SocialSell → CareBridge | SocialSell's environment | `CAREBRIDGE_WEBHOOK_URL=https://<CareBridge>/api/webhooks/socialsell`, plus the installation key and signing secret |

## 16. What SocialSell must implement

SocialSell is a separate application. To take payments through CareBridge it needs the following. All of it is
implemented in the SocialSell repository at the time of writing (uncommitted); see SocialSell's
`docs/carebridge-proposals.md`.

**Server: calling CareBridge**

1. A client for the four payment calls (section 6), signing each body as in section 3, with the installation key
   and signing secret kept server-side.
2. Its own endpoints for the browser, which check permissions **before** calling CareBridge:
   - proposals: only the person the proposal is for (or the business owner) can pay;
   - ticket fees: only the person who raised the ticket, or the business owner; users of other businesses get 404.
3. Always send `ticketId` (SocialSell's ticket ID) and `requesterId`, so CareBridge checks ownership too.
4. Return to the browser only the checkout fields (section 8). Never forward CareBridge's errors' internal details
   to other users.
5. Forward the checkout's result to `verify`. Never mark anything paid on the browser's word.

**Server: receiving CareBridge's events**

6. Verify `X-CareBridge-Signature` on the raw body and the timestamp; store the event `id`; answer `2xx` quickly.
7. `ticket.fee.updated`: create or update the fee on the ticket whose ID is `externalTicketId`, keyed by `fee.id`,
   only if `fee.updatedAt` is newer. Refuse a fee that moves to another ticket.
8. `ticket.fee.payment.updated` and `proposal.payment.updated`: store the payment (status, amounts, order and
   payment IDs, method, bank, provider, mode, times) only if `payment.updatedAt` is newer.
9. Do not change ticket or proposal status because of a payment.
10. Notify the customer of new fees, cancellations, successful, failed and refunded payments (SocialSell's choice).

**Browser**

11. Open Razorpay Checkout with CareBridge's `keyId`, `orderId`, `amountMinor`, `currency`, `description` and
    `checkoutOptions` (section 8); for `mock`, a simulated checkout labelled **TEST PAYMENT**.
12. Labels: mock → "TEST PAYMENT · simulated"; Razorpay `mode: "test"` → "TEST PAYMENT · Razorpay test mode";
    never show a mock payment as Razorpay.
13. Show `PENDING` as "being confirmed" and refresh from events or `status`.
14. Load Razorpay's script only for Razorpay. If a Content-Security-Policy is added to SocialSell's pages, allow
    `checkout.razorpay.com` (script and frames) and `api.razorpay.com` (frames).

## 17. Not available

| Feature | Status |
|---|---|
| Payment list / history endpoint for SocialSell | **NOT AVAILABLE**. Use events; `status` returns the latest payment of one proposal or fee |
| Refund requests from SocialSell or the customer | **NOT AVAILABLE**. Refunds are made by CareBridge admins |
| Partial refunds from CareBridge | **NOT AVAILABLE** (full remaining amount only). Partial refunds made in Razorpay's dashboard are recorded |
| `PARTIALLY_REFUNDED` status | **NOT AVAILABLE**. A partly refunded payment stays `SUCCESSFUL` with `refundedAmount` |
| Editing a fee's amount after applying it | **NOT AVAILABLE**. Cancel it and apply another |
| Fees on tickets created in CareBridge | **NOT AVAILABLE** |
| Paying an indicative estimate | **NOT AVAILABLE** by design |
| Part of a charge, instalments, deposits | **NOT AVAILABLE**. A charge is paid in full; several charges can be paid one by one or together |
| Invoices, receipts, tax (GST) calculation | **NOT AVAILABLE** |
| Payment links, saved cards, subscriptions, recurring payments | **NOT AVAILABLE** |
| Currency conversion | **NOT AVAILABLE**. The order is in the proposal's or fee's currency; Razorpay must support it for the account |
| Cancelling a pending payment from SocialSell | **NOT AVAILABLE**. An unpaid order simply stays pending and is reused |
| Providers other than mock and Razorpay | **NOT AVAILABLE**. A provider is added by implementing `PaymentProvider` (`server/src/services/payment-providers/types.ts`) |
| Verified operation against Razorpay's real servers | **NOT YET TESTED** (section 10) |

## 18. Staff API in CareBridge (not for SocialSell)

CareBridge's own web app uses these, with a staff session cookie and the `x-sscc-request: 1` header. They are listed
for completeness; SocialSell never calls them.

| Method | Path | Who | Purpose |
|---|---|---|---|
| `GET` | `/api/payments` | Admin or `services.manage` | Payment history. Filters `status`, `provider`, `mode`, `kind` (`proposal`, `fee`), `page`, `pageSize`. `{ items, total, page, pageSize, enabled }`; each item has `kind`, `customer`, `ticket`, `proposal` or `fee`, and the payment fields |
| `GET` | `/api/payments/settings` | Admin | Provider, mode, `ready`, `problems`, `warnings`, `methods`, whether each secret is set (never the values), webhook URL path and events, counts |
| `POST` | `/api/payments/:id/refund` | Admin | Refund (section 13). `409 PAYMENT_NOT_PAID`, `409 PAYMENT_PROVIDER_CHANGED`, `409 REFUND_IN_PROGRESS` |
| `POST` | `/api/payments/:id/simulate-refund` | Admin | Mock only: refund through a signed mock webhook |
| `GET` | `/api/payments/fees` | `settings.manage` (all) or `services.create` (active) | The fee list |
| `POST` | `/api/payments/fees` | `settings.manage` | Add a fee `{ name, amount, currency?, description?, isActive? }`. `409` on a duplicate name |
| `PATCH` | `/api/payments/fees/:id` | `settings.manage` | Change a fee |
| `POST` | `/api/tickets/:ref/fees` | `services.create` + ticket access | Apply `{ supportFeeId }` → `201` with the fee as saved: `id`, `number`, `ticketId`, `supportFeeId`, `name`, `description`, `amount` (`"499.00"`), `currency`, `status` (`OPEN`), `createdById`, `createdByName`, `cancelledAt`, `cancelledBy`, `createdAt`, `updatedAt`, `payments` (`[]`). `422 FEE_NOT_PAYABLE_HERE`, `409 FEE_ALREADY_APPLIED`, `404` inactive fee |
| `POST` | `/api/tickets/:ref/fees/:feeId/cancel` | Who applied it, or `services.manage` | Cancel an unpaid fee. `409 FEE_PAID` |
| `GET` | `/api/tickets/:ref` | Ticket access | Includes `fees` (with `payments`), `feesAllowed`, `paymentsEnabled`. Without `services.view`, `fees` is empty and the estimate is null |
| `GET` | `/api/proposals/:id` | Proposal access | Includes `payments` and `paymentsEnabled` |

## 19. Tests

- `server/tests/payments-proposals.test.ts`: setup checks; mock payments (success, failure, retry, duplicates,
  refunds, SocialSell sync, refusals from other installations); Razorpay through the same workflow against a local
  imitation of Razorpay's API.
- `server/tests/payments-fees.test.ts`: the fee list and permissions; applying and cancelling fees; fee events sent
  only to the ticket's installation; mock fee payments (failure, retry, method, forged results, duplicates,
  cross-installation refusals, ticket status unchanged); Razorpay checkout options, signatures and webhooks for fees;
  refunds through Razorpay and the mock; payment history for both kinds.
- `server/tests/service-payments.test.ts`: request types; fixed price and quotation, unpaid and already paid; rejected
  quotations; fees with approval, declined, and included in a quotation; custom services; update requests; rejection,
  reopening and deletion; refunds; ownership and roles.
- `server/tests/combined-razorpay.test.ts`: one Razorpay order for several charges against the same imitation of
  Razorpay's API: signatures, repeated and early webhooks, wrong amounts, refunds of one part, calls at the same moment.
- The examples in this document were captured from a running CareBridge with the mock provider; every captured
  delivery's signature was verified.

## 20. Balance, fixed prices, additional fees and combined payment

CareBridge works out what a ticket costs and what is still to pay (`server/src/services/charges.ts`). SocialSell asks
and shows the answer.

### Charges

| Charge | Approved by | Becomes payable |
|---|---|---|
| `fixed_price`: the catalogue price of the chosen service (a ticket fee of kind `FIXED_PRICE`) | Choosing the service | At once. Opened by itself when the request arrives, with CareBridge's own price; a price SocialSell sends is never used |
| `quotation`: a final quotation (proposal) | The customer accepting it | Once accepted. A sent, rejected, cancelled or deleted one is not charged |
| `additional_fee`: a fee staff added (kind `ADDITIONAL`) | The customer: `ticket.fee.approved` (docs/WEBHOOK.md) | Once approved |

- They stay separate, each with its own number and payments.
- **Included in a quotation.** When staff mark a fee as part of a quotation's price, only the quotation is charged while
  it is offered, accepted or paid. If it is rejected, withdrawn or deleted, the fee is charged by itself again. A paid
  fee cannot be included. A quotation for the same service and the same amount as a separately charged fixed price is
  refused (`409 FIXED_PRICE_CHARGED_TWICE`).
- **The service changes in SocialSell.** An unpaid fixed price is replaced by the new one. A paid one stays, and no
  other is opened by itself.
- **Requests from before this** are not charged a fixed price by themselves. Staff can: Ticket → Fees.
- **Rejected or deleted request.** Its open orders are closed and nothing unpaid is charged. What was paid stays paid.

### Outstanding

Per charge: its amount less what was successfully paid for it. A refund is reported in `refunded` but never becomes due
again. Amounts in different currencies are never added together: the main one is at the top, others in `otherCurrencies`.

### `POST /api/webhooks/socialsell/payments/balance`

Signed like the other calls. Body: `ticketId` (SocialSell's), or `proposalId`, or `feeId`; optionally `requesterId`.

```json
{
  "ticketId": "0c4f…", "ticketNumber": "SS-2026-00053", "externalTicketId": "req-1",
  "requestType": "SERVICE_REQUEST",
  "eligible": true, "reason": null,
  "currency": "INR", "charged": "2300.00", "paid": "0.00", "refunded": "0.00", "outstanding": "2300.00", "payableNow": "2300.00",
  "combined": true,
  "charges": [
    { "kind": "fixed_price", "proposalId": null, "feeId": "7a1b…", "number": "SF-2026-00015", "title": "Website setup", "amount": "1300.00", "currency": "INR",
      "paid": "0.00", "refunded": "0.00", "outstanding": "1300.00", "state": "due", "payable": true, "reason": null, "includedIn": null },
    { "kind": "quotation", "proposalId": "9d2e…", "feeId": null, "number": "SP-2026-00024", "title": "Extra pages", "amount": "1000.00", "currency": "INR",
      "paid": "0.00", "refunded": "0.00", "outstanding": "1000.00", "state": "due", "payable": true, "reason": null, "includedIn": null }
  ],
  "otherCurrencies": []
}
```

`state`: `due`, `paid`, `partially_refunded`, `refunded`, `review`, `awaiting_approval`, `declined`, `included`, `not_charged`.
When `eligible` is false, `reason` is `{ code, message }`:

| `code` | Meaning |
|---|---|
| `TICKET_DELETED`, `REQUEST_REJECTED` | The request ended |
| `PAYMENTS_NOT_CONFIGURED` | Something is due, but online payment is not set up |
| `TEAM_REVIEW` | A payment does not match what is charged now |
| `FEE_APPROVAL_REQUIRED` | An additional fee waits for the customer's approval |
| `QUOTATION_PENDING` | A quotation waits for the customer's decision |
| `ALREADY_PAID` | Everything approved is paid |
| `QUOTATION_REJECTED`, `FEE_DECLINED` | The customer said no; nothing else is charged |
| `AWAITING_QUOTATION` | A service without a fixed price: the team quotes first |
| `NO_APPROVED_CHARGE` | An ordinary update request |
| `NO_CHARGE` | Technical support without a charge |

### Combined payment

Send `{ "ticketId", "requesterId", "combined": true }` to `order`, then the same with the usual fields to `verify`,
`status` and `mock-checkout`. The order is for everything payable now: 1,300 fixed price + 1,000 accepted quotation =
2,300. If the fixed price is already paid, it is for the 1,000 left. An amount in the body is refused.

- The answer is the usual checkout answer with `kind: "combined"`, `combined: true` and `parts` (one per charge). With a
  single charge left it is that charge's ordinary order, with `combined: false` and one part.
- Asking again returns the same order while what is due is the same. Otherwise a new one replaces it, and starting a
  single payment closes an open combined one, and the other way round.
- The provider must confirm the whole amount before any part is recorded as paid; then all are.
- Each part is a `Payment` of its own and is reported with the existing events (`ticket.fee.payment.updated`,
  `proposal.payment.updated`), with the same `orderId` and `paymentId`. No new event is needed.
- **Refunds.** An Admin refunds one part at a time. A refund made in Razorpay's dashboard names only the whole payment:
  it goes to the part being refunded from CareBridge, otherwise from the last part back.
- A SocialSell that does not use `combined` keeps paying one charge after the other, with the same total.
