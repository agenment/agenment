-- Agenment Migration 009: Phase 2 Artifact Vault (S3/CAS + Annotations + Virtual Files + Git Links),
-- Real Git Worktrees, Role-Differentiated Sandbox Gate Runs, Runtime Secret Leases,
-- Distributed Cron Schedule Runs, and Multi-Step Async DAG Workflows

-- 1. Artifact Vault: layered deliverables & evidences backed by S3/MinIO or content-addressed storage
CREATE TABLE IF NOT EXISTS artifacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  layer TEXT NOT NULL DEFAULT 'deliverable' CHECK (layer IN ('deliverable', 'evidence')),
  artifact_type TEXT NOT NULL DEFAULT 'file' CHECK (artifact_type IN ('image', 'pdf', 'table', 'video', 'code_diff', 'markdown', 'report', 'file')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  current_version INT NOT NULL DEFAULT 1,
  latest_version_id UUID,
  producer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  reviewer_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rework_requested')),
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_artifacts_company_layer
  ON artifacts (company_id, layer, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_artifacts_work_order
  ON artifacts (company_id, work_order_id)
  WHERE work_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS artifact_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id UUID NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  version_no INT NOT NULL,
  storage_driver TEXT NOT NULL DEFAULT 'local_cas' CHECK (storage_driver IN ('s3', 'local_cas')),
  bucket TEXT NOT NULL DEFAULT 'agenment-artifacts',
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  filename TEXT NOT NULL DEFAULT 'artifact.bin',
  text_preview TEXT NOT NULL DEFAULT '',
  diff_stats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  uploaded_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (artifact_id, version_no)
);

CREATE INDEX IF NOT EXISTS idx_artifact_versions_sha
  ON artifact_versions (company_id, sha256);

-- Region/line annotations on images, PDFs, tables, and code diffs with automatic rework routing
CREATE TABLE IF NOT EXISTS artifact_annotations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id UUID NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version_id UUID REFERENCES artifact_versions(id) ON DELETE SET NULL,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  author_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL DEFAULT '',
  annotation_type TEXT NOT NULL DEFAULT 'region' CHECK (annotation_type IN ('region', 'line', 'general')),
  region_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  line_range_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  comment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'routed_rework', 'resolved')),
  routed_to_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_artifact_annotations_artifact
  ON artifact_annotations (company_id, artifact_id, created_at DESC);

-- Unified content-addressed virtual file space (Spacedrive-style cross-project file view)
CREATE TABLE IF NOT EXISTS virtual_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  virtual_path TEXT NOT NULL,
  artifact_id UUID REFERENCES artifacts(id) ON DELETE CASCADE,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  tags_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, virtual_path)
);

-- GitHub / GitLab / Gitee PR & CI status links and writebacks
CREATE TABLE IF NOT EXISTS git_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  artifact_id UUID REFERENCES artifacts(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitee')),
  repo_full_name TEXT NOT NULL,
  branch_name TEXT NOT NULL DEFAULT '',
  pr_number INT,
  pr_url TEXT NOT NULL DEFAULT '',
  commit_sha TEXT NOT NULL DEFAULT '',
  ci_status TEXT NOT NULL DEFAULT 'pending' CHECK (ci_status IN ('pending', 'running', 'success', 'failure')),
  ci_summary TEXT NOT NULL DEFAULT '',
  checks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_git_links_work_order
  ON git_links (company_id, work_order_id);

-- 2. Runtime Execution: Repo bindings, Real Git Worktrees & Role-Differentiated Sandbox Gate Runs
CREATE TABLE IF NOT EXISTS repo_bindings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id UUID REFERENCES projects(id) ON DELETE SET NULL,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitee', 'local')),
  repo_full_name TEXT NOT NULL,
  clone_url TEXT NOT NULL DEFAULT '',
  local_repo_path TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  auth_secret_id UUID REFERENCES secrets(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, provider, repo_full_name)
);

