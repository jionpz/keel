-- 外部 PR 审核返工闭环：新增 S-REVISING、revise 阶段、PR 回写目标及审核返工记录表。

-- Up Migration

ALTER TABLE task DROP CONSTRAINT task_status_check;
ALTER TABLE task ADD CONSTRAINT task_status_check CHECK (status IN (
  'S-NEW', 'S-PM_ANALYZING', 'S-NEED_CLARIFICATION', 'S-BRAINSTORM',
  'S-RFC_DRAFT', 'S-RFC_READY', 'S-HUMAN_REVIEW', 'S-DEVELOPING',
  'S-QA', 'S-REVIEW', 'S-PR_OPEN', 'S-REVISING',
  'S-DONE', 'S-REJECTED', 'S-ABANDONED', 'S-FAILED'
));

ALTER TABLE run DROP CONSTRAINT run_stage_check;
ALTER TABLE run ADD CONSTRAINT run_stage_check CHECK (stage IN (
  'pm', 'brainstorm', 'critic', 'rfc_draft', 'develop', 'qa', 'review', 'revise'
));

ALTER TABLE issue_delivery
  ADD COLUMN target_kind text NOT NULL DEFAULT 'issue'
  CHECK (target_kind IN ('issue', 'pr'));

CREATE TABLE pr_review_revision (
  id bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES task(id),
  repo_id uuid NOT NULL REFERENCES repo(id),
  pr_number integer NOT NULL CHECK (pr_number > 0),
  comment_id bigint NOT NULL CHECK (comment_id > 0),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  reviewer text NOT NULL CHECK (btrim(reviewer) <> ''),
  sanitized_body text NOT NULL,
  revision_round integer NOT NULL CHECK (revision_round >= 0),
  outcome text NOT NULL CHECK (outcome IN ('revising', 'limit_reached', 'pushed', 'human_review')),
  pushed_sha text CHECK (pushed_sha IS NULL OR pushed_sha ~ '^[0-9a-f]{40}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, pr_number, comment_id),
  UNIQUE (task_id, pr_number, head_sha)
);

GRANT SELECT, INSERT, UPDATE ON pr_review_revision TO keel_control;
GRANT USAGE, SELECT ON SEQUENCE pr_review_revision_id_seq TO keel_control;

-- Down Migration

DROP TABLE pr_review_revision;

ALTER TABLE issue_delivery DROP COLUMN target_kind;

ALTER TABLE run DROP CONSTRAINT run_stage_check;
ALTER TABLE run ADD CONSTRAINT run_stage_check CHECK (stage IN (
  'pm', 'brainstorm', 'critic', 'rfc_draft', 'develop', 'qa', 'review'
));

ALTER TABLE task DROP CONSTRAINT task_status_check;
ALTER TABLE task ADD CONSTRAINT task_status_check CHECK (status IN (
  'S-NEW', 'S-PM_ANALYZING', 'S-NEED_CLARIFICATION', 'S-BRAINSTORM',
  'S-RFC_DRAFT', 'S-RFC_READY', 'S-HUMAN_REVIEW', 'S-DEVELOPING',
  'S-QA', 'S-REVIEW', 'S-PR_OPEN',
  'S-DONE', 'S-REJECTED', 'S-ABANDONED', 'S-FAILED'
));
