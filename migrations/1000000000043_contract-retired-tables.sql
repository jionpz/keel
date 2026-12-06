-- 收敛已退役子系统的 23 张数据库表与孤立 PL/pgSQL 函数，将项目授权 epoch 迁移至 repo.authorization_epoch。
-- 注意：本迁移为不可逆 Contract 收缩；若对含历史记录的本地库执行升级，请先完成 pg_dump 备份。

-- Up Migration

-- 1. 将项目授权 epoch 从已退役的 managed_project_memory_state 迁至 repo.authorization_epoch
ALTER TABLE repo
  ADD COLUMN IF NOT EXISTS authorization_epoch bigint NOT NULL DEFAULT 0
  CHECK (authorization_epoch >= 0);

UPDATE repo r
SET authorization_epoch = s.epoch
FROM managed_project_memory_state s
WHERE s.project_id = r.id;

CREATE OR REPLACE FUNCTION managed_project_authorization_epoch_lock(target_project uuid)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  current_epoch bigint;
BEGIN
  SELECT authorization_epoch INTO current_epoch
  FROM repo
  WHERE id = target_project
  FOR UPDATE;
  IF current_epoch IS NULL THEN
    RAISE EXCEPTION 'project authorization epoch cannot be locked';
  END IF;
  RETURN current_epoch;
END
$$;

REVOKE ALL ON FUNCTION managed_project_authorization_epoch_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION managed_project_authorization_epoch_lock(uuid) TO keel_control;

CREATE OR REPLACE FUNCTION managed_bump_project_authorization_epoch()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  UPDATE repo
  SET authorization_epoch = authorization_epoch + 1
  WHERE id = NEW.project_id;
  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION managed_bump_project_authorization_epoch() FROM PUBLIC;

DROP TRIGGER IF EXISTS managed_memory_bump_decision_change ON managed_decision_change;
DROP TRIGGER IF EXISTS managed_memory_bump_decision_insert ON managed_project_decision;
DROP TRIGGER IF EXISTS managed_memory_bump_policy_insert ON managed_delegation_policy;

CREATE TRIGGER managed_authorization_epoch_bump_decision_change
  AFTER INSERT ON managed_decision_change
  FOR EACH ROW EXECUTE FUNCTION managed_bump_project_authorization_epoch();
CREATE TRIGGER managed_authorization_epoch_bump_decision_insert
  AFTER INSERT ON managed_project_decision
  FOR EACH ROW EXECUTE FUNCTION managed_bump_project_authorization_epoch();
CREATE TRIGGER managed_authorization_epoch_bump_policy_insert
  AFTER INSERT ON managed_delegation_policy
  FOR EACH ROW EXECUTE FUNCTION managed_bump_project_authorization_epoch();

