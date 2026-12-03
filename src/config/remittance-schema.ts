import type { PrismaClient } from "../generated/prisma/client.js";

const TARGET_DDL_STATEMENTS = [
  `DO $$
  BEGIN
    CREATE TYPE "TargetPeriod" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');
  EXCEPTION
    WHEN duplicate_object THEN NULL;
  END $$`,
  `ALTER TYPE "TargetPeriod" ADD VALUE IF NOT EXISTS 'WEEKLY'`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "salesTargetPackets" INTEGER`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "salesTargetPeriod" "TargetPeriod" NOT NULL DEFAULT 'MONTHLY'`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "targetBonusPaise" INTEGER`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "facePhotoUrl" TEXT`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "faceEmbedding" DOUBLE PRECISION[] NOT NULL DEFAULT ARRAY[]::DOUBLE PRECISION[]`,
  `ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "faceUpdatedAt" TIMESTAMP(3)`,
  `ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "startFaceConfidence" DOUBLE PRECISION`,
  `ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "startFaceMethod" TEXT`,
  `ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "endFaceConfidence" DOUBLE PRECISION`,
  `ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "endFaceMethod" TEXT`,
];

const REMITTANCE_DDL_STATEMENTS = [
  ...TARGET_DDL_STATEMENTS,
  `ALTER TYPE "SaleStatus" ADD VALUE IF NOT EXISTS 'COMPLETED'`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentSentAt" TIMESTAMP(3)`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentSentRemark" TEXT`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentSentById" UUID`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentReceivedAt" TIMESTAMP(3)`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentReceivedRemark" TEXT`,
  `ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "paymentReceivedById" UUID`,
  `CREATE INDEX IF NOT EXISTS "Sale_status_paymentSentAt_createdAt_idx" ON "Sale"("status", "paymentSentAt", "createdAt")`,
  `DO $$ BEGIN ALTER TABLE "Sale" ADD CONSTRAINT "Sale_paymentSentById_fkey" FOREIGN KEY ("paymentSentById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
  `DO $$ BEGIN ALTER TABLE "Sale" ADD CONSTRAINT "Sale_paymentReceivedById_fkey" FOREIGN KEY ("paymentReceivedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
];

/**
 * Idempotently ensures `SaleStatus.COMPLETED` and payment remittance columns exist
 * even when an environment starts directly without running `prisma migrate deploy`.
 */
export async function ensureSaleRemittanceSchema(database: PrismaClient): Promise<void> {
  if (typeof database.$executeRawUnsafe !== "function") return;
  for (const statement of REMITTANCE_DDL_STATEMENTS) {
    await database.$executeRawUnsafe(statement);
  }
}
