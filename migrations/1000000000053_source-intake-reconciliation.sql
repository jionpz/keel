-- #565：GitHub 来源独立对账与漏接有界补接持久台账 + 扫描覆盖边界只增证据表
--
-- 解决 repo_issue_intake_status 仅保存当前待接单态且接单/删标/关单即 DELETE 的历史盲区：
-- 1. managed_source_issue_ledger 持久化记录来源原单从发现、首次符合条件、排除/阻塞、漏接检测到补接/工作流归属的完整事实，
--    通过触发器锁死 first_seen_at / first_eligible_at / original_due_deadline_at / was_missed 不可后移或抹除；
-- 2. managed_source_scan_record 为只增扫描覆盖审计表，记录每次 poller / 来源对账 / 受控导入的页数、截断、受影响范围与清单摘要。

-- Up Migration

CREATE TABLE managed_source_issue_ledger (
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  issue_number integer NOT NULL CHECK (issue_number > 0),
  canonical_key text NOT NULL CHECK (length(btrim(canonical_key)) BETWEEN 1 AND 400),
  transferred_from text CHECK (transferred_from IS NULL OR length(btrim(transferred_from)) BETWEEN 1 AND 400),
  issue_title text NOT NULL,
  remote_state text NOT NULL CHECK (remote_state IN ('open', 'closed')),
  has_target_label boolean NOT NULL DEFAULT false,
  open_blockers integer CHECK (open_blockers IS NULL OR open_blockers >= 0),
  opened_at timestamptz,
  closed_at timestamptz,
  first_seen_at timestamptz NOT NULL,
  first_eligible_at timestamptz,
  original_due_deadline_at timestamptz,
  original_completion_target text
    CHECK (original_completion_target IS NULL OR original_completion_target IN ('branch_ready', 'pr_ready', 'merged')),
  authorized_at_first_eligible boolean,
  frozen_cohort jsonb CHECK (frozen_cohort IS NULL OR jsonb_typeof(frozen_cohort) = 'object'),
  runtime_version text CHECK (runtime_version IS NULL OR length(runtime_version) <= 128),
  runtime_digest text CHECK (runtime_digest IS NULL OR length(runtime_digest) <= 128),
  disposition text NOT NULL CHECK (
    disposition IN (
      'ingested',
      'backfilled',
      'queued_capacity',
      'blocked_dependency',
      'filtered_out',
      'closed_before_eligible',
      'revoked_or_unauthorized',
      'missed_unrecovered',
      'history_unknown'
    )
  ),
  disposition_reason text NOT NULL CHECK (length(btrim(disposition_reason)) BETWEEN 1 AND 2000),
  was_missed boolean NOT NULL DEFAULT false,
  missed_detected_at timestamptz,
  backfilled_at timestamptz,
  disposed_workflow_id uuid REFERENCES managed_workflow(id) ON DELETE SET NULL,
  history_reconstructible boolean NOT NULL DEFAULT true,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (repo_id, issue_number)
);

CREATE INDEX managed_source_issue_ledger_due_idx
  ON managed_source_issue_ledger (repo_id, original_due_deadline_at, disposition);

CREATE INDEX managed_source_issue_ledger_canonical_idx
  ON managed_source_issue_ledger (canonical_key, repo_id);

CREATE INDEX managed_source_issue_ledger_workflow_idx
  ON managed_source_issue_ledger (disposed_workflow_id)
  WHERE disposed_workflow_id IS NOT NULL;

