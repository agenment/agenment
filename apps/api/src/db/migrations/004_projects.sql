-- Agenment Migration 004: First-class Projects domain, Work Order/Item/Deliverable project links & seeded company projects

-- 1. Projects table
CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planning', 'active', 'on_hold', 'completed')),
  accent_color TEXT NOT NULL DEFAULT '#38bdf8',
  lead_employee_id UUID REFERENCES employees(id) ON DELETE SET NULL,
  target_date TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (company_id, code)
);

CREATE INDEX IF NOT EXISTS idx_projects_company_status
  ON projects (company_id, status, updated_at DESC);

-- 2. Link work_orders, work_items, deliverables, and employee_meetings to projects
ALTER TABLE work_orders
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE work_items
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE deliverables
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;

ALTER TABLE employee_meetings
  ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_work_orders_project ON work_orders (project_id);
CREATE INDEX IF NOT EXISTS idx_work_items_project ON work_items (project_id);
CREATE INDEX IF NOT EXISTS idx_deliverables_project ON deliverables (project_id);

-- 3. Seed realistic projects for demo-hq and branch-ops (idempotent on existing live DBs)
DO $$
DECLARE
  v_hq_id UUID;
  v_sub_id UUID;
  v_emp004 UUID;
  v_emp006 UUID;
  v_emp010 UUID;
  v_emp016 UUID;
  v_sub001 UUID;
  v_prj1 UUID;
  v_prj2 UUID;
  v_prj3 UUID;
  v_prj4 UUID;
BEGIN
  SELECT id INTO v_hq_id FROM companies WHERE slug = 'demo-hq' LIMIT 1;
  IF v_hq_id IS NOT NULL THEN
    SELECT id INTO v_emp004 FROM employees WHERE company_id = v_hq_id AND code = 'EMP-004' LIMIT 1;
    SELECT id INTO v_emp006 FROM employees WHERE company_id = v_hq_id AND code = 'EMP-006' LIMIT 1;
    SELECT id INTO v_emp010 FROM employees WHERE company_id = v_hq_id AND code = 'EMP-010' LIMIT 1;
    SELECT id INTO v_emp016 FROM employees WHERE company_id = v_hq_id AND code = 'EMP-016' LIMIT 1;

    INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
    VALUES
      (v_hq_id, 'PRJ-001', '数据分析与模型评测平台', '覆盖多维度推理接口压测、算法模型验证与实验数据溯源交付。', 'active', '#10e898', v_emp006, NOW() + INTERVAL '28 days'),
      (v_hq_id, 'PRJ-002', '三维协同办公可视化引擎', '打造六层虚拟公司三维大楼、四道质量闸门流水线、异步用量对账与实时多岗协同。', 'active', '#ff3b8d', v_emp010, NOW() + INTERVAL '14 days'),
      (v_hq_id, 'PRJ-003', '算力虚拟化与执行底座调度', '推进机房虚拟化隔离工位、执行底座切换实测、GPU 扩容清单与权限管控。', 'active', '#38bdf8', v_emp004, NOW() + INTERVAL '21 days'),
      (v_hq_id, 'PRJ-004', '公司运营与日常协同体系', '完善例行周报工作流、对外发信批准线、成本账监控与全员共享手册沉淀。', 'active', '#fbbf24', v_emp016, NOW() + INTERVAL '30 days')
    ON CONFLICT (company_id, code) DO NOTHING;

    SELECT id INTO v_prj1 FROM projects WHERE company_id = v_hq_id AND code = 'PRJ-001';
    SELECT id INTO v_prj2 FROM projects WHERE company_id = v_hq_id AND code = 'PRJ-002';
    SELECT id INTO v_prj3 FROM projects WHERE company_id = v_hq_id AND code = 'PRJ-003';
    SELECT id INTO v_prj4 FROM projects WHERE company_id = v_hq_id AND code = 'PRJ-004';

    -- Backfill work_orders project links
    UPDATE work_orders SET project_id = v_prj1
    WHERE company_id = v_hq_id AND project_id IS NULL
      AND (code = 'WO-2026-001' OR title LIKE '%推理%' OR title LIKE '%压测%');

    UPDATE work_orders SET project_id = v_prj2
    WHERE company_id = v_hq_id AND project_id IS NULL
      AND (code IN ('WO-2026-002', 'WO-2026-026', 'WO-2026-027') OR title LIKE '%三维%' OR title LIKE '%协同%' OR title LIKE '%对账%');

    UPDATE work_orders SET project_id = v_prj4
    WHERE company_id = v_hq_id AND project_id IS NULL
      AND (code = 'WO-2026-004' OR title LIKE '%方案文档%' OR title LIKE '%周报%' OR title LIKE '%飞书%');

    UPDATE work_orders SET project_id = v_prj3
    WHERE company_id = v_hq_id AND project_id IS NULL
      AND (code IN ('WO-2026-003', 'WO-2026-005', 'WO-2026-018', 'WO-2026-022') OR title LIKE '%沙箱%' OR title LIKE '%GPU%' OR title LIKE '%算力%' OR title LIKE '%网关%' OR title LIKE '%接入%');

    -- Fallback any remaining unlinked work orders in demo-hq to PRJ-002
    UPDATE work_orders SET project_id = v_prj2
    WHERE company_id = v_hq_id AND project_id IS NULL;

    -- Sync work_items from their linked work_orders
    UPDATE work_items wi
    SET project_id = w.project_id
    FROM work_orders w
    WHERE wi.work_order_id = w.id AND wi.project_id IS NULL AND w.project_id IS NOT NULL;

    -- Link non-work-order work_items (goals/events/tasks) to matching projects
    UPDATE work_items SET project_id = v_prj2
    WHERE company_id = v_hq_id AND project_id IS NULL AND item_type = 'goal';

    UPDATE work_items SET project_id = v_prj4
    WHERE company_id = v_hq_id AND project_id IS NULL AND item_type = 'event';

    UPDATE work_items SET project_id = v_prj3
    WHERE company_id = v_hq_id AND project_id IS NULL AND item_type = 'task';

    -- Sync deliverables from their linked work_orders
    UPDATE deliverables d
    SET project_id = w.project_id
    FROM work_orders w
    WHERE d.work_order_id = w.id AND d.project_id IS NULL AND w.project_id IS NOT NULL;

    UPDATE deliverables SET project_id = v_prj2
    WHERE company_id = v_hq_id AND project_id IS NULL;
  END IF;

  SELECT id INTO v_sub_id FROM companies WHERE slug = 'branch-ops' LIMIT 1;
  IF v_sub_id IS NOT NULL THEN
    SELECT id INTO v_sub001 FROM employees WHERE company_id = v_sub_id AND code = 'SUB-001' LIMIT 1;
    INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
    VALUES
      (v_sub_id, 'SUB-PRJ-001', '算力集群运维与纳管', '负责算力服务器巡检、虚拟化实例调度与安全隔离保障。', 'active', '#38bdf8', v_sub001, NOW() + INTERVAL '30 days')
    ON CONFLICT (company_id, code) DO NOTHING;
  END IF;
END $$;
