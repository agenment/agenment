-- Agenment Virtual Company OS - PostgreSQL 16 Schema
-- Single source of truth for multi-company org, work orders, workflows, governance, ledger, and recovery

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Multi-company isolation root
CREATE TABLE IF NOT EXISTS companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  runtime_adapter TEXT NOT NULL DEFAULT 'openmausbot' CHECK (runtime_adapter IN ('openmausbot', 'openma')),
  workstation_provider TEXT NOT NULL DEFAULT 'pve' CHECK (workstation_provider IN ('pve', 'docker', 'local-sandbox')),
  telemetry_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  egress_strict_mode BOOLEAN NOT NULL DEFAULT FALSE,
  blocked_egress_hosts JSONB NOT NULL DEFAULT '[]'::jsonb,
  stale_threshold_sec INTEGER NOT NULL DEFAULT 1800,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Departments mapped to 3D 6-floor building
CREATE TABLE IF NOT EXISTS departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  floor_no INTEGER NOT NULL CHECK (floor_no BETWEEN 1 AND 12),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code)
);

-- 3. Employees (19 preset positions: 1 human director + 18 AI, plus hybrid expansion)
CREATE TABLE IF NOT EXISTS employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  department_id UUID NOT NULL REFERENCES departments(id) ON DELETE RESTRICT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  role_type TEXT NOT NULL CHECK (role_type IN ('boss', 'manager', 'worker', 'reviewer')),
  is_human BOOLEAN NOT NULL DEFAULT FALSE,
  manager_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  model_profile TEXT NOT NULL DEFAULT 'anthropic/claude-3.7-sonnet',
  fallback_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_doc_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  monthly_budget_usd NUMERIC(12, 4) NOT NULL DEFAULT 200,
  sensitive_isolated BOOLEAN NOT NULL DEFAULT FALSE,
  desk_slot TEXT NOT NULL DEFAULT '1F-A1',
  system_prompt TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code)
);

-- 4. Reusable employee templates for 1-click cloning to new dept/company
CREATE TABLE IF NOT EXISTS employee_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  role_type TEXT NOT NULL CHECK (role_type IN ('boss', 'manager', 'worker', 'reviewer')),
  system_prompt TEXT NOT NULL DEFAULT '',
  model_profile TEXT NOT NULL,
  fallback_models JSONB NOT NULL DEFAULT '[]'::jsonb,
  skills JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_doc_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_budget_usd NUMERIC(12, 4) NOT NULL DEFAULT 200,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Company-wide schedule table with conflict detection
CREATE TABLE IF NOT EXISTS schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 7), -- 0 = daily, 1..7 = Mon..Sun
  start_minute INTEGER NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute INTEGER NOT NULL CHECK (end_minute BETWEEN 1 AND 1440 AND end_minute > start_minute),
  workflow_id UUID,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Two-layer memory: Employee personal memory
CREATE TABLE IF NOT EXISTS employee_memories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  memory_type TEXT NOT NULL CHECK (memory_type IN ('work_done', 'rejection_lesson', 'preference')),
  work_order_id UUID,
  summary TEXT NOT NULL,
  lesson TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Two-layer memory: Company shared handbook (auto-captures rejection causes)
CREATE TABLE IF NOT EXISTS company_handbooks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT '标准规范',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_work_order_id UUID,
  source_review_id UUID,
  auto_captured BOOLEAN NOT NULL DEFAULT FALSE,
  version INTEGER NOT NULL DEFAULT 1,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Workflows
CREATE TABLE IF NOT EXISTS workflows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('manual', 'schedule', 'webhook', 'message')),
  trigger_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  webhook_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  current_version_no INTEGER NOT NULL DEFAULT 1,
  published_version_id UUID,
  last_dry_run_passed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Workflow version history
CREATE TABLE IF NOT EXISTS workflow_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  graph_json JSONB NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  dry_run_passed BOOLEAN NOT NULL DEFAULT FALSE,
  dry_run_report JSONB,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, version_no)
);

