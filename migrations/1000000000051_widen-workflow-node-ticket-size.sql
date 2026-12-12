-- Up Migration
-- #508: 允许 advisory 规划契约在 managed_workflow_node 中保留单节点/多节点 L 与 XL 估计规模，不新增表且保持唯一/引用约束

ALTER TABLE managed_workflow_node
  DROP CONSTRAINT IF EXISTS managed_workflow_node_ticket_size_check,
  ADD CONSTRAINT managed_workflow_node_ticket_size_check
    CHECK (ticket_size IN ('XS', 'S', 'M', 'L', 'XL'));

-- Down Migration
UPDATE managed_workflow_node
  SET ticket_size = 'M'
  WHERE ticket_size IN ('L', 'XL');
ALTER TABLE managed_workflow_node
  DROP CONSTRAINT IF EXISTS managed_workflow_node_ticket_size_check,
  ADD CONSTRAINT managed_workflow_node_ticket_size_check
    CHECK (ticket_size IN ('XS', 'S', 'M'));
