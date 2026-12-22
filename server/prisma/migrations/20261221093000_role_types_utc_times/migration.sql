-- The two previous updates stamped their own rows with now() in the database's local time zone, while CareBridge
-- stores every time in UTC. Where the database does not run in UTC those rows look up to a few hours in the future
-- and sort above newer entries. This moves only such future-dated rows to UTC; nothing else changes.

UPDATE "AuditLog"
SET "createdAt" = ("createdAt" AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC'
WHERE "actorType" = 'SYSTEM' AND "actorName" = 'CareBridge update' AND "createdAt" > (now() AT TIME ZONE 'UTC');

UPDATE "Role"
SET "createdAt" = CASE WHEN "createdAt" > (now() AT TIME ZONE 'UTC') THEN ("createdAt" AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC' ELSE "createdAt" END,
    "updatedAt" = CASE WHEN "updatedAt" > (now() AT TIME ZONE 'UTC') THEN ("updatedAt" AT TIME ZONE current_setting('TimeZone')) AT TIME ZONE 'UTC' ELSE "updatedAt" END
WHERE "createdAt" > (now() AT TIME ZONE 'UTC') OR "updatedAt" > (now() AT TIME ZONE 'UTC');
