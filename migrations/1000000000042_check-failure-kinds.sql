-- Up Migration

ALTER TABLE managed_check_target
  DROP CONSTRAINT IF EXISTS managed_check_target_failure_kind_check,
  ADD CONSTRAINT managed_check_target_failure_kind_check
    CHECK (failure_kind IN ('CHECK_RED','CHECK_TIMEOUT','BLOCKED','PR_CONFLICT','CHECK_NOT_TRIGGERED'));

-- Down Migration

ALTER TABLE managed_check_target
  DROP CONSTRAINT IF EXISTS managed_check_target_failure_kind_check,
  ADD CONSTRAINT managed_check_target_failure_kind_check
    CHECK (failure_kind IN ('CHECK_RED','CHECK_TIMEOUT','BLOCKED'));
