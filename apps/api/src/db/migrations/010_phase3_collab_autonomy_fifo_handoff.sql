-- Agenment Migration 010: Phase 3 Multi-Agent Independent Discussion & Channels,
-- Autonomous Orchestration (4 Signals, Optimistic Claim Lock, Dependencies, Criteria Revisions, P2P Collab, Goal Watchdog),
-- and FIFO Steerable/E-Stop Runtime Queues & Non-Blocking Human Handoff Protocol

-- 1. Collab Channels, Threads, Messages & Semantic Reactions
CREATE TABLE IF NOT EXISTS channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel_type TEXT NOT NULL DEFAULT 'project' CHECK (channel_type IN ('company', 'department', 'project', 'dm', 'work_order')),
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, slug)
);

CREATE TABLE IF NOT EXISTS channel_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel_id UUID NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  thread_root_id UUID REFERENCES channel_messages(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  sender_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL DEFAULT '',
  sender_role TEXT NOT NULL DEFAULT 'worker',
  message_type TEXT NOT NULL DEFAULT 'text' CHECK (message_type IN ('text', 'system', 'intervention', 'decision', 'action_extract')),
  content TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_channel_messages_channel
  ON channel_messages (company_id, channel_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_channel_messages_work_order
  ON channel_messages (company_id, work_order_id, created_at ASC)
  WHERE work_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS message_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  message_id UUID NOT NULL REFERENCES channel_messages(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  signal TEXT NOT NULL CHECK (signal IN ('agree', 'veto', 'pause', 'redirect', 'ack')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (message_id, employee_id, signal)
);

-- 2. Real Multi-Agent Independent Discussion Protocol (5-step convergence + guardrails)
CREATE TABLE IF NOT EXISTS discussion_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  channel_id UUID REFERENCES channels(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  trigger_source TEXT NOT NULL DEFAULT 'human_topic' CHECK (trigger_source IN ('ambiguous_requirement', 'cross_dept_review', 'stuck_work_order', 'standup', 'human_topic')),
  topic TEXT NOT NULL,
  host_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  participant_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  current_stage TEXT NOT NULL DEFAULT 'clarify' CHECK (current_stage IN ('clarify', 'evidence', 'challenge', 'draft_consensus', 'finalized', 'escalated_human')),
  round_count INT NOT NULL DEFAULT 0,
  max_rounds INT NOT NULL DEFAULT 5,
  budget_cap_usd NUMERIC(10,4) NOT NULL DEFAULT 0.5000,
  spent_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
  repetition_score NUMERIC(6,4) NOT NULL DEFAULT 0,
  consensus_summary TEXT NOT NULL DEFAULT '',
  action_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  decision_choices_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  minutes_handbook_id UUID REFERENCES company_handbooks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'converged', 'escalated', 'closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finalized_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS discussion_turns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  session_id UUID NOT NULL REFERENCES discussion_sessions(id) ON DELETE CASCADE,
  round_no INT NOT NULL DEFAULT 1,
  stage TEXT NOT NULL DEFAULT 'clarify',
  speaker_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  speaker_name TEXT NOT NULL,
  speaker_title TEXT NOT NULL DEFAULT '',
  is_human BOOLEAN NOT NULL DEFAULT FALSE,
  content TEXT NOT NULL,
  tool_calls_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  citations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  semantic_signal TEXT NOT NULL DEFAULT '',
  cost_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_discussion_turns_session
  ON discussion_turns (company_id, session_id, created_at ASC);

-- 3. Orchestration: Work Order Lifecycle Extensions (on_hold, cancelled, parent/child, criteria versioning)
ALTER TABLE work_orders DROP CONSTRAINT IF EXISTS work_orders_status_check;
ALTER TABLE work_orders ADD CONSTRAINT work_orders_status_check
  CHECK (status IN ('intake', 'need_clarify', 'dispatched', 'in_progress', 'waiting_approval', 'escalated', 'in_review', 'delivered', 'rejected', 'on_hold', 'cancelled'));

ALTER TABLE work_orders
  ADD COLUMN IF NOT EXISTS parent_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hold_reason TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS required_tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS acceptance_version INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- 4. Four Task Signal Sources & Autonomous Triage/Claim
CREATE TABLE IF NOT EXISTS task_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  signal_source TEXT NOT NULL CHECK (signal_source IN ('channel_action_item', 'backlog_pool', 'external_event', 'upstream_handoff')),
  external_ref TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  required_tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  source_channel_id UUID REFERENCES channels(id) ON DELETE SET NULL,
  source_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaging', 'claimed', 'decomposed', 'ignored')),
  matched_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS work_order_dependencies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  depends_on_work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  dependency_type TEXT NOT NULL DEFAULT 'blocks' CHECK (dependency_type IN ('blocks', 'informs')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (work_order_id, depends_on_work_order_id),
  CHECK (work_order_id <> depends_on_work_order_id)
);

CREATE TABLE IF NOT EXISTS acceptance_criteria_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  previous_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  proposed_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL,
  proposed_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  approval_request_id UUID REFERENCES approval_requests(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval', 'approved', 'rejected')),
  decided_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  decision_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  UNIQUE (work_order_id, version_no)
);

-- Peer-to-Peer Cross-Role Collaboration without human relay
CREATE TABLE IF NOT EXISTS collab_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  parent_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  child_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  requester_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  target_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'completed', 'declined')),
  response_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CHECK (requester_employee_id <> target_employee_id)
);

-- Parent Goal Watchdog & Autonomous Closing Package
CREATE TABLE IF NOT EXISTS goal_watchdogs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  owner_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  kpi_criteria_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'watching' CHECK (status IN ('watching', 'blocked', 'ready_to_close', 'closed')),
  last_checked_at TIMESTAMPTZ,
  check_report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  closing_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

-- 5. FIFO Task Queue, Interruptible/Steerable/E-Stop Runtime Sessions & Non-Blocking Human Handoff
CREATE TABLE IF NOT EXISTS runtime_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  workspace_key TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'paused', 'handoff_waiting', 'completed', 'stopped_estop', 'reassigned', 'failed')),
  steering_notes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  checkpoint_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  stopped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS task_queues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  workspace_key TEXT NOT NULL,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  runtime_session_id UUID REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  fifo_seq BIGSERIAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'paused', 'handoff_suspended', 'completed', 'cancelled')),
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_task_queues_workspace_fifo
  ON task_queues (company_id, workspace_key, status, fifo_seq ASC);

