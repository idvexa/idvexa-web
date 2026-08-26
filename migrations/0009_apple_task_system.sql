-- Apple Account task metadata for local/test automation.
-- Keeps existing orders and automation history intact.

ALTER TABLE automation_jobs ADD COLUMN task_type TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN verification_token TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN verification_requested_at TEXT DEFAULT NULL;
ALTER TABLE automation_jobs ADD COLUMN verification_received_at TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_automation_jobs_task_type
  ON automation_jobs(task_type, status, updated_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_jobs_verification_token
  ON automation_jobs(verification_token)
  WHERE verification_token IS NOT NULL;
