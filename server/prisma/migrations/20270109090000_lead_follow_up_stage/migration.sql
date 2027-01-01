-- Leads gain the stage "Follow-up". It only adds a value: no lead changes. The stages it takes the place of (MEETING,
-- PROPOSAL_SENT, NEGOTIATION) stay in the type for leads that have them, and are shown as Follow-up.
ALTER TYPE "LeadStage" ADD VALUE IF NOT EXISTS 'FOLLOW_UP' BEFORE 'WON';
