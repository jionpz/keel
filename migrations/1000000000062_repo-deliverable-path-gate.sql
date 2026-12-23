-- Up Migration
-- #686-18 / #687-2：为 repo 增加交付路径核查门禁策略 deliverable_path_gate（默认 strict）。
-- - strict：根验收强制拦截缺失交付文件并触发定向补齐；
-- - escalate_human：发现缺失交付文件时直接转人工确认而非反复派生 delta-repair；
-- - off：跳过交付文件存在性门禁（仍始终禁止提交被 .gitignore 忽略的新增文件）。

ALTER TABLE repo
  ADD COLUMN deliverable_path_gate text NOT NULL DEFAULT 'strict'
    CHECK (deliverable_path_gate IN ('strict', 'escalate_human', 'off'));

-- Down Migration

ALTER TABLE repo DROP COLUMN IF EXISTS deliverable_path_gate;
