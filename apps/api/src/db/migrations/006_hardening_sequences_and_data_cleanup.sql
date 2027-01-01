-- Agenment Migration 006: Per-company atomic code counters, workflow runtime handle link, scoped backups, and data integrity cleanup

-- 1. Atomic per-company sequential code counters (eliminates concurrent count(*)+1 collisions)
CREATE TABLE IF NOT EXISTS company_code_counters (
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  last_value INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (company_id, scope)
);

-- Seed counters from existing projects & work orders
INSERT INTO company_code_counters (company_id, scope, last_value)
SELECT company_id,
       'project',
       COALESCE(MAX(NULLIF(substring(code FROM '(\d+)$'), '')::int), 0)
FROM projects
GROUP BY company_id
ON CONFLICT (company_id, scope) DO UPDATE
SET last_value = GREATEST(company_code_counters.last_value, EXCLUDED.last_value),
    updated_at = NOW();

INSERT INTO company_code_counters (company_id, scope, last_value)
SELECT company_id,
       'work_order:' || COALESCE(NULLIF(substring(code FROM '^WO-(\d{4})-'), ''), to_char(created_at, 'YYYY')),
       COALESCE(MAX(NULLIF(substring(code FROM '(\d+)$'), '')::int), 0)
FROM work_orders
GROUP BY company_id, COALESCE(NULLIF(substring(code FROM '^WO-(\d{4})-'), ''), to_char(created_at, 'YYYY'))
ON CONFLICT (company_id, scope) DO UPDATE
SET last_value = GREATEST(company_code_counters.last_value, EXCLUDED.last_value),
    updated_at = NOW();

-- 2. Allow runtime_task_handles to reference workflow_runs cleanly without violating work_orders FK
ALTER TABLE runtime_task_handles
  ADD COLUMN IF NOT EXISTS workflow_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_runtime_task_handles_workflow_run
  ON runtime_task_handles (workflow_run_id);

-- 3. Multi-tenant backup snapshot scoping (company-scoped by default; full DB restricted to HQ super-admin)
ALTER TABLE backup_snapshots
  ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('company', 'full'));

-- 4. Backfill any work_orders missing a linked work_items board card (e.g. WO-2026-005)
INSERT INTO work_items (company_id, item_type, title, description, status, priority, owner_id, department_id, work_order_id, project_id, position)
SELECT
  w.company_id,
  'work_order',
  w.title,
  '与工单 ' || w.code || ' 状态机双向联动',
  CASE w.status
    WHEN 'in_progress' THEN 'in_progress'
    WHEN 'in_review' THEN 'in_review'
    WHEN 'delivered' THEN 'done'
    WHEN 'waiting_approval' THEN 'blocked'
    WHEN 'escalated' THEN 'blocked'
    WHEN 'rejected' THEN 'blocked'
    ELSE 'backlog'
  END,
  'high',
  COALESCE(w.assignee_id, w.dispatcher_id),
  COALESCE(
    (SELECT e.department_id FROM employees e WHERE e.id = COALESCE(w.assignee_id, w.dispatcher_id) LIMIT 1),
    NULL
  ),
  w.id,
  w.project_id,
  10
FROM work_orders w
WHERE NOT EXISTS (
  SELECT 1 FROM work_items wi WHERE wi.work_order_id = w.id
);

-- 5. Detach mis-linked seeded escalation where EMP-014 permission escalation pointed to EMP-012's WO-2026-002
UPDATE escalations es
SET work_order_id = NULL
FROM work_orders w
WHERE es.work_order_id = w.id
  AND es.reason_type = 'permission_request'
  AND es.employee_id IS NOT NULL
  AND w.assignee_id IS NOT NULL
  AND es.employee_id <> w.assignee_id
  AND w.status = 'in_progress';

-- 6. Resolve any erroneous AI model_error escalations attached to human employees (is_human = TRUE)
UPDATE escalations es
SET status = 'resolved',
    resolution_note = '系统迁移清理：真人岗位不触发 AI 模型网关调用',
    resolved_at = COALESCE(es.resolved_at, NOW())
FROM employees e
WHERE es.employee_id = e.id
  AND e.is_human = TRUE
  AND es.reason_type = 'model_error'
  AND es.status IN ('open', 'acknowledged');

-- 7. Clean up stale async placeholder text inside deliverables Vault if real summary/evidence exists
UPDATE deliverables d
SET content_preview = COALESCE(
  NULLIF(
    NULLIF(w.result_summary, 'OpenMausBot 正在后台执行多步工具调用，可稍后查看完整交付结果'),
    ''
  ),
  (SELECT ev.content_excerpt FROM work_order_evidences ev WHERE ev.work_order_id = d.work_order_id ORDER BY ev.created_at DESC LIMIT 1),
  '已完成交付归档，可查看关联工单验收记录。'
)
FROM work_orders w
WHERE d.work_order_id = w.id
  AND d.content_preview = 'OpenMausBot 正在后台执行多步工具调用，可稍后查看完整交付结果';

-- 8. Ensure seeded default Weekly Report workflow has explicit false branch on n_cond -> n_end
UPDATE workflow_versions v
SET graph_json = jsonb_set(
  v.graph_json,
  '{edges}',
  (v.graph_json->'edges') || '[{"id":"e12","source":"n_cond","target":"n_end","conditionLabel":"内部归档免批"}]'::jsonb
)
WHERE EXISTS (
  SELECT 1 FROM workflows wf WHERE wf.id = v.workflow_id AND wf.name = '全公司每周例行周报流程'
)
AND (v.graph_json->'edges') @> '[{"id":"e10","source":"n_cond","target":"n_approve"}]'::jsonb
AND NOT ((v.graph_json->'edges') @> '[{"source":"n_cond","target":"n_end"}]'::jsonb);

-- 9. Backfill work_orders.project_id onto deliverables & meetings that have work_order_id but NULL project_id
UPDATE deliverables d
SET project_id = w.project_id
FROM work_orders w
WHERE d.work_order_id = w.id AND d.project_id IS NULL AND w.project_id IS NOT NULL;

UPDATE employee_meetings m
SET project_id = w.project_id
FROM work_orders w
WHERE m.work_order_id = w.id AND m.project_id IS NULL AND w.project_id IS NOT NULL;

-- 10. Ensure every company (including branch-ops or custom companies) has default approval policies
INSERT INTO approval_policies (company_id, action_type, display_name, description, require_boss_approval, auto_reject_after_min)
SELECT c.id, p.action_type, p.display_name, p.description, TRUE, p.auto_reject_after_min
FROM companies c
CROSS JOIN (
  VALUES
    ('external_message', '对外发送邮件与外部消息', '向外部发送消息与邮件前，强制暂停等待总监批准。', 1440),
    ('code_merge', '合并生产分支代码', '合入主干分支或触发生产发布前，强制等待总监批准。', 720),
    ('spend_money', '付费采购与额度扩容', '任何涉及直接花钱或资源采购的动作，强制等待总监批准。', 1440)
) AS p(action_type, display_name, description, auto_reject_after_min)
ON CONFLICT (company_id, action_type) DO NOTHING;
