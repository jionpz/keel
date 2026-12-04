-- T4（#234）：允许 merge_pr 执行许可在 task 处于 MERGING（或 WAITING_GATEWAY）时通过实时可用性核验。

-- Up Migration

CREATE OR REPLACE FUNCTION managed_execution_permit_available(
  target_permit uuid,
  at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  permit_value managed_execution_permit%ROWTYPE;
  policy_value managed_delegation_policy%ROWTYPE;
  task_value managed_ticket_task%ROWTYPE;
  request_value managed_decision_request%ROWTYPE;
  resolution_value managed_decision_resolution%ROWTYPE;
  memory_epoch bigint;
  authority_ref jsonb;
  decision_value managed_project_decision%ROWTYPE;
  referenced_policy managed_delegation_policy%ROWTYPE;
BEGIN
  SELECT * INTO permit_value
  FROM managed_execution_permit
  WHERE id = target_permit
  FOR SHARE;
  IF NOT FOUND OR permit_value.status <> 'VALID' OR permit_value.expires_at <= at THEN
    RETURN false;
  END IF;

  SELECT * INTO policy_value
  FROM managed_delegation_policy
  WHERE id = permit_value.authorization_id
  FOR SHARE;
  IF NOT FOUND
     OR policy_value.project_id <> permit_value.project_id
     OR policy_value.version <> permit_value.authorization_version
     OR policy_value.revoked_at IS NOT NULL
     OR policy_value.superseded_by IS NOT NULL
     OR policy_value.valid_from > at
     OR (policy_value.valid_until IS NOT NULL AND policy_value.valid_until <= at) THEN
    RETURN false;
  END IF;

  SELECT * INTO task_value
  FROM managed_ticket_task
  WHERE id = (
    SELECT task_id FROM managed_action_intent WHERE id = permit_value.action_intent_id
  )
  FOR SHARE;
  IF NOT FOUND OR task_value.control_generation <> permit_value.task_control_generation THEN
    RETURN false;
  END IF;
  IF permit_value.action = 'push_and_pr' THEN
    IF task_value.status <> 'WAITING_GATEWAY' THEN
      RETURN false;
    END IF;
  ELSIF permit_value.action = 'merge_pr' THEN
    IF task_value.status NOT IN ('WAITING_GATEWAY', 'MERGING') THEN
      RETURN false;
    END IF;
  ELSE
    RETURN false;
  END IF;

  SELECT epoch INTO memory_epoch
  FROM managed_project_memory_state
  WHERE project_id = permit_value.project_id
  FOR SHARE;
  IF memory_epoch IS NULL OR memory_epoch <> permit_value.authorization_epoch THEN
    RETURN false;
  END IF;

  IF permit_value.decision_request_id IS NOT NULL THEN
    SELECT * INTO request_value
    FROM managed_decision_request
    WHERE id = permit_value.decision_request_id
      AND revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR request_value.project_id <> permit_value.project_id
       OR request_value.managed_ticket_task_id IS DISTINCT FROM task_value.id
       OR request_value.status <> 'RESOLVED' THEN
      RETURN false;
    END IF;

    SELECT * INTO resolution_value
    FROM managed_decision_resolution
    WHERE id = permit_value.decision_resolution_id
      AND request_id = permit_value.decision_request_id
      AND request_revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR resolution_value.input_digest <> request_value.input_digest
       OR resolution_value.context_digest <> permit_value.decision_digest
       OR resolution_value.disposition NOT IN ('delegated', 'human_confirmed') THEN
      RETURN false;
    END IF;

    FOR authority_ref IN SELECT value FROM jsonb_array_elements(resolution_value.authority_refs)
    LOOP
      IF authority_ref->>'kind' = 'project_decision' THEN
        SELECT * INTO decision_value
        FROM managed_project_decision
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR decision_value.project_id <> permit_value.project_id
           OR decision_value.version <> (authority_ref->>'version')::int
           OR decision_value.revoked_at IS NOT NULL
           OR decision_value.superseded_by IS NOT NULL
           OR decision_value.valid_from > at
           OR (decision_value.valid_until IS NOT NULL AND decision_value.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSIF authority_ref->>'kind' = 'delegation_policy' THEN
        SELECT * INTO referenced_policy
        FROM managed_delegation_policy
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR referenced_policy.project_id <> permit_value.project_id
           OR referenced_policy.version <> (authority_ref->>'version')::int
           OR referenced_policy.revoked_at IS NOT NULL
           OR referenced_policy.superseded_by IS NOT NULL
           OR referenced_policy.valid_from > at
           OR (referenced_policy.valid_until IS NOT NULL AND referenced_policy.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSE
        RETURN false;
      END IF;
    END LOOP;
  END IF;

  RETURN true;
END
$$;

-- Down Migration

CREATE OR REPLACE FUNCTION managed_execution_permit_available(
  target_permit uuid,
  at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  permit_value managed_execution_permit%ROWTYPE;
  policy_value managed_delegation_policy%ROWTYPE;
  task_value managed_ticket_task%ROWTYPE;
  request_value managed_decision_request%ROWTYPE;
  resolution_value managed_decision_resolution%ROWTYPE;
  memory_epoch bigint;
  authority_ref jsonb;
  decision_value managed_project_decision%ROWTYPE;
  referenced_policy managed_delegation_policy%ROWTYPE;
BEGIN
  SELECT * INTO permit_value
  FROM managed_execution_permit
  WHERE id = target_permit
  FOR SHARE;
  IF NOT FOUND OR permit_value.status <> 'VALID' OR permit_value.expires_at <= at THEN
    RETURN false;
  END IF;

  SELECT * INTO policy_value
  FROM managed_delegation_policy
  WHERE id = permit_value.authorization_id
  FOR SHARE;
  IF NOT FOUND
     OR policy_value.project_id <> permit_value.project_id
     OR policy_value.version <> permit_value.authorization_version
     OR policy_value.revoked_at IS NOT NULL
     OR policy_value.superseded_by IS NOT NULL
     OR policy_value.valid_from > at
     OR (policy_value.valid_until IS NOT NULL AND policy_value.valid_until <= at) THEN
    RETURN false;
  END IF;

  SELECT * INTO task_value
  FROM managed_ticket_task
  WHERE id = (
    SELECT task_id FROM managed_action_intent WHERE id = permit_value.action_intent_id
  )
  FOR SHARE;
  IF NOT FOUND
     OR task_value.status <> 'WAITING_GATEWAY'
     OR task_value.control_generation <> permit_value.task_control_generation THEN
    RETURN false;
  END IF;

  SELECT epoch INTO memory_epoch
  FROM managed_project_memory_state
  WHERE project_id = permit_value.project_id
  FOR SHARE;
  IF memory_epoch IS NULL OR memory_epoch <> permit_value.authorization_epoch THEN
    RETURN false;
  END IF;

  IF permit_value.decision_request_id IS NOT NULL THEN
    SELECT * INTO request_value
    FROM managed_decision_request
    WHERE id = permit_value.decision_request_id
      AND revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR request_value.project_id <> permit_value.project_id
       OR request_value.managed_ticket_task_id IS DISTINCT FROM task_value.id
       OR request_value.status <> 'RESOLVED' THEN
      RETURN false;
    END IF;

    SELECT * INTO resolution_value
    FROM managed_decision_resolution
    WHERE id = permit_value.decision_resolution_id
      AND request_id = permit_value.decision_request_id
      AND request_revision = permit_value.decision_request_revision
    FOR SHARE;
    IF NOT FOUND
       OR resolution_value.input_digest <> request_value.input_digest
       OR resolution_value.context_digest <> permit_value.decision_digest
       OR resolution_value.disposition NOT IN ('delegated', 'human_confirmed') THEN
      RETURN false;
    END IF;

    FOR authority_ref IN SELECT value FROM jsonb_array_elements(resolution_value.authority_refs)
    LOOP
      IF authority_ref->>'kind' = 'project_decision' THEN
        SELECT * INTO decision_value
        FROM managed_project_decision
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR decision_value.project_id <> permit_value.project_id
           OR decision_value.version <> (authority_ref->>'version')::int
           OR decision_value.revoked_at IS NOT NULL
           OR decision_value.superseded_by IS NOT NULL
           OR decision_value.valid_from > at
           OR (decision_value.valid_until IS NOT NULL AND decision_value.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSIF authority_ref->>'kind' = 'delegation_policy' THEN
        SELECT * INTO referenced_policy
        FROM managed_delegation_policy
        WHERE id = (authority_ref->>'id')::uuid
        FOR SHARE;
        IF NOT FOUND
           OR referenced_policy.project_id <> permit_value.project_id
           OR referenced_policy.version <> (authority_ref->>'version')::int
           OR referenced_policy.revoked_at IS NOT NULL
           OR referenced_policy.superseded_by IS NOT NULL
           OR referenced_policy.valid_from > at
           OR (referenced_policy.valid_until IS NOT NULL AND referenced_policy.valid_until <= at) THEN
          RETURN false;
        END IF;
      ELSE
        RETURN false;
      END IF;
    END LOOP;
  END IF;

  RETURN true;
END
$$;