-- 10. Workflow runs (dry_run vs production)
CREATE TABLE IF NOT EXISTS workflow_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  workflow_version_id UUID NOT NULL REFERENCES workflow_versions(id) ON DELETE RESTRICT,
  mode TEXT NOT NULL CHECK (mode IN ('dry_run', 'production')),
  status TEXT NOT NULL CHECK (status IN ('running', 'waiting_approval', 'completed', 'failed', 'cancelled')),
  trigger_source TEXT NOT NULL DEFAULT 'manual',
  trigger_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  context_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  UNIQUE (company_id, idempotency_key)
);

-- 11. Work orders (strict state machine, locked acceptance criteria, assignee != reviewer)
CREATE TABLE IF NOT EXISTS work_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  raw_request TEXT NOT NULL,
  deliverable_spec TEXT NOT NULL DEFAULT '',
  due_at TIMESTAMPTZ,
  acceptance_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  acceptance_locked BOOLEAN NOT NULL DEFAULT FALSE,
  clarification_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'intake' CHECK (
    status IN ('intake', 'need_clarify', 'dispatched', 'in_progress', 'waiting_approval', 'escalated', 'in_review', 'delivered', 'rejected')
  ),
  source_type TEXT NOT NULL DEFAULT 'ad_hoc' CHECK (source_type IN ('ad_hoc', 'workflow', 'feishu', 'voice')),
  workflow_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL,
  dispatcher_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  assignee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  reviewer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  target_resource_uri TEXT,
  idempotency_key TEXT NOT NULL,
  runtime_adapter TEXT,
  runtime_task_ref TEXT,
  compute_lease_id TEXT,
  reject_count INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  result_summary TEXT NOT NULL DEFAULT '',
  process_trace JSONB NOT NULL DEFAULT '[]'::jsonb,
  injected_handbook_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code),
  UNIQUE (company_id, idempotency_key),
  CHECK (assignee_id IS NULL OR reviewer_id IS NULL OR assignee_id <> reviewer_id)
);

-- 12. Work order evidences (mandatory before review)
CREATE TABLE IF NOT EXISTS work_order_evidences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  submitted_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  evidence_type TEXT NOT NULL CHECK (evidence_type IN ('test_output', 'file', 'link', 'data_source')),
  title TEXT NOT NULL,
  uri_or_path TEXT NOT NULL,
  content_excerpt TEXT NOT NULL DEFAULT '',
  checksum_sha256 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Work order reviews (reviewer inspects only, never edits deliverable)
