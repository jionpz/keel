-- Up Migration
-- 只索引已结束的原生调用；避免每次流打开重复扫描所有工单历史。
CREATE INDEX managed_model_call_cohort ON managed_ticket_event
  ((payload->>'repoId'), (payload->>'stage'), (payload->>'harness'), (payload->>'modelRoute'),
   (payload->'modelCall'->>'model'), seq DESC)
  WHERE type='ManagedTicketProgress' AND payload->'modelCall'->>'phase'='complete';

-- Down Migration
DROP INDEX managed_model_call_cohort;
