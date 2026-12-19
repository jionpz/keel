-- Contract 收缩退役重型 30 天合成认证专属观测与来源对账台账（#565 / #567）：
-- 移除 managed_service_observation、managed_source_scan_record、managed_source_issue_ledger 及其不可变守卫函数。
-- 实时健康监控继续由 worker_health 承担，实时待接单可见性继续由 repo_issue_intake_status 承担，
-- 轻量化自治统计由只读查询 managed_ticket_task / managed_workflow / managed_decision_resolution 计算。
-- Up Migration

REVOKE ALL ON TABLE managed_service_observation FROM keel_control;
REVOKE ALL ON SEQUENCE managed_service_observation_id_seq FROM keel_control;
DROP TRIGGER IF EXISTS managed_service_observation_immutable_guard ON managed_service_observation;
DROP FUNCTION IF EXISTS managed_service_observation_guard();
DROP INDEX IF EXISTS managed_service_observation_instance_idx;
DROP INDEX IF EXISTS managed_service_observation_artifact_idx;
DROP INDEX IF EXISTS managed_service_observation_window_idx;
DROP TABLE IF EXISTS managed_service_observation;

REVOKE ALL ON TABLE managed_source_scan_record FROM keel_control;
REVOKE ALL ON SEQUENCE managed_source_scan_record_seq_seq FROM keel_control;
DROP INDEX IF EXISTS managed_source_scan_record_repo_completed_idx;
DROP TABLE IF EXISTS managed_source_scan_record;

REVOKE ALL ON TABLE managed_source_issue_ledger FROM keel_control;
DROP TRIGGER IF EXISTS managed_source_issue_ledger_immutable_guard ON managed_source_issue_ledger;
DROP FUNCTION IF EXISTS managed_source_issue_ledger_guard();
DROP INDEX IF EXISTS managed_source_issue_ledger_workflow_idx;
DROP INDEX IF EXISTS managed_source_issue_ledger_canonical_idx;
DROP INDEX IF EXISTS managed_source_issue_ledger_due_idx;
DROP TABLE IF EXISTS managed_source_issue_ledger;

-- Down Migration

