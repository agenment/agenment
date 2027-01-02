-- Agenment Migration 008: Phase 1 Multi-User Concurrency, Identity/SSO, Row-Level Security, Multi-Level Approvals, Virtual Teams, Personal Inbox & Transactional Outbox

-- 1. Natural-person accounts (decoupled from company employee positions; one person can hold roles in multiple companies)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_url TEXT NOT NULL DEFAULT '',
  is_platform_admin BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. External SSO identity bindings (Feishu / WeCom / OIDC)
CREATE TABLE IF NOT EXISTS user_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('feishu', 'wecom', 'oidc', 'local')),
  external_subject TEXT NOT NULL,
  external_tenant TEXT NOT NULL DEFAULT '',
  profile_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, external_subject)
);

-- 3. Revocable user sessions (supports instant single-session logout and atomic offboard revocation)
CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  active_company_id UUID REFERENCES companies(id) ON DELETE SET NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  ip_address TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
  ON user_sessions (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

-- 4. Company memberships linking natural persons to company roles & optional employee positions
CREATE TABLE IF NOT EXISTS company_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  org_role TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('owner', 'admin', 'dept_manager', 'project_lead', 'member', 'auditor')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'offboarded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, company_id)
);

CREATE INDEX IF NOT EXISTS idx_company_memberships_company
  ON company_memberships (company_id, status);

CREATE INDEX IF NOT EXISTS idx_company_memberships_employee
  ON company_memberships (employee_id)
  WHERE employee_id IS NOT NULL;

-- 5. Company invitations for team onboarding
CREATE TABLE IF NOT EXISTS company_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  email TEXT NOT NULL DEFAULT '',
  org_role TEXT NOT NULL DEFAULT 'member' CHECK (org_role IN ('owner', 'admin', 'dept_manager', 'project_lead', 'member', 'auditor')),
  token_hash TEXT NOT NULL UNIQUE,
  invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
  accepted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Explicit project membership for row-level project visibility & project-lead approvals
