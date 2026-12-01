/*
  Warnings:

  - Added the required column `payload` to the `WebhookDelivery` table without a default value. This is not possible if the table is not empty.
  - Added the required column `type` to the `WebhookDelivery` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "RelayerTx" ADD COLUMN     "data" TEXT,
ADD COLUMN     "gas" BIGINT,
ADD COLUMN     "to" TEXT,
ADD COLUMN     "value" BIGINT;

-- AlterTable
ALTER TABLE "WebhookDelivery" ADD COLUMN     "payload" JSONB NOT NULL,
ADD COLUMN     "type" TEXT NOT NULL;

-- CreateTable
CREATE TABLE "DemoReceiver" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "secretEnc" TEXT NOT NULL,
    "activeUntil" TIMESTAMP(3),
    "routeNotice" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DemoReceiver_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DemoReceiverEvent" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DemoReceiverEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DemoReceiverEvent_receivedAt_idx" ON "DemoReceiverEvent"("receivedAt");
