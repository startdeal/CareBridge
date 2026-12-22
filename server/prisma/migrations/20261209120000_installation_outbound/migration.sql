-- Updates back to each company's SocialSell. Reuses the outbox (OutboundEvent) and the delivery queue
-- (WebhookDelivery): a delivery now goes either to an older webhook endpoint or to one installation.
-- Additive only: existing rows are unchanged.

-- Where an installation receives updates. Nothing is sent while it is empty.
ALTER TABLE "Installation" ADD COLUMN "outboundUrl" TEXT;

ALTER TABLE "WebhookDelivery" ALTER COLUMN "endpointId" DROP NOT NULL;
ALTER TABLE "WebhookDelivery" ADD COLUMN "installationId" TEXT;
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_installationId_fkey"
  FOREIGN KEY ("installationId") REFERENCES "Installation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "WebhookDelivery" ADD CONSTRAINT "WebhookDelivery_one_destination"
  CHECK (num_nonnulls("endpointId", "installationId") = 1);
-- One delivery per event and installation.
CREATE UNIQUE INDEX "WebhookDelivery_eventId_installationId_key" ON "WebhookDelivery"("eventId", "installationId");
CREATE INDEX "WebhookDelivery_installationId_status_idx" ON "WebhookDelivery"("installationId", "status");

-- An installation only ever receives events about tickets it created. Checked here as well as in code,
-- so no bug can send one company's ticket to another.
CREATE FUNCTION "delivery_matches_installation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."installationId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "OutboundEvent" e JOIN "Ticket" t ON t."id" = e."ticketId"
    WHERE e."id" = NEW."eventId" AND t."installationId" = NEW."installationId"
  ) THEN
    RAISE EXCEPTION 'This event is not about a ticket from this installation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "WebhookDelivery_installation" BEFORE INSERT OR UPDATE OF "eventId", "installationId" ON "WebhookDelivery"
  FOR EACH ROW EXECUTE FUNCTION "delivery_matches_installation"();
