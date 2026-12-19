-- 崩溃恢复对账核销已执行动作时，允许与已落账 SUCCEEDED outbox 精确绑定的 EXPIRED 许可转为 CONSUMED。
-- EXPIRED 许可仍无法通过 managed_execution_permit_available() 发起任何新外写，REVOKED 仍不可逆。
-- Up Migration
CREATE OR REPLACE FUNCTION managed_execution_permit_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.action_intent_id <> OLD.action_intent_id
     OR NEW.project_id <> OLD.project_id
     OR NEW.repo_id <> OLD.repo_id
     OR NEW.action <> OLD.action
     OR NEW.authorization_kind <> OLD.authorization_kind
     OR NEW.authorization_id <> OLD.authorization_id
     OR NEW.authorization_version <> OLD.authorization_version
     OR NEW.authorization_rule_id <> OLD.authorization_rule_id
     OR NEW.authorization_digest <> OLD.authorization_digest
     OR NEW.authorization_epoch <> OLD.authorization_epoch
     OR NEW.task_control_generation <> OLD.task_control_generation
     OR NEW.budget IS DISTINCT FROM OLD.budget
     OR NEW.decision_request_id IS DISTINCT FROM OLD.decision_request_id
     OR NEW.decision_request_revision IS DISTINCT FROM OLD.decision_request_revision
     OR NEW.decision_resolution_id IS DISTINCT FROM OLD.decision_resolution_id
     OR NEW.decision_digest IS DISTINCT FROM OLD.decision_digest
     OR NEW.expected_sha <> OLD.expected_sha
     OR NEW.diff_digest <> OLD.diff_digest
     OR NEW.target_digest <> OLD.target_digest
     OR NEW.required_checks IS DISTINCT FROM OLD.required_checks
     OR NEW.environment <> OLD.environment
     OR NEW.fencing_token <> OLD.fencing_token
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.issued_at <> OLD.issued_at
     OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'execution permit identity is immutable';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'VALID' AND NEW.status IN ('CONSUMED','REVOKED','EXPIRED') THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'EXPIRED' AND NEW.status = 'CONSUMED' THEN
    IF EXISTS (
      SELECT 1
      FROM managed_action_outbox o
      WHERE o.action_intent_id = NEW.action_intent_id
        AND o.permit_id = NEW.id
        AND o.fence = NEW.fencing_token
        AND o.status = 'SUCCEEDED'
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'illegal execution permit transition % -> %', OLD.status, NEW.status;
END
$$;

-- Down Migration
CREATE OR REPLACE FUNCTION managed_execution_permit_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id <> OLD.id
     OR NEW.action_intent_id <> OLD.action_intent_id
     OR NEW.project_id <> OLD.project_id
     OR NEW.repo_id <> OLD.repo_id
     OR NEW.action <> OLD.action
     OR NEW.authorization_kind <> OLD.authorization_kind
     OR NEW.authorization_id <> OLD.authorization_id
     OR NEW.authorization_version <> OLD.authorization_version
     OR NEW.authorization_rule_id <> OLD.authorization_rule_id
     OR NEW.authorization_digest <> OLD.authorization_digest
     OR NEW.authorization_epoch <> OLD.authorization_epoch
     OR NEW.task_control_generation <> OLD.task_control_generation
     OR NEW.budget IS DISTINCT FROM OLD.budget
     OR NEW.decision_request_id IS DISTINCT FROM OLD.decision_request_id
     OR NEW.decision_request_revision IS DISTINCT FROM OLD.decision_request_revision
     OR NEW.decision_resolution_id IS DISTINCT FROM OLD.decision_resolution_id
     OR NEW.decision_digest IS DISTINCT FROM OLD.decision_digest
     OR NEW.expected_sha <> OLD.expected_sha
     OR NEW.diff_digest <> OLD.diff_digest
     OR NEW.target_digest <> OLD.target_digest
     OR NEW.required_checks IS DISTINCT FROM OLD.required_checks
     OR NEW.environment <> OLD.environment
     OR NEW.fencing_token <> OLD.fencing_token
     OR NEW.idempotency_key <> OLD.idempotency_key
     OR NEW.issued_at <> OLD.issued_at
     OR NEW.expires_at <> OLD.expires_at THEN
    RAISE EXCEPTION 'execution permit identity is immutable';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'VALID' AND NEW.status IN ('CONSUMED','REVOKED','EXPIRED') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'illegal execution permit transition % -> %', OLD.status, NEW.status;
END
$$;
