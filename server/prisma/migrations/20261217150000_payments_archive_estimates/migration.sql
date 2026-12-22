-- Razorpay payments for accepted proposals, proposal deletion (archive), and an indicative cost estimate on tickets.
-- Additive only: new columns, two new tables. No existing row is changed.

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'SUCCESSFUL', 'FAILED', 'REFUNDED');

-- AlterTable
ALTER TABLE "Proposal" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "deletedById" TEXT,
ADD COLUMN     "deletedByName" TEXT;

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "estimateAmount" DECIMAL(12,2),
ADD COLUMN     "estimateCurrency" TEXT,
ADD COLUMN     "estimateNote" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "estimateUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "estimateUpdatedBy" TEXT;

-- CreateTable
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "proposalId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'RAZORPAY',
    "orderId" TEXT NOT NULL,
    "providerPaymentId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "failureReason" TEXT NOT NULL DEFAULT '',
    "refundedAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "installationId" TEXT,
    "paidAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "refundedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentWebhookEvent" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Payment_orderId_key" ON "Payment"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_providerPaymentId_key" ON "Payment"("providerPaymentId");

-- CreateIndex
CREATE INDEX "Payment_proposalId_idx" ON "Payment"("proposalId");

-- CreateIndex
CREATE INDEX "Payment_status_createdAt_idx" ON "Payment"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "Proposal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one open (pending) Razorpay order per proposal, so retries and double clicks never create a second one.
CREATE UNIQUE INDEX "Payment_one_pending_per_proposal" ON "Payment"("proposalId") WHERE "status" = 'PENDING';
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_amount_positive" CHECK ("amount" > 0 AND "refundedAmount" >= 0 AND "refundedAmount" <= "amount");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_currency_code" CHECK ("currency" ~ '^[A-Z]{3}$');
-- An estimate has both an amount and a currency, or neither.
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_estimate_complete" CHECK (("estimateAmount" IS NULL) = ("estimateCurrency" IS NULL) AND ("estimateAmount" IS NULL OR "estimateAmount" >= 0));
