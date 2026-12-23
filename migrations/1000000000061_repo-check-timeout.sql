-- Up Migration
-- #686-17 / #687-1：
--   1. repo 表增加可空 check_timeout_ms（1 分钟 ~ 6 小时），支持仓库级配置必需检查等待时限；
--   2. managed_check_target 增加 active_deadline_at，用于活跃检查（queued/in_progress）有界自动续等，
--      保持 deadline_at 不可变且不消耗一次性 reobserve_deadline_at 重观测额度。

ALTER TABLE repo
  ADD COLUMN check_timeout_ms int
    CHECK (check_timeout_ms IS NULL OR check_timeout_ms BETWEEN 60000 AND 21600000);

ALTER TABLE managed_check_target
  ADD COLUMN active_deadline_at timestamptz
    CHECK (active_deadline_at IS NULL OR active_deadline_at >= deadline_at);

CREATE OR REPLACE FUNCTION managed_check_target_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  permit_value managed_execution_permit%ROWTYPE;
  old_permit_value managed_execution_permit%ROWTYPE;
  task_value managed_ticket_task%ROWTYPE;
  repo_value repo%ROWTYPE;
  memory_epoch bigint;
  request_value managed_decision_request%ROWTYPE;
  resolution_value managed_decision_resolution%ROWTYPE;
  authority_ref jsonb;
  decision_value managed_project_decision%ROWTYPE;
  referenced_policy managed_delegation_policy%ROWTYPE;