CREATE OR REPLACE FUNCTION managed_execution_permit_available(
  target_permit uuid,
  at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  permit_value managed_execution_permit%ROWTYPE;
  policy_value managed_delegation_policy%ROWTYPE;
  task_value managed_ticket_task%ROWTYPE;
  request_value managed_decision_request%ROWTYPE;
  resolution_value managed_decision_resolution%ROWTYPE;
  current_epoch bigint;
  authority_ref jsonb;
  decision_value managed_project_decision%ROWTYPE;
  referenced_policy managed_delegation_policy%ROWTYPE;
BEGIN
  SELECT * INTO permit_value
  FROM managed_execution_permit
  WHERE id = target_permit
  FOR SHARE;
  IF NOT FOUND OR permit_value.status <> 'VALID' OR permit_value.expires_at <= at THEN
    RETURN false;
  END IF;

  SELECT * INTO policy_value
  FROM managed_delegation_policy
  WHERE id = permit_value.authorization_id
  FOR SHARE;
  IF NOT FOUND
     OR policy_value.project_id <> permit_value.project_id
     OR policy_value.version <> permit_value.authorization_version
     OR policy_value.revoked_at IS NOT NULL
     OR policy_value.superseded_by IS NOT NULL
     OR policy_value.valid_from > at
     OR (policy_value.valid_until IS NOT NULL AND policy_value.valid_until <= at) THEN
    RETURN false;
  END IF;

  SELECT * INTO task_value
  FROM managed_ticket_task
  WHERE id = (
    SELECT task_id FROM managed_action_intent WHERE id = permit_value.action_intent_id
  )
  FOR SHARE;
  IF NOT FOUND OR task_value.control_generation <> permit_value.task_control_generation THEN
    RETURN false;
  END IF;
  IF permit_value.action = 'push_and_pr' THEN
    IF task_value.status <> 'WAITING_GATEWAY' THEN
      RETURN false;
    END IF;
  ELSIF permit_value.action = 'merge_pr' THEN
    IF task_value.status NOT IN ('WAITING_GATEWAY', 'MERGING') THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;

  SELECT authorization_epoch INTO current_epoch
  FROM repo
  WHERE id = permit_value.project_id
  FOR SHARE;
  IF current_epoch IS NULL OR current_epoch <> permit_value.authorization_epoch THEN
    RETURN false;
  END IF;

  IF permit_value.decision_request_id IS NOT NULL THEN
    SELECT * INTO request_value
    FROM managed_decision_request
    WHERE id = permit_value.decision_request_id
      AND revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR request_value.project_id <> permit_value.project_id
       OR request_value.managed_ticket_task_id IS DISTINCT FROM task_value.id
       OR request_value.status <> 'RESOLVED' THEN
      RETURN false;
    END IF;

    SELECT * INTO resolution_value
    FROM managed_decision_resolution
    WHERE id = permit_value.decision_resolution_id
      AND request_id = permit_value.decision_request_id
      AND request_revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR resolution_value.input_digest <> request_value.input_digest
       OR resolution_value.context_digest <> permit_value.decision_digest
       OR resolution_value.disposition NOT IN ('delegated', 'human_confirmed') THEN
      RETURN false;
    END IF;

    FOR authority_ref IN SELECT value FROM jsonb_array_elements(resolution_value.authority_refs)
    LOOP
      IF authority_ref->>'kind' = 'project_decision' THEN
        SELECT * INTO decision_value
        FROM managed_project_decision
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR decision_value.project_id <> permit_value.project_id
           OR decision_value.version <> (authority_ref->>'version')::int
           OR decision_value.revoked_at IS NOT NULL
           OR decision_value.superseded_by IS NOT NULL
           OR decision_value.valid_from > at
           OR (decision_value.valid_until IS NOT NULL AND decision_value.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSIF authority_ref->>'kind' = 'delegation_policy' THEN
        SELECT * INTO referenced_policy
        FROM managed_delegation_policy
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR referenced_policy.project_id <> permit_value.project_id
           OR referenced_policy.version <> (authority_ref->>'version')::int
           OR referenced_policy.revoked_at IS NOT NULL
           OR referenced_policy.superseded_by IS NOT NULL
           OR referenced_policy.valid_from > at
           OR (referenced_policy.valid_until IS NOT NULL AND referenced_policy.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSE
        RETURN false;
      END IF;
    END LOOP;
  END IF;

  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION managed_execution_permit_available(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION managed_execution_permit_available(uuid, timestamptz) TO keel_control;

-- 2. 解除现行表 managed_decision_request 与 issue_delivery 对退役表的外键/列引用
CREATE OR REPLACE FUNCTION managed_decision_request_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.revision <> OLD.revision
     OR NEW.input_digest <> OLD.input_digest
     OR NEW.project_id <> OLD.project_id
     OR NEW.repo_id <> OLD.repo_id
     OR NEW.managed_ticket_task_id IS DISTINCT FROM OLD.managed_ticket_task_id
     OR NEW.decision_key <> OLD.decision_key
     OR NEW.question <> OLD.question
     OR NEW.options IS DISTINCT FROM OLD.options
     OR NEW.impact IS DISTINCT FROM OLD.impact
     OR NEW.action_category <> OLD.action_category THEN
    RAISE EXCEPTION 'decision request identity and input are immutable';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'OPEN' AND NEW.status IN ('PROCESSING', 'WAITING_HUMAN', 'RESOLVED', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD.status = 'PROCESSING' AND NEW.status IN ('WAITING_HUMAN', 'RESOLVED', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD.status = 'WAITING_HUMAN' AND NEW.status IN ('RESOLVED', 'CANCELLED', 'SUPERSEDED'))
    OR (OLD.status = 'RESOLVED' AND NEW.status = 'SUPERSEDED')
  ) THEN
    RAISE EXCEPTION 'illegal decision request transition % -> %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'RESOLVED' AND NOT EXISTS (
    SELECT 1 FROM managed_decision_resolution
    WHERE request_id = NEW.id AND request_revision = NEW.revision
  ) THEN
    RAISE EXCEPTION 'decision request cannot resolve without a resolution';
  END IF;
  RETURN NEW;
END
$$;

DROP INDEX IF EXISTS managed_decision_request_dedup_active;
DROP INDEX IF EXISTS managed_decision_request_question_active;
ALTER TABLE managed_decision_request
  DROP CONSTRAINT IF EXISTS managed_decision_request_question_task_fk,
  DROP CONSTRAINT IF EXISTS managed_decision_request_task_project_fk,
  DROP CONSTRAINT IF EXISTS managed_decision_request_managed_question_id_fkey,
  DROP CONSTRAINT IF EXISTS managed_decision_request_managed_task_id_fkey,
  DROP CONSTRAINT IF EXISTS managed_decision_request_jstack_task_fk,
  DROP CONSTRAINT IF EXISTS managed_decision_request_task_id_fkey,
  DROP COLUMN IF EXISTS managed_task_id,
  DROP COLUMN IF EXISTS managed_question_id;

DELETE FROM issue_delivery WHERE managed_workflow_id IS NULL;
ALTER TABLE issue_delivery
  DROP CONSTRAINT IF EXISTS issue_delivery_task_id_fkey,
  DROP CONSTRAINT IF EXISTS issue_delivery_owner_check,
  DROP COLUMN IF EXISTS task_id;
ALTER TABLE issue_delivery
  ALTER COLUMN managed_workflow_id SET NOT NULL;

-- 3. 按外键拓扑顺序（子表到父表）显式删除全部 23 张退役表，不用 CASCADE
DROP TABLE IF EXISTS managed_automation_audit;
DROP TABLE IF EXISTS managed_external_review_evidence;
DROP TABLE IF EXISTS managed_automation_token;

DROP TABLE IF EXISTS managed_trial_project;
DROP TABLE IF EXISTS managed_trial;

DROP TABLE IF EXISTS managed_project_memory_retrieval;
DROP TABLE IF EXISTS managed_project_memory_event;
DROP TABLE IF EXISTS managed_project_memory_state;
DROP TABLE IF EXISTS managed_project_memory_summary;

ALTER TABLE managed_task DROP CONSTRAINT IF EXISTS managed_task_pending_question_fk;
DROP TABLE IF EXISTS managed_question_correction;
DROP TABLE IF EXISTS managed_event;
DROP TABLE IF EXISTS managed_attempt;
DROP TABLE IF EXISTS managed_question;
DROP TABLE IF EXISTS managed_task;

DROP TABLE IF EXISTS task_feedback;
DROP TABLE IF EXISTS feedback;
DROP TABLE IF EXISTS artifact;
DROP TABLE IF EXISTS event;
DROP TABLE IF EXISTS timer;
DROP TABLE IF EXISTS run_liveness;
DROP TABLE IF EXISTS pr_review_revision;
DROP TABLE IF EXISTS run;
DROP TABLE IF EXISTS task;

-- 4. 清理已退役的 13 个存储过程与触发器函数
DROP FUNCTION IF EXISTS managed_publish_memory_summary(uuid, uuid, bigint, text, timestamptz, jsonb);
DROP FUNCTION IF EXISTS managed_rollback_memory_summary(uuid, uuid, bigint, text, text, timestamptz);
DROP FUNCTION IF EXISTS managed_reject_memory_summary(uuid, uuid, text, text, timestamptz);
DROP FUNCTION IF EXISTS managed_project_memory_lock(uuid, timestamptz);
DROP FUNCTION IF EXISTS managed_project_memory_bump(uuid, timestamptz, text, text, jsonb);
DROP FUNCTION IF EXISTS managed_project_memory_ensure_state(uuid, timestamptz);
DROP FUNCTION IF EXISTS managed_memory_bump_decision_change();
DROP FUNCTION IF EXISTS managed_memory_bump_decision_insert();
DROP FUNCTION IF EXISTS managed_memory_bump_policy_insert();
DROP FUNCTION IF EXISTS managed_automation_append_only_guard();
DROP FUNCTION IF EXISTS keel_guard_managed_terminal();
DROP FUNCTION IF EXISTS keel_reject_terminal_update();
DROP FUNCTION IF EXISTS keel_commit_artifact(uuid, uuid, text, text, integer, text, jsonb, uuid, bigint, uuid);

-- Down Migration
-- Contract 收缩迁移不可逆；升级前须先以 pg_dump 备份历史表。
