-- The service a SocialSell customer asked for (from the catalogue, or one they describe), a custom service on a
-- proposal, and catalogue updates to SocialSell. Only adds columns and lets an outgoing event be about a catalogue
-- service instead of a customer; no existing row changes.
-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN "serviceId" TEXT,
ADD COLUMN "customServiceName" TEXT NOT NULL DEFAULT '',
ADD COLUMN "customServiceDescription" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "Proposal" ADD COLUMN "customServiceName" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "OutboundEvent" ADD COLUMN "serviceId" TEXT,
ALTER COLUMN "customerId" DROP NOT NULL;

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE SET NULL ON UPDATE CASCADE;
