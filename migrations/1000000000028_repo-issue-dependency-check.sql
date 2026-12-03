-- Up Migration
ALTER TABLE repo ADD COLUMN issue_dependency_check text NOT NULL DEFAULT 'on'
  CHECK (issue_dependency_check IN ('on', 'off'));

-- Down Migration
ALTER TABLE repo DROP COLUMN issue_dependency_check;
