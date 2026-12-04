-- Up Migration
-- T4（#247 / R6）：为 repo 表增加可选合并提交标题与正文模板。
-- expand-only 可回退，不改变默认 NULL 仓库行为。
ALTER TABLE repo
  ADD COLUMN merge_commit_title_template text,
  ADD COLUMN merge_commit_body_template text,
  ADD CONSTRAINT repo_merge_commit_title_template_valid CHECK (
    merge_commit_title_template IS NULL OR (
      length(btrim(merge_commit_title_template)) BETWEEN 1 AND 200
      AND merge_commit_title_template !~ '[\r\n]'
    )
  ),
  ADD CONSTRAINT repo_merge_commit_body_template_valid CHECK (
    merge_commit_body_template IS NULL OR (
      length(merge_commit_body_template) BETWEEN 1 AND 4000
    )
  );

-- Down Migration
ALTER TABLE repo
  DROP COLUMN merge_commit_body_template,
  DROP COLUMN merge_commit_title_template;
