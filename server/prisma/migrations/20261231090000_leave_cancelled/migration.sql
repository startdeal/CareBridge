-- Admin can cancel leave that was approved. Only adds one status and three columns; no existing row changes, and the
-- approval (who and when) stays on the request.
-- AlterEnum
ALTER TYPE "LeaveStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "LeaveRequest" ADD COLUMN "cancelReason" TEXT NOT NULL DEFAULT '',
ADD COLUMN "cancelledAt" TIMESTAMP(3),
ADD COLUMN "cancelledById" TEXT;

-- AddForeignKey
ALTER TABLE "LeaveRequest" ADD CONSTRAINT "LeaveRequest_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
