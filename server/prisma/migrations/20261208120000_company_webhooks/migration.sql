-- CreateEnum
CREATE TYPE "InboundStatus" AS ENUM ('PENDING', 'PROCESSING', 'DONE', 'FAILED');

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "installationId" TEXT,
ADD COLUMN     "sourceUserId" TEXT;

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "installationId" TEXT,
ADD COLUMN     "sourceTicketId" TEXT;

-- CreateTable
CREATE TABLE "Company" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Company_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Installation" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "ratePerMinute" INTEGER NOT NULL DEFAULT 300,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Installation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstallationCredential" (
    "id" TEXT NOT NULL,
    "installationId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "signingSecretEnc" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstallationCredential_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEvent" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "installationId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "payload" JSONB,
    "orderingKey" TEXT,
    "status" "InboundStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "lease" TEXT,
    "lastError" TEXT,
    "ticketId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "InboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookStat" (
    "minute" TIMESTAMP(3) NOT NULL,
    "installationId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "totalMs" DOUBLE PRECISION NOT NULL,
    "maxMs" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "WebhookStat_pkey" PRIMARY KEY ("minute","installationId","outcome")
);

-- CreateTable
CREATE UNLOGGED TABLE "WebhookRate" (
    "installationId" TEXT NOT NULL,
    "fullAt" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "WebhookRate_pkey" PRIMARY KEY ("installationId")
);

-- CreateTable
CREATE TABLE "WorkerHeartbeat" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WorkerHeartbeat_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Company_name_key" ON "Company"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Installation_companyId_name_key" ON "Installation"("companyId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "InstallationCredential_keyId_key" ON "InstallationCredential"("keyId");

-- CreateIndex
CREATE INDEX "InstallationCredential_installationId_idx" ON "InstallationCredential"("installationId");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_seq_key" ON "InboundEvent"("seq");

-- CreateIndex
CREATE INDEX "InboundEvent_nextAttemptAt_idx" ON "InboundEvent"("nextAttemptAt");

-- CreateIndex
CREATE INDEX "InboundEvent_orderingKey_seq_idx" ON "InboundEvent"("orderingKey", "seq");

-- CreateIndex
CREATE INDEX "InboundEvent_status_finishedAt_idx" ON "InboundEvent"("status", "finishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEvent_installationId_eventId_key" ON "InboundEvent"("installationId", "eventId");

-- CreateIndex
CREATE INDEX "Customer_companyId_idx" ON "Customer"("companyId");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_installationId_sourceUserId_key" ON "Customer"("installationId", "sourceUserId");

-- CreateIndex
CREATE INDEX "Ticket_companyId_createdAt_idx" ON "Ticket"("companyId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Ticket_installationId_sourceTicketId_key" ON "Ticket"("installationId", "sourceTicketId");

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES "Installation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES "Installation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Installation" ADD CONSTRAINT "Installation_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallationCredential" ADD CONSTRAINT "InstallationCredential_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES "Installation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstallationCredential" ADD CONSTRAINT "InstallationCredential_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundEvent" ADD CONSTRAINT "InboundEvent_installationId_fkey" FOREIGN KEY ("installationId") REFERENCES "Installation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Company isolation, enforced by the database itself.

-- An installation stays with its company.
CREATE FUNCTION "installation_keeps_company"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."companyId" IS DISTINCT FROM OLD."companyId" THEN
    RAISE EXCEPTION 'An installation cannot move to another company';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "Installation_company" BEFORE UPDATE OF "companyId" ON "Installation"
  FOR EACH ROW EXECUTE FUNCTION "installation_keeps_company"();

-- A customer's company comes from the installation it arrived through, and never changes.
CREATE FUNCTION "customer_sets_company"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."installationId" IS DISTINCT FROM OLD."installationId" THEN
    RAISE EXCEPTION 'A customer cannot move to another installation';
  END IF;
  NEW."companyId" := (SELECT i."companyId" FROM "Installation" i WHERE i."id" = NEW."installationId");
  RETURN NEW;
END $$;
CREATE TRIGGER "Customer_company" BEFORE INSERT OR UPDATE OF "companyId", "installationId" ON "Customer"
  FOR EACH ROW EXECUTE FUNCTION "customer_sets_company"();

-- A ticket's company comes from its customer.
CREATE FUNCTION "ticket_sets_company"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c RECORD;
BEGIN
  SELECT "companyId", "installationId" INTO c FROM "Customer" WHERE "id" = NEW."customerId";
  IF NEW."installationId" IS NOT NULL AND NEW."installationId" IS DISTINCT FROM c."installationId" THEN
    RAISE EXCEPTION 'The ticket and its customer belong to different installations';
  END IF;
  IF TG_OP = 'UPDATE' AND c."companyId" IS DISTINCT FROM OLD."companyId" THEN
    RAISE EXCEPTION 'A ticket cannot move to another company';
  END IF;
  NEW."companyId" := c."companyId";
  RETURN NEW;
END $$;
CREATE TRIGGER "Ticket_company" BEFORE INSERT OR UPDATE OF "customerId", "companyId", "installationId" ON "Ticket"
  FOR EACH ROW EXECUTE FUNCTION "ticket_sets_company"();
