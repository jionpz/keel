-- Up Migration
-- #419: 合并队列槽位代次与 merge_pr outbox 租约绑定（可逆增量扩展，兼容 v0.10.0 回滚）

ALTER TABLE managed_merge_queue_slot
  ADD COLUMN IF NOT EXISTS lease_generation bigint NOT NULL DEFAULT 1;

ALTER TABLE managed_action_outbox
  ADD COLUMN IF NOT EXISTS merge_slot_lease_token text,
  ADD COLUMN IF NOT EXISTS merge_slot_generation bigint;

-- Down Migration
ALTER TABLE managed_action_outbox
  DROP COLUMN IF EXISTS merge_slot_generation,
  DROP COLUMN IF EXISTS merge_slot_lease_token;

ALTER TABLE managed_merge_queue_slot
  DROP COLUMN IF EXISTS lease_generation;
