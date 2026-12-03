-- T2（#215）：记录 managed_workflow 的基线对象来源，防止镜像接入工作流在恢复时回退到本地工作树。

-- Up Migration

ALTER TABLE managed_workflow
  ADD COLUMN baseline_source text NOT NULL DEFAULT 'local'
    CHECK (baseline_source IN ('local', 'remote_mirror'));

CREATE FUNCTION managed_workflow_baseline_source_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.baseline_source IS DISTINCT FROM OLD.baseline_source THEN
    RAISE EXCEPTION 'managed workflow baseline source is immutable';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER managed_workflow_baseline_source_guard
  BEFORE UPDATE ON managed_workflow
  FOR EACH ROW EXECUTE FUNCTION managed_workflow_baseline_source_guard();

-- Down Migration

DROP TRIGGER managed_workflow_baseline_source_guard ON managed_workflow;
DROP FUNCTION managed_workflow_baseline_source_guard();
ALTER TABLE managed_workflow DROP COLUMN baseline_source;
