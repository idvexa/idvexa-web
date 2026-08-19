-- 0001_init.sql
-- D1 tables for IDVexa MVP

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_number TEXT NOT NULL UNIQUE,
  service_type TEXT NOT NULL,
  device_type TEXT NOT NULL,
  target_region TEXT NOT NULL,
  issue_type TEXT NOT NULL,
  error_message TEXT NOT NULL,
  description TEXT NOT NULL,
  contact_type TEXT NOT NULL,
  contact_value TEXT NOT NULL,
  lookup_code_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  customer_message TEXT DEFAULT NULL,
  automation_status TEXT DEFAULT 'queued',
  current_step TEXT DEFAULT 'submitted',
  needs_human INTEGER DEFAULT 0,
  error_code TEXT DEFAULT NULL,
  last_error TEXT DEFAULT NULL,
  amount INTEGER DEFAULT NULL,
  payment_status TEXT DEFAULT 'unpaid',
  payment_provider TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT DEFAULT NULL,
  internal_notes TEXT DEFAULT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status_created_at ON orders(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_order_number ON orders(order_number);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  old_status TEXT DEFAULT NULL,
  new_status TEXT DEFAULT NULL,
  message TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('customer','internal')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS automation_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  current_step TEXT DEFAULT NULL,
  attempts INTEGER DEFAULT 0,
  locked_at TEXT DEFAULT NULL,
  locked_by TEXT DEFAULT NULL,
  last_error TEXT DEFAULT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_automation_jobs_status ON automation_jobs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_jobs_order_id ON automation_jobs(order_id);
