-- Contract 收缩退役跨项目系统级自愈与预授权运行时自升级子系统（#376 / #388）：
-- 移除 managed_runtime_upgrade_event、managed_runtime_upgrade、managed_systemic_incident 及其索引与权限。
-- 仅在全部运行时读写引用移除后执行；Down Migration 完整重建表、索引与 keel_control 权限以保持可逆。
-- Up Migration

REVOKE ALL ON TABLE managed_runtime_upgrade_event FROM keel_control;
REVOKE ALL ON SEQUENCE managed_runtime_upgrade_event_seq_seq FROM keel_control;
REVOKE ALL ON TABLE managed_runtime_upgrade FROM keel_control;
REVOKE ALL ON TABLE managed_systemic_incident FROM keel_control;

DROP INDEX IF EXISTS managed_runtime_upgrade_event_upgrade_seq_idx;
DROP TABLE IF EXISTS managed_runtime_upgrade_event;

DROP INDEX IF EXISTS managed_runtime_upgrade_incident_idx;
DROP INDEX IF EXISTS managed_runtime_upgrade_quarantine_idx;
DROP INDEX IF EXISTS managed_runtime_upgrade_active_component_uidx;
DROP TABLE IF EXISTS managed_runtime_upgrade;

DROP INDEX IF EXISTS managed_systemic_incident_status_probe_idx;
DROP INDEX IF EXISTS managed_systemic_incident_target_status_idx;
DROP INDEX IF EXISTS managed_systemic_incident_active_fp_uidx;
DROP TABLE IF EXISTS managed_systemic_incident;

-- Down Migration

CREATE TABLE IF NOT EXISTS managed_systemic_incident (
  id uuid PRIMARY KEY,
  idempotency_key text NOT NULL UNIQUE,
  fingerprint text NOT NULL,
  attribution text NOT NULL CHECK (
    attribution IN ('business_project', 'keel', 'jstack', 'jspace', 'external_dependency', 'unknown')
  ),
  root_cause_code text NOT NULL,
  origin_repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  target_repo_id uuid REFERENCES repo(id) ON DELETE CASCADE,
  target_remote_url text,
  status text NOT NULL CHECK (
    status IN (
      'INVESTIGATING',
      'PENDING_ISSUE',
      'UNCERTAIN_ISSUE',
      'OPEN',
      'FIX_MERGED_PENDING_DEPLOY',
      'EXTERNAL_WAIT',
      'VERIFIED_RECOVERED',
      'ISOLATED',
      'CLOSED_UNFIXED'
    )
  ),
  issue_number integer CHECK (issue_number IS NULL OR issue_number > 0),
  issue_title text,
  issue_marker text NOT NULL,
  fix_workflow_id uuid REFERENCES managed_workflow(id) ON DELETE SET NULL,
  component_fingerprint jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(component_fingerprint) = 'object'),
  required_fix_spec jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(required_fix_spec) = 'object'),
  fix_evidence jsonb CHECK (fix_evidence IS NULL OR jsonb_typeof(fix_evidence) = 'object'),
  affected_task_ids jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(affected_task_ids) = 'array'),
  recovery_failures integer NOT NULL DEFAULT 0 CHECK (recovery_failures >= 0),
  max_recovery_failures integer NOT NULL DEFAULT 3 CHECK (max_recovery_failures >= 1),
  next_probe_at timestamptz,
  wait_deadline_at timestamptz,
  last_error text,
  lease_token text,
  lease_until timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  resolved_at timestamptz
);

COMMENT ON TABLE managed_systemic_incident IS '跨项目系统级故障自愈台账（Control Plane 独家写权限，含幂等键、目标仓授权映射、不确定建单对账与修复验证证据）';

CREATE UNIQUE INDEX IF NOT EXISTS managed_systemic_incident_active_fp_uidx
  ON managed_systemic_incident (fingerprint)
  WHERE status IN ('INVESTIGATING', 'PENDING_ISSUE', 'UNCERTAIN_ISSUE', 'OPEN', 'FIX_MERGED_PENDING_DEPLOY', 'EXTERNAL_WAIT');

