-- T3（#246 / R2）：自动化受限令牌、外部评审证据与只增不改审计表。
-- 仅做 expand-only 扩展，keel_execution 零权限，支持完整 up → down 1 → up 回退。

-- Up Migration

CREATE TABLE managed_automation_token (
  id uuid PRIMARY KEY,
  repo_id uuid NOT NULL REFERENCES repo(id),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 128),
  token_prefix text NOT NULL CHECK (token_prefix ~ '^keel_at_[A-Za-z0-9]{8}$'),
  token_sha256 text NOT NULL UNIQUE CHECK (token_sha256 ~ '^[a-f0-9]{64}$'),
  scopes jsonb NOT NULL CHECK (jsonb_typeof(scopes) = 'array' AND jsonb_array_length(scopes) BETWEEN 1 AND 8),
  created_by text NOT NULL CHECK (length(btrim(created_by)) BETWEEN 1 AND 128),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_managed_automation_token_repo
  ON managed_automation_token (repo_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON managed_automation_token TO keel_control;

CREATE FUNCTION managed_automation_append_only_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'managed automation table % is append-only', TG_TABLE_NAME;
END
$$;

CREATE TABLE managed_external_review_evidence (
  id uuid PRIMARY KEY,
  repo_id uuid NOT NULL REFERENCES repo(id),
  task_id uuid NOT NULL REFERENCES managed_ticket_task(id),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  head_sha text NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  diff_digest text NOT NULL CHECK (diff_digest ~ '^[a-f0-9]{64}$'),
  reviewer_id text NOT NULL CHECK (length(btrim(reviewer_id)) BETWEEN 1 AND 200),
  profile text NOT NULL CHECK (length(btrim(profile)) BETWEEN 1 AND 128),
  verdict text NOT NULL CHECK (verdict IN ('pass', 'changes')),
  findings jsonb NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  summary text NOT NULL CHECK (length(summary) <= 8000),
  token_id uuid NOT NULL REFERENCES managed_automation_token(id),
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_managed_external_review_evidence_task
  ON managed_external_review_evidence (task_id, head_sha, created_at DESC);

CREATE TRIGGER managed_external_review_evidence_append_only
  BEFORE UPDATE OR DELETE ON managed_external_review_evidence
  FOR EACH ROW EXECUTE FUNCTION managed_automation_append_only_guard();

GRANT SELECT, INSERT ON managed_external_review_evidence TO keel_control;

CREATE TABLE managed_automation_audit (
  id bigserial PRIMARY KEY,
  token_id uuid REFERENCES managed_automation_token(id),
  repo_id uuid,
  endpoint text NOT NULL CHECK (length(btrim(endpoint)) BETWEEN 1 AND 256),
  method text NOT NULL CHECK (length(btrim(method)) BETWEEN 1 AND 16),
  scope_required text NOT NULL CHECK (length(btrim(scope_required)) BETWEEN 1 AND 64),
  target_id text,
  head_sha text,
  outcome text NOT NULL CHECK (outcome IN ('accepted', 'rejected')),
  status_code integer NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  reason text,
  request_digest text NOT NULL CHECK (request_digest ~ '^[a-f0-9]{64}$'),
  occurred_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_managed_automation_audit_repo
  ON managed_automation_audit (repo_id, occurred_at DESC);

CREATE TRIGGER managed_automation_audit_append_only
  BEFORE UPDATE OR DELETE ON managed_automation_audit
  FOR EACH ROW EXECUTE FUNCTION managed_automation_append_only_guard();

GRANT SELECT, INSERT ON managed_automation_audit TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_automation_audit_id_seq TO keel_control;

-- Down Migration

REVOKE USAGE, SELECT ON SEQUENCE managed_automation_audit_id_seq FROM keel_control;
REVOKE SELECT, INSERT ON managed_automation_audit FROM keel_control;
DROP TRIGGER managed_automation_audit_append_only ON managed_automation_audit;
DROP INDEX idx_managed_automation_audit_repo;
DROP TABLE managed_automation_audit;

REVOKE SELECT, INSERT ON managed_external_review_evidence FROM keel_control;
DROP TRIGGER managed_external_review_evidence_append_only ON managed_external_review_evidence;
DROP INDEX idx_managed_external_review_evidence_task;
DROP TABLE managed_external_review_evidence;

DROP FUNCTION managed_automation_append_only_guard();

REVOKE SELECT, INSERT, UPDATE ON managed_automation_token FROM keel_control;
DROP INDEX idx_managed_automation_token_repo;
DROP TABLE managed_automation_token;
