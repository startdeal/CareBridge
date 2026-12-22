-- Lead Management. Additive: two new tables (Lead, LeadActivity), two enums, and a nullable Notification.leadId.
-- Existing rows are not changed. Roles: a Developer role is added only if no role of that name exists, and the
-- existing Sales Executive role (created if missing) gains the lead permissions. No other role is touched.

-- CreateEnum
CREATE TYPE "LeadStage" AS ENUM ('NEW', 'CONTACTED', 'INTERESTED', 'MEETING', 'PROPOSAL_SENT', 'NEGOTIATION', 'WON', 'LOST');

-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('WEBSITE', 'REFERRAL', 'SOCIAL_MEDIA', 'SOCIALSELL', 'COLD_CALL', 'EMAIL_CAMPAIGN', 'EVENT', 'ADVERTISEMENT', 'PARTNER', 'OTHER');

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "leadId" TEXT;

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "businessName" TEXT NOT NULL,
    "contactName" TEXT NOT NULL,
    "email" TEXT NOT NULL DEFAULT '',
    "phone" TEXT NOT NULL DEFAULT '',
    "businessType" TEXT NOT NULL DEFAULT '',
    "requirements" TEXT NOT NULL DEFAULT '',
    "source" "LeadSource" NOT NULL DEFAULT 'OTHER',
    "stage" "LeadStage" NOT NULL DEFAULT 'NEW',
    "stageChangedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lostReason" TEXT NOT NULL DEFAULT '',
    "ownerId" TEXT,
    "createdById" TEXT,
    "nextFollowUpAt" TIMESTAMP(3),
    "followUpNote" TEXT NOT NULL DEFAULT '',
    "followUpRemindedAt" TIMESTAMP(3),
    "lastContactedAt" TIMESTAMP(3),
    "customerId" TEXT,
    "convertedAt" TIMESTAMP(3),
    "convertedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadActivity" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "body" TEXT NOT NULL DEFAULT '',
    "actorId" TEXT,
    "actorName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Lead_number_key" ON "Lead"("number");

-- CreateIndex
CREATE INDEX "Lead_ownerId_stage_idx" ON "Lead"("ownerId", "stage");

-- CreateIndex
CREATE INDEX "Lead_stage_idx" ON "Lead"("stage");

-- CreateIndex
CREATE INDEX "Lead_nextFollowUpAt_idx" ON "Lead"("nextFollowUpAt");

-- CreateIndex
CREATE INDEX "Lead_customerId_idx" ON "Lead"("customerId");

-- CreateIndex
CREATE INDEX "Lead_email_idx" ON "Lead"("email");

-- CreateIndex
CREATE INDEX "Lead_createdAt_idx" ON "Lead"("createdAt");

-- CreateIndex
CREATE INDEX "LeadActivity_leadId_createdAt_idx" ON "LeadActivity"("leadId", "createdAt");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_convertedById_fkey" FOREIGN KEY ("convertedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadActivity" ADD CONSTRAINT "LeadActivity_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Developer: works on the tickets assigned to them. Created only when no role with this name exists, so an
-- administrator's own Developer role is never changed.
WITH r AS (
  INSERT INTO "Role" ("id", "name", "description", "isSystem", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, 'Developer', 'Works on assigned technical tickets: status, priority, replies and internal notes', false, now(), now()
  WHERE NOT EXISTS (SELECT 1 FROM "Role" WHERE lower("name") = 'developer')
  RETURNING "id"
)
INSERT INTO "RolePermission" ("roleId", "permission")
SELECT r."id", p FROM r, unnest(ARRAY['dashboard.view', 'customers.view', 'tickets.view', 'tickets.change_status', 'tickets.change_priority', 'tickets.reply', 'tickets.internal_notes']) AS p;

-- Sales Executive: reused when it exists (only the lead permissions are added), created when it does not.
INSERT INTO "Role" ("id", "name", "description", "isSystem", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, 'Sales Executive', 'Registers and works their own leads, and converts them into customers', false, now(), now()
WHERE NOT EXISTS (SELECT 1 FROM "Role" WHERE lower("name") = 'sales executive');

INSERT INTO "RolePermission" ("roleId", "permission")
SELECT r."id", p FROM "Role" r, unnest(ARRAY['dashboard.view', 'customers.view', 'leads.view', 'leads.create', 'leads.edit', 'leads.convert']) AS p
WHERE lower(r."name") = 'sales executive' AND r."key" IS NULL
  AND (p LIKE 'leads.%' OR NOT EXISTS (SELECT 1 FROM "RolePermission" x WHERE x."roleId" = r."id"))
ON CONFLICT DO NOTHING;
