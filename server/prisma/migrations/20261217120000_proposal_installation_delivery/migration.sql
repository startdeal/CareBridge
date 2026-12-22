-- Proposals go to the customer's own SocialSell installation, with or without a linked ticket.
-- The guard stays as strict: a ticket event only reaches the installation that created the ticket, and a proposal
-- event only reaches the installation its customer belongs to, about a ticket of that same customer if any.
-- Replaces the function only: no rows change.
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
    )
  ) THEN
    RAISE EXCEPTION 'This event is not about a ticket from this installation, or a proposal for one of its customers';
  END IF;
  RETURN NEW;
END $$;
