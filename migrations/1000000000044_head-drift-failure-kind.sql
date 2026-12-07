-- Up Migration

ALTER TABLE managed_check_target
  DROP CONSTRAINT IF EXISTS managed_check_target_failure_kind_check,
  ADD CONSTRAINT managed_check_target_failure_kind_check
    CHECK (failure_kind IN ('CHECK_RED','CHECK_TIMEOUT','BLOCKED','PR_CONFLICT','CHECK_NOT_TRIGGERED','PR_HEAD_DRIFT'));

-- Down Migration

UPDATE managed_check_target
SET failure_kind = 'BLOCKED'
WHERE failure_kind = 'PR_HEAD_DRIFT';

ALTER TABLE managed_check_target
  DROP CONSTRAINT IF EXISTS managed_check_target_failure_kind_check,
  ADD CONSTRAINT managed_check_target_failure_kind_check
    CHECK (failure_kind IN ('CHECK_RED','CHECK_TIMEOUT','BLOCKED','PR_CONFLICT','CHECK_NOT_TRIGGERED'));