BEGIN
  IF (to_jsonb(NEW) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'active_deadline_at','base_sha','integration_tree_sha',
        'permit_id','authorization_id','authorization_version','required_checks'
      ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'active_deadline_at','base_sha','integration_tree_sha',
        'permit_id','authorization_id','authorization_version','required_checks'
      ]) THEN
    RAISE EXCEPTION 'check target binding is immutable';
  END IF;

  IF NEW.permit_id IS DISTINCT FROM OLD.permit_id
     OR NEW.authorization_id IS DISTINCT FROM OLD.authorization_id
     OR NEW.authorization_version IS DISTINCT FROM OLD.authorization_version
     OR NEW.required_checks IS DISTINCT FROM OLD.required_checks THEN
    IF NEW.permit_id = OLD.permit_id THEN
      RAISE EXCEPTION 'check target permit rebind requires a newer permit';
    END IF;
    SELECT * INTO permit_value
    FROM managed_execution_permit
    WHERE id = NEW.permit_id AND action_intent_id = NEW.action_intent_id
    FOR SHARE;
    SELECT * INTO old_permit_value
    FROM managed_execution_permit
    WHERE id = OLD.permit_id
    FOR SHARE;
    SELECT * INTO task_value
    FROM managed_ticket_task
    WHERE id = NEW.task_id
    FOR SHARE;
    SELECT * INTO repo_value
    FROM repo
    WHERE id = NEW.repo_id;
    memory_epoch := managed_project_authorization_epoch_lock(NEW.project_id);
    IF permit_value.id IS NULL
       OR old_permit_value.id IS NULL
       OR task_value.id IS NULL
       OR repo_value.id IS NULL
       OR memory_epoch IS NULL
       OR memory_epoch <> permit_value.authorization_epoch
       OR repo_value.remote_url <> NEW.remote_url
       OR repo_value.default_branch <> NEW.base_branch
       OR permit_value.status <> 'CONSUMED'
       OR permit_value.action <> 'push_and_pr'
       OR permit_value.project_id <> NEW.project_id
       OR permit_value.repo_id <> NEW.repo_id
       OR permit_value.expected_sha <> NEW.head_sha
       OR permit_value.diff_digest <> NEW.diff_digest
       OR permit_value.authorization_id <> NEW.authorization_id
       OR permit_value.authorization_version <> NEW.authorization_version
       OR permit_value.required_checks IS DISTINCT FROM NEW.required_checks
       OR permit_value.fencing_token <= old_permit_value.fencing_token
       OR permit_value.task_control_generation <= old_permit_value.task_control_generation
       OR permit_value.task_control_generation <> task_value.control_generation
       OR managed_action_policy_available(
            permit_value.authorization_id,
            permit_value.project_id,
            permit_value.authorization_version,
            NEW.updated_at
          ) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
    END IF;
    IF permit_value.decision_request_id IS NOT NULL THEN
      SELECT * INTO request_value
      FROM managed_decision_request
      WHERE id = permit_value.decision_request_id
        AND revision = permit_value.decision_request_revision;
      IF NOT FOUND
         OR request_value.project_id <> permit_value.project_id
         OR request_value.managed_ticket_task_id IS DISTINCT FROM NEW.task_id
         OR request_value.status <> 'RESOLVED' THEN
        RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
      END IF;
      SELECT * INTO resolution_value
      FROM managed_decision_resolution
      WHERE id = permit_value.decision_resolution_id
        AND request_id = permit_value.decision_request_id
        AND request_revision = permit_value.decision_request_revision;
      IF NOT FOUND
         OR resolution_value.input_digest <> request_value.input_digest
         OR resolution_value.context_digest <> permit_value.decision_digest
         OR resolution_value.disposition NOT IN ('delegated', 'human_confirmed') THEN
        RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
      END IF;
      FOR authority_ref IN SELECT value FROM jsonb_array_elements(resolution_value.authority_refs)
      LOOP
        IF authority_ref->>'kind' = 'project_decision' THEN
          SELECT * INTO decision_value
          FROM managed_project_decision
          WHERE id = (authority_ref->>'id')::uuid;
          IF NOT FOUND
             OR decision_value.project_id <> permit_value.project_id
             OR decision_value.version <> (authority_ref->>'version')::int
             OR decision_value.revoked_at IS NOT NULL
             OR decision_value.superseded_by IS NOT NULL
             OR decision_value.valid_from > NEW.updated_at
             OR (decision_value.valid_until IS NOT NULL AND decision_value.valid_until <= NEW.updated_at) THEN
            RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
          END IF;
        ELSIF authority_ref->>'kind' = 'delegation_policy' THEN
          SELECT * INTO referenced_policy
          FROM managed_delegation_policy
          WHERE id = (authority_ref->>'id')::uuid;
          IF NOT FOUND
             OR referenced_policy.project_id <> permit_value.project_id
             OR referenced_policy.version <> (authority_ref->>'version')::int
             OR referenced_policy.revoked_at IS NOT NULL
             OR referenced_policy.superseded_by IS NOT NULL
             OR referenced_policy.valid_from > NEW.updated_at
             OR (referenced_policy.valid_until IS NOT NULL AND referenced_policy.valid_until <= NEW.updated_at) THEN
            RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
          END IF;
        ELSE
          RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
        END IF;
      END LOOP;
    END IF;
  END IF;

  IF OLD.active_deadline_at IS NOT NULL
     AND (NEW.active_deadline_at IS NULL OR NEW.active_deadline_at < OLD.active_deadline_at) THEN
    RAISE EXCEPTION 'check target active_deadline_at cannot move backwards';
  END IF;

  IF OLD.status = 'READY' AND (
    NEW.base_sha IS DISTINCT FROM OLD.base_sha
    OR NEW.integration_tree_sha IS DISTINCT FROM OLD.integration_tree_sha
  ) THEN
    RAISE EXCEPTION 'check target integration evidence is immutable after READY';
  END IF;
  IF OLD.status = 'FAILED' AND NEW.status IN ('PENDING', 'CHECKING')
     AND OLD.reobserve_deadline_at IS NULL AND NEW.reobserve_deadline_at > NEW.updated_at THEN
    RETURN NEW;
  END IF;
  IF NEW.reobserve_deadline_at IS DISTINCT FROM OLD.reobserve_deadline_at THEN
    RAISE EXCEPTION 'check target reobservation budget is immutable after use';
  END IF;
  IF NEW.status = OLD.status
     OR (OLD.status = 'PENDING' AND NEW.status IN ('CHECKING','FAILED'))
     OR (OLD.status = 'CHECKING' AND NEW.status IN ('READY','FAILED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'illegal check target transition % -> %', OLD.status, NEW.status;
END
$$;

-- Down Migration

CREATE OR REPLACE FUNCTION managed_check_target_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  permit_value managed_execution_permit%ROWTYPE;
  old_permit_value managed_execution_permit%ROWTYPE;
  task_value managed_ticket_task%ROWTYPE;
  repo_value repo%ROWTYPE;
  memory_epoch bigint;
  request_value managed_decision_request%ROWTYPE;
  resolution_value managed_decision_resolution%ROWTYPE;
  authority_ref jsonb;
  decision_value managed_project_decision%ROWTYPE;
  referenced_policy managed_delegation_policy%ROWTYPE;
BEGIN
  IF (to_jsonb(NEW) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'base_sha','integration_tree_sha',
        'permit_id','authorization_id','authorization_version','required_checks'
      ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'base_sha','integration_tree_sha',
        'permit_id','authorization_id','authorization_version','required_checks'
      ]) THEN
    RAISE EXCEPTION 'check target binding is immutable';
  END IF;

  IF NEW.permit_id IS DISTINCT FROM OLD.permit_id
     OR NEW.authorization_id IS DISTINCT FROM OLD.authorization_id
     OR NEW.authorization_version IS DISTINCT FROM OLD.authorization_version
     OR NEW.required_checks IS DISTINCT FROM OLD.required_checks THEN
    IF NEW.permit_id = OLD.permit_id THEN
      RAISE EXCEPTION 'check target permit rebind requires a newer permit';
    END IF;
    SELECT * INTO permit_value
    FROM managed_execution_permit
    WHERE id = NEW.permit_id AND action_intent_id = NEW.action_intent_id
    FOR SHARE;
    SELECT * INTO old_permit_value
    FROM managed_execution_permit
    WHERE id = OLD.permit_id
    FOR SHARE;
    SELECT * INTO task_value
    FROM managed_ticket_task
    WHERE id = NEW.task_id
    FOR SHARE;
    SELECT * INTO repo_value
    FROM repo
    WHERE id = NEW.repo_id;
    memory_epoch := managed_project_authorization_epoch_lock(NEW.project_id);
    IF permit_value.id IS NULL
       OR old_permit_value.id IS NULL
       OR task_value.id IS NULL
       OR repo_value.id IS NULL
       OR memory_epoch IS NULL
       OR memory_epoch <> permit_value.authorization_epoch
       OR repo_value.remote_url <> NEW.remote_url
       OR repo_value.default_branch <> NEW.base_branch
       OR permit_value.status <> 'CONSUMED'
       OR permit_value.action <> 'push_and_pr'
       OR permit_value.project_id <> NEW.project_id
       OR permit_value.repo_id <> NEW.repo_id
       OR permit_value.expected_sha <> NEW.head_sha
       OR permit_value.diff_digest <> NEW.diff_digest
       OR permit_value.authorization_id <> NEW.authorization_id
       OR permit_value.authorization_version <> NEW.authorization_version
       OR permit_value.required_checks IS DISTINCT FROM NEW.required_checks
       OR permit_value.fencing_token <= old_permit_value.fencing_token
       OR permit_value.task_control_generation <= old_permit_value.task_control_generation
       OR permit_value.task_control_generation <> task_value.control_generation
       OR managed_action_policy_available(
            permit_value.authorization_id,
            permit_value.project_id,
            permit_value.authorization_version,
            NEW.updated_at
          ) IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
    END IF;
    IF permit_value.decision_request_id IS NOT NULL THEN
      SELECT * INTO request_value
      FROM managed_decision_request
      WHERE id = permit_value.decision_request_id
        AND revision = permit_value.decision_request_revision;
      IF NOT FOUND
         OR request_value.project_id <> permit_value.project_id
         OR request_value.managed_ticket_task_id IS DISTINCT FROM NEW.task_id
         OR request_value.status <> 'RESOLVED' THEN
        RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
      END IF;
      SELECT * INTO resolution_value
      FROM managed_decision_resolution
      WHERE id = permit_value.decision_resolution_id
        AND request_id = permit_value.decision_request_id
        AND request_revision = permit_value.decision_request_revision;
      IF NOT FOUND
         OR resolution_value.input_digest <> request_value.input_digest
         OR resolution_value.context_digest <> permit_value.decision_digest
         OR resolution_value.disposition NOT IN ('delegated', 'human_confirmed') THEN
        RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
      END IF;
      FOR authority_ref IN SELECT value FROM jsonb_array_elements(resolution_value.authority_refs)
      LOOP
        IF authority_ref->>'kind' = 'project_decision' THEN
          SELECT * INTO decision_value
          FROM managed_project_decision
          WHERE id = (authority_ref->>'id')::uuid;
          IF NOT FOUND
             OR decision_value.project_id <> permit_value.project_id
             OR decision_value.version <> (authority_ref->>'version')::int
             OR decision_value.revoked_at IS NOT NULL
             OR decision_value.superseded_by IS NOT NULL
             OR decision_value.valid_from > NEW.updated_at
             OR (decision_value.valid_until IS NOT NULL AND decision_value.valid_until <= NEW.updated_at) THEN
            RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
          END IF;
        ELSIF authority_ref->>'kind' = 'delegation_policy' THEN
          SELECT * INTO referenced_policy
          FROM managed_delegation_policy
          WHERE id = (authority_ref->>'id')::uuid;
          IF NOT FOUND
             OR referenced_policy.project_id <> permit_value.project_id
             OR referenced_policy.version <> (authority_ref->>'version')::int
             OR referenced_policy.revoked_at IS NOT NULL
             OR referenced_policy.superseded_by IS NOT NULL
             OR referenced_policy.valid_from > NEW.updated_at
             OR (referenced_policy.valid_until IS NOT NULL AND referenced_policy.valid_until <= NEW.updated_at) THEN
            RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
          END IF;
        ELSE
          RAISE EXCEPTION 'check target permit rebind requires active current-generation consumed permit';
        END IF;
      END LOOP;
    END IF;
  END IF;

  IF OLD.status = 'READY' AND (
    NEW.base_sha IS DISTINCT FROM OLD.base_sha
    OR NEW.integration_tree_sha IS DISTINCT FROM OLD.integration_tree_sha
  ) THEN
    RAISE EXCEPTION 'check target integration evidence is immutable after READY';
  END IF;
  IF OLD.status = 'FAILED' AND NEW.status IN ('PENDING', 'CHECKING')
     AND OLD.reobserve_deadline_at IS NULL AND NEW.reobserve_deadline_at > NEW.updated_at THEN
    RETURN NEW;
  END IF;
  IF NEW.reobserve_deadline_at IS DISTINCT FROM OLD.reobserve_deadline_at THEN
    RAISE EXCEPTION 'check target reobservation budget is immutable after use';
  END IF;
  IF NEW.status = OLD.status
     OR (OLD.status = 'PENDING' AND NEW.status IN ('CHECKING','FAILED'))
     OR (OLD.status = 'CHECKING' AND NEW.status IN ('READY','FAILED')) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'illegal check target transition % -> %', OLD.status, NEW.status;
END
$$;

ALTER TABLE managed_check_target DROP COLUMN IF EXISTS active_deadline_at;
ALTER TABLE repo DROP COLUMN IF EXISTS check_timeout_ms;
