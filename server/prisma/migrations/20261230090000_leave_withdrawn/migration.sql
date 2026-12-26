-- An employee can withdraw their own pending leave request. Only adds one status; no existing row changes.
-- AlterEnum
ALTER TYPE "LeaveStatus" ADD VALUE 'WITHDRAWN';
