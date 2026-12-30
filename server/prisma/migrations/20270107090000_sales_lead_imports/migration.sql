-- Sales Executives can import leads, as the owner asked: the Sales roles there are now, if they can register and work on
-- leads, gain "Import leads". It covers their own imports only (services/lead-imports.ts). Each role's change is in the
-- audit log. Nothing else about any role changes, and an administrator can take it away again under Roles.
WITH granted AS (
  INSERT INTO "RolePermission" ("roleId", "permission")
  SELECT r."id", 'leads.import' FROM "Role" r
  WHERE r."type" = 'SALES' AND r."key" IS NULL
    AND (SELECT count(*) FROM "RolePermission" p WHERE p."roleId" = r."id" AND p."permission" IN ('leads.view', 'leads.create', 'leads.edit')) = 3
  ON CONFLICT DO NOTHING
  RETURNING "roleId"
)
INSERT INTO "AuditLog" ("id", "actorType", "actorId", "actorName", "action", "entityType", "entityId", "entityName", "details", "createdAt")
SELECT gen_random_uuid()::text, 'SYSTEM', NULL, 'CareBridge update', 'role.update', 'Role', r."id", r."name", jsonb_build_object('added', jsonb_build_array('leads.import')), now()
FROM granted g JOIN "Role" r ON r."id" = g."roleId";
