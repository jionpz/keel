-- Contract 收缩已退役 legacy-v01 接入残余：移除 repo.ingress_engine 列并撤销退役角色 keel_ingress 在本库的剩余权限。
-- 注意：数据库角色为集群级对象，此处仅撤销当前数据库 public schema 权限以兼容多 worker 并行测试库。
-- Up Migration

ALTER TABLE repo
  DROP COLUMN IF EXISTS ingress_engine;

DO $revoke$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keel_ingress') THEN
    REVOKE ALL ON SCHEMA public FROM keel_ingress;
  END IF;
END
$revoke$;

-- Down Migration

ALTER TABLE repo
  ADD COLUMN IF NOT EXISTS ingress_engine text NOT NULL DEFAULT 'managed'
    CHECK (ingress_engine IN ('legacy', 'managed'));

DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'keel_ingress') THEN
    GRANT USAGE ON SCHEMA public TO keel_ingress;
  END IF;
END
$grant$;
