-- Requests to punch out before the working hours end. Only adds one new table; no existing table or row is changed.

-- CreateTable
CREATE TABLE "EarlyCheckout" (
    "id" TEXT NOT NULL,
    "attendanceId" TEXT NOT NULL,
    "leaveAt" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "LeaveStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decisionComment" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EarlyCheckout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "EarlyCheckout_attendanceId_key" ON "EarlyCheckout"("attendanceId");

-- CreateIndex
CREATE INDEX "EarlyCheckout_status_idx" ON "EarlyCheckout"("status");

-- AddForeignKey
ALTER TABLE "EarlyCheckout" ADD CONSTRAINT "EarlyCheckout_attendanceId_fkey" FOREIGN KEY ("attendanceId") REFERENCES "Attendance"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarlyCheckout" ADD CONSTRAINT "EarlyCheckout_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

