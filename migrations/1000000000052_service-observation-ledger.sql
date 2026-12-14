-- #567：持续运行观测台账（服务与 worker 连续覆盖、制品归属、扫描与消费区分、停机恢复证据）
--
-- 为避免 worker_health 仅保留每角色单行最新快照而丢失历史分段：
-- 按「角色 + 实例 + 观测类型 + 状态 + 部署制品」持久化连续观测分段，
-- 允许当前活动分段单调向前延伸，禁止回改历史截止快照或篡改既有制品归属。

-- Up Migration

CREATE TABLE managed_service_observation (
  id bigserial PRIMARY KEY,
  observation_key text NOT NULL UNIQUE CHECK (length(observation_key) BETWEEN 1 AND 200),
  role text NOT NULL
    CHECK (role IN ('service', 'ingress', 'managed', 'outbox', 'checks', 'ticket_worker')),
  instance_id uuid NOT NULL,
  pid int CHECK (pid IS NULL OR pid > 0),
  host_label text CHECK (host_label IS NULL OR length(host_label) <= 128),
  runtime_version text CHECK (runtime_version IS NULL OR length(runtime_version) <= 128),
  runtime_digest text CHECK (runtime_digest IS NULL OR length(runtime_digest) <= 128),
  enabled_roles jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(enabled_roles) = 'array'),
  observation_kind text NOT NULL
    CHECK (observation_kind IN (
      'running_scan',
      'heartbeat_only',
      'shutdown_downtime',
      'degraded',
      'recovery_backfill'
    )),
  status text NOT NULL
    CHECK (status IN ('STARTING', 'RUNNING', 'DEGRADED', 'STOPPING', 'STOPPED', 'BLOCKED')),
  scan_completed boolean NOT NULL DEFAULT false,
  consume_completed boolean NOT NULL DEFAULT false,
  idle_scan boolean NOT NULL DEFAULT false,
  work_performed boolean NOT NULL DEFAULT false,
  backfill_completed boolean NOT NULL DEFAULT false,
  reason_code text
    CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,95}$'),
  detail text CHECK (detail IS NULL OR length(detail) <= 2000),
  sampling_interval_ms int NOT NULL DEFAULT 5000
    CHECK (sampling_interval_ms > 0 AND sampling_interval_ms <= 3600000),
  segment_started_at timestamptz NOT NULL,
  segment_ended_at timestamptz NOT NULL CHECK (segment_ended_at >= segment_started_at),
  sample_count int NOT NULL DEFAULT 1 CHECK (sample_count >= 1),
  scan_count int NOT NULL DEFAULT 0 CHECK (scan_count >= 0),
  consume_count int NOT NULL DEFAULT 0 CHECK (consume_count >= 0),
  source_origin text NOT NULL DEFAULT 'runtime_recorder'
    CHECK (source_origin IN ('runtime_recorder', 'imported_authorized', 'service_shutdown')),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX managed_service_observation_window_idx
  ON managed_service_observation (role, segment_started_at, segment_ended_at);

CREATE INDEX managed_service_observation_artifact_idx
  ON managed_service_observation (runtime_version, runtime_digest, segment_started_at);

CREATE INDEX managed_service_observation_instance_idx
  ON managed_service_observation (instance_id, role, segment_ended_at DESC);

CREATE OR REPLACE FUNCTION managed_service_observation_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.id <> OLD.id
    OR NEW.observation_key <> OLD.observation_key
    OR NEW.role <> OLD.role
    OR NEW.instance_id <> OLD.instance_id
    OR NEW.observation_kind <> OLD.observation_kind
    OR NEW.status <> OLD.status
    OR NEW.segment_started_at <> OLD.segment_started_at
    OR NEW.sampling_interval_ms <> OLD.sampling_interval_ms
    OR NEW.source_origin <> OLD.source_origin
    OR NEW.enabled_roles IS DISTINCT FROM OLD.enabled_roles
    OR (OLD.runtime_version IS NOT NULL AND NEW.runtime_version IS DISTINCT FROM OLD.runtime_version)
    OR (OLD.runtime_digest IS NOT NULL AND NEW.runtime_digest IS DISTINCT FROM OLD.runtime_digest)
    OR NEW.recorded_at <> OLD.recorded_at
  THEN
    RAISE EXCEPTION 'managed_service_observation immutable identity or version fields cannot be modified';
  END IF;

  IF NEW.segment_ended_at < OLD.segment_ended_at THEN
    RAISE EXCEPTION 'managed_service_observation segment_ended_at cannot move backward';
  END IF;

  IF NEW.sample_count < OLD.sample_count
    OR NEW.scan_count < OLD.scan_count
    OR NEW.consume_count < OLD.consume_count
  THEN
    RAISE EXCEPTION 'managed_service_observation counters cannot decrease';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER managed_service_observation_immutable_guard
  BEFORE UPDATE ON managed_service_observation
  FOR EACH ROW
  EXECUTE FUNCTION managed_service_observation_guard();

REVOKE ALL ON TABLE managed_service_observation FROM PUBLIC;
REVOKE ALL ON SEQUENCE managed_service_observation_id_seq FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON TABLE managed_service_observation TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_service_observation_id_seq TO keel_control;

-- Down Migration

DROP TRIGGER IF EXISTS managed_service_observation_immutable_guard ON managed_service_observation;
DROP FUNCTION IF EXISTS managed_service_observation_guard();
DROP INDEX IF EXISTS managed_service_observation_instance_idx;
DROP INDEX IF EXISTS managed_service_observation_artifact_idx;
DROP INDEX IF EXISTS managed_service_observation_window_idx;
DROP TABLE IF EXISTS managed_service_observation;
