-- Agenment Migration 011: Phase 4 4-Layer Graph Memory, Skill & MCP Asset Center (Demo-to-Skill),
-- Model Gateway 5-Level Budgets + Secondary Audit Model + Outbound DLP,
-- Integration Bridge (Feishu/WeCom/Webhooks) + Companion Multi-Device (Voice/Screen/Overlay),
-- and Persistent Observable/Takeover Virtual Desktop & Browser Sandboxes

-- 1. Knowledge & 4-Layer Isolated Graph Memory
CREATE TABLE IF NOT EXISTS memory_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  layer TEXT NOT NULL CHECK (layer IN ('company_handbook', 'project_context', 'role_shared_skill', 'personal_private')),
  category TEXT NOT NULL DEFAULT 'fact' CHECK (category IN ('fact', 'decision', 'preference', 'goal', 'todo', 'lesson')),
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  owner_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  importance NUMERIC(4,2) NOT NULL DEFAULT 0.70,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived', 'compacted')),
  expires_at TIMESTAMPTZ,
  promoted_from_id UUID REFERENCES memory_nodes(id) ON DELETE SET NULL,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_nodes_company_layer
  ON memory_nodes (company_id, layer, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  target_node_id UUID NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  relation TEXT NOT NULL CHECK (relation IN ('updates', 'contradicts', 'supports', 'derived_from', 'relates_to')),
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_node_id, target_node_id, relation),
  CHECK (source_node_id <> target_node_id)
);

-- 2. Self-Hosted Skill & MCP Asset Center + Demo-to-Skill
CREATE TABLE IF NOT EXISTS skill_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  category TEXT NOT NULL DEFAULT 'general',
  description TEXT NOT NULL DEFAULT '',
  instructions_md TEXT NOT NULL,
  parameters_schema_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_type TEXT NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'demo_to_skill', 'imported')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pinned', 'deprecated')),
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, slug, version)
);

CREATE TABLE IF NOT EXISTS skill_demos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  skill_package_id UUID REFERENCES skill_packages(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  recorded_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  compiled_prompt TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  transport TEXT NOT NULL DEFAULT 'http' CHECK (transport IN ('http', 'sse', 'stdio')),
  endpoint_url TEXT NOT NULL,
  tools_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  auth_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS tool_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  grantee_type TEXT NOT NULL CHECK (grantee_type IN ('employee', 'department', 'project')),
  grantee_id UUID NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('skill', 'mcp_server', 'tool')),
  resource_ref TEXT NOT NULL,
  pinned_version TEXT NOT NULL DEFAULT '',
  granted_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Model Gateway: 5-Level Budgets (Enterprise + BYOK), Secondary Reviewer Model & Outbound DLP
CREATE TABLE IF NOT EXISTS budget_quotas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  scope_level TEXT NOT NULL CHECK (scope_level IN ('company', 'department', 'project', 'initiator_user', 'employee')),
  scope_id TEXT NOT NULL,
  quota_pool TEXT NOT NULL DEFAULT 'enterprise_pool' CHECK (quota_pool IN ('enterprise_pool', 'byok_personal')),
  monthly_limit_usd NUMERIC(12,4) NOT NULL,
  warn_threshold_pct INT NOT NULL DEFAULT 80 CHECK (warn_threshold_pct BETWEEN 10 AND 99),
  economy_model TEXT NOT NULL DEFAULT 'group/subfree',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, scope_level, scope_id, quota_pool)
);

CREATE TABLE IF NOT EXISTS audit_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  action_pattern TEXT NOT NULL,
  risk_tier TEXT NOT NULL CHECK (risk_tier IN ('auto_allow', 'secondary_model_screen', 'human_approval')),
  reviewer_model TEXT NOT NULL DEFAULT 'group/subagent',
  description TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, action_pattern)
);

