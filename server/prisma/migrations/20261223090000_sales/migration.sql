-- Sales: what a lead is worth and about, further sales to existing customers, monthly targets, and follow-ups with
-- customers after the sale. Additive: new columns with defaults and two new tables. No existing row changes meaning.

-- CreateEnum
CREATE TYPE "LeadKind" AS ENUM ('NEW_BUSINESS', 'ADDITIONAL_SERVICE', 'CUSTOM_DEVELOPMENT');

-- CreateEnum
CREATE TYPE "CustomerFollowUpKind" AS ENUM ('ONBOARDING', 'RENEWAL', 'SATISFACTION', 'GENERAL');

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'INR',
ADD COLUMN     "expectedValue" DECIMAL(12,2),
ADD COLUMN     "forCustomerId" TEXT,
ADD COLUMN     "interestedIn" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "kind" "LeadKind" NOT NULL DEFAULT 'NEW_BUSINESS';

-- CreateTable
CREATE TABLE "SalesTarget" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "revenue" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "conversions" INTEGER,
    "setByName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesTarget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerFollowUp" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "kind" "CustomerFollowUpKind" NOT NULL,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "remindedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedBy" TEXT,
    "outcome" TEXT NOT NULL DEFAULT '',
    "createdById" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomerFollowUp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SalesTarget_month_idx" ON "SalesTarget"("month");

-- CreateIndex
CREATE UNIQUE INDEX "SalesTarget_userId_month_key" ON "SalesTarget"("userId", "month");

-- CreateIndex
CREATE INDEX "CustomerFollowUp_customerId_completedAt_idx" ON "CustomerFollowUp"("customerId", "completedAt");

-- CreateIndex
CREATE INDEX "CustomerFollowUp_completedAt_dueAt_idx" ON "CustomerFollowUp"("completedAt", "dueAt");

-- CreateIndex
CREATE INDEX "Lead_forCustomerId_idx" ON "Lead"("forCustomerId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_forCustomerId_fkey" FOREIGN KEY ("forCustomerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesTarget" ADD CONSTRAINT "SalesTarget_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomerFollowUp" ADD CONSTRAINT "CustomerFollowUp_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