CREATE TABLE IF NOT EXISTS managed_service_observation (
  id bigserial PRIMARY KEY,
  observation_key text NOT NULL UNIQUE CHECK (length(observation_key) BETWEEN 1 AND 200),
  role text NOT NULL
    CHECK (role IN ('service', 'ingress', 'managed', 'outbox', 'checks', 'ticket_worker')),
  instance_id uuid NOT NULL,
  pid int CHECK (pid IS NULL OR pid > 0),
  host_label text CHECK (host_label IS NULL OR length(host_label) <= 128),
  runtime_version text CHECK (runtime_version IS NULL OR length(runtime_version) <= 128),
  runtime_digest text CHECK (runtime_digest IS NULL OR length(runtime_digest) <= 128),
  enabled_roles jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(enabled_roles) = 'array'),
  observation_kind text NOT NULL
    CHECK (observation_kind IN (
      'running_scan',
      'heartbeat_only',
      'shutdown_downtime',
      'degraded',
      'recovery_backfill'
    )),
  status text NOT NULL
    CHECK (status IN ('STARTING', 'RUNNING', 'DEGRADED', 'STOPPING', 'STOPPED', 'BLOCKED')),
  scan_completed boolean NOT NULL DEFAULT false,
  consume_completed boolean NOT NULL DEFAULT false,
  idle_scan boolean NOT NULL DEFAULT false,
  work_performed boolean NOT NULL DEFAULT false,
  backfill_completed boolean NOT NULL DEFAULT false,
  reason_code text
    CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,95}$'),
  detail text CHECK (detail IS NULL OR length(detail) <= 2000),
  sampling_interval_ms int NOT NULL DEFAULT 5000
    CHECK (sampling_interval_ms > 0 AND sampling_interval_ms <= 3600000),
  segment_started_at timestamptz NOT NULL,
  segment_ended_at timestamptz NOT NULL CHECK (segment_ended_at >= segment_started_at),
  sample_count int NOT NULL DEFAULT 1 CHECK (sample_count >= 1),
  scan_count int NOT NULL DEFAULT 0 CHECK (scan_count >= 0),
  consume_count int NOT NULL DEFAULT 0 CHECK (consume_count >= 0),
  source_origin text NOT NULL DEFAULT 'runtime_recorder'
    CHECK (source_origin IN ('runtime_recorder', 'imported_authorized', 'service_shutdown')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS managed_service_observation_window_idx
  ON managed_service_observation (role, segment_started_at, segment_ended_at);

CREATE INDEX IF NOT EXISTS managed_service_observation_artifact_idx
  ON managed_service_observation (runtime_version, runtime_digest, segment_started_at);

CREATE INDEX IF NOT EXISTS managed_service_observation_instance_idx
  ON managed_service_observation (instance_id, role, segment_ended_at DESC);

CREATE OR REPLACE FUNCTION managed_service_observation_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id <> OLD.id
    OR NEW.observation_key <> OLD.observation_key
    OR NEW.role <> OLD.role
    OR NEW.instance_id <> OLD.instance_id
    OR NEW.observation_kind <> OLD.observation_kind
    OR NEW.status <> OLD.status
    OR NEW.segment_started_at <> OLD.segment_started_at
    OR NEW.sampling_interval_ms <> OLD.sampling_interval_ms
    OR NEW.source_origin <> OLD.source_origin
    OR NEW.enabled_roles IS DISTINCT FROM OLD.enabled_roles
    OR (OLD.runtime_version IS NOT NULL AND NEW.runtime_version IS DISTINCT FROM OLD.runtime_version)
    OR (OLD.runtime_digest IS NOT NULL AND NEW.runtime_digest IS DISTINCT FROM OLD.runtime_digest)
    OR NEW.recorded_at <> OLD.recorded_at
  THEN
    RAISE EXCEPTION 'managed_service_observation immutable identity or version fields cannot be modified';
  END IF;

  IF NEW.segment_ended_at < OLD.segment_ended_at THEN
    RAISE EXCEPTION 'managed_service_observation segment_ended_at cannot move backward';
  END IF;

  IF NEW.sample_count < OLD.sample_count
    OR NEW.scan_count < OLD.scan_count
    OR NEW.consume_count < OLD.consume_count
  THEN
    RAISE EXCEPTION 'managed_service_observation counters cannot decrease';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS managed_service_observation_immutable_guard ON managed_service_observation;
CREATE TRIGGER managed_service_observation_immutable_guard
  BEFORE UPDATE ON managed_service_observation
  FOR EACH ROW
  EXECUTE FUNCTION managed_service_observation_guard();

REVOKE ALL ON TABLE managed_service_observation FROM PUBLIC;
REVOKE ALL ON SEQUENCE managed_service_observation_id_seq FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE managed_service_observation TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_service_observation_id_seq TO keel_control;

CREATE TABLE IF NOT EXISTS managed_source_issue_ledger (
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

CREATE INDEX IF NOT EXISTS managed_source_issue_ledger_due_idx
  ON managed_source_issue_ledger (repo_id, original_due_deadline_at, disposition);

CREATE INDEX IF NOT EXISTS managed_source_issue_ledger_canonical_idx
  ON managed_source_issue_ledger (canonical_key, repo_id);

CREATE INDEX IF NOT EXISTS managed_source_issue_ledger_workflow_idx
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

DROP TRIGGER IF EXISTS managed_source_issue_ledger_immutable_guard ON managed_source_issue_ledger;
CREATE TRIGGER managed_source_issue_ledger_immutable_guard
  BEFORE UPDATE ON managed_source_issue_ledger
  FOR EACH ROW
  EXECUTE FUNCTION managed_source_issue_ledger_guard();

CREATE TABLE IF NOT EXISTS managed_source_scan_record (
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

CREATE INDEX IF NOT EXISTS managed_source_scan_record_repo_completed_idx
  ON managed_source_scan_record (repo_id, completed_at DESC, seq DESC);

REVOKE ALL ON TABLE managed_source_issue_ledger FROM PUBLIC;
REVOKE ALL ON TABLE managed_source_scan_record FROM PUBLIC;
REVOKE ALL ON SEQUENCE managed_source_scan_record_seq_seq FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE managed_source_issue_ledger TO keel_control;
GRANT SELECT, INSERT ON TABLE managed_source_scan_record TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_source_scan_record_seq_seq TO keel_control;