CREATE TABLE IF NOT EXISTS secondary_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  actor_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  action_type TEXT NOT NULL,
  risk_tier TEXT NOT NULL,
  reviewer_model TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('allow', 'require_human_approval', 'block')),
  rationale TEXT NOT NULL,
  approval_request_id UUID REFERENCES approval_requests(id) ON DELETE SET NULL,
  payload_excerpt TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dlp_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  pattern_regex TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'high' CHECK (severity IN ('medium', 'high', 'critical')),
  action TEXT NOT NULL DEFAULT 'block' CHECK (action IN ('block', 'redact', 'warn')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS dlp_incidents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  actor_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  channel_context TEXT NOT NULL DEFAULT 'outbound',
  matched_rules_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  action_taken TEXT NOT NULL,
  redacted_excerpt TEXT NOT NULL DEFAULT '',
  approval_request_id UUID REFERENCES approval_requests(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Persistent Observable & Take-Over-Able Virtual Desktop & Browser Sandboxes
CREATE TABLE IF NOT EXISTS virtual_desktop_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  workstation_instance_id UUID REFERENCES workstation_instances(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'docker' CHECK (provider IN ('pve', 'docker', 'local-sandbox')),
  desktop_type TEXT NOT NULL DEFAULT 'browser_and_desktop' CHECK (desktop_type IN ('browser', 'desktop', 'browser_and_desktop')),
  vnc_url TEXT NOT NULL,
  cdp_url TEXT NOT NULL DEFAULT '',
  current_url TEXT NOT NULL DEFAULT 'about:blank',
  control_owner TEXT NOT NULL DEFAULT 'agent' CHECK (control_owner IN ('agent', 'human')),
  taken_over_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'human_taken_over', 'hibernated', 'terminated')),
  last_snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Integration Bridge (Feishu / WeCom / Webhooks) & Companion Multi-Device (Voice / Screen / Overlay)
CREATE TABLE IF NOT EXISTS channel_bindings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('feishu', 'wecom', 'webhook')),
  name TEXT NOT NULL,
  external_chat_id TEXT NOT NULL DEFAULT '',
  webhook_url TEXT NOT NULL DEFAULT '',
  signing_secret_hash TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, provider, name)
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  binding_id UUID REFERENCES channel_bindings(id) ON DELETE SET NULL,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  event_type TEXT NOT NULL,
  target_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  delegated_from_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'delivered' CHECK (status IN ('queued', 'delivered', 'failed', 'verified')),
  http_status INT,
  response_excerpt TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS voice_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  device_type TEXT NOT NULL DEFAULT 'macos_desktop' CHECK (device_type IN ('macos_desktop', 'web', 'mobile_ios', 'mobile_android')),
  duplex_mode TEXT NOT NULL DEFAULT 'full_duplex' CHECK (duplex_mode IN ('full_duplex', 'push_to_talk')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'interrupted_estop', 'ended')),
  transcript_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  barge_in_count INT NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS screen_captures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  device_type TEXT NOT NULL DEFAULT 'macos_desktop',
  app_name TEXT NOT NULL DEFAULT '',
  window_title TEXT NOT NULL DEFAULT '',
  context_summary TEXT NOT NULL DEFAULT '',
  artifact_id UUID REFERENCES artifacts(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS overlay_annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  screen_capture_id UUID NOT NULL REFERENCES screen_captures(id) ON DELETE CASCADE,
  step_no INT NOT NULL DEFAULT 1,
  shape TEXT NOT NULL DEFAULT 'box' CHECK (shape IN ('box', 'arrow', 'spotlight', 'callout')),
  coords_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  label TEXT NOT NULL,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Widen companies.runtime_adapter constraint to include ACP & coding CLI ecosystem adapters
ALTER TABLE companies DROP CONSTRAINT IF EXISTS companies_runtime_adapter_check;
ALTER TABLE companies ADD CONSTRAINT companies_runtime_adapter_check
  CHECK (runtime_adapter IN ('openmausbot', 'openma', 'acp', 'claude-code', 'codex-cli', 'opencode'));

-- 7. Grant permissions & enforce PostgreSQL Row-Level Security on all Phase 4 multi-tenant tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agenment_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agenment_app;

DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'memory_nodes', 'memory_edges', 'skill_packages', 'skill_demos', 'mcp_servers', 'tool_grants',
    'budget_quotas', 'audit_policies', 'secondary_audit_logs', 'dlp_rules', 'dlp_incidents',
    'virtual_desktop_sessions', 'channel_bindings', 'webhook_deliveries',
    'voice_sessions', 'screen_captures', 'overlay_annotations'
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
