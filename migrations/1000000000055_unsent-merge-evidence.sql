-- 只区分自主合并的证据版本；推送和具名批准的唯一约束不变。
-- Up Migration
CREATE UNIQUE INDEX managed_intent_nonmerge_autonomous_head
  ON managed_action_intent(task_id,action,head_sha)
  WHERE decision_resolution_id IS NULL AND action <> 'merge_pr';
CREATE UNIQUE INDEX managed_intent_autonomous_merge_proof
  ON managed_action_intent(task_id,head_sha,COALESCE(review_evidence_digest,''),COALESCE(check_evidence_digest,''))
  WHERE decision_resolution_id IS NULL AND action='merge_pr';
DROP INDEX managed_action_intent_autonomous_task_action_head_idx;

-- Down Migration
-- 已产生多个证据版本时旧模型不能无损表达：索引会拒绝降级，不删除历史。
CREATE UNIQUE INDEX managed_action_intent_autonomous_task_action_head_idx
  ON managed_action_intent(task_id,action,head_sha)
  WHERE decision_resolution_id IS NULL;
DROP INDEX managed_intent_autonomous_merge_proof;
DROP INDEX managed_intent_nonmerge_autonomous_head;