CREATE TABLE IF NOT EXISTS worktree_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  repo_binding_id UUID NOT NULL REFERENCES repo_bindings(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  branch_name TEXT NOT NULL,
  base_branch TEXT NOT NULL DEFAULT 'main',
  worktree_path TEXT NOT NULL,
  locked_paths_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'conflict_detected', 'merged', 'cleaned')),
  conflict_summary TEXT NOT NULL DEFAULT '',
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cleaned_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_worktree_sessions_active
  ON worktree_sessions (company_id, repo_binding_id, status);

CREATE TABLE IF NOT EXISTS gate_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  worktree_session_id UUID REFERENCES worktree_sessions(id) ON DELETE SET NULL,
  gate_profile TEXT NOT NULL DEFAULT 'engineering' CHECK (gate_profile IN ('engineering', 'product', 'design', 'operations')),
  gate_order INT NOT NULL,
  gate_key TEXT NOT NULL,
  label TEXT NOT NULL,
  command_or_rule TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('passed', 'blocked', 'error', 'skipped')),
  exit_code INT,
  duration_ms INT NOT NULL DEFAULT 0,
  stdout_excerpt TEXT NOT NULL DEFAULT '',
  stderr_excerpt TEXT NOT NULL DEFAULT '',
  findings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ran_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  ci_written_back BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gate_runs_work_order
  ON gate_runs (company_id, work_order_id, created_at DESC);

ALTER TABLE work_order_gates
  ADD COLUMN IF NOT EXISTS gate_profile TEXT NOT NULL DEFAULT 'engineering',
  ADD COLUMN IF NOT EXISTS exit_code INT,
  ADD COLUMN IF NOT EXISTS duration_ms INT NOT NULL DEFAULT 0;

-- 3. Runtime Secret Leases (short-lived, task-bound, host-scoped; secret never exposed to prompt/disk/logs)
CREATE TABLE IF NOT EXISTS secret_leases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  secret_id UUID NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  employee_id UUID NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  lease_token_hash TEXT NOT NULL UNIQUE,
  scope_hosts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  inject_header TEXT NOT NULL DEFAULT 'Authorization',
  inject_prefix TEXT NOT NULL DEFAULT 'Bearer ',
  max_uses INT NOT NULL DEFAULT 20,
  use_count INT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_secret_leases_active
  ON secret_leases (company_id, employee_id, expires_at DESC)
  WHERE revoked_at IS NULL;

-- 4. Distributed Cron Scheduler execution log with atomic slot uniqueness across replicas
ALTER TABLE schedules
  ADD COLUMN IF NOT EXISTS last_triggered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_run_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai';

CREATE TABLE IF NOT EXISTS schedule_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  schedule_id UUID NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,
  trigger_mode TEXT NOT NULL DEFAULT 'cron' CHECK (trigger_mode IN ('cron', 'manual')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  runner_instance TEXT NOT NULL DEFAULT 'org-directory-svc',
  triggered_workflow_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL,
  triggered_work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  detail TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  UNIQUE (schedule_id, scheduled_for)
);

CREATE INDEX IF NOT EXISTS idx_schedule_runs_company
  ON schedule_runs (company_id, started_at DESC);

-- 5. Async Multi-Step DAG Workflow Extensions
ALTER TABLE workflow_runs
  ADD COLUMN IF NOT EXISTS waiting_node_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS branch_outputs_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS resume_context_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('running', 'waiting_approval', 'waiting_async_output', 'completed', 'failed', 'cancelled'));

ALTER TABLE workflow_node_runs DROP CONSTRAINT IF EXISTS workflow_node_runs_status_check;
ALTER TABLE workflow_node_runs ADD CONSTRAINT workflow_node_runs_status_check
  CHECK (status IN ('pending', 'running', 'waiting_approval', 'waiting_async_output', 'completed', 'rejected', 'failed', 'skipped'));

-- 6. Grant permissions & enforce PostgreSQL Row-Level Security on all new multi-tenant tables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO agenment_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO agenment_app;

DO $$
DECLARE
  tbl TEXT;
  rls_tables TEXT[] := ARRAY[
    'artifacts', 'artifact_versions', 'artifact_annotations', 'virtual_files',
    'git_links', 'repo_bindings', 'worktree_sessions', 'gate_runs',
    'secret_leases', 'schedule_runs'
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
