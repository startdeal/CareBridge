# Database

PostgreSQL, through Prisma. The full definition is [server/prisma/schema.prisma](../server/prisma/schema.prisma). Change it, then run `npm run migrate:dev -w server` to create a migration.

```mermaid
erDiagram
  Role ||--o{ User : has
  Role ||--o{ RolePermission : grants
  User ||--o{ Session : "signs in with"
  User |o--o{ Customer : manages
  Customer ||--o{ Ticket : raises
  Customer ||--o{ CustomerNote : has
  User |o--o{ Ticket : "is assigned"
  Ticket ||--o{ TicketReply : has
  Ticket ||--o{ TicketNote : has
  Ticket ||--o{ Attachment : has
  Customer ||--o{ Proposal : receives
  Ticket |o--o{ Proposal : "leads to"
  Service |o--o{ Proposal : "is offered in"
  Customer ||--o{ Activity : timeline
  User |o--o{ Lead : owns
  Lead }o--o| Customer : "becomes"
  LeadImport |o--o{ Lead : added
  Customer |o--o{ Lead : "further sales"
  Customer ||--o{ CustomerFollowUp : "is followed up"
  User ||--o{ SalesTarget : "aims for"
  User ||--o{ Notification : receives
  Conversation ||--o{ ConversationParticipant : includes
  User ||--o{ ConversationParticipant : "takes part as"
  Conversation ||--o{ ConversationMessage : holds
  ConversationMessage ||--o{ ConversationFile : has
  ConversationMessage ||--o{ ConversationMessageChange : "was changed by"
  Customer ||--o{ OutboundEvent : "is told"
  OutboundEvent ||--o{ WebhookDelivery : "is sent by"
  WebhookEndpoint ||--o{ WebhookDelivery : receives
  ApiKey ||--o{ IdempotencyRecord : remembers
  Company ||--o{ Installation : has
  Company |o--o{ Customer : owns
  Company |o--o{ Ticket : owns
  Installation ||--o{ InstallationCredential : "signs in with"
  Installation ||--o{ InboundEvent : sends
  Installation ||--o{ WebhookDelivery : "is sent updates by"
```

