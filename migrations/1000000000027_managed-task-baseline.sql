-- JT-01 调查改用 Git 对象快照读取；expand-only 新增可空基线提交 SHA 列，旧行保留 NULL 兼容。

-- Up Migration

ALTER TABLE managed_task
  ADD COLUMN baseline_commit text
  CHECK (baseline_commit IS NULL OR baseline_commit ~ '^[a-f0-9]{40}([a-f0-9]{24})?$');

-- Down Migration

ALTER TABLE managed_task DROP COLUMN baseline_commit;
