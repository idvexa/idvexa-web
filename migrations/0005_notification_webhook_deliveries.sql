-- Realtime notification webhook idempotency.
-- Keeps order/payment/automation data unchanged.
CREATE TABLE IF NOT EXISTS notification_webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  order_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notification_webhook_deliveries_order
  ON notification_webhook_deliveries(order_id, type);
