import path from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { ensureDefaultIdentityUsers } from '@agenment/identity-auth';
import {
  STARTER_DEPARTMENTS,
  STARTER_POSITIONS,
  formatDepartmentGroupLabel,
  type WorkflowGraph
} from '@agenment/shared';
import { pool, withTx } from './pool.js';
import { runMigrations } from './migrate.js';
import { encryptSecret } from '../lib/crypto.js';

export const WEEKLY_REPORT_GRAPH: WorkflowGraph = {
  nodes: [
    { id: 'n_start', type: 'start', label: '每周五 17:00 触发', x: 60, y: 180, config: {} },
    { id: 'n_fork', type: 'parallel_fork', label: '并行分叉收集部门进展', x: 240, y: 180, config: { branches: ['n_product', 'n_tech'] } },
    {
      id: 'n_product',
      type: 'employee',
      label: '产品设计部周报采集',
      x: 450,
      y: 80,
      config: {
        employeeCode: 'EMP-003',
        deliverableSpec: '汇总产品设计部本周需求进度、原型交付与核心指标变化',
        acceptanceCriteria: ['列出目标完成项', '附原型链接或数据分析报表']
      }
    },
    {
      id: 'n_tech',
      type: 'employee',
      label: '研发部周报采集',
      x: 450,
      y: 280,
      config: {
        employeeCode: 'EMP-008',
        deliverableSpec: '汇总研发部本周上线变更与测试通过率',
        acceptanceCriteria: ['列出上线服务与版本号', '附自动化测试输出']
      }
    },
    { id: 'n_join', type: 'parallel_join', label: '汇合汇总成稿', x: 680, y: 180, config: {} },
    {
      id: 'n_compile',
      type: 'employee',
      label: '运营主管统稿',
      x: 860,
      y: 180,
      config: {
        employeeCode: 'EMP-012',
        deliverableSpec: '按公司周报口径合成完整周报草稿',
        acceptanceCriteria: ['按项目分节', '标题不使用括号备注', '包含下步工作安排']
      }
    },
    {
      id: 'n_review',
      type: 'review',
      label: '质量保障部复核',
      x: 1060,
      y: 180,
      config: {
        reviewerCode: 'EMP-010',
        backToNodeId: 'n_compile',
        maxLoops: 2
      }
    },
    {
      id: 'n_cond',
      type: 'condition',
      label: '是否含对外披露内容',
      x: 1260,
      y: 180,
      config: { conditionExpr: 'containsExternalSummary == true' }
    },
    {
      id: 'n_approve',
      type: 'boss_approval',
      label: '总经理批准发送',
      x: 1460,
      y: 180,
      config: {
        actionType: 'external_message',
        approvalSummary: '确认本周公司周报无误并批准写入飞书周报目录'
      }
    },
    { id: 'n_end', type: 'end', label: '归档入交付物库', x: 1660, y: 180, config: {} }
  ],
  edges: [
    { id: 'e1', source: 'n_start', target: 'n_fork' },
    { id: 'e2', source: 'n_fork', target: 'n_product', conditionLabel: '产品分支' },
    { id: 'e3', source: 'n_fork', target: 'n_tech', conditionLabel: '研发分支' },
    { id: 'e4', source: 'n_product', target: 'n_join' },
    { id: 'e5', source: 'n_tech', target: 'n_join' },
    { id: 'e6', source: 'n_join', target: 'n_compile' },
    { id: 'e7', source: 'n_compile', target: 'n_review' },
    { id: 'e8', source: 'n_review', target: 'n_cond', conditionLabel: '检查通过' },
    { id: 'e9', source: 'n_review', target: 'n_compile', conditionLabel: '打回重做' },
    { id: 'e10', source: 'n_cond', target: 'n_approve', conditionLabel: '含对外披露' },
    { id: 'e12', source: 'n_cond', target: 'n_end', conditionLabel: '内部归档免批' },
    { id: 'e11', source: 'n_approve', target: 'n_end', conditionLabel: '已批准' }
  ]
};