CREATE TABLE IF NOT EXISTS work_order_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES employees(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comments TEXT NOT NULL DEFAULT '',
  rejection_reason TEXT NOT NULL DEFAULT '',
  handbook_entry_id UUID REFERENCES company_handbooks(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. Work items board (task, event, goal, work_order) synced with work orders
CREATE TABLE IF NOT EXISTS work_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL CHECK (item_type IN ('task', 'event', 'goal', 'work_order')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog' CHECK (status IN ('backlog', 'in_progress', 'in_review', 'blocked', 'done')),
  priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  owner_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  due_at TIMESTAMPTZ,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Workflow node execution trace
CREATE TABLE IF NOT EXISTS workflow_node_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_run_id UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  node_label TEXT NOT NULL DEFAULT '',
  attempt INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting_approval', 'completed', 'rejected', 'failed', 'skipped')),
  input_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  approval_request_id UUID,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

-- 16. External action approval policies
CREATE TABLE IF NOT EXISTS approval_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  require_boss_approval BOOLEAN NOT NULL DEFAULT TRUE,
  auto_reject_after_min INTEGER NOT NULL DEFAULT 1440,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, action_type)
);

-- 17. Approval requests (blocks external action until boss approves/rejects)
CREATE TABLE IF NOT EXISTS approval_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  policy_id UUID REFERENCES approval_policies(id) ON DELETE SET NULL,
  action_type TEXT NOT NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  workflow_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL,
  requester_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  decided_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  decision_note TEXT NOT NULL DEFAULT '',
  pushed_channels JSONB NOT NULL DEFAULT '[]'::jsonb,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 18. Stuck-employee escalations
CREATE TABLE IF NOT EXISTS escalations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  reason_type TEXT NOT NULL CHECK (reason_type IN ('question', 'permission_request', 'model_error', 'timeout')),
  severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('medium', 'high', 'critical')),
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  notified_channels JSONB NOT NULL DEFAULT '[]'::jsonb,
  resolved_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  resolution_note TEXT NOT NULL DEFAULT '',
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 19. Deliverables vault
CREATE TABLE IF NOT EXISTS deliverables (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  producer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  artifact_type TEXT NOT NULL CHECK (artifact_type IN ('report', 'code', 'file')),
  version INTEGER NOT NULL DEFAULT 1,
  storage_uri TEXT NOT NULL,
  content_preview TEXT NOT NULL DEFAULT '',
  checksum_sha256 TEXT NOT NULL,
  reviewed BOOLEAN NOT NULL DEFAULT FALSE,
  reviewer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 20. Cost ledger
CREATE TABLE IF NOT EXISTS cost_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  workflow_id UUID REFERENCES workflows(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'openrouter',
  model_requested TEXT NOT NULL,
  model_actual TEXT NOT NULL,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 21. Resource locks (prevents two employees modifying the same file concurrently)
CREATE TABLE IF NOT EXISTS resource_locks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  resource_uri TEXT NOT NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  holder_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  base_version TEXT NOT NULL DEFAULT 'v1',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired')),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '4 hours',
  released_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_resource_locks_active
  ON resource_locks (company_id, resource_uri)
  WHERE status = 'active';

-- 22. Unified encrypted secret vault
CREATE TABLE IF NOT EXISTS secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  encrypted_value TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, name)
);

-- 23. Secret grants per employee (revoked automatically when employee deleted)
CREATE TABLE IF NOT EXISTS secret_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  secret_id UUID NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  granted_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 24. Append-only immutable audit ledger
CREATE TABLE IF NOT EXISTS event_ledger (
  seq BIGSERIAL PRIMARY KEY,
  id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_event_ledger_company_seq ON event_ledger (company_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_event_ledger_actor_time ON event_ledger (company_id, actor_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_event_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF current_setting('agenment.allow_restore', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'event_ledger is append-only; UPDATE and DELETE are forbidden';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_event_ledger_immutable ON event_ledger;
CREATE TRIGGER trg_event_ledger_immutable
BEFORE UPDATE OR DELETE ON event_ledger
FOR EACH ROW EXECUTE FUNCTION prevent_event_ledger_mutation();

-- 25. Workstation virtualization instances (PVE / Docker)
CREATE TABLE IF NOT EXISTS workstation_instances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  instance_ref TEXT NOT NULL,
  isolation_mode TEXT NOT NULL CHECK (isolation_mode IN ('shared_company', 'dedicated_sensitive')),
  dedicated_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running',
  endpoint_url TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, instance_ref)
);

-- 26. Ephemeral compute allocations per work order
CREATE TABLE IF NOT EXISTS compute_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL UNIQUE,
  instance_id UUID REFERENCES workstation_instances(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  cpu_cores NUMERIC(6, 2) NOT NULL DEFAULT 2,
  memory_mb INTEGER NOT NULL DEFAULT 2048,
  status TEXT NOT NULL DEFAULT 'allocated' CHECK (status IN ('allocated', 'reclaimed')),
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reclaimed_at TIMESTAMPTZ
);

-- 27. Outbound egress audit logs & kill-switch trail
CREATE TABLE IF NOT EXISTS egress_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES companies(id) ON DELETE CASCADE,
  target_host TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  purpose TEXT NOT NULL,
  allowed BOOLEAN NOT NULL,
  status_code INTEGER,
  blocked_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 28. Full-machine backup snapshots registry
CREATE TABLE IF NOT EXISTS backup_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  snapshot_path TEXT NOT NULL,
  checksum_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  tables_count INTEGER NOT NULL,
  row_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 29. Feishu outbound & inbound notification log
CREATE TABLE IF NOT EXISTS feishu_dispatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  message_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivered BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
