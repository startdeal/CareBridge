-- Role types (General, Developer, Sales) and the Fixed and Reopened ticket statuses.
-- Additive: two enum values, one enum and one column with a default. Existing tickets, users and roles are kept.
-- Two role changes, both approved by the owner and both written to the audit log:
--   * the existing "Sales Executive" role becomes a Sales role and keeps only its dashboard and lead permissions;
--   * the "Developer" role that the lead update created automatically is removed, but only while it is exactly as
--     created and nobody has it, so administrators create their own Developer role.

-- AlterEnum (not used in this migration, so safe inside its transaction)
ALTER TYPE "TicketStatus" ADD VALUE IF NOT EXISTS 'REOPENED' AFTER 'NEW';
ALTER TYPE "TicketStatus" ADD VALUE IF NOT EXISTS 'FIXED' AFTER 'AWAITING_APPROVAL';

-- CreateEnum
CREATE TYPE "RoleType" AS ENUM ('GENERAL', 'DEVELOPER', 'SALES');

-- AlterTable
ALTER TABLE "Role" ADD COLUMN "type" "RoleType" NOT NULL DEFAULT 'GENERAL';

-- Sales Executive: leads and sales only.
WITH se AS (
  SELECT "id" FROM "Role" WHERE "key" IS NULL AND lower("name") = 'sales executive'
), removed AS (
  DELETE FROM "RolePermission" rp USING se
  WHERE rp."roleId" = se."id" AND rp."permission" <> 'dashboard.view' AND rp."permission" NOT LIKE 'leads.%'
  RETURNING rp."roleId", rp."permission"
), typed AS (
  UPDATE "Role" r SET "type" = 'SALES', "updatedAt" = now() FROM se WHERE r."id" = se."id"
  RETURNING r."id", r."name"
)
INSERT INTO "AuditLog" ("id", "actorType", "actorId", "actorName", "action", "entityType", "entityId", "entityName", "details", "createdAt")
SELECT gen_random_uuid()::text, 'SYSTEM', NULL, 'CareBridge update', 'role.update', 'Role', t."id", t."name",
  jsonb_build_object('type', jsonb_build_object('from', 'General', 'to', 'Sales'),
    'removed', coalesce((SELECT jsonb_agg(x."permission" ORDER BY x."permission") FROM removed x WHERE x."roleId" = t."id"), '[]'::jsonb)),
  now()
FROM typed t;

-- The automatically created Developer role, only if untouched and unused.
WITH d AS (
  SELECT r."id" FROM "Role" r
  WHERE r."key" IS NULL AND r."name" = 'Developer' AND r."updatedAt" = r."createdAt"
    AND r."description" = 'Works on assigned technical tickets: status, priority, replies and internal notes'
    AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."roleId" = r."id")
    AND (SELECT array_agg(p."permission" ORDER BY p."permission") FROM "RolePermission" p WHERE p."roleId" = r."id")
      = ARRAY['customers.view', 'dashboard.view', 'tickets.change_priority', 'tickets.change_status', 'tickets.internal_notes', 'tickets.reply', 'tickets.view']
), gone AS (
  DELETE FROM "Role" r USING d WHERE r."id" = d."id" RETURNING r."id", r."name"
)
INSERT INTO "AuditLog" ("id", "actorType", "actorId", "actorName", "action", "entityType", "entityId", "entityName", "details", "createdAt")
SELECT gen_random_uuid()::text, 'SYSTEM', NULL, 'CareBridge update', 'role.delete', 'Role', g."id", g."name",
  jsonb_build_object('reason', 'Created automatically by an earlier update and never used; administrators create their own Developer role'),
  now()
FROM gone g;
