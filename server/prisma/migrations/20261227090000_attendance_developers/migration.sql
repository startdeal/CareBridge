-- Attendance now covers Developers as well as Sales Executives. Remembers when that began here, so days before it do not
-- show Developers as "Not Started". Adds one setting; no table and no existing row is changed.
INSERT INTO "Setting" ("key", "value", "updatedAt")
VALUES ('attendance.developersFrom', to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), now() AT TIME ZONE 'UTC')
ON CONFLICT ("key") DO NOTHING;
