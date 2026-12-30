-- Bulk lead import, in place of files on leads (20270105090000_lead_files), which was never released.
-- That table is dropped only while it is empty: if it holds anything, nothing here is applied.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "LeadFile") THEN RAISE EXCEPTION 'LeadFile is not empty. Keep a copy of its rows before removing it.'; END IF;
END $$;

-- DropForeignKey
ALTER TABLE "LeadFile" DROP CONSTRAINT "LeadFile_leadId_fkey";

-- DropForeignKey
ALTER TABLE "LeadFile" DROP CONSTRAINT "LeadFile_removedById_fkey";

-- DropForeignKey
ALTER TABLE "LeadFile" DROP CONSTRAINT "LeadFile_uploadedById_fkey";

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "importId" TEXT,
ADD COLUMN     "place" TEXT NOT NULL DEFAULT '';

-- DropTable
DROP TABLE "LeadFile";

-- CreateTable
CREATE TABLE "LeadImport" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "sheetName" TEXT NOT NULL DEFAULT '',
    "total" INTEGER NOT NULL,
    "imported" INTEGER NOT NULL,
    "duplicates" INTEGER NOT NULL,
    "invalid" INTEGER NOT NULL,
    "excluded" INTEGER NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadImport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeadImport_number_key" ON "LeadImport"("number");

-- CreateIndex
CREATE INDEX "LeadImport_createdAt_idx" ON "LeadImport"("createdAt");

-- CreateIndex
CREATE INDEX "Lead_importId_idx" ON "Lead"("importId");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_importId_fkey" FOREIGN KEY ("importId") REFERENCES "LeadImport"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadImport" ADD CONSTRAINT "LeadImport_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

