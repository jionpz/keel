-- Up Migration

ALTER TABLE repo
  ADD COLUMN IF NOT EXISTS autonomy_preset text NOT NULL DEFAULT 'conservative'
    CHECK (autonomy_preset IN ('conservative', 'high_autonomy'));

COMMENT ON COLUMN repo.autonomy_preset IS '仓库风险自治预设：conservative（默认保守红线）或 high_autonomy（所有者显式启用的高自治预设）';

-- Down Migration

ALTER TABLE repo
  DROP COLUMN IF EXISTS autonomy_preset;
