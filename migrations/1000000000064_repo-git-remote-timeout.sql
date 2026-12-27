-- Up Migration
-- 为 repo 表增加可空 git_remote_timeout_ms（10 秒 ~ 60 分钟），
-- 支持仓库级配置远端 Git 传输（clone / fetch / push / ls-remote）超时时限。

ALTER TABLE repo
  ADD COLUMN git_remote_timeout_ms int
    CHECK (git_remote_timeout_ms IS NULL OR git_remote_timeout_ms BETWEEN 10000 AND 3600000);

-- Down Migration

ALTER TABLE repo DROP COLUMN IF EXISTS git_remote_timeout_ms;
