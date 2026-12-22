-- Edits and deletions made in SocialSell (ticket.updated, ticket.deleted). Additive only: two nullable
-- columns, no existing row is changed.

-- When the ticket was deleted in SocialSell. Kept with its replies and history; left out of lists and counts.
ALTER TABLE "Ticket" ADD COLUMN "deletedAt" TIMESTAMP(3);
-- When SocialSell last edited the ticket, so an older edit arriving late changes nothing.
ALTER TABLE "Ticket" ADD COLUMN "sourceUpdatedAt" TIMESTAMP(3);

CREATE INDEX "Ticket_deletedAt_idx" ON "Ticket"("deletedAt") WHERE "deletedAt" IS NOT NULL;
