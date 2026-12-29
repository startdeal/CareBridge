-- A catalogue update may go to any installation: the catalogue is CareBridge's own and the same for every company.
-- It must concern no customer, ticket or proposal, so nothing about one company can travel to another with it.
-- For every other event the rule is unchanged. Replaces the function in place; no row changes.
ALTER TABLE "OutboundEvent" ADD CONSTRAINT "OutboundEvent_about_check" CHECK (
  ("serviceId" IS NULL AND "customerId" IS NOT NULL)
  OR ("serviceId" IS NOT NULL AND "customerId" IS NULL AND "ticketId" IS NULL AND "proposalId" IS NULL AND "type" IN ('service.updated', 'service.deleted'))
);

CREATE OR REPLACE FUNCTION "delivery_matches_installation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."installationId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "OutboundEvent" e
    LEFT JOIN "Ticket" t ON t."id" = e."ticketId"
    LEFT JOIN "Proposal" p ON p."id" = e."proposalId"
    LEFT JOIN "Customer" c ON c."id" = p."customerId"
    WHERE e."id" = NEW."eventId" AND (
      (e."proposalId" IS NULL AND t."installationId" = NEW."installationId")
      OR (e."proposalId" IS NOT NULL AND c."installationId" = NEW."installationId" AND e."customerId" = p."customerId"
          AND (e."ticketId" IS NULL OR t."customerId" = p."customerId"))
      OR e."serviceId" IS NOT NULL
    )
  ) THEN
    RAISE EXCEPTION 'This event is not about a ticket from this installation, or a proposal for one of its customers';
  END IF;
  RETURN NEW;
END $$;