CREATE INDEX IF NOT EXISTS managed_systemic_incident_target_status_idx
  ON managed_systemic_incident (target_repo_id, status, updated_at);

CREATE INDEX IF NOT EXISTS managed_systemic_incident_status_probe_idx
  ON managed_systemic_incident (status, next_probe_at, updated_at);

GRANT SELECT, INSERT, UPDATE ON managed_systemic_incident TO keel_control;

CREATE TABLE IF NOT EXISTS managed_runtime_upgrade (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  incident_id uuid REFERENCES managed_systemic_incident(id) ON DELETE SET NULL,
  component text NOT NULL CHECK (component IN ('keel', 'jstack', 'jspace')),
  target_repo_id uuid REFERENCES repo(id) ON DELETE SET NULL,
  target_repo_authority text NOT NULL,
  fix_pr_number integer CHECK (fix_pr_number IS NULL OR fix_pr_number > 0),
  fix_merge_sha text NOT NULL CHECK (fix_merge_sha ~ '^[a-f0-9]{40}$'),
  from_version text,
  from_commit text,
  from_digest text,
  to_version text NOT NULL,
  to_commit text NOT NULL CHECK (to_commit ~ '^[a-f0-9]{40}$'),
  to_digest text NOT NULL,
  artifact_ref text NOT NULL,
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[a-f0-9]{64}$'),
  authorization_policy_id text NOT NULL,
  authorization_digest text NOT NULL,
  status text NOT NULL CHECK (
    status IN (
      'REQUESTED',
      'PREFLIGHT',
      'DRAINING',
      'APPLYING',
      'MIGRATING',
      'VERIFYING',
      'APPLIED',
      'ROLLING_BACK',
      'ROLLED_BACK',
      'FAILED',
      'UNCERTAIN',
      'REJECTED'
    )
  ),
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  max_attempts integer NOT NULL DEFAULT 2 CHECK (max_attempts >= 1),
  cooldown_until timestamptz,
  rollback_ref text,
  rollback_snapshot jsonb CHECK (rollback_snapshot IS NULL OR jsonb_typeof(rollback_snapshot) = 'object'),
  rollback_verified boolean NOT NULL DEFAULT false,
  verification_evidence jsonb CHECK (verification_evidence IS NULL OR jsonb_typeof(verification_evidence) = 'object'),
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

COMMENT ON TABLE managed_runtime_upgrade IS '预授权运行时升级执行台账（Control Plane 独家写权限，绑定不可变制品 digest、源提交包含关系与可验证回滚快照）';

CREATE UNIQUE INDEX IF NOT EXISTS managed_runtime_upgrade_active_component_uidx
  ON managed_runtime_upgrade (component)
  WHERE status IN ('REQUESTED', 'PREFLIGHT', 'DRAINING', 'APPLYING', 'MIGRATING', 'VERIFYING', 'ROLLING_BACK', 'UNCERTAIN');

CREATE INDEX IF NOT EXISTS managed_runtime_upgrade_quarantine_idx
  ON managed_runtime_upgrade (component, fix_merge_sha, to_digest, status);

CREATE INDEX IF NOT EXISTS managed_runtime_upgrade_incident_idx
  ON managed_runtime_upgrade (incident_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS managed_runtime_upgrade_event (
  seq bigserial PRIMARY KEY,
  upgrade_id uuid NOT NULL REFERENCES managed_runtime_upgrade(id) ON DELETE CASCADE,
  type text NOT NULL,
  actor text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE managed_runtime_upgrade_event IS '运行时升级/回滚只增审计事件（Control Plane 只许 SELECT/INSERT）';

CREATE INDEX IF NOT EXISTS managed_runtime_upgrade_event_upgrade_seq_idx
  ON managed_runtime_upgrade_event (upgrade_id, seq);

GRANT SELECT, INSERT, UPDATE ON managed_runtime_upgrade TO keel_control;
GRANT SELECT, INSERT ON managed_runtime_upgrade_event TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_runtime_upgrade_event_seq_seq TO keel_control;