CREATE TABLE IF NOT EXISTS project_members (
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  project_role TEXT NOT NULL DEFAULT 'member' CHECK (project_role IN ('lead', 'member', 'reviewer', 'observer')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, employee_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_employee
  ON project_members (employee_id);

-- 7. Cross-department virtual teams & relaxed building floor ceiling (decouples org from 12-floor cap)
ALTER TABLE departments DROP CONSTRAINT IF EXISTS departments_floor_no_check;
ALTER TABLE departments ADD CONSTRAINT departments_floor_no_check CHECK (floor_no BETWEEN 1 AND 64);

CREATE TABLE IF NOT EXISTS virtual_teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  lead_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS virtual_team_members (
  team_id UUID NOT NULL REFERENCES virtual_teams(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  team_role TEXT NOT NULL DEFAULT 'member' CHECK (team_role IN ('lead', 'member', 'reviewer')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (team_id, employee_id)
);

-- 8. Multi-level approval chains, per-step tracking & out-of-office approval delegations
CREATE TABLE IF NOT EXISTS approval_chains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  action_type TEXT NOT NULL,
  min_amount_usd NUMERIC(12,4) NOT NULL DEFAULT 0,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  department_id UUID REFERENCES departments(id) ON DELETE SET NULL,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  priority INT NOT NULL DEFAULT 100,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_approval_chains_lookup
  ON approval_chains (company_id, action_type, enabled, priority ASC);

ALTER TABLE approval_requests
  ADD COLUMN IF NOT EXISTS current_step_order INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS total_steps INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS amount_usd NUMERIC(12,4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_approver_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS delegated_from_id UUID REFERENCES employees(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS approval_request_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  approval_request_id UUID NOT NULL REFERENCES approval_requests(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  step_order INT NOT NULL,
  label TEXT NOT NULL,
  approver_type TEXT NOT NULL CHECK (approver_type IN ('project_lead', 'dept_manager', 'security_auditor', 'boss', 'employee')),
  assigned_approver_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  decided_by_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  delegated_from_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'pending', 'approved', 'rejected', 'skipped')),
  decision_note TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (approval_request_id, step_order)
);

CREATE INDEX IF NOT EXISTS idx_approval_steps_assignee
  ON approval_request_steps (company_id, assigned_approver_id, status);

CREATE TABLE IF NOT EXISTS approval_delegations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  delegator_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  delegate_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT '',
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (delegator_employee_id <> delegate_employee_id)
);

CREATE INDEX IF NOT EXISTS idx_approval_delegations_active
  ON approval_delegations (company_id, delegator_employee_id, active, starts_at, ends_at);

-- 9. Personal inbox & notification preferences
CREATE TABLE IF NOT EXISTS inbox_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  recipient_employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('approval', 'review', 'assigned', 'escalation', 'mention', 'delegated')),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_inbox_recipient_unread
  ON inbox_items (company_id, recipient_employee_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS notification_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL DEFAULT 'global' CHECK (scope_type IN ('global', 'project', 'department')),
  scope_id TEXT NOT NULL DEFAULT 'all',
  mode TEXT NOT NULL DEFAULT 'all' CHECK (mode IN ('all', 'mentions_only', 'muted')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, employee_id, scope_type, scope_id)
);

-- 10. Transactional Outbox for reliable event-bus delivery (NATS JetStream / Redis PubSub)
CREATE TABLE IF NOT EXISTS outbox_events (
  id BIGSERIAL PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  topic TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (status, id ASC)
  WHERE status = 'pending';

-- 11. Optimistic concurrency control versions on mutable core entities
ALTER TABLE work_orders ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE work_items ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE workflows ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

-- 12. Defense-in-depth PostgreSQL Row-Level Security on core multi-tenant tables
-- Create a non-superuser role `agenment_app` (NOBYPASSRLS) so `withTenantTx` enforces real kernel-level RLS even when the connection user is a PostgreSQL superuser.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agenment_app') THEN
    CREATE ROLE agenment_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO agenment_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agenment_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agenment_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO agenment_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO agenment_app;

-- Enforced strictly whenever `SET LOCAL ROLE agenment_app` + `SET LOCAL app.current_company_id = '<uuid>'` is active inside a tenant transaction.
DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'departments', 'employees', 'projects', 'work_orders', 'work_items',
    'deliverables', 'company_handbooks', 'approval_requests', 'escalations',
    'event_ledger', 'inbox_items', 'virtual_teams', 'approval_chains'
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

-- 13. Backfill project_members & default multi-level approval chains for existing companies
INSERT INTO project_members (project_id, employee_id, project_role)
SELECT p.id, p.lead_employee_id, 'lead'
FROM projects p
WHERE p.lead_employee_id IS NOT NULL
ON CONFLICT (project_id, employee_id) DO NOTHING;

INSERT INTO project_members (project_id, employee_id, project_role)
SELECT DISTINCT w.project_id, w.assignee_id, 'member'
FROM work_orders w
WHERE w.project_id IS NOT NULL AND w.assignee_id IS NOT NULL
ON CONFLICT (project_id, employee_id) DO NOTHING;

INSERT INTO project_members (project_id, employee_id, project_role)
SELECT DISTINCT w.project_id, w.reviewer_id, 'reviewer'
FROM work_orders w
WHERE w.project_id IS NOT NULL AND w.reviewer_id IS NOT NULL
ON CONFLICT (project_id, employee_id) DO NOTHING;

INSERT INTO approval_chains (company_id, name, action_type, min_amount_usd, steps_json, priority)
SELECT c.id, ch.name, ch.action_type, ch.min_amount_usd, ch.steps_json::jsonb, ch.priority
FROM companies c
CROSS JOIN (
  VALUES
    ('代码合并双级审批链', 'code_merge', 0::numeric, '[{"stepOrder":1,"label":"安全与代码审计复核","approverType":"security_auditor"},{"stepOrder":2,"label":"总经理终审放行","approverType":"boss"}]', 10),
    ('大额采购与扩容多级审批链', 'spend_money', 0::numeric, '[{"stepOrder":1,"label":"部门主管预算初审","approverType":"dept_manager"},{"stepOrder":2,"label":"总经理财务终审","approverType":"boss"}]', 10),
    ('对外发信审批链', 'external_message', 0::numeric, '[{"stepOrder":1,"label":"总经理对外发送批准","approverType":"boss"}]', 10)
) AS ch(name, action_type, min_amount_usd, steps_json, priority)
WHERE NOT EXISTS (
  SELECT 1 FROM approval_chains existing
  WHERE existing.company_id = c.id AND existing.action_type = ch.action_type
);
