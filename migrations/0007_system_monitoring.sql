CREATE TABLE IF NOT EXISTS system_error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  path TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  error_type TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_system_error_logs_created_at ON system_error_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_system_error_logs_error_type ON system_error_logs(error_type);

CREATE TABLE IF NOT EXISTS system_alert_state (
  alert_key TEXT PRIMARY KEY,
  last_sent_at TEXT DEFAULT NULL,
  failure_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
