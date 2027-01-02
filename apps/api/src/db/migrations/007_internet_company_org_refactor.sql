-- Agenment Migration 007: Refactor legacy seeded organization to standard internet company departments and roles (idempotent for existing live DBs)

DO $$
DECLARE
  v_hq_id UUID;
  v_ops_dept_id UUID;
  v_qa_dept_id UUID;
  v_exec_dept_id UUID;
  v_lobby_dept_id UUID;
  v_max_floor INT;
BEGIN
  SELECT id INTO v_hq_id FROM companies WHERE slug = 'demo-hq' LIMIT 1;
  IF v_hq_id IS NULL THEN
    RETURN;
  END IF;

  -- Only run legacy org normalization when old seeded research/lobby structure is present
  IF EXISTS (
    SELECT 1 FROM departments
    WHERE company_id = v_hq_id AND (code = 'research' OR name LIKE '%科研%')
  ) THEN
    -- 1. Temporarily drop unique floor index so we can swap floor numbers safely within CHECK (1..12)
    EXECUTE 'DROP INDEX IF EXISTS uq_departments_company_floor_no';

    -- 2. Rename & reposition the 5 standard internet company departments
    UPDATE departments SET name = '总经办', floor_no = 5, sort_order = 5
    WHERE company_id = v_hq_id AND code = 'executive';

    UPDATE departments SET code = 'product', name = '产品设计部', floor_no = 4, sort_order = 4
    WHERE company_id = v_hq_id AND code = 'research';

    UPDATE departments SET name = '研发部', floor_no = 3, sort_order = 3
    WHERE company_id = v_hq_id AND code = 'tech';

    UPDATE departments SET code = 'qa', name = '质量保障部', floor_no = 2, sort_order = 2
    WHERE company_id = v_hq_id AND code = 'delivery';

    UPDATE departments SET code = 'operations', name = '运营与职能部', floor_no = 1, sort_order = 1
    WHERE company_id = v_hq_id AND code = 'admin';

    SELECT id INTO v_ops_dept_id FROM departments WHERE company_id = v_hq_id AND code = 'operations' LIMIT 1;
    SELECT id INTO v_qa_dept_id FROM departments WHERE company_id = v_hq_id AND code = 'qa' LIMIT 1;
    SELECT id INTO v_exec_dept_id FROM departments WHERE company_id = v_hq_id AND code = 'executive' LIMIT 1;
    SELECT id INTO v_lobby_dept_id FROM departments WHERE company_id = v_hq_id AND code = 'lobby' LIMIT 1;

    -- 3. Merge legacy 1F lobby into 1F operations so receptionist/channel staff sit in operations
    IF v_lobby_dept_id IS NOT NULL AND v_ops_dept_id IS NOT NULL THEN
      UPDATE employees SET department_id = v_ops_dept_id, updated_at = NOW()
      WHERE company_id = v_hq_id AND department_id = v_lobby_dept_id;

      UPDATE work_items SET department_id = v_ops_dept_id
      WHERE company_id = v_hq_id AND department_id = v_lobby_dept_id;

      UPDATE cost_records SET department_id = v_ops_dept_id
      WHERE company_id = v_hq_id AND department_id = v_lobby_dept_id;

      DELETE FROM departments WHERE id = v_lobby_dept_id;
    END IF;

    -- 4. Compact any remaining custom departments into contiguous floors starting at 6F
    WITH extra AS (
      SELECT id, LEAST(12, 5 + ROW_NUMBER() OVER (ORDER BY floor_no ASC, created_at ASC)::int) AS next_floor
      FROM departments
      WHERE company_id = v_hq_id
        AND code NOT IN ('executive', 'product', 'tech', 'qa', 'operations')
    )
    UPDATE departments d
    SET floor_no = e.next_floor, sort_order = e.next_floor
    FROM extra e
    WHERE d.id = e.id;

    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_departments_company_floor_no ON departments (company_id, floor_no)';

    -- 5. Normalize legacy role titles, departments, doc scopes, and prompts
    UPDATE employees SET title = '总经理', system_prompt = '公司最终拍板人，负责制定经营目标、预算红线与审批对外高风险动作。'
    WHERE company_id = v_hq_id AND title = '人类总监';

    UPDATE employees SET title = '项目统筹经理'
    WHERE company_id = v_hq_id AND title = '首席参谋官';

    UPDATE employees
    SET title = '代码与安全审计员',
        department_id = COALESCE(v_qa_dept_id, department_id),
        system_prompt = '负责代码审查、权限与外呼合规检查及高风险动作把关，只查不改。'
    WHERE company_id = v_hq_id AND title = '战略风控官';

    UPDATE employees
    SET title = '项目经理',
        department_id = COALESCE(v_exec_dept_id, department_id)
    WHERE company_id = v_hq_id AND title = '项目总控主管';

    UPDATE employees SET title = '测试与验收负责人'
    WHERE company_id = v_hq_id AND title = '首席质量检查官';

    UPDATE employees
    SET title = '产品总监',
        system_prompt = '负责产品规划、需求拆解、竞品洞察与版本排期。'
    WHERE company_id = v_hq_id AND title = '科研主管';

    UPDATE employees
    SET title = '产品经理',
        system_prompt = '负责需求文档撰写、用户反馈归纳与验收标准定义。'
    WHERE company_id = v_hq_id AND title = '文献情报员';

    UPDATE employees
    SET title = '数据分析师',
        system_prompt = '负责核心业务指标监控、转化漏斗分析与线上性能评测报告。'
    WHERE company_id = v_hq_id AND title = '算法研究员';

    UPDATE employees
    SET title = 'UI/UX 设计师',
        role_type = 'worker',
        system_prompt = '负责界面交互设计、视觉规范维护与高保真原型输出。'
    WHERE company_id = v_hq_id AND title = '实验验证员';

    UPDATE employees SET title = '研发总监'
    WHERE company_id = v_hq_id AND title = '技术主管';

    UPDATE employees SET title = '运维工程师'
    WHERE company_id = v_hq_id AND title = '运维与虚拟化工程师';

    UPDATE employees
    SET title = '代码审查工程师',
        department_id = COALESCE(v_qa_dept_id, department_id)
    WHERE company_id = v_hq_id AND title = '代码检查员';

    UPDATE employees SET title = '运营主管'
    WHERE company_id = v_hq_id AND title = '行政运营主管';

    UPDATE employees SET title = '财务专员'
    WHERE company_id = v_hq_id AND title = '财务成本会计';

    UPDATE employees SET title = '知识运营专员'
    WHERE company_id = v_hq_id AND title = '知识手册管理员';

    UPDATE employees SET title = '渠道与客户运营专员'
    WHERE company_id = v_hq_id AND title = '前台接待与飞书联络官';

    -- Replace legacy doc scope tags on employees & handbooks
    UPDATE employees
    SET allowed_doc_scopes = replace(replace(replace(allowed_doc_scopes::text, '"research"', '"product"'), '"lobby"', '"operations"'), '"admin"', '"operations"')::jsonb,
        updated_at = NOW()
    WHERE company_id = v_hq_id
      AND (allowed_doc_scopes::text LIKE '%"research"%' OR allowed_doc_scopes::text LIKE '%"lobby"%' OR allowed_doc_scopes::text LIKE '%"admin"%');

    UPDATE company_handbooks
    SET scope_tag = 'product', updated_at = NOW()
    WHERE company_id = v_hq_id AND scope_tag = 'research';

    -- Re-assign clean, non-colliding desk slots & omb_group_label aligned with new floors
    WITH slotted AS (
      SELECT
        e.id,
        d.floor_no,
        d.name AS dept_name,
        (ROW_NUMBER() OVER (PARTITION BY e.department_id ORDER BY e.code ASC) - 1)::int AS idx
      FROM employees e
      JOIN departments d ON d.id = e.department_id
      WHERE e.company_id = v_hq_id AND e.active = TRUE
    )
    UPDATE employees e
    SET desk_slot = s.floor_no || 'F-' || chr(65 + (s.idx / 4)) || ((s.idx % 4) + 1),
        omb_group_label = s.floor_no || 'F-' || s.dept_name,
        updated_at = NOW()
    FROM slotted s
    WHERE e.id = s.id;

    -- 6. Clean legacy copy across company metadata, projects, templates, workflows, work items, and memories
    UPDATE companies
    SET description = '基于常规互联网公司架构起步的示例公司，支持自由配置部门、岗位与人机混编',
        updated_at = NOW()
    WHERE id = v_hq_id;

    UPDATE projects
    SET name = '数据看板与性能评测平台',
        summary = '覆盖核心业务指标监控、接口压测对比与数据质量溯源交付。',
        updated_at = NOW()
    WHERE company_id = v_hq_id AND code = 'PRJ-001';

    UPDATE projects
    SET summary = replace(summary, '六层虚拟公司三维大楼', '多楼层虚拟公司三维大楼'),
        updated_at = NOW()
    WHERE company_id = v_hq_id AND summary LIKE '%六层%';

    UPDATE employee_templates
    SET name = '产品与数据分析师模板',
        title = '产品经理',
        system_prompt = '梳理产品需求与竞品一手信源，区分官方数字与实测数字，每条结论附链接。',
        allowed_doc_scopes = '["company_handbook","product"]'::jsonb
    WHERE source_company_id = v_hq_id AND (name LIKE '%文献%' OR allowed_doc_scopes::text LIKE '%"research"%');

    UPDATE workflows
    SET description = '每周五自动并行收集产品设计部与研发部进展，运营主管统稿，测试与验收负责人复核打回兜底，最终由总经理批准归档。',
        updated_at = NOW()
    WHERE company_id = v_hq_id AND name = '全公司每周例行周报流程';

    UPDATE workflow_versions v
    SET graph_json = replace(
          replace(
            replace(
              replace(
                replace(v.graph_json::text, '科研部周报采集', '产品设计部周报采集'),
                '汇总科研部本周实验结论与信源清单', '汇总产品设计部本周需求进度、原型交付与核心指标变化'
              ),
              '科研分支', '产品分支'
            ),
            '技术部', '研发部'
          ),
          '人类总监', '总经理'
        )::jsonb
    WHERE EXISTS (
      SELECT 1 FROM workflows wf WHERE wf.id = v.workflow_id AND wf.company_id = v_hq_id
    )
    AND (v.graph_json::text LIKE '%科研%' OR v.graph_json::text LIKE '%人类总监%');

    UPDATE work_items
    SET title = '实现虚拟公司全流程自动运转'
    WHERE company_id = v_hq_id AND title LIKE '%19 岗位%';

    UPDATE work_orders
    SET result_summary = replace(result_summary, '实验验证员', '质量保障部')
    WHERE company_id = v_hq_id AND result_summary LIKE '%实验验证员%';

    UPDATE employee_memories
    SET summary = replace(summary, '实验验证员', '质量保障部')
    WHERE company_id = v_hq_id AND summary LIKE '%实验验证员%';

    -- Clamp any historical meetings to valid floor range
    SELECT COALESCE(MAX(floor_no), 1) INTO v_max_floor FROM departments WHERE company_id = v_hq_id;
    UPDATE employee_meetings
    SET floor_no = LEAST(floor_no, v_max_floor)
    WHERE company_id = v_hq_id AND floor_no > v_max_floor;
  END IF;
END $$;
