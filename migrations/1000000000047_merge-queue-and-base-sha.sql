-- Up Migration
-- #396：记录目标 base_sha / integration_tree_sha 事实并建立按 (repo_id, base_branch) 串行化的确定性合并队列槽位。

ALTER TABLE managed_check_target
  ADD COLUMN base_sha text CHECK (base_sha IS NULL OR base_sha ~ '^[a-f0-9]{40}$'),
  ADD COLUMN integration_tree_sha text CHECK (integration_tree_sha IS NULL OR integration_tree_sha ~ '^[a-f0-9]{40}$');

CREATE OR REPLACE FUNCTION managed_check_target_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'base_sha','integration_tree_sha'
      ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at',
        'base_sha','integration_tree_sha'
      ]) THEN
    RAISE EXCEPTION 'check target binding is immutable';
  END IF;
  IF OLD.status = 'READY' AND (
    NEW.base_sha IS DISTINCT FROM OLD.base_sha
    OR NEW.integration_tree_sha IS DISTINCT FROM OLD.integration_tree_sha
  ) THEN
    RAISE EXCEPTION 'check target integration evidence is immutable after READY';
  END IF;
  IF OLD.status = 'FAILED' AND NEW.status = 'CHECKING'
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

ALTER TABLE managed_check_observation
  ADD COLUMN base_sha text CHECK (base_sha IS NULL OR base_sha ~ '^[a-f0-9]{40}$'),
  ADD COLUMN integration_tree_sha text CHECK (integration_tree_sha IS NULL OR integration_tree_sha ~ '^[a-f0-9]{40}$');

ALTER TABLE managed_action_intent
  ADD COLUMN base_sha text CHECK (base_sha IS NULL OR base_sha ~ '^[a-f0-9]{40}$'),
  ADD COLUMN integration_tree_sha text CHECK (integration_tree_sha IS NULL OR integration_tree_sha ~ '^[a-f0-9]{40}$');

CREATE TABLE managed_merge_queue_slot (
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  base_branch text NOT NULL CHECK (length(base_branch) BETWEEN 1 AND 300),
  holder_task_id uuid NOT NULL REFERENCES managed_ticket_task(id) ON DELETE CASCADE,
  holder_intent_id uuid REFERENCES managed_action_intent(id) ON DELETE SET NULL,
  holder_head_sha text NOT NULL CHECK (holder_head_sha ~ '^[a-f0-9]{40}$'),
  base_sha text CHECK (base_sha IS NULL OR base_sha ~ '^[a-f0-9]{40}$'),
  integration_tree_sha text CHECK (integration_tree_sha IS NULL OR integration_tree_sha ~ '^[a-f0-9]{40}$'),
  lease_token uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_id, base_branch)
);

COMMENT ON TABLE managed_merge_queue_slot IS '按 (repo_id, base_branch) 租约串行化最终集成与合并队列，防止同目标分支多 PR 互相践踏并保持跨仓/跨分支并行。';

CREATE INDEX managed_merge_queue_slot_holder_task_idx
  ON managed_merge_queue_slot (holder_task_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON managed_merge_queue_slot TO keel_control;

-- Down Migration
REVOKE ALL ON managed_merge_queue_slot FROM keel_control;
DROP INDEX IF EXISTS managed_merge_queue_slot_holder_task_idx;
DROP TABLE IF EXISTS managed_merge_queue_slot;

ALTER TABLE managed_action_intent
  DROP COLUMN IF EXISTS integration_tree_sha,
  DROP COLUMN IF EXISTS base_sha;

ALTER TABLE managed_check_observation
  DROP COLUMN IF EXISTS integration_tree_sha,
  DROP COLUMN IF EXISTS base_sha;

ALTER TABLE managed_check_target
  DROP COLUMN IF EXISTS integration_tree_sha,
  DROP COLUMN IF EXISTS base_sha;

CREATE OR REPLACE FUNCTION managed_check_target_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at'
      ]) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY[
        'status','lease_token','lease_until','attempts','next_attempt_at','last_observed_at',
        'evidence_digest','last_error','updated_at','failure_kind','reobserve_deadline_at'
      ]) THEN
    RAISE EXCEPTION 'check target binding is immutable';
  END IF;
  IF OLD.status = 'FAILED' AND NEW.status = 'CHECKING'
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