CREATE OR REPLACE FUNCTION managed_source_issue_ledger_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.repo_id <> OLD.repo_id OR NEW.issue_number <> OLD.issue_number THEN
    RAISE EXCEPTION 'managed_source_issue_ledger immutable key (repo_id, issue_number) cannot be modified';
  END IF;

  IF NEW.first_seen_at > OLD.first_seen_at THEN
    RAISE EXCEPTION 'managed_source_issue_ledger first_seen_at cannot move forward';
  END IF;

  IF OLD.first_eligible_at IS NOT NULL THEN
    IF NEW.first_eligible_at IS NULL OR NEW.first_eligible_at > OLD.first_eligible_at THEN
      RAISE EXCEPTION 'managed_source_issue_ledger first_eligible_at cannot be cleared or postponed';
    END IF;
  END IF;

  IF OLD.original_due_deadline_at IS NOT NULL THEN
    IF NEW.original_due_deadline_at IS NULL OR NEW.original_due_deadline_at > OLD.original_due_deadline_at THEN
      RAISE EXCEPTION 'managed_source_issue_ledger original_due_deadline_at cannot be cleared or postponed';
    END IF;
  END IF;

  IF OLD.was_missed = true THEN
    IF NEW.was_missed <> true THEN
      RAISE EXCEPTION 'managed_source_issue_ledger was_missed cannot be reverted once set';
    END IF;
    IF OLD.missed_detected_at IS NOT NULL AND (
      NEW.missed_detected_at IS NULL OR NEW.missed_detected_at > OLD.missed_detected_at
    ) THEN
      RAISE EXCEPTION 'managed_source_issue_ledger missed_detected_at cannot be cleared or postponed';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER managed_source_issue_ledger_immutable_guard
  BEFORE UPDATE ON managed_source_issue_ledger
  FOR EACH ROW
  EXECUTE FUNCTION managed_source_issue_ledger_guard();

CREATE TABLE managed_source_scan_record (
  seq bigserial PRIMARY KEY,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  scan_kind text NOT NULL CHECK (scan_kind IN ('poller_open', 'window_reconcile', 'controlled_import')),
  window_since timestamptz,
  window_until timestamptz,
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  pages_scanned integer NOT NULL CHECK (pages_scanned >= 0),
  issues_observed integer NOT NULL CHECK (issues_observed >= 0),
  truncated boolean NOT NULL DEFAULT false,
  coverage_complete boolean NOT NULL DEFAULT false,
  affected_scope jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(affected_scope) = 'object'),
  error_kind text CHECK (error_kind IS NULL OR length(error_kind) <= 96),
  error_detail text CHECK (error_detail IS NULL OR length(error_detail) <= 2000),
  runtime_version text NOT NULL CHECK (length(btrim(runtime_version)) BETWEEN 1 AND 128),
  runtime_digest text CHECK (runtime_digest IS NULL OR length(runtime_digest) <= 128),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[a-f0-9]{64}$'),
  CHECK (completed_at >= started_at)
);

CREATE INDEX managed_source_scan_record_repo_completed_idx
  ON managed_source_scan_record (repo_id, completed_at DESC, seq DESC);

REVOKE ALL ON TABLE managed_source_issue_ledger FROM PUBLIC;
REVOKE ALL ON TABLE managed_source_scan_record FROM PUBLIC;
REVOKE ALL ON SEQUENCE managed_source_scan_record_seq_seq FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON TABLE managed_source_issue_ledger TO keel_control;
GRANT SELECT, INSERT ON TABLE managed_source_scan_record TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_source_scan_record_seq_seq TO keel_control;

-- Down Migration

DROP INDEX IF EXISTS managed_source_scan_record_repo_completed_idx;
DROP TABLE IF EXISTS managed_source_scan_record;
DROP TRIGGER IF EXISTS managed_source_issue_ledger_immutable_guard ON managed_source_issue_ledger;
DROP FUNCTION IF EXISTS managed_source_issue_ledger_guard();
DROP INDEX IF EXISTS managed_source_issue_ledger_workflow_idx;
DROP INDEX IF EXISTS managed_source_issue_ledger_canonical_idx;
DROP INDEX IF EXISTS managed_source_issue_ledger_due_idx;
DROP TABLE IF EXISTS managed_source_issue_ledger;
