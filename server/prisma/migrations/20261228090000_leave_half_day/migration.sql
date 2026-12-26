-- Half-day leave: which half of the day is off. Only adds one optional column; every existing request stays a full-day one.
-- CreateEnum
CREATE TYPE "LeaveHalf" AS ENUM ('FIRST', 'SECOND');

-- AlterTable
ALTER TABLE "LeaveRequest" ADD COLUMN "half" "LeaveHalf";

-- A half day is always on a single day.
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_half_check" CHECK ("half" IS NULL OR "startDate" = "endDate");
