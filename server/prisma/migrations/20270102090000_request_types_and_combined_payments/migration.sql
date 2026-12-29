-- What each ticket is (support, service request, update request), the fixed price of a chosen service and the
-- customer's approval of fees, fees that are part of a quotation, and one order for several charges.
-- Only adds types, columns and one table. The two UPDATEs fill in the new columns; no existing value changes.
CREATE TYPE "RequestType" AS ENUM ('TECHNICAL_SUPPORT', 'SERVICE_REQUEST', 'UPDATE_REQUEST');
CREATE TYPE "TicketFeeKind" AS ENUM ('FIXED_PRICE', 'ADDITIONAL');
CREATE TYPE "FeeApproval" AS ENUM ('PENDING', 'APPROVED', 'DECLINED');

ALTER TABLE "Ticket" ADD COLUMN "requestType" "RequestType" NOT NULL DEFAULT 'TECHNICAL_SUPPORT',
ADD COLUMN "requestTypeSetBy" TEXT,
ADD COLUMN "rejectedAt" TIMESTAMP(3);

ALTER TABLE "TicketFee" ADD COLUMN "kind" "TicketFeeKind" NOT NULL DEFAULT 'ADDITIONAL',
ADD COLUMN "serviceId" TEXT,
ADD COLUMN "approval" "FeeApproval" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "approvalAt" TIMESTAMP(3),
ADD COLUMN "approvalBy" TEXT,
ADD COLUMN "includedInId" TEXT;

CREATE TABLE "PaymentGroup" (
    "id" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "providerPaymentId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "installationId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentGroup_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "Payment" ADD COLUMN "groupId" TEXT;

CREATE UNIQUE INDEX "PaymentGroup_orderId_key" ON "PaymentGroup"("orderId");
CREATE UNIQUE INDEX "PaymentGroup_providerPaymentId_key" ON "PaymentGroup"("providerPaymentId");
CREATE INDEX "PaymentGroup_ticketId_idx" ON "PaymentGroup"("ticketId");
CREATE INDEX "Payment_groupId_idx" ON "Payment"("groupId");
CREATE INDEX "TicketFee_includedInId_idx" ON "TicketFee"("includedInId");
-- A ticket is charged one fixed price at a time.
CREATE UNIQUE INDEX "TicketFee_one_fixed_price" ON "TicketFee"("ticketId") WHERE "kind" = 'FIXED_PRICE' AND "status" = 'OPEN';

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "PaymentGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentGroup" ADD CONSTRAINT "PaymentGroup_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentGroup" ADD CONSTRAINT "PaymentGroup_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_includedInId_fkey" FOREIGN KEY ("includedInId") REFERENCES "Proposal"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Existing tickets, by the same rule as new ones (services/request-type.ts). No fixed price is charged for them.
UPDATE "Ticket" SET
  "requestType" = CASE
    WHEN "serviceId" IS NOT NULL OR "customServiceName" <> '' THEN 'SERVICE_REQUEST'::"RequestType"
    WHEN "module" = 'Update requests' AND "category" IN ('CUSTOM_DEVELOPMENT', 'INTEGRATION') THEN 'SERVICE_REQUEST'::"RequestType"
    WHEN "module" = 'Update requests' THEN 'UPDATE_REQUEST'::"RequestType"
    ELSE 'TECHNICAL_SUPPORT'::"RequestType" END,
  "rejectedAt" = CASE WHEN "status" = 'REJECTED' THEN COALESCE("closedAt", "updatedAt") END
WHERE "serviceId" IS NOT NULL OR "customServiceName" <> '' OR "module" = 'Update requests' OR "status" = 'REJECTED';

-- A fee the customer already paid, or started to pay, was approved by them.
UPDATE "TicketFee" f SET "approval" = 'APPROVED', "approvalAt" = p."at", "approvalBy" = c."name"
FROM (SELECT "ticketFeeId", MIN("createdAt") AS "at" FROM "Payment" WHERE "ticketFeeId" IS NOT NULL GROUP BY "ticketFeeId") p, "Ticket" t, "Customer" c
WHERE p."ticketFeeId" = f."id" AND t."id" = f."ticketId" AND c."id" = t."customerId";
