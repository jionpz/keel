-- Up Migration
-- T5（#248 / R5）：记录尚未建单、在入口处被排队/阻塞/过滤的 GitHub Issue 可见性状态，
-- 支撑单一条目评论原地更新（按内容摘要幂等防刷屏）及只读队列查询接口。
CREATE TABLE repo_issue_intake_status (
  repo_id uuid NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  issue_number integer NOT NULL CHECK (issue_number > 0),
  issue_title text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued_capacity', 'blocked_dependency', 'filtered_out')),
  reason text NOT NULL,
  blocker_numbers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(blocker_numbers) = 'array'),
  active_count integer CHECK (active_count IS NULL OR active_count >= 0),
  concurrency_limit integer CHECK (concurrency_limit IS NULL OR concurrency_limit > 0),
  comment_id bigint CHECK (comment_id IS NULL OR comment_id > 0),
  rendered_digest text,
  first_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (repo_id, issue_number)
);

CREATE INDEX repo_issue_intake_status_repo_idx
  ON repo_issue_intake_status (repo_id, status, updated_at);

-- 控制平面写入/清理，执行平面零权限
GRANT SELECT, INSERT, UPDATE, DELETE ON repo_issue_intake_status TO keel_control;

-- Down Migration
REVOKE ALL ON repo_issue_intake_status FROM keel_control;
DROP INDEX IF EXISTS repo_issue_intake_status_repo_idx;
DROP TABLE IF EXISTS repo_issue_intake_status;
