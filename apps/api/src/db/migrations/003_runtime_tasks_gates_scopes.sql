-- Agenment Migration 003: Durable runtime task handles, 4 quality gates, handbook scoping, bot bindings & model alignment

-- 1. Durable runtime task handle mapping (survives API restarts)
CREATE TABLE IF NOT EXISTS runtime_task_handles (
  idempotency_key TEXT PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  adapter TEXT NOT NULL,
  task_ref TEXT NOT NULL,
  bot_id TEXT,
  thread_id TEXT,
  request_message_id TEXT,
  model_requested TEXT NOT NULL DEFAULT 'group/moa',
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'waiting_input', 'completed', 'failed', 'cancelled')),
  output_text TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cached_tokens INTEGER,
  cost_usd NUMERIC(12, 6),
  latency_ms INTEGER,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  reconciled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_runtime_task_handles_state
  ON runtime_task_handles (adapter, state, updated_at ASC);

CREATE INDEX IF NOT EXISTS idx_runtime_task_handles_task_ref
  ON runtime_task_handles (task_ref);

-- 2. Four sequential quality gates per work order
CREATE TABLE IF NOT EXISTS work_order_gates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  gate_order INTEGER NOT NULL CHECK (gate_order BETWEEN 1 AND 4),
  gate_key TEXT NOT NULL CHECK (gate_key IN ('unit_test', 'lint', 'type_check', 'diff_review')),
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'passed', 'blocked')),
  summary TEXT NOT NULL DEFAULT '',
  output_excerpt TEXT NOT NULL DEFAULT '',
  checked_by UUID REFERENCES employees(id) ON DELETE SET NULL,
  checked_at TIMESTAMPTZ,
  UNIQUE (work_order_id, gate_key)
);

CREATE INDEX IF NOT EXISTS idx_work_order_gates_wo
  ON work_order_gates (work_order_id, gate_order ASC);

-- 3. OpenMausBot employee bot bindings & floor/department group label
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS omb_bot_id TEXT,
  ADD COLUMN IF NOT EXISTS omb_group_label TEXT;

-- 4. Handbook scope isolation so unrelated rejection lessons do not leak across departments
ALTER TABLE company_handbooks
  ADD COLUMN IF NOT EXISTS scope_tag TEXT NOT NULL DEFAULT 'global';

CREATE INDEX IF NOT EXISTS idx_company_handbooks_scope
  ON company_handbooks (company_id, active, scope_tag);

-- 5. Ground meetings in optional real work order context
ALTER TABLE employee_meetings
  ADD COLUMN IF NOT EXISTS work_order_id UUID REFERENCES work_orders(id) ON DELETE SET NULL;

-- 6. Ensure director display name uses neutral preset alias
UPDATE employees
SET name = '赵明远', updated_at = NOW()
WHERE code = 'EMP-001' AND (name IS NULL OR name = '');

-- 7. Scope existing technical rejection lessons to 'tech' department
UPDATE company_handbooks
SET scope_tag = 'tech'
WHERE scope_tag = 'global'
  AND (
    title LIKE '%优化告警推送延迟%'
    OR title LIKE '%虚拟化脚本%'
    OR title LIKE '%WO-2026-026%'
  );

-- 8. Align legacy OpenRouter model profiles with live Magpie 9 models
UPDATE employees SET model_profile = 'group/moa', fallback_models = '["codex/gpt-6.2-sol","zhipu/glm-5.4"]'::jsonb
WHERE code IN ('EMP-002','EMP-004','EMP-006','EMP-010','EMP-011')
  AND model_profile IN ('anthropic/claude-3.7-sonnet','google/gemini-2.5-pro','openai/gpt-4.1');

UPDATE employees SET model_profile = 'group/subagent', fallback_models = '["codex/gpt-6.2-sol","group/moa"]'::jsonb
WHERE code IN ('EMP-003','EMP-005','EMP-009','EMP-015')
  AND model_profile IN ('openai/gpt-4.1','openai/o3-mini','anthropic/claude-3.7-sonnet');

UPDATE employees SET model_profile = 'codex/gpt-6.3-astra', fallback_models = '["group/moa","group/subagent"]'::jsonb
WHERE code = 'EMP-008' AND model_profile = 'deepseek/deepseek-r1';

UPDATE employees SET model_profile = 'codex/gpt-6.1-terra', fallback_models = '["group/moa","codex/gpt-6.2-sol"]'::jsonb
WHERE code = 'EMP-012' AND model_profile = 'anthropic/claude-3.7-sonnet';

UPDATE employees SET model_profile = 'codex/gpt-6.2-sol', fallback_models = '["group/moa","zhipu/glm-5.4"]'::jsonb
WHERE code IN ('EMP-013','SUB-002') AND model_profile = 'openai/gpt-4.1';

UPDATE employees SET model_profile = 'zhipu/glm-5.4', fallback_models = '["codex/gpt-6-luna","group/moa"]'::jsonb
WHERE code IN ('EMP-014','EMP-016') AND model_profile IN ('openai/gpt-4.1','google/gemini-2.5-flash');

UPDATE employees SET model_profile = 'codex/gpt-6-luna', fallback_models = '["minimax-cn/DeepSeek-Flash","group/subfree"]'::jsonb
WHERE code = 'EMP-017' AND model_profile = 'openai/gpt-4.1-mini';

UPDATE employees SET model_profile = 'minimax-cn/DeepSeek-Flash', fallback_models = '["zhipu/glm-5.4","group/subfree"]'::jsonb
WHERE code IN ('EMP-007','EMP-018') AND model_profile = 'google/gemini-2.5-flash';

UPDATE employees SET model_profile = 'group/subfree', fallback_models = '["minimax-cn/DeepSeek-Flash","zhipu/glm-5.4"]'::jsonb
WHERE code = 'EMP-019' AND model_profile = 'google/gemini-2.5-flash';

-- 9. Populate omb_group_label from department floor & name
UPDATE employees e
SET omb_group_label = d.floor_no || 'F-' || d.name
FROM departments d
WHERE e.department_id = d.id AND (e.omb_group_label IS NULL OR e.omb_group_label = '');