| Table | Holds | Worth knowing |
|---|---|---|
| `Role`, `RolePermission` | Roles and their permissions | Built-in roles have a `key` (`ADMIN`, `MANAGER`). Admin's permissions are not stored: it always has all |
| `Permission` | The permissions the app declares ([PERMISSIONS.md](PERMISSIONS.md)) | Updated when the server starts; rows are never deleted. `reviewedAt` is null while it is new to Admins, `retiredAt` is set once the app no longer has it. `RolePermission.permission` holds the same key |
| `User` | Team members | `email` unique; only a password hash is stored. `bulkMessaging`: Admin allowed this person to create message groups and send bulk messages (their role may allow it too: `messages.bulk` in `RolePermission`) |
| `Session` | Signed-in sessions | The ID is a hash of the cookie |
| `Customer` | Customers | `socialSellAccountId` unique: the link to SocialSell |
| `CustomerNote`, `TicketNote` | Internal notes | Separate tables, never read by the integration |
| `Lead`, `LeadActivity` | Possible sales and their history | `kind` and `forCustomerId` mark a further sale to an existing customer. `expectedValue` is an estimate, never revenue |
| `LeadImport` | Imports of leads from Excel or CSV | Counts only: the file is not stored. `Lead.importId` marks the leads it added. Kept when those are deleted; what was deleted, and by whom, is in `AuditLog` (`lead.import_delete`) |
| `CustomerFollowUp` | Onboarding, renewals, satisfaction checks | `remindedAt` stops a second reminder; a new date clears it |
| `SalesTarget` | Monthly targets | One per person and month. Revenue is not stored: it is counted from `Payment` |
| `Ticket` | Requests | `number` unique (`SS-2026-00001`). `priority` and `status` are separate. `externalRef` unique: SocialSell's ticket ID. `deletedAt`: deleted in SocialSell, kept read-only and left out of lists and counts. `sourceUpdatedAt`: time of the last SocialSell edit applied. `serviceId` or `customServiceName`: what the customer asked for. `estimate…`: from before proposals were the only quotation, read-only |
| `TicketReply` | Conversation the customer can see | |
| `Attachment` | File details | Files are in `UPLOAD_DIR`. A set `noteId` makes one private |
| `Counter` | Yearly ticket and proposal numbers | |
| `Service` | Catalogue of what you offer | The master catalogue, also sent to SocialSell. `name` unique |
| `Proposal` | Offers to customers | `number` unique (`SP-2026-00001`). `internalNotes` is private. `serviceId`, or `customServiceName` for a service outside the catalogue |
| `SupportFee` | Admins' list of fixed fees | `name` unique |
| `TicketFee` | A fee on a ticket: the fixed price of the chosen service (`kind` `FIXED_PRICE`, one open per ticket) or an additional one, with the customer's `approval`. `includedInId`: the proposal whose price contains it | `number` unique (`SF-2026-00001`). Name and amount are copied, so later changes to the list do not alter it |
| `PaymentGroup` | One order for several charges of a ticket, with the provider's own order and payment ID and the total | `orderId` and `providerPaymentId` unique. Each charge has its own `Payment` with `groupId` |
| `Payment` | A customer's payment for one proposal or one ticket fee | In a group the IDs have the charge's number behind them (`order_x:SF-2026-00001`). `orderId` and `providerPaymentId` unique; at most one pending per proposal or fee. `amount` and `refundedAmount` have two decimals. No card or account details |
| `PaymentWebhookEvent` | Provider webhook events already handled, and refunds under way | The ID is `<provider>:<event ID>`, so a repeat is never applied twice |
| `Activity` | Customer timeline and ticket history | `isInternal` entries need the notes permission |
| `Notification` | Alerts in the app | `conversationId`: about internal messages; at most one unread per person and conversation |
| `Conversation` | Internal messages between team members: direct, group or bulk (`ANNOUNCEMENT`) | Separate tables, never read by the integration. `uniqueKey` allows one direct conversation per pair, and stops a repeated request from creating a second group or bulk message. `lastSeq`: number of the latest message |
| `ConversationParticipant` | Who is in it, and how far they have read | One per person and conversation. Unread is `lastSeq` minus `lastReadSeq`. `leftAt`: removed, without access; the row stays. `joinedSeq`: the latest message when they came in |
| `ConversationMessage`, `ConversationFile` | Messages and their files | `seq` counts from 1 in each conversation. `clientId` is unique per sender and conversation, so a repeat is not stored twice. Never removed: `editedAt` and `deletedAt` mark a message its sender changed or deleted. Files are in `UPLOAD_DIR`, also after a deletion |
| `ConversationMessageChange` | History of a message: one row per edit and for the deletion | `kind`, `bodyBefore`, `bodyAfter` (null for a deletion), `changedById` and the time. The sender and the time it was sent are on the message. Not shown on any screen or by the API; the audit log records that a message was edited or deleted, without its text |
| `AuditLog` | Who changed what, and when | |
| `Setting` | Company name, currency, plans, modules, the attendance office area and the working hours | `attendance.office` (latitude, longitude, radius, required accuracy) and `attendance.hours` (start, end, time zone) and `attendance.developersFrom` (when attendance began to cover Developers, so earlier days are not shown as missed) are read only by the attendance service and are not sent with the general settings |
| `Attendance` | A Sales Executive's or Developer's working day | One per person and `date` (in `timeZone`: the company's, from `attendance.hours`, or `Asia/Kolkata` until Admin saves the hours; days from earlier versions may have the device's). `punchInAt`/`punchOutAt` are server times; a check keeps punch-out after punch-in. `timing`, `onTimeUntil` and `lateUntil` keep the punch-in result and the times it was judged by (null for days before time rules existed) |
| `AttendanceRule` | Punch-in times set by Admin | One per `startDate`; the latest started one is in force. With none, the standard times in `shared` apply. A check keeps `onTimeUntil` before `lateUntil` |
| `EarlyCheckout` | A request to punch out before the working hours end | One per `Attendance`. `leaveAt` is the checkout time asked for; `status`, `decidedBy` and `decisionComment` hold Admin's decision |
| `AttendancePunch` | What was captured at a punch: photo and location | One `IN` and one `OUT` per day. The photo file (`photoKey`) is in `UPLOAD_DIR`, encrypted with `ENCRYPTION_KEY`. Location is optional, with `locationError` saying why it is missing |
| `LeaveRequest` | Leave asked for, and the decision | Whole days, `startDate` to `endDate` included; a check keeps them in order. `days` leaves out Sundays (requests decided before that rule keep their count). `status` `WITHDRAWN`: taken back by the employee while pending, kept as history. `CANCELLED`: approved, then cancelled by Admin (`cancelledById`, `cancelledAt`, `cancelReason`); the approval stays. `half` (`FIRST`, `SECOND`) makes it half of a single day; null for whole days |
| `ApiKey` | Keys for SocialSell | Key hashed; signing secret encrypted |
| `IdempotencyRecord` | Recent SocialSell requests | Stops repeats from acting twice. Kept 7 days |
| `OutboundEvent` | What SocialSell should be told | `seq` gives the order. About a customer, or (`serviceId`) about a catalogue service and then no customer, ticket or proposal; a check enforces it |
| `WebhookEndpoint`, `WebhookDelivery` | Where events go, and each attempt. A delivery goes to an older endpoint or to one installation, never both | Secret encrypted. A trigger refuses a delivery to an installation the ticket did not come from |
| `Company`, `Installation` | Businesses using SocialSell, and each copy of it, with the URL its ticket updates go to | Triggers fill in `companyId` on customers and tickets, and stop them changing company |
| `InstallationCredential` | Webhook keys | Key hashed; signing secret encrypted |
| `InboundEvent` | The webhook queue | Unique per installation and event ID. Content is removed once processed. Done events kept 30 days, failed 90 |
| `WebhookStat`, `WorkerHeartbeat` | Monitoring figures | Kept 30 days and 1 day |
| `WebhookRate` | Rate limits | Unlogged: losing it only resets the limits |

## Changing the schema safely

- Production applies migrations with `prisma migrate deploy` only; it never resets or rewrites the database.
- Some objects exist only in the migrations' own SQL, which `schema.prisma` cannot describe: the partial index
  `Ticket_deletedAt_idx`, the partial unique indexes `Payment_one_pending_per_proposal` and
  `Payment_one_pending_per_fee` (one pending order at a time), the CHECK constraints, the company-isolation triggers
  and the unlogged `WebhookRate` table. Create new migrations with `prisma migrate dev --create-only` and remove any
  statement that would drop these before applying it.
- Payments keep their proposal, fee and ticket: those links are `ON DELETE RESTRICT` in the database and in
  `schema.prisma`. Check with `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`
  that the schema and the database agree (it prints an empty migration).
