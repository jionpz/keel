-- T1（#214）：repo 级 managed ingress 配置项，不改变既有 legacy 默认行为与表级 GRANT。

-- Up Migration

ALTER TABLE repo
  ADD COLUMN ingress_engine text NOT NULL DEFAULT 'legacy'
    CHECK (ingress_engine IN ('legacy', 'managed')),
  ADD COLUMN route_package_path text
    CHECK (
      route_package_path IS NULL
      OR (route_package_path LIKE '/%' AND length(route_package_path) <= 4096)
    ),
  ADD COLUMN default_scope_paths jsonb
    CHECK (
      default_scope_paths IS NULL
      OR (
        jsonb_typeof(default_scope_paths) = 'array'
        AND jsonb_array_length(default_scope_paths) BETWEEN 1 AND 50
      )
    );

-- Down Migration

ALTER TABLE repo
  DROP COLUMN default_scope_paths,
  DROP COLUMN route_package_path,
  DROP COLUMN ingress_engine;
