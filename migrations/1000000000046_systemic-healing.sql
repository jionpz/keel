-- Up Migration
-- #376：跨项目系统级自愈闭环，持久化系统性故障事件台账、幂等键、外部创建对账与修复证据验证状态。

CREATE TABLE managed_systemic_incident (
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

CREATE UNIQUE INDEX managed_systemic_incident_active_fp_uidx
  ON managed_systemic_incident (fingerprint)
  WHERE status IN ('INVESTIGATING', 'PENDING_ISSUE', 'UNCERTAIN_ISSUE', 'OPEN', 'FIX_MERGED_PENDING_DEPLOY', 'EXTERNAL_WAIT');

CREATE INDEX managed_systemic_incident_target_status_idx
  ON managed_systemic_incident (target_repo_id, status, updated_at);

CREATE INDEX managed_systemic_incident_status_probe_idx
  ON managed_systemic_incident (status, next_probe_at, updated_at);

-- 严格 C2 权限边界：仅 Control Plane 可读写；Execution Plane 与 Ingress 零权限
GRANT SELECT, INSERT, UPDATE ON managed_systemic_incident TO keel_control;

-- Down Migration
REVOKE ALL ON managed_systemic_incident FROM keel_control;
DROP INDEX IF EXISTS managed_systemic_incident_status_probe_idx;
DROP INDEX IF EXISTS managed_systemic_incident_target_status_idx;
DROP INDEX IF EXISTS managed_systemic_incident_active_fp_uidx;
DROP TABLE IF EXISTS managed_systemic_incident;
