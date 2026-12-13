-- Additive production schema change for safe retries of the same checkout.
-- Existing transaction rows remain unchanged; PostgreSQL leaves this column NULL.
ALTER TABLE "Transaction"
  ADD COLUMN IF NOT EXISTS "idempotencyKey" TEXT;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Transaction_idempotencyKey_key"
  ON "Transaction" ("idempotencyKey");