CREATE TABLE IF NOT EXISTS handoff_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  runtime_session_id UUID NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
  task_queue_id UUID REFERENCES task_queues(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  requester_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  target_human_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  reason_type TEXT NOT NULL CHECK (reason_type IN ('external_login', 'captcha', 'sensitive_approval', 'business_decision')),
  title TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  portable_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'cancelled')),
  human_resolution_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

-- 6. Grant permissions & enforce PostgreSQL Row-Level Security on all Phase 3 multi-tenant tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agenment_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agenment_app;

DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'channels', 'channel_messages', 'message_reactions',
    'discussion_sessions', 'discussion_turns',
    'task_signals', 'work_order_dependencies', 'acceptance_criteria_revisions',
    'collab_requests', 'goal_watchdogs',
    'runtime_sessions', 'task_queues', 'handoff_requests'
  ];
BEGIN
  FOREACH tbl IN ARRAY rls_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS agenment_tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY agenment_tenant_isolation ON %I USING (NULLIF(current_setting(''app.current_company_id'', true), '''') IS NULL OR company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid) WITH CHECK (NULLIF(current_setting(''app.current_company_id'', true), '''') IS NULL OR company_id = NULLIF(current_setting(''app.current_company_id'', true), '''')::uuid)',
      tbl
    );
  END LOOP;
END $$;
