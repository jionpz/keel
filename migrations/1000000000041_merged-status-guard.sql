-- P1 #1：在数据库触发器层防止 MERGED 状态的 managed_ticket_task 被控制动作误写回 PAUSED / CANCELLED / READY，
-- 同时放行 workflow-runtime 归档阶段的合法迁移 MERGED -> DONE。

-- Up Migration

CREATE OR REPLACE FUNCTION managed_ticket_task_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status IN ('DONE','FAILED','CANCELLED') THEN
    RAISE EXCEPTION 'managed ticket terminal record is immutable';
  END IF;
  IF OLD.status = 'MERGED' AND NEW.status NOT IN ('MERGED','DONE') THEN
    RAISE EXCEPTION 'managed ticket merged record cannot transition to %', NEW.status;
  END IF;
  IF NEW.repo_id <> OLD.repo_id
     OR NEW.package_digest <> OLD.package_digest
     OR NEW.ticket_id <> OLD.ticket_id
     OR NEW.ticket_title <> OLD.ticket_title
     OR NEW.baseline_commit <> OLD.baseline_commit
     OR NEW.worktree_path <> OLD.worktree_path
     OR NEW.completion_target <> OLD.completion_target
     OR NEW.control_generation < OLD.control_generation THEN
    RAISE EXCEPTION 'managed ticket binding is immutable';
  END IF;
  RETURN NEW;
END
$$;

-- Down Migration

CREATE OR REPLACE FUNCTION managed_ticket_task_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status IN ('DONE','FAILED','CANCELLED') THEN
    RAISE EXCEPTION 'managed ticket terminal record is immutable';
  END IF;
  IF NEW.repo_id <> OLD.repo_id
     OR NEW.package_digest <> OLD.package_digest
     OR NEW.ticket_id <> OLD.ticket_id
     OR NEW.ticket_title <> OLD.ticket_title
     OR NEW.baseline_commit <> OLD.baseline_commit
     OR NEW.worktree_path <> OLD.worktree_path
     OR NEW.completion_target <> OLD.completion_target
     OR NEW.control_generation < OLD.control_generation THEN
    RAISE EXCEPTION 'managed ticket binding is immutable';
  END IF;
  RETURN NEW;
END
$$;
