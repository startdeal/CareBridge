-- Editing and deleting one's own internal messages. A deleted message stays stored; each change keeps the text before it.
-- Only adds: two empty columns and a table. No existing message changes.
-- CreateEnum
CREATE TYPE "MessageChangeKind" AS ENUM ('EDITED', 'DELETED');

-- AlterTable
ALTER TABLE "ConversationMessage" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "editedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ConversationMessageChange" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "kind" "MessageChangeKind" NOT NULL,
    "bodyBefore" TEXT NOT NULL,
    "bodyAfter" TEXT,
    "changedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationMessageChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ConversationMessageChange_messageId_idx" ON "ConversationMessageChange"("messageId");

-- AddForeignKey
ALTER TABLE "ConversationMessageChange" ADD CONSTRAINT "ConversationMessageChange_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "ConversationMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConversationMessageChange" ADD CONSTRAINT "ConversationMessageChange_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

