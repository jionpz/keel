-- T2（#245 / R3）：PR 后人工/外部裁决闭环（approve / reject / rework）与 managed_pr_review_revision。
-- 仅做 expand-only 扩展，不新增 keel_execution 权限，支持完整 up → down 1 → up 回退。

-- Up Migration

ALTER TABLE managed_ticket_task
  ADD COLUMN pr_rework_count integer NOT NULL DEFAULT 0 CHECK (pr_rework_count >= 0);

-- 允许同一 (task_id, action, head_sha) 在旧的自主意图被阻塞后，
-- 再次入队绑定不同 decision_resolution_id 的人工批准 merge_pr 意图。
ALTER TABLE managed_action_intent
  DROP CONSTRAINT managed_action_intent_task_action_head_key;

CREATE UNIQUE INDEX managed_action_intent_autonomous_task_action_head_idx
  ON managed_action_intent (task_id, action, head_sha)
  WHERE decision_resolution_id IS NULL;

CREATE UNIQUE INDEX managed_action_intent_decided_task_action_head_idx
  ON managed_action_intent (task_id, action, head_sha, decision_resolution_id)
  WHERE decision_resolution_id IS NOT NULL;

CREATE TABLE managed_pr_review_revision (
  id bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES managed_ticket_task(id),
  repo_id uuid NOT NULL REFERENCES repo(id),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  comment_id bigint NOT NULL CHECK (comment_id > 0),
  head_sha text NOT NULL CHECK (head_sha ~ '^[a-f0-9]{40}$'),
  reviewer text NOT NULL CHECK (length(btrim(reviewer)) BETWEEN 1 AND 200),
  sanitized_body text NOT NULL DEFAULT '',
  revision_round integer NOT NULL CHECK (revision_round >= 0),
  outcome text NOT NULL CHECK (outcome IN ('revising', 'pushed', 'limit_reached')),
  pushed_sha text CHECK (pushed_sha IS NULL OR pushed_sha ~ '^[a-f0-9]{40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, pr_number, comment_id),
  UNIQUE (task_id, pr_number, head_sha)
);

CREATE INDEX idx_managed_pr_review_revision_task
  ON managed_pr_review_revision (task_id, id DESC);

GRANT SELECT, INSERT, UPDATE ON managed_pr_review_revision TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE managed_pr_review_revision_id_seq TO keel_control;

-- Down Migration

REVOKE USAGE, SELECT ON SEQUENCE managed_pr_review_revision_id_seq FROM keel_control;
REVOKE SELECT, INSERT, UPDATE ON managed_pr_review_revision FROM keel_control;
DROP INDEX idx_managed_pr_review_revision_task;
DROP TABLE managed_pr_review_revision;

DROP INDEX managed_action_intent_decided_task_action_head_idx;
DROP INDEX managed_action_intent_autonomous_task_action_head_idx;
ALTER TABLE managed_action_intent
  ADD CONSTRAINT managed_action_intent_task_action_head_key UNIQUE (task_id, action, head_sha);

ALTER TABLE managed_ticket_task
  DROP COLUMN pr_rework_count;