export async function seedDatabase(): Promise<{ primaryCompanyId: string; secondaryCompanyId: string }> {
  await runMigrations();

  const ids = await withTx(async (client) => {
    const existing = await client.query(`SELECT id, slug FROM companies WHERE slug IN ('demo-hq', 'branch-ops')`);
    if (existing.rowCount === 2) {
      const primary = existing.rows.find((r) => r.slug === 'demo-hq')!;
      const secondary = existing.rows.find((r) => r.slug === 'branch-ops')!;
      return { primaryCompanyId: primary.id, secondaryCompanyId: secondary.id };
    }

    // Company 1: 标准互联网公司起步示例（可自由增删部门与编制）
    const c1 = await client.query(
      `INSERT INTO companies (slug, name, description, runtime_adapter, workstation_provider, telemetry_enabled, egress_strict_mode, stale_threshold_sec)
       VALUES ('demo-hq', '虚拟公司总部', '基于常规互联网公司架构起步的示例公司，支持自由配置部门、岗位与人机混编', 'openmausbot', 'pve', FALSE, FALSE, 1800)
       RETURNING id`
    );
    const companyId = c1.rows[0].id as string;

    // Company 2: 第二家独立虚拟公司（用于验证多公司数据彻底隔离）
    const c2 = await client.query(
      `INSERT INTO companies (slug, name, description, runtime_adapter, workstation_provider, telemetry_enabled, egress_strict_mode, stale_threshold_sec)
       VALUES ('branch-ops', '独立运营子公司', '独立核算与独立账本的算力运营虚拟公司，演示多公司隔离', 'openma', 'docker', FALSE, TRUE, 1800)
       RETURNING id`
    );
    const company2Id = c2.rows[0].id as string;

    // Seed Departments for Company 1
    const deptByCode = new Map<string, string>();
    for (const d of STARTER_DEPARTMENTS) {
      const res = await client.query(
        `INSERT INTO departments (company_id, code, name, floor_no, sort_order)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [companyId, d.code, d.name, d.floorNo, d.sortOrder]
      );
      deptByCode.set(d.code, res.rows[0].id);
    }

    // Seed minimal Departments + 2 staff for Company 2 (contiguous floors: 1F Ops, 2F Executive)
    const c2Ops = await client.query(
      `INSERT INTO departments (company_id, code, name, floor_no, sort_order)
       VALUES ($1, 'ops', '算力运维部', 1, 1) RETURNING id`,
      [company2Id]
    );
    const c2Exec = await client.query(
      `INSERT INTO departments (company_id, code, name, floor_no, sort_order)
       VALUES ($1, 'executive', '子公司总经办', 2, 2) RETURNING id`,
      [company2Id]
    );
    const c2Emps = await client.query(
      `INSERT INTO employees (company_id, department_id, code, name, title, role_type, is_human, model_profile, fallback_models, allowed_tools, allowed_doc_scopes, monthly_budget_usd, sensitive_isolated, desk_slot, system_prompt, omb_group_label)
       VALUES
       ($1, $2, 'SUB-001', '赵明远', '子公司总经理', 'boss', TRUE, 'human/director', '[]'::jsonb, '["*"]'::jsonb, '["*"]'::jsonb, 3000, TRUE, '2F-A1', '子公司拍板人', '2F-子公司总经办'),
       ($1, $3, 'SUB-002', '宁算', '运维工程师', 'worker', FALSE, 'codex/gpt-6.2-sol', '["group/moa","zhipu/glm-5.4"]'::jsonb, '["workstation_provision","backup_manage"]'::jsonb, '["company_handbook","infra"]'::jsonb, 200, TRUE, '1F-A1', '负责机房日常巡检与容器调度', '1F-算力运维部')
       RETURNING id, code`,
      [company2Id, c2Exec.rows[0].id, c2Ops.rows[0].id]
    );
    const c2BossId = c2Emps.rows.find((r) => r.code === 'SUB-001')!.id as string;
    const c2OpsEmpId = c2Emps.rows.find((r) => r.code === 'SUB-002')!.id as string;

    // Default approval policies for Company 2
    await client.query(
      `INSERT INTO approval_policies (company_id, action_type, display_name, description, require_boss_approval, auto_reject_after_min)
       VALUES
       ($1, 'external_message', '对外发送邮件与外部消息', '向外部发送消息与邮件前，强制暂停等待子公司总经理批准。', TRUE, 1440),
       ($1, 'code_merge', '合并生产分支代码', '合入主干分支或触发生产发布前，强制等待子公司总经理批准。', TRUE, 720),
       ($1, 'spend_money', '付费采购与额度扩容', '任何涉及直接花钱或资源采购的动作，强制等待子公司总经理批准。', TRUE, 1440)`,
      [company2Id]
    );

    // Seed starter internet company positions for Company 1
    const deptMetaByCode = new Map(STARTER_DEPARTMENTS.map((d) => [d.code, d]));
    const empByCode = new Map<string, string>();
    for (const p of STARTER_POSITIONS) {
      const deptMeta = deptMetaByCode.get(p.departmentCode as (typeof STARTER_DEPARTMENTS)[number]['code'])!;
      const res = await client.query(
        `INSERT INTO employees (
           company_id, department_id, code, name, title, role_type, is_human,
           model_profile, fallback_models, allowed_tools, allowed_doc_scopes,
           monthly_budget_usd, sensitive_isolated, desk_slot, system_prompt, omb_group_label
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16)
         RETURNING id`,
        [
          companyId,
          deptByCode.get(p.departmentCode)!,
          p.code,
          p.name,
          p.title,
          p.roleType,
          p.isHuman,
          p.modelProfile,
          JSON.stringify(p.fallbackModels),
          JSON.stringify(p.allowedTools),
          JSON.stringify(p.allowedDocScopes),
          p.monthlyBudgetUsd,
          p.sensitiveIsolated,
          p.deskSlot,
          p.systemPrompt,
          formatDepartmentGroupLabel(deptMeta.floorNo, deptMeta.name)
        ]
      );
      empByCode.set(p.code, res.rows[0].id);
    }

    // Wire reporting lines
    for (const p of STARTER_POSITIONS) {
      if (p.managerCode) {
        await client.query(`UPDATE employees SET manager_id = $1 WHERE id = $2`, [
          empByCode.get(p.managerCode)!,
          empByCode.get(p.code)!
        ]);
      }
    }

    // Seed Employee Templates
    await client.query(
      `INSERT INTO employee_templates (source_company_id, name, title, role_type, system_prompt, model_profile, fallback_models, skills, allowed_tools, allowed_doc_scopes, default_budget_usd)
       VALUES
       ($1, '标准后端工程师模板', '后端工程师', 'worker', '专注接口契约、事务一致性与自动化测试，提交必须附实测日志。', 'codex/gpt-6.2-sol', '["group/moa","zhipu/glm-5.4"]'::jsonb, '["postgresql","fastify","tdd"]'::jsonb, '["code_edit","sql_migrate","shell_sandbox","deliverable_upload"]'::jsonb, '["company_handbook","engineering"]'::jsonb, 240),
       ($1, '独立测试与验收工程师模板', '测试工程师', 'reviewer', '独立验收交付证据，绝不替施工者修改产物，打回必须沉淀公司手册条款。', 'group/subagent', '["codex/gpt-6.2-sol","group/moa"]'::jsonb, '["evidence-audit","regression-verify"]'::jsonb, '["review_evidence","deliverable_verify","handbook_append"]'::jsonb, '["company_handbook","deliverables"]'::jsonb, 220),
       ($1, '产品与数据分析师模板', '产品经理', 'worker', '梳理产品需求与竞品一手信源，区分官方数字与实测数字，每条结论附链接。', 'minimax-cn/DeepSeek-Flash', '["group/subfree","group/moa"]'::jsonb, '["product-spec","data-analysis"]'::jsonb, '["web_search","doc_summarize","deliverable_upload"]'::jsonb, '["company_handbook","product"]'::jsonb, 160)`,
      [companyId]
    );

    // Seed Company Handbooks (Shared Layer)
    const hb1 = await client.query(
      `INSERT INTO company_handbooks (company_id, category, title, content, auto_captured)
       VALUES
       ($1, '交付铁律', '无证据不进检查与异岗复核规范', '所有工单提交检查前必须至少附带一条可核验的测试输出、文件路径、链接或数据出处；检查员必须与施工者岗位不同，且只查不改。', FALSE),
       ($1, '写作与口径', '文档标题规范与数据双栏口径', '所有对外与内部文档的各级标题一律不使用括号添加备注；涉及技术选型与性能对比时，官方数字与实测数字必须分栏标明。', FALSE),
       ($1, '打回沉淀', '工位虚拟化脚本须附回滚验证命令', '上次因运维脚本缺少回滚实测证据被打回：后续所有虚拟化与部署交付物必须附带一键回滚验证日志，派活时自动提醒施工者。', TRUE)
       RETURNING id`,
      [companyId]
    );

    // Seed Approval Policies
    await client.query(
      `INSERT INTO approval_policies (company_id, action_type, display_name, description, require_boss_approval, auto_reject_after_min)
       VALUES
       ($1, 'external_message', '对外发送邮件与外部消息', '向外部客户、合作方或公开群发送消息与邮件前，强制暂停等待总经理批准。', TRUE, 1440),
       ($1, 'code_merge', '合并生产分支代码', '合入主干分支或触发生产发布前，强制等待总经理批准。', TRUE, 720),
       ($1, 'spend_money', '付费采购与额度扩容', '任何涉及直接花钱、新增付费 API 或云资源采购的动作，强制等待总经理批准。', TRUE, 1440)`,
      [companyId]
    );

    // Seed Workstation Instances (1 shared + sensitive isolated)
    const wsShared = await client.query(
      `INSERT INTO workstation_instances (company_id, provider, instance_ref, isolation_mode, status, endpoint_url, metadata_json)
       VALUES ($1, 'pve', 'pve-lxc-demo-hq-shared', 'shared_company', 'running', 'pve://pve-node-01/lxc/pve-lxc-demo-hq-shared', '{"node":"pve-node-01","cpu_quota":16,"memory_gb":32}'::jsonb)
       RETURNING id`,
      [companyId]
    );
    await client.query(
      `INSERT INTO workstation_instances (company_id, provider, instance_ref, isolation_mode, dedicated_employee_id, status, endpoint_url, metadata_json)
       VALUES
       ($1, 'pve', 'pve-lxc-demo-hq-emp-009', 'dedicated_sensitive', $2, 'running', 'pve://pve-node-01/lxc/pve-lxc-demo-hq-emp-009', '{"node":"pve-node-01","reason":"运维工程师敏感隔离"}'::jsonb),
       ($1, 'pve', 'pve-lxc-demo-hq-emp-011', 'dedicated_sensitive', $3, 'running', 'pve://pve-node-01/lxc/pve-lxc-demo-hq-emp-011', '{"node":"pve-node-01","reason":"代码与安全审计员敏感隔离"}'::jsonb),
       ($1, 'pve', 'pve-lxc-demo-hq-emp-013', 'dedicated_sensitive', $4, 'running', 'pve://pve-node-01/lxc/pve-lxc-demo-hq-emp-013', '{"node":"pve-node-01","reason":"财务专员敏感隔离"}'::jsonb)`,
      [companyId, empByCode.get('EMP-009')!, empByCode.get('EMP-011')!, empByCode.get('EMP-013')!]
    );

    // Seed Weekly Report Workflow (Published after dry-run passed)
    const wfToken = `wf_${crypto.randomBytes(8).toString('hex')}`;
    const wfRes = await client.query(
      `INSERT INTO workflows (company_id, name, description, trigger_type, trigger_config, webhook_token, status, current_version_no, last_dry_run_passed)
       VALUES ($1, '全公司每周例行周报流程', '每周五自动并行收集产品设计部与研发部进展，运营主管统稿，测试与验收负责人复核打回兜底，最终由总经理批准归档。', 'schedule', '{"cron":"0 17 * * 5","timezone":"Asia/Shanghai"}'::jsonb, $2, 'published', 1, TRUE)
       RETURNING id`,
      [companyId, wfToken]
    );
    const workflowId = wfRes.rows[0].id as string;

    const wfvRes = await client.query(
      `INSERT INTO workflow_versions (workflow_id, version_no, graph_json, change_note, dry_run_passed, dry_run_report, created_by)
       VALUES ($1, 1, $2::jsonb, '初始上线版本，含假数据试运行报告', TRUE, '{"mode":"dry_run","passed":true,"stepsExecuted":10,"loopsTested":1,"summary":"假数据试运行通过：并行分支汇合、检查打回回路与总经理批准节点全部验证正常"}'::jsonb, $3)
       RETURNING id`,
      [workflowId, JSON.stringify(WEEKLY_REPORT_GRAPH), empByCode.get('EMP-002')!]
    );
    await client.query(`UPDATE workflows SET published_version_id = $1 WHERE id = $2`, [wfvRes.rows[0].id, workflowId]);

    // Seed Schedules (including an intentional overlap on Friday for EMP-012 to showcase conflict detection)
    await client.query(
      `INSERT INTO schedules (company_id, employee_id, title, cron_expr, day_of_week, start_minute, end_minute, workflow_id)
       VALUES
       ($1, $2, '每周例行周报统稿', '0 17 * * 5', 5, 1020, 1080, $6),
       ($1, $2, '周五运营预算对账会', '30 17 * * 5', 5, 1050, 1110, NULL),
       ($1, $3, '每日核心产品指标与竞品动态早报', '30 8 * * *', 0, 510, 540, NULL),
       ($1, $4, '每日整机快照备份核验', '0 2 * * *', 0, 120, 150, NULL),
       ($1, $5, '每周成本账与预算红线巡检', '0 10 * * 1', 1, 600, 660, NULL)`,
      [
        companyId,
        empByCode.get('EMP-012')!,
        empByCode.get('EMP-005')!,
        empByCode.get('EMP-009')!,
        empByCode.get('EMP-013')!,
        workflowId
      ]
    );

    // Seed Sample Work Orders across states
    const dueSoon = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
    const wo1 = await client.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, status, source_type, dispatcher_id, assignee_id, reviewer_id,
         idempotency_key, runtime_adapter, runtime_task_ref, reject_count, cost_usd, duration_sec,
         result_summary, process_trace, started_at, completed_at, last_heartbeat_at
       ) VALUES (
         $1, 'WO-2026-001', '完成核心接口压测与性能基线报告',
         '给研发部安排一下核心接口压测，明天前交带实测对比的报告。',
         '输出包含官方标称与本机实测分栏对比的压测报告与原始日志', $2,
         '["报告含官方数字与实测数字分栏表","附完整压测命令输出日志","P99 延迟低于 350ms"]'::jsonb,
         TRUE, 'delivered', 'ad_hoc', $3, $4, $5,
         'seed-wo-2026-001', 'openmausbot', 'maus_seed_001', 0, 0.4280, 1420,
         '已完成 200 并发压测，P99 为 218ms，官方与实测分栏报告已过检入库。',
         '[{"step":"dispatch","detail":"注入 3 条公司手册规则"},{"step":"execute","detail":"执行 200 并发压测并采样"},{"step":"review","detail":"测试与验收负责人一次核验通过"}]'::jsonb,
         NOW() - INTERVAL '3 hours', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '3 minutes'
       ) RETURNING id`,
      [companyId, dueSoon, empByCode.get('EMP-006')!, empByCode.get('EMP-008')!, empByCode.get('EMP-010')!]
    );

    const wo2 = await client.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, status, source_type, dispatcher_id, assignee_id, reviewer_id,
         target_resource_uri, idempotency_key, runtime_adapter, runtime_task_ref, reject_count,
         cost_usd, duration_sec, result_summary, started_at, last_heartbeat_at
       ) VALUES (
         $1, 'WO-2026-002', '升级三维大楼事件回放组件',
         '把 3D 大楼工位状态改成严格绑定账本事件，超期自动变灰。',
         '交付前端 Three.js 状态映射组件与单测证据', $2,
         '["每个视觉状态对应账本 seq","超过阈值变灰并标注状态未知","通过前端构建与渲染核验"]'::jsonb,
         TRUE, 'in_progress', 'ad_hoc', $3, $4, $5,
         'apps/web/src/components/Building3DView.tsx', 'seed-wo-2026-002', 'openmausbot', 'maus_seed_002', 0,
         0.3120, 620, '', NOW() - INTERVAL '25 minutes', NOW() - INTERVAL '1 minute'
       ) RETURNING id`,
      [companyId, dueSoon, empByCode.get('EMP-006')!, empByCode.get('EMP-007')!, empByCode.get('EMP-011')!]
    );

    const wo3 = await client.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, status, source_type, dispatcher_id, assignee_id, reviewer_id,
         idempotency_key, runtime_adapter, runtime_task_ref, reject_count, cost_usd, duration_sec,
         result_summary, started_at, last_heartbeat_at
       ) VALUES (
         $1, 'WO-2026-003', '对比 OpenMausBot 与 OpenMA 沙箱切换性能',
         '对比两套 Apache-2.0 执行底座的协议接口和本机实测延迟。',
         '输出协议映射矩阵与同场实测结果表', $2,
         '["覆盖派活查状态取结果查用量四接口","附同场实测延迟日志"]'::jsonb,
         TRUE, 'in_review', 'ad_hoc', $3, $4, $5,
         'seed-wo-2026-003', 'openmausbot', 'maus_seed_003', 1, 0.5640, 1890,
         '已完成两套底座同场实测，已附压测输出等待质量保障部复核。', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 minutes'
       ) RETURNING id`,
      [companyId, dueSoon, empByCode.get('EMP-003')!, empByCode.get('EMP-005')!, empByCode.get('EMP-010')!]
    );

    const wo4 = await client.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, status, source_type, dispatcher_id, assignee_id, reviewer_id,
         idempotency_key, reject_count, cost_usd, duration_sec, last_heartbeat_at
       ) VALUES (
         $1, 'WO-2026-004', '向外部合作方发送产品技术方案文档',
         '把新版产品技术方案文档发给外部合作单位评审。',
         '发送外部邮件并归档回执', $2,
         '["总经理批准对外发送","附发送回执"]'::jsonb,
         TRUE, 'waiting_approval', 'feishu', $3, $4, $5,
         'seed-wo-2026-004', 0, 0.0890, 210, NOW() - INTERVAL '4 minutes'
       ) RETURNING id`,
      [companyId, dueSoon, empByCode.get('EMP-002')!, empByCode.get('EMP-014')!, empByCode.get('EMP-011')!]
    );

    const wo5 = await client.query(
      `INSERT INTO work_orders (
         company_id, code, title, raw_request, deliverable_spec, due_at, acceptance_criteria,
         acceptance_locked, status, source_type, dispatcher_id, assignee_id, reviewer_id,
         idempotency_key, reject_count, cost_usd, duration_sec, last_heartbeat_at
       ) VALUES (
         $1, 'WO-2026-005', '梳理下季度算力节点扩容清单',
         '帮忙整理一下下季度扩容清单。',
         '', NULL, '[]'::jsonb,
         FALSE, 'need_clarify', 'voice', $2, NULL, NULL,
         'seed-wo-2026-005', 0, 0, 0, NOW() - INTERVAL '5 minutes'
       ) RETURNING id`,
      [companyId, empByCode.get('EMP-002')!]
    );
    await client.query(
      `UPDATE work_orders SET clarification_questions = $1::jsonb WHERE id = $2`,
      [JSON.stringify(['请明确交付物格式（表格清单还是采购方案）', '请明确截止日期', '请明确验收标准（例如需覆盖哪些机柜与预算上限）']), wo5.rows[0].id]
    );

    // Seed Evidences for WO-1 and WO-3
    await client.query(
      `INSERT INTO work_order_evidences (company_id, work_order_id, submitted_by, evidence_type, title, uri_or_path, content_excerpt, checksum_sha256)
       VALUES
       ($1, $2, $3, 'test_output', '200 并发压测实测输出', 'logs://bench/wo-2026-001.log', 'requests=2000 errors=0 p50=74ms p99=218ms', $6),
       ($1, $4, $5, 'data_source', 'OpenMausBot 与 OpenMA 同场实测记录', 'logs://bench/wo-2026-003.json', 'openmausbot_avg=14.2ms openma_avg=21.6ms switch_downtime=0ms', $7)`,
      [
        companyId,
        wo1.rows[0].id,
        empByCode.get('EMP-008')!,
        wo3.rows[0].id,
        empByCode.get('EMP-005')!,
        crypto.createHash('sha256').update('wo-2026-001-evidence').digest('hex'),
        crypto.createHash('sha256').update('wo-2026-003-evidence').digest('hex')
      ]
    );

    // Seed Review & Deliverable for WO-1
    await client.query(
      `INSERT INTO work_order_reviews (company_id, work_order_id, reviewer_id, decision, comments)
       VALUES ($1, $2, $3, 'approved', '压测日志与分栏口径核验通过，满足全部三项验收标准。')`,
      [companyId, wo1.rows[0].id, empByCode.get('EMP-010')!]
    );
    await client.query(
      `INSERT INTO deliverables (company_id, work_order_id, producer_id, title, artifact_type, version, storage_uri, content_preview, checksum_sha256, reviewed, reviewer_id)
       VALUES ($1, $2, $3, '核心接口压测与性能基线报告 v1', 'report', 1, 'deliverables://demo-hq/WO-2026-001/report-v1.md', '官方标称 P99 300ms，本机 200 并发实测 P99 218ms，错误率 0%。', $4, TRUE, $5)`,
      [
        companyId,
        wo1.rows[0].id,
        empByCode.get('EMP-008')!,
        crypto.createHash('sha256').update('wo-2026-001-deliverable').digest('hex'),
        empByCode.get('EMP-010')!
      ]
    );

    // Seed Active Resource Lock for WO-2
    await client.query(
      `INSERT INTO resource_locks (company_id, resource_uri, work_order_id, holder_employee_id, base_version, status)
       VALUES ($1, 'apps/web/src/components/Building3DView.tsx', $2, $3, 'git:main@v1', 'active')`,
      [companyId, wo2.rows[0].id, empByCode.get('EMP-007')!]
    );

    // Seed Active Compute Allocation for WO-2
    await client.query(
      `INSERT INTO compute_allocations (company_id, lease_id, instance_id, employee_id, work_order_id, cpu_cores, memory_mb, status)
       VALUES ($1, 'pve_lease_seed_002', $2, $3, $4, 4, 4096, 'allocated')`,
      [companyId, wsShared.rows[0].id, empByCode.get('EMP-007')!, wo2.rows[0].id]
    );

    // Seed Pending Approval for WO-4
    const policyExt = await client.query(
      `SELECT id FROM approval_policies WHERE company_id = $1 AND action_type = 'external_message'`,
      [companyId]
    );
    await client.query(
      `INSERT INTO approval_requests (company_id, policy_id, action_type, work_order_id, requester_id, summary, payload_json, status, pushed_channels)
       VALUES ($1, $2, 'external_message', $3, $4, '渠道与客户运营专员申请向合作单位发送《产品技术方案文档》邮件', '{"recipient":"partner@example.com","subject":"产品技术方案评审稿"}'::jsonb, 'pending', '["feishu_card","mobile_push"]'::jsonb)`,
      [companyId, policyExt.rows[0].id, wo4.rows[0].id, empByCode.get('EMP-014')!]
    );

    // Seed Open Escalation (Stuck employee demo - EMP-009 permission request independent of EMP-007's WO-2026-002)
    await client.query(
      `INSERT INTO escalations (company_id, employee_id, work_order_id, reason_type, severity, message, status, notified_channels)
       VALUES ($1, $2, NULL, 'permission_request', 'high', '运维工程师申请访问虚拟化集群只读指标令牌，已暂停等待总经理授权。', 'open', '["feishu_alert","web_realtime"]'::jsonb)`,
      [companyId, empByCode.get('EMP-009')!]
    );

    // Seed Employee Memories
    await client.query(
      `INSERT INTO employee_memories (company_id, employee_id, memory_type, work_order_id, summary, lesson)
       VALUES
       ($1, $2, 'work_done', $3, '一次通过完成核心接口压测报告交付，耗时 1420 秒。', '压测交付附带原始命令行日志可大幅缩短复核时间。'),
       ($1, $4, 'rejection_lesson', $5, '首版底座对比缺少本机实测延迟分布，被质量保障部打回补充。', '选型对比必须官方数字与实测数字分栏标明，绝不能只贴文档结论。')`,
      [companyId, empByCode.get('EMP-008')!, wo1.rows[0].id, empByCode.get('EMP-005')!, wo3.rows[0].id]
    );

    // Seed Work Items (all 4 types + complete 1:1 linkage for all 5 seeded work orders)
    await client.query(
      `INSERT INTO work_items (company_id, item_type, title, description, status, priority, owner_id, department_id, work_order_id, position)
       VALUES
       ($1, 'goal', '实现虚拟公司全流程自动运转', '编制、工单、工作流、账本四套控制面全部落地并可一键私有化部署。', 'in_progress', 'urgent', $2, $7, NULL, 1),
       ($1, 'event', '周五 17:00 全公司例行周报发版窗口', '自动触发每周例行周报工作流，由总经理批准后同步飞书。', 'backlog', 'medium', $3, $8, NULL, 1),
       ($1, 'task', '核对机房虚拟化隔离实例配额', '确认运维、安全审计与财务独立容器内存上限设置正确。', 'in_progress', 'high', $4, $9, NULL, 2),
       ($1, 'work_order', '升级三维大楼事件回放组件', '与工单 WO-2026-002 状态联动。', 'in_progress', 'high', $5, $9, $10, 3),
       ($1, 'work_order', '对比 OpenMausBot 与 OpenMA 沙箱切换性能', '与工单 WO-2026-003 状态联动，待检查。', 'in_review', 'high', $6, $11, $12, 1),
       ($1, 'work_order', '向外部合作方发送产品技术方案文档', '与工单 WO-2026-004 状态联动，等待总经理批准。', 'blocked', 'urgent', $13, $8, $14, 1),
       ($1, 'work_order', '完成核心接口压测与性能基线报告', '与工单 WO-2026-001 状态联动，已过检交付。', 'done', 'medium', $15, $9, $16, 1),
       ($1, 'work_order', '梳理下季度算力节点扩容清单', '与工单 WO-2026-005 状态联动，待澄清交付要素。', 'backlog', 'high', $17, $7, $18, 2)`,
      [
        companyId,
        empByCode.get('EMP-001')!,
        empByCode.get('EMP-012')!,
        empByCode.get('EMP-009')!,
        empByCode.get('EMP-007')!,
        empByCode.get('EMP-005')!,
        deptByCode.get('executive')!,
        deptByCode.get('operations')!,
        deptByCode.get('tech')!,
        wo2.rows[0].id,
        deptByCode.get('product')!,
        wo3.rows[0].id,
        empByCode.get('EMP-014')!,
        wo4.rows[0].id,
        empByCode.get('EMP-008')!,
        wo1.rows[0].id,
        empByCode.get('EMP-002')!,
        wo5.rows[0].id
      ]
    );

    // Seed Cost Records (aligned 1:1 with work_orders.cost_usd + workflow record)
    await client.query(
      `INSERT INTO cost_records (company_id, employee_id, department_id, work_order_id, workflow_id, provider, model_requested, model_actual, fallback_used, prompt_tokens, completion_tokens, cost_usd, latency_ms)
       VALUES
       ($1, $2, $6, $9, NULL, 'openrouter', 'codex/gpt-6.2-sol', 'codex/gpt-6.2-sol', FALSE, 42000, 18000, 0.4280, 1820),
       ($1, $3, $6, $10, NULL, 'openrouter', 'codex/gpt-6.1-terra', 'codex/gpt-6.1-terra', FALSE, 31000, 14500, 0.3120, 1650),
       ($1, $4, $7, $11, NULL, 'openrouter', 'codex/gpt-6.3-astra', 'group/moa', TRUE, 54000, 22000, 0.5640, 2940),
       ($1, $13, $8, $14, NULL, 'openrouter', 'group/subfree', 'group/subfree', FALSE, 9200, 3800, 0.0890, 740),
       ($1, $5, $8, NULL, $12, 'openrouter', 'zhipu/glm-5.4', 'zhipu/glm-5.4', FALSE, 18500, 6200, 0.0420, 910)`,
      [
        companyId,
        empByCode.get('EMP-008')!,
        empByCode.get('EMP-007')!,
        empByCode.get('EMP-005')!,
        empByCode.get('EMP-012')!,
        deptByCode.get('tech')!,
        deptByCode.get('product')!,
        deptByCode.get('operations')!,
        wo1.rows[0].id,
        wo2.rows[0].id,
        wo3.rows[0].id,
        workflowId,
        empByCode.get('EMP-014')!,
        wo4.rows[0].id
      ]
    );

    // Seed Encrypted Secrets & Grants
    const enc1 = encryptSecret('demo-openrouter-placeholder-do-not-use');
    const enc2 = encryptSecret('demo-pve-placeholder-do-not-use');
    const sec1 = await client.query(
      `INSERT INTO secrets (company_id, name, description, encrypted_value, iv, auth_tag, created_by)
       VALUES ($1, 'OPENROUTER_ENTERPRISE_KEY', '统一模型网关 OpenRouter 企业令牌', $2, $3, $4, $5) RETURNING id`,
      [companyId, enc1.encryptedValue, enc1.iv, enc1.authTag, empByCode.get('EMP-001')!]
    );
    const sec2 = await client.query(
      `INSERT INTO secrets (company_id, name, description, encrypted_value, iv, auth_tag, created_by)
       VALUES ($1, 'PVE_API_TOKEN', '虚拟化集群 Proxmox VE 工位调度令牌', $2, $3, $4, $5) RETURNING id`,
      [companyId, enc2.encryptedValue, enc2.iv, enc2.authTag, empByCode.get('EMP-001')!]
    );
    await client.query(
      `INSERT INTO secret_grants (secret_id, employee_id, granted_by)
       VALUES ($1, $3, $5), ($2, $4, $5)`,
      [sec1.rows[0].id, sec2.rows[0].id, empByCode.get('EMP-006')!, empByCode.get('EMP-009')!, empByCode.get('EMP-001')!]
    );

    // Seed Event Ledger (drives real 3D building visual states; note EMP-004 has an intentionally stale heartbeat > 1800s so 3D shows real unknown_stale gray state)
    const nowEvents: Array<[string, string, string, string, Record<string, unknown>, string]> = [
      ['company.initialized', empByCode.get('EMP-001')!, 'company', companyId, { positions: STARTER_POSITIONS.length, handbookId: hb1.rows[0].id }, '10 minutes'],
      ['work_order.delivered', empByCode.get('EMP-008')!, 'work_order', wo1.rows[0].id, { code: 'WO-2026-001', reviewer: 'EMP-010' }, '5 minutes'],
      ['work_order.in_progress', empByCode.get('EMP-007')!, 'work_order', wo2.rows[0].id, { code: 'WO-2026-002', desk: '3F-A2' }, '1 minute'],
      ['work_order.in_review', empByCode.get('EMP-005')!, 'work_order', wo3.rows[0].id, { code: 'WO-2026-003', reviewer: 'EMP-010' }, '2 minutes'],
      ['work_order.review_assigned', empByCode.get('EMP-010')!, 'work_order', wo3.rows[0].id, { code: 'WO-2026-003' }, '2 minutes'],
      ['approval.requested', empByCode.get('EMP-014')!, 'work_order', wo4.rows[0].id, { code: 'WO-2026-004', actionType: 'external_message' }, '3 minutes'],
      ['escalation.raised', empByCode.get('EMP-009')!, 'employee', empByCode.get('EMP-009')!, { reasonType: 'permission_request' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-001')!, 'employee', empByCode.get('EMP-001')!, { status: 'online' }, '1 minute'],
      ['employee.heartbeat', empByCode.get('EMP-002')!, 'employee', empByCode.get('EMP-002')!, { status: 'online' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-003')!, 'employee', empByCode.get('EMP-003')!, { status: 'online' }, '2 minutes'],
      // EMP-004 last seen 95 minutes ago -> strictly derived as stale/unknown gray in 3D view
      ['employee.heartbeat', empByCode.get('EMP-004')!, 'employee', empByCode.get('EMP-004')!, { status: 'stale_demo' }, '95 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-005')!, 'employee', empByCode.get('EMP-005')!, { status: 'online' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-006')!, 'employee', empByCode.get('EMP-006')!, { status: 'online' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-011')!, 'employee', empByCode.get('EMP-011')!, { status: 'online' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-012')!, 'employee', empByCode.get('EMP-012')!, { status: 'online' }, '2 minutes'],
      ['employee.heartbeat', empByCode.get('EMP-013')!, 'employee', empByCode.get('EMP-013')!, { status: 'online' }, '2 minutes']
    ];

    for (const [eventType, actorId, entityType, entityId, payload, ago] of nowEvents) {
      await client.query(
        `INSERT INTO event_ledger (company_id, event_type, actor_id, entity_type, entity_id, payload_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW() - $7::interval)`,
        [companyId, eventType, actorId, entityType, entityId, JSON.stringify(payload), ago]
      );
    }

    // Seed initial projects for Company 1 & Company 2 and link seeded work orders/items/deliverables
    const prj1 = await client.query(
      `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
       VALUES ($1, 'PRJ-001', '数据看板与性能评测平台', '覆盖核心业务指标监控、接口压测对比与数据质量溯源交付。', 'active', '#10e898', $2, NOW() + INTERVAL '28 days')
       ON CONFLICT (company_id, code) DO UPDATE SET updated_at = NOW() RETURNING id`,
      [companyId, empByCode.get('EMP-003')!]
    );
    const prj2 = await client.query(
      `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
       VALUES ($1, 'PRJ-002', '三维协同办公可视化引擎', '打造多楼层虚拟公司三维大楼、四道质量闸门流水线、异步用量对账与实时多岗协同。', 'active', '#ff3b8d', $2, NOW() + INTERVAL '14 days')
       ON CONFLICT (company_id, code) DO UPDATE SET updated_at = NOW() RETURNING id`,
      [companyId, empByCode.get('EMP-006')!]
    );
    const prj3 = await client.query(
      `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
       VALUES ($1, 'PRJ-003', '算力虚拟化与执行底座调度', '推进容器化隔离工位、执行底座切换实测、算力扩容清单与权限管控。', 'active', '#38bdf8', $2, NOW() + INTERVAL '21 days')
       ON CONFLICT (company_id, code) DO UPDATE SET updated_at = NOW() RETURNING id`,
      [companyId, empByCode.get('EMP-002')!]
    );
    const prj4 = await client.query(
      `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
       VALUES ($1, 'PRJ-004', '公司运营与日常协同体系', '完善例行周报工作流、对外发信批准线、成本账监控与全员共享手册沉淀。', 'active', '#fbbf24', $2, NOW() + INTERVAL '30 days')
       ON CONFLICT (company_id, code) DO UPDATE SET updated_at = NOW() RETURNING id`,
      [companyId, empByCode.get('EMP-012')!]
    );
    await client.query(
      `INSERT INTO projects (company_id, code, name, summary, status, accent_color, lead_employee_id, target_date)
       VALUES ($1, 'SUB-PRJ-001', '算力集群运维与纳管', '负责算力服务器巡检、虚拟化实例调度与安全隔离保障。', 'active', '#38bdf8', $2, NOW() + INTERVAL '30 days')
       ON CONFLICT (company_id, code) DO NOTHING`,
      [company2Id, c2BossId]
    );
    await client.query(`UPDATE work_orders SET project_id = $2 WHERE id = $1`, [wo1.rows[0].id, prj1.rows[0].id]);
    await client.query(`UPDATE work_orders SET project_id = $2 WHERE id = $1`, [wo2.rows[0].id, prj2.rows[0].id]);
    await client.query(`UPDATE work_orders SET project_id = $2 WHERE id IN ($1, $3)`, [wo3.rows[0].id, prj3.rows[0].id, wo5.rows[0].id]);
    await client.query(`UPDATE work_orders SET project_id = $2 WHERE id = $1`, [wo4.rows[0].id, prj4.rows[0].id]);
    await client.query(`UPDATE work_items wi SET project_id = w.project_id FROM work_orders w WHERE wi.work_order_id = w.id AND wi.company_id = $1`, [companyId]);
    await client.query(`UPDATE work_items SET project_id = $2 WHERE company_id = $1 AND project_id IS NULL AND item_type = 'goal'`, [companyId, prj2.rows[0].id]);
    await client.query(`UPDATE work_items SET project_id = $2 WHERE company_id = $1 AND project_id IS NULL AND item_type = 'event'`, [companyId, prj4.rows[0].id]);
    await client.query(`UPDATE work_items SET project_id = $2 WHERE company_id = $1 AND project_id IS NULL AND item_type = 'task'`, [companyId, prj3.rows[0].id]);
    await client.query(`UPDATE deliverables d SET project_id = w.project_id FROM work_orders w WHERE d.work_order_id = w.id AND d.company_id = $1`, [companyId]);

    // Seed initial ledger events for Company 2 too
    await client.query(
      `INSERT INTO event_ledger (company_id, event_type, actor_id, entity_type, entity_id, payload_json, created_at)
       VALUES
       ($1::uuid, 'company.initialized', $2::uuid, 'company', $1::text, '{"note":"独立子公司初始化","floors":2}'::jsonb, NOW() - INTERVAL '5 minutes'),
       ($1::uuid, 'employee.heartbeat', $2::uuid, 'employee', $2::text, '{"status":"online"}'::jsonb, NOW() - INTERVAL '1 minute'),
       ($1::uuid, 'employee.heartbeat', $3::uuid, 'employee', $3::text, '{"status":"online"}'::jsonb, NOW() - INTERVAL '2 minutes')`,
      [company2Id, c2BossId, c2OpsEmpId]
    );

    // Seed explicit project_members & default multi-level approval chains for Company 1 & Company 2
    await client.query(
      `INSERT INTO project_members (project_id, employee_id, project_role)
       SELECT p.id, p.lead_employee_id, 'lead' FROM projects p
       WHERE p.company_id IN ($1, $2) AND p.lead_employee_id IS NOT NULL
       ON CONFLICT (project_id, employee_id) DO NOTHING`,
      [companyId, company2Id]
    );
    await client.query(
      `INSERT INTO project_members (project_id, employee_id, project_role)
       SELECT DISTINCT w.project_id, w.assignee_id, 'member' FROM work_orders w
       WHERE w.company_id IN ($1, $2) AND w.project_id IS NOT NULL AND w.assignee_id IS NOT NULL
       ON CONFLICT (project_id, employee_id) DO NOTHING`,
      [companyId, company2Id]
    );
    await client.query(
      `INSERT INTO approval_chains (company_id, name, action_type, min_amount_usd, steps_json, priority)
       SELECT c.id, ch.name, ch.action_type, ch.min_amount_usd, ch.steps_json::jsonb, ch.priority
       FROM companies c
       CROSS JOIN (
         VALUES
           ('代码合并双级审批链', 'code_merge', 0::numeric, '[{"stepOrder":1,"label":"安全与代码审计复核","approverType":"security_auditor"},{"stepOrder":2,"label":"总经理终审放行","approverType":"boss"}]', 10),
           ('大额采购与扩容多级审批链', 'spend_money', 0::numeric, '[{"stepOrder":1,"label":"部门主管预算初审","approverType":"dept_manager"},{"stepOrder":2,"label":"总经理财务终审","approverType":"boss"}]', 10),
           ('对外发信审批链', 'external_message', 0::numeric, '[{"stepOrder":1,"label":"总经理对外发送批准","approverType":"boss"}]', 10)
       ) AS ch(name, action_type, min_amount_usd, steps_json, priority)
       WHERE c.id IN ($1, $2)
         AND NOT EXISTS (SELECT 1 FROM approval_chains ex WHERE ex.company_id = c.id AND ex.action_type = ch.action_type)`,
      [companyId, company2Id]
    );

    console.log(`[seed] seeded demo-hq (${companyId}) with ${STARTER_POSITIONS.length} starter positions and branch-ops (${company2Id})`);
    return { primaryCompanyId: companyId, secondaryCompanyId: company2Id };
  });

  await ensureDefaultIdentityUsers(pool);
  return ids;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  seedDatabase()
    .then(() => pool.end())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
