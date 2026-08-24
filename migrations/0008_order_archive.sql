-- Manual order archive support.
-- Keeps order business data and event history intact.

ALTER TABLE orders ADD COLUMN archived_at TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_archived_at ON orders(archived_at);
CREATE INDEX IF NOT EXISTS idx_orders_active_created_at ON orders(archived_at, created_at DESC);
