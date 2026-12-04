-- T1（#244 / ADR-0019）：仓库级可选「加审」档（elevated_review）配置与约束。
-- 仅扩展 repo 只读配置列，不新增任何运行平面写权限，支持完整 down 1 回退。

-- Up Migration

ALTER TABLE repo
  ADD COLUMN elevated_review text NOT NULL DEFAULT 'off'
    CHECK (elevated_review IN ('off', 'on')),
  ADD COLUMN elevated_paths jsonb
    CHECK (
      elevated_paths IS NULL
      OR (jsonb_typeof(elevated_paths) = 'array' AND jsonb_array_length(elevated_paths) <= 64)
    ),
  ADD COLUMN elevated_review_profile text
    CHECK (
      elevated_review_profile IS NULL
      OR (
        btrim(elevated_review_profile) <> ''
        AND length(elevated_review_profile) <= 128
        AND elevated_review_profile ~ '^[A-Za-z0-9][A-Za-z0-9._-]*$'
      )
    ),
  ADD COLUMN elevated_review_passes integer NOT NULL DEFAULT 1
    CHECK (elevated_review_passes BETWEEN 1 AND 5),
  ADD CONSTRAINT repo_elevated_review_ready CHECK (
    elevated_review = 'off'
    OR (
      elevated_paths IS NOT NULL
      AND jsonb_array_length(elevated_paths) > 0
      AND elevated_review_profile IS NOT NULL
    )
  );

-- Down Migration

ALTER TABLE repo
  DROP CONSTRAINT repo_elevated_review_ready,
  DROP COLUMN elevated_review_passes,
  DROP COLUMN elevated_review_profile,
  DROP COLUMN elevated_paths,
  DROP COLUMN elevated_review;
