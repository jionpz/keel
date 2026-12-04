-- T4（#217）：扩展 issue_delivery 支持 managed_workflow 持久回写，保持双引擎归属严格互斥与原有 GRANT 不变。

-- Up Migration

ALTER TABLE issue_delivery
  ALTER COLUMN task_id DROP NOT NULL,
  ADD COLUMN managed_workflow_id uuid REFERENCES managed_workflow(id),
  ADD CONSTRAINT issue_delivery_owner_check
    CHECK ((task_id IS NOT NULL) <> (managed_workflow_id IS NOT NULL));

CREATE INDEX issue_delivery_managed_workflow_idx
  ON issue_delivery(managed_workflow_id)
  WHERE managed_workflow_id IS NOT NULL;

-- Down Migration

DROP INDEX issue_delivery_managed_workflow_idx;
DELETE FROM issue_delivery WHERE managed_workflow_id IS NOT NULL;
ALTER TABLE issue_delivery
  DROP CONSTRAINT issue_delivery_owner_check,
  DROP COLUMN managed_workflow_id,
  ALTER COLUMN task_id SET NOT NULL;
