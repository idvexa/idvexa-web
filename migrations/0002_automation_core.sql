-- Automation Core fields. Keep 0001_init.sql immutable after production rollout.
ALTER TABLE orders ADD COLUMN automation_eligible INTEGER NOT NULL DEFAULT 0;

ALTER TABLE automation_jobs ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3;
ALTER TABLE automation_jobs ADD COLUMN lease_expires_at TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN heartbeat_at TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN next_run_at TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN error_code TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN result_json TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN completed_at TEXT DEFAULT NULL;

UPDATE orders
SET automation_eligible = 1
WHERE service_type IN ('注册失败处理', 'App Store / 应用问题', '地区设置问题', '问题诊断');

CREATE INDEX IF NOT EXISTS idx_automation_jobs_claim
  ON automation_jobs(status, next_run_at, lease_expires_at, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_jobs_order_unique
  ON automation_jobs(order_id);
