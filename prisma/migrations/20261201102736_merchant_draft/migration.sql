-- CreateTable
CREATE TABLE "MerchantDraft" (
    "admin" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "pqPublicKey" BYTEA NOT NULL,
    "payout" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MerchantDraft_pkey" PRIMARY KEY ("admin")
);
