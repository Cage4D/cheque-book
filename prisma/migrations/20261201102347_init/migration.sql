-- CreateEnum
CREATE TYPE "ChequeStatus" AS ENUM ('UPCOMING', 'CASHING', 'CASHED', 'BOUNCED', 'CANCEL_REQUESTED', 'CANCELLED', 'EXPIRED');

-- CreateTable
CREATE TABLE "Merchant" (
    "id" INTEGER NOT NULL,
    "admin" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "payout" TEXT NOT NULL,
    "pendingPayout" TEXT,
    "pendingAt" TIMESTAMP(3),
    "pqKeyHash" TEXT NOT NULL,
    "pqPublicKey" BYTEA,
    "registerTx" TEXT,
    "domain" TEXT,
    "domainVerifiedAt" TIMESTAMP(3),
    "webhookUrl" TEXT,
    "webhookSecret" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Merchant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Plan" (
    "id" INTEGER NOT NULL,
    "merchantId" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "interval" INTEGER NOT NULL,
    "count" INTEGER NOT NULL,
    "cashWindow" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL,
    "createTx" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Chequebook" (
    "id" TEXT NOT NULL,
    "planId" INTEGER NOT NULL,
    "payer" TEXT NOT NULL,
    "startTime" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Chequebook_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Cheque" (
    "id" TEXT NOT NULL,
    "bookId" TEXT NOT NULL,
    "i" INTEGER NOT NULL,
    "nonce" TEXT NOT NULL,
    "validAfter" BIGINT NOT NULL,
    "validBefore" BIGINT NOT NULL,
    "v" INTEGER NOT NULL,
    "r" TEXT NOT NULL,
    "s" TEXT NOT NULL,
    "status" "ChequeStatus" NOT NULL DEFAULT 'UPCOMING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "cashTx" TEXT,
    "cancelTx" TEXT,
    "cancelSig" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Cheque_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChainEvent" (
    "id" TEXT NOT NULL,
    "blockNumber" BIGINT NOT NULL,
    "txHash" TEXT NOT NULL,
    "logIndex" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "args" JSONB NOT NULL,
    "merchantId" INTEGER,
    "planId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChainEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookDelivery" (
    "id" TEXT NOT NULL,
    "merchantId" INTEGER NOT NULL,
    "eventId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "status" INTEGER,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT,
    "nextAttemptAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WebhookDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RelayerTx" (
    "hash" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "nonce" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "gasPrice" BIGINT NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "minedBlock" BIGINT,

    CONSTRAINT "RelayerTx_pkey" PRIMARY KEY ("hash")
);

-- CreateTable
CREATE TABLE "Cursor" (
    "key" TEXT NOT NULL,
    "block" BIGINT NOT NULL,

    CONSTRAINT "Cursor_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "AuthNonce" (
    "nonce" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthNonce_pkey" PRIMARY KEY ("nonce")
);

-- CreateTable
CREATE TABLE "RelayerState" (
    "address" TEXT NOT NULL,
    "nextNonce" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RelayerState_pkey" PRIMARY KEY ("address")
);

-- CreateTable
CREATE TABLE "JobRun" (
    "job" TEXT NOT NULL,
    "lastStartedAt" TIMESTAMP(3) NOT NULL,
    "lastFinishedAt" TIMESTAMP(3),
    "lastOk" BOOLEAN NOT NULL,
    "lastError" TEXT,
    "processed" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "JobRun_pkey" PRIMARY KEY ("job")
);

-- CreateTable
CREATE TABLE "RateLimit" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateLimit_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "FaucetClaim" (
    "address" TEXT NOT NULL,
    "txUsd" TEXT,
    "txGas" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FaucetClaim_pkey" PRIMARY KEY ("address")
);

-- CreateIndex
CREATE UNIQUE INDEX "Merchant_admin_key" ON "Merchant"("admin");

-- CreateIndex
CREATE INDEX "Chequebook_payer_idx" ON "Chequebook"("payer");

-- CreateIndex
CREATE UNIQUE INDEX "Chequebook_planId_payer_startTime_key" ON "Chequebook"("planId", "payer", "startTime");

-- CreateIndex
CREATE UNIQUE INDEX "Cheque_nonce_key" ON "Cheque"("nonce");

-- CreateIndex
CREATE INDEX "Cheque_status_nextAttemptAt_idx" ON "Cheque"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "Cheque_bookId_i_key" ON "Cheque"("bookId", "i");

-- CreateIndex
CREATE INDEX "ChainEvent_merchantId_idx" ON "ChainEvent"("merchantId");

-- CreateIndex
CREATE INDEX "ChainEvent_planId_idx" ON "ChainEvent"("planId");

-- CreateIndex
CREATE INDEX "WebhookDelivery_ok_nextAttemptAt_idx" ON "WebhookDelivery"("ok", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookDelivery_merchantId_eventId_attempt_key" ON "WebhookDelivery"("merchantId", "eventId", "attempt");

-- CreateIndex
CREATE INDEX "RelayerTx_status_idx" ON "RelayerTx"("status");

-- CreateIndex
CREATE INDEX "RelayerTx_from_nonce_idx" ON "RelayerTx"("from", "nonce");

-- CreateIndex
CREATE INDEX "RateLimit_expiresAt_idx" ON "RateLimit"("expiresAt");

-- AddForeignKey
ALTER TABLE "Plan" ADD CONSTRAINT "Plan_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Chequebook" ADD CONSTRAINT "Chequebook_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Cheque" ADD CONSTRAINT "Cheque_bookId_fkey" FOREIGN KEY ("bookId") REFERENCES "Chequebook"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
