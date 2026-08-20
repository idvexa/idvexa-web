-- Browser Executor V1 safety boundary. Keep 0001 and 0002 immutable.
ALTER TABLE orders ADD COLUMN automation_test INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_jobs ADD COLUMN executor_mode TEXT NOT NULL DEFAULT 'production';

CREATE INDEX IF NOT EXISTS idx_automation_jobs_executor_mode
  ON automation_jobs(executor_mode, status, next_run_at, created_at);
