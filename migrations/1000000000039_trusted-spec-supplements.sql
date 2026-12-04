-- Up Migration
-- T6（#249 / R4）：受信任维护者 Issue 规范/需求补充通道（append-only）。
-- expand-only，且仅对 keel_control 授予 SELECT/INSERT 权限（禁止 UPDATE/DELETE，keel_execution 零权限）。

ALTER TABLE repo
  ADD COLUMN trusted_spec_authors jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(trusted_spec_authors) = 'array');

CREATE TABLE managed_spec_supplement (
  id uuid PRIMARY KEY,
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES managed_workflow(id) ON DELETE CASCADE,
  issue_number integer NOT NULL CHECK (issue_number > 0),
  comment_id bigint NOT NULL CHECK (comment_id > 0),
  author_login text NOT NULL CHECK (length(btrim(author_login)) > 0),
  author_association text,
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 16000),
  body_digest text NOT NULL CHECK (body_digest ~ '^[a-f0-9]{64}$'),
  comment_created_at timestamptz NOT NULL,
  phase_applied text NOT NULL CHECK (phase_applied IN ('intake', 'pre_pr', 'post_pr_rework')),
  applied_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, comment_id)
);

CREATE INDEX idx_managed_spec_supplement_workflow
  ON managed_spec_supplement (workflow_id, comment_created_at, comment_id);

CREATE FUNCTION managed_spec_supplement_append_only_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'managed_spec_supplement is append-only (UPDATE/DELETE forbidden)';
END
$$;

CREATE TRIGGER managed_spec_supplement_append_only
  BEFORE UPDATE OR DELETE ON managed_spec_supplement
  FOR EACH ROW EXECUTE FUNCTION managed_spec_supplement_append_only_guard();

GRANT SELECT, INSERT ON managed_spec_supplement TO keel_control;

-- Down Migration
REVOKE ALL ON managed_spec_supplement FROM keel_control;
DROP TRIGGER IF EXISTS managed_spec_supplement_append_only ON managed_spec_supplement;
DROP FUNCTION IF EXISTS managed_spec_supplement_append_only_guard();
DROP INDEX IF EXISTS idx_managed_spec_supplement_workflow;
DROP TABLE IF EXISTS managed_spec_supplement;
ALTER TABLE repo DROP COLUMN IF EXISTS trusted_spec_authors;
