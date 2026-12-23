-- Punch-in time rules, and each day's result: on time, late or half day.
-- Only adds: one type, one table, and three empty columns on "Attendance". Days before today are left as they are.

-- CreateEnum
CREATE TYPE "AttendanceTiming" AS ENUM ('ON_TIME', 'LATE', 'HALF_DAY');

-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN     "lateUntil" TEXT,
ADD COLUMN     "onTimeUntil" TEXT,
ADD COLUMN     "timing" "AttendanceTiming";

-- CreateTable
CREATE TABLE "AttendanceRule" (
    "id" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "onTimeUntil" TEXT NOT NULL,
    "lateUntil" TEXT NOT NULL,
    "timeZone" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttendanceRule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AttendanceRule_startDate_key" ON "AttendanceRule"("startDate");

-- Times are "HH:MM" (which sort as text), and late ends after on time does.
ALTER TABLE "AttendanceRule" ADD CONSTRAINT "AttendanceRule_times_check"
  CHECK ("onTimeUntil" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "lateUntil" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "onTimeUntil" < "lateUntil");

-- People already punched in today get the standard rule (9:05 and 9:30), as anyone punching in later today will.
WITH z AS MATERIALIZED (
  SELECT a."id", a."date", a."timeZone", a."punchInAt" FROM "Attendance" a JOIN pg_timezone_names n ON n.name = a."timeZone"
), t AS (
  SELECT "id", to_char("punchInAt" AT TIME ZONE 'UTC' AT TIME ZONE "timeZone", 'HH24:MI') AS at FROM z
  WHERE "date" >= (now() AT TIME ZONE "timeZone")::date
)
UPDATE "Attendance" a SET "onTimeUntil" = '09:05', "lateUntil" = '09:30',
  "timing" = (CASE WHEN t.at <= '09:05' THEN 'ON_TIME' WHEN t.at <= '09:30' THEN 'LATE' ELSE 'HALF_DAY' END)::"AttendanceTiming"
FROM t WHERE t."id" = a."id";
