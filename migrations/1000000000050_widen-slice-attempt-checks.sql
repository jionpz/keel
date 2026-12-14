-- Up Migration
-- #505: 解除内部切片 max_attempts 在数据库层的 100/1000 固定上界，保留正整数不变量与所有者显式预算门禁

ALTER TABLE managed_ticket_task
  DROP CONSTRAINT IF EXISTS managed_ticket_task_max_attempts_check,
  ADD CONSTRAINT managed_ticket_task_max_attempts_check CHECK (max_attempts >= 1);

ALTER TABLE managed_workflow
  DROP CONSTRAINT IF EXISTS managed_workflow_max_attempts_check,
  ADD CONSTRAINT managed_workflow_max_attempts_check CHECK (max_attempts >= 1);

-- Down Migration
UPDATE managed_ticket_task
  SET max_attempts = LEAST(100, GREATEST(1, max_attempts))
  WHERE max_attempts > 100 OR max_attempts < 1;
ALTER TABLE managed_ticket_task
  DROP CONSTRAINT IF EXISTS managed_ticket_task_max_attempts_check,
  ADD CONSTRAINT managed_ticket_task_max_attempts_check CHECK (max_attempts BETWEEN 1 AND 100);

UPDATE managed_workflow
  SET max_attempts = LEAST(1000, GREATEST(1, max_attempts))
  WHERE max_attempts > 1000 OR max_attempts < 1;
ALTER TABLE managed_workflow
  DROP CONSTRAINT IF EXISTS managed_workflow_max_attempts_check,
  ADD CONSTRAINT managed_workflow_max_attempts_check CHECK (max_attempts BETWEEN 1 AND 1000);
