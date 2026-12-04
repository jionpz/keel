-- Up Migration
-- #260 治理优化（Part A / Part B）：
--   1. repo.merge_commit_title_max_length：仓库级合并提交标题长度上限（20..200，默认使用 100）。
--   2. repo.ingress_engine 默认值从历史遗留的 'legacy' 收口为 'managed'。
--   3. managed_workflow.intake_issue_body_digest：接单时清洗后 Issue 正文摘要，供在途正文修订对比。
--   4. managed_spec_supplement 支持 source_kind = 'issue_body_edit' + 单调 revision（保持 append-only 与仅 keel_control SELECT/INSERT）。

ALTER TABLE repo
  ADD COLUMN merge_commit_title_max_length integer
    CHECK (merge_commit_title_max_length IS NULL OR merge_commit_title_max_length BETWEEN 20 AND 200),
  ALTER COLUMN ingress_engine SET DEFAULT 'managed';

ALTER TABLE managed_workflow
  ADD COLUMN intake_issue_body_digest text
    CHECK (intake_issue_body_digest IS NULL OR intake_issue_body_digest ~ '^[a-f0-9]{64}$');

ALTER TABLE managed_spec_supplement
  ADD COLUMN source_kind text NOT NULL DEFAULT 'comment'
    CHECK (source_kind IN ('comment', 'issue_body_edit')),
  ADD COLUMN revision integer
    CHECK (revision IS NULL OR revision > 0),
  ALTER COLUMN comment_id DROP NOT NULL,
  ADD CONSTRAINT managed_spec_supplement_source_shape_valid CHECK (
    (source_kind = 'comment' AND comment_id IS NOT NULL AND comment_id > 0 AND revision IS NULL)
    OR (source_kind = 'issue_body_edit' AND comment_id IS NULL AND revision IS NOT NULL AND revision > 0)
  );

CREATE UNIQUE INDEX idx_managed_spec_supplement_body_revision
  ON managed_spec_supplement (workflow_id, revision)
  WHERE source_kind = 'issue_body_edit';

-- Down Migration
DROP INDEX IF EXISTS idx_managed_spec_supplement_body_revision;
ALTER TABLE managed_spec_supplement DISABLE TRIGGER managed_spec_supplement_append_only;
DELETE FROM managed_spec_supplement WHERE source_kind = 'issue_body_edit';
ALTER TABLE managed_spec_supplement ENABLE TRIGGER managed_spec_supplement_append_only;
ALTER TABLE managed_spec_supplement
  DROP CONSTRAINT IF EXISTS managed_spec_supplement_source_shape_valid,
  ALTER COLUMN comment_id SET NOT NULL,
  DROP COLUMN IF EXISTS revision,
  DROP COLUMN IF EXISTS source_kind;
ALTER TABLE managed_workflow
  DROP COLUMN IF EXISTS intake_issue_body_digest;
ALTER TABLE repo
  ALTER COLUMN ingress_engine SET DEFAULT 'legacy',
  DROP COLUMN IF EXISTS merge_commit_title_max_length;
