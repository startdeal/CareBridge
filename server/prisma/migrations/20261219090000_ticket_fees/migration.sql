-- Ticket fees (fixed-price support) and payments for them, next to proposal payments. Additive: two new tables, new
-- columns on Payment (customerId and ticketId filled in from each existing payment's proposal), and Payment.proposalId
-- no longer required. Existing payments keep every value they had.

-- CreateEnum
CREATE TYPE "TicketFeeStatus" AS ENUM ('OPEN', 'CANCELLED');

-- CreateTable
CREATE TABLE "SupportFee" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SupportFee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SupportFee_name_key" ON "SupportFee"("name");
ALTER TABLE "SupportFee" ADD CONSTRAINT "SupportFee_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "SupportFee" ADD CONSTRAINT "SupportFee_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$');

-- CreateTable
CREATE TABLE "TicketFee" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "supportFeeId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "TicketFeeStatus" NOT NULL DEFAULT 'OPEN',
    "createdById" TEXT,
    "createdByName" TEXT NOT NULL,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TicketFee_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TicketFee_number_key" ON "TicketFee"("number");
CREATE INDEX "TicketFee_ticketId_idx" ON "TicketFee"("ticketId");
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_supportFeeId_fkey" FOREIGN KEY ("supportFeeId") REFERENCES "SupportFee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_amount_positive" CHECK ("amount" > 0);
ALTER TABLE "TicketFee" ADD CONSTRAINT "TicketFee_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$');

-- AlterTable: what each payment is for, and how it was paid.
ALTER TABLE "Payment" ALTER COLUMN "proposalId" DROP NOT NULL,
ADD COLUMN "ticketFeeId" TEXT,
ADD COLUMN "ticketId" TEXT,
ADD COLUMN "customerId" TEXT,
ADD COLUMN "method" TEXT,
ADD COLUMN "bank" TEXT;

-- Every existing payment is a proposal payment: its customer and ticket are the proposal's.
UPDATE "Payment" AS pay SET "customerId" = p."customerId", "ticketId" = p."ticketId"
FROM "Proposal" AS p WHERE p."id" = pay."proposalId";
ALTER TABLE "Payment" ALTER COLUMN "customerId" SET NOT NULL;

CREATE INDEX "Payment_ticketFeeId_idx" ON "Payment"("ticketFeeId");
CREATE INDEX "Payment_ticketId_idx" ON "Payment"("ticketId");
CREATE INDEX "Payment_customerId_idx" ON "Payment"("customerId");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_ticketFeeId_fkey" FOREIGN KEY ("ticketFeeId") REFERENCES "TicketFee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Each payment is for exactly one proposal or one ticket fee.
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_one_subject" CHECK (("proposalId" IS NULL) <> ("ticketFeeId" IS NULL));
-- At most one open (pending) order per ticket fee, as for proposals.
CREATE UNIQUE INDEX "Payment_one_pending_per_fee" ON "Payment"("ticketFeeId") WHERE "status" = 'PENDING';
