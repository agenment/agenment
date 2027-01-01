export * from './building.js';
export * from './labels.js';

export type RoleType = 'boss' | 'manager' | 'worker' | 'reviewer';

export type WorkOrderStatus =
  | 'intake'
  | 'need_clarify'
  | 'dispatched'
  | 'in_progress'
  | 'waiting_approval'
  | 'escalated'
  | 'in_review'
  | 'delivered'
  | 'rejected';

export type WorkItemType = 'task' | 'event' | 'goal' | 'work_order';

export type WorkItemStatus = 'backlog' | 'in_progress' | 'in_review' | 'blocked' | 'done';

export type WorkflowNodeType =
  | 'start'
  | 'employee'
  | 'parallel_fork'
  | 'parallel_join'
  | 'condition'
  | 'review'
  | 'boss_approval'
  | 'end';

export type RuntimeAdapterName = 'openmausbot' | 'openma';

export type WorkstationProviderName = 'pve' | 'docker' | 'local-sandbox';

export type VisualDeskState =
  | 'working'
  | 'in_review'
  | 'waiting_approval'
  | 'stuck_escalated'
  | 'idle'
  | 'unknown_stale';

export type EscalationReasonType =
  | 'question'
  | 'permission_request'
  | 'model_error'
  | 'timeout';

export type EvidenceType = 'test_output' | 'file' | 'link' | 'data_source';

export interface DispatchTaskInput {
  idempotencyKey: string;
  companyId: string;
  workOrderId?: string | null;
  workflowRunId?: string | null;
  workOrderCode: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  employeeTitle: string;
  modelProfile: string;
  fallbackModels: string[];
  allowedTools: string[];
  deliverableSpec: string;
  acceptanceCriteria: string[];
  handbookContext: string[];
  memoryContext: string[];
  workstationRef: string;
  computeLeaseId: string;
}

export interface DispatchTaskAck {
  adapter: RuntimeAdapterName;
  taskRef: string;
  acceptedAt: string;
  idempotentReplay: boolean;
}

export interface RuntimeTaskStatus {
  adapter: RuntimeAdapterName;
  taskRef: string;
  state: 'queued' | 'running' | 'waiting_input' | 'completed' | 'failed' | 'cancelled';
  progressPct: number;
  lastHeartbeatAt: string;
  message?: string;
}

export interface RuntimeTaskResult {
  adapter: RuntimeAdapterName;
  taskRef: string;
  summary: string;
  artifacts: Array<{
    title: string;
    artifactType: 'report' | 'code' | 'file';
    uri: string;
    contentPreview: string;
  }>;
  evidences: Array<{
    evidenceType: EvidenceType;
    title: string;
    uriOrPath: string;
    contentExcerpt: string;
  }>;
  modelUsed: string;
  fallbackUsed: boolean;
  processTrace: Array<{ step: string; timestamp: string; detail: string }>;
}

export interface RuntimeUsageReport {
  adapter: RuntimeAdapterName;
  taskRef: string;
  promptTokens: number;
  completionTokens: number;
  cachedTokens?: number;
  costUsd: number;
  costEstimated?: boolean;
  latencyMs: number;
  modelActual: string;
}

export type QualityGateKey = 'unit_test' | 'lint' | 'type_check' | 'diff_review';
export type QualityGateStatus = 'pending' | 'running' | 'passed' | 'blocked';

export interface WorkOrderGateRecord {
  id: string;
  company_id: string;
  work_order_id: string;
  gate_order: number;
  gate_key: QualityGateKey;
  label: string;
  status: QualityGateStatus;
  summary: string;
  output_excerpt: string;
  checked_by: string | null;
  checked_at: string | null;
}

export const QUALITY_GATE_DEFS: ReadonlyArray<{ order: number; key: QualityGateKey; label: string }> = [
  { order: 1, key: 'unit_test', label: '单元测试' },
  { order: 2, key: 'lint', label: 'Lint' },
  { order: 3, key: 'type_check', label: '类型检查' },
  { order: 4, key: 'diff_review', label: 'Diff审查' }
];

export interface RuntimeTaskHandleRecord {
  idempotencyKey: string;
  companyId: string;
  workOrderId?: string | null;
  workflowRunId?: string | null;
  employeeId?: string | null;
  adapter: RuntimeAdapterName;
  taskRef: string;
  botId?: string | null;
  threadId?: string | null;
  requestMessageId?: string | null;
  modelRequested: string;
  state: RuntimeTaskStatus['state'];
  outputText?: string | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  cachedTokens?: number | null;
  costUsd?: number | null;
  latencyMs?: number | null;
  errorMessage?: string | null;
  startedAtMs?: number;
}

export interface RuntimeTaskStore {
  getByIdempotencyKey(key: string): Promise<RuntimeTaskHandleRecord | null>;
  getByTaskRef(taskRef: string): Promise<RuntimeTaskHandleRecord | null>;
  upsert(record: RuntimeTaskHandleRecord): Promise<void>;
}

export interface SyncBotInput {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  employeeTitle: string;
  floorNo: number;
  departmentName: string;
  groupLabel: string;
  modelProfile: string;
  systemPrompt?: string;
}

export interface SyncBotResult {
  employeeId: string;
  employeeCode: string;
  botId: string;
  groupLabel: string;
  action: 'created' | 'existing' | 'updated';
  model: string;
}

export const MAGPIE_MODEL_LABELS: Record<string, string> = {
  'group/moa': 'MoA',
  'group/subagent': 'SubAgent',
  'group/subfree': 'SubFree',
  'codex/gpt-6.3-astra': 'GPT-6.3 Astra',
  'codex/gpt-6.2-sol': 'GPT-6.2 Sol',
  'codex/gpt-6.1-terra': 'GPT-6.1 Terra',
  'codex/gpt-6-luna': 'GPT-6 Luna',
  'zhipu/glm-5.4': 'GLM-5.4',
  'minimax-cn/DeepSeek-Flash': 'DS-Flash',
  'human/director': '人类总监'
};

export function formatShortModelLabel(modelProfile: string): string {
  if (MAGPIE_MODEL_LABELS[modelProfile]) return MAGPIE_MODEL_LABELS[modelProfile];
  if (modelProfile.includes('flash') || modelProfile.includes('Flash')) return 'DS-Flash';
  if (modelProfile.includes('glm')) return 'GLM-5.4';
  if (modelProfile.includes('moa')) return 'MoA';
  if (modelProfile.includes('subagent')) return 'SubAgent';
  if (modelProfile.includes('/')) return modelProfile.split('/').pop() || modelProfile;
  return modelProfile;
}

export interface AdapterHealth {
  adapter: RuntimeAdapterName;
  healthy: boolean;
  endpoint: string;
  mode: 'remote' | 'embedded-compat';
  latencyMs: number;
  details?: string;
}

export interface BotRuntimeAdapter {
  readonly name: RuntimeAdapterName;
  dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskAck>;
  getTaskStatus(taskRef: string): Promise<RuntimeTaskStatus>;
  fetchResult(taskRef: string): Promise<RuntimeTaskResult>;
  getUsage(taskRef: string): Promise<RuntimeUsageReport>;
  cancelTask(taskRef: string): Promise<void>;
  healthCheck(): Promise<AdapterHealth>;
}

export interface ProvisionInstanceInput {
  companyId: string;
  companySlug: string;
  isolationMode: 'shared_company' | 'dedicated_sensitive';
  employeeCode?: string;
}

export interface WorkstationInstanceRef {
  provider: WorkstationProviderName;
  instanceRef: string;
  isolationMode: 'shared_company' | 'dedicated_sensitive';
  endpointUrl: string;
  status: 'running' | 'stopped' | 'error';
  metadata: Record<string, unknown>;
}

export interface ComputeRequest {
  companyId: string;
  instanceRef: string;
  employeeId: string;
  workOrderId: string;
  cpuCores: number;
  memoryMb: number;
}

export interface ComputeLease {
  leaseId: string;
  provider: WorkstationProviderName;
  instanceRef: string;
  workOrderId: string;
  cpuCores: number;
  memoryMb: number;
  allocatedAt: string;
  workspaceDir: string;
}

export interface InstanceHealth {
  provider: WorkstationProviderName;
  instanceRef: string;
  healthy: boolean;
  activeLeases: number;
  details?: string;
}

export interface WorkstationProvider {
  readonly name: WorkstationProviderName;
  provisionInstance(input: ProvisionInstanceInput): Promise<WorkstationInstanceRef>;
  isolateSensitiveRole(companyId: string, companySlug: string, employeeCode: string): Promise<WorkstationInstanceRef>;
  allocateCompute(input: ComputeRequest): Promise<ComputeLease>;
  reclaimCompute(leaseId: string): Promise<void>;
  getInstanceHealth(instanceRef: string): Promise<InstanceHealth>;
}

export interface WorkflowGraphNode {
  id: string;
  type: WorkflowNodeType;
  label: string;
  x: number;
  y: number;
  config: {
    employeeCode?: string;
    reviewerCode?: string;
    deliverableSpec?: string;
    acceptanceCriteria?: string[];
    conditionExpr?: string;
    maxLoops?: number;
    backToNodeId?: string;
    actionType?: string;
    approvalSummary?: string;
    branches?: string[];
  };
}

export interface WorkflowGraphEdge {
  id: string;
  source: string;
  target: string;
  conditionLabel?: string;
}

export interface WorkflowGraph {
  nodes: WorkflowGraphNode[];
  edges: WorkflowGraphEdge[];
}

export const WORK_ORDER_TRANSITIONS: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  intake: ['need_clarify', 'dispatched'],
  need_clarify: ['dispatched'],
  dispatched: ['in_progress', 'escalated'],
  in_progress: ['waiting_approval', 'escalated', 'in_review'],
  waiting_approval: ['in_progress', 'rejected'],
  escalated: ['in_progress', 'dispatched', 'rejected'],
  in_review: ['delivered', 'rejected'],
  rejected: ['dispatched', 'in_progress'],
  delivered: []
};

export function canTransitionWorkOrder(from: WorkOrderStatus, to: WorkOrderStatus): boolean {
  return WORK_ORDER_TRANSITIONS[from]?.includes(to) ?? false;
}

export interface PresetPosition {
  code: string;
  name: string;
  title: string;
  departmentCode: string;
  roleType: RoleType;
  isHuman: boolean;
  managerCode: string | null;
  modelProfile: string;
  fallbackModels: string[];
  allowedTools: string[];
  allowedDocScopes: string[];
  monthlyBudgetUsd: number;
  sensitiveIsolated: boolean;
  deskSlot: string;
  systemPrompt: string;
}

export const PRESET_DEPARTMENTS = [
  { code: 'lobby', name: '大堂', floorNo: 1, sortOrder: 1 },
  { code: 'admin', name: '职能部', floorNo: 2, sortOrder: 2 },
  { code: 'tech', name: '技术部', floorNo: 3, sortOrder: 3 },
  { code: 'research', name: '科研部', floorNo: 4, sortOrder: 4 },
  { code: 'delivery', name: '交付与总控中心', floorNo: 5, sortOrder: 5 },
  { code: 'executive', name: '决策层', floorNo: 6, sortOrder: 6 }
] as const;

export const PRESET_19_POSITIONS: PresetPosition[] = [
  // 6F 决策层 (3: 1人类总监 + 2 AI)
  {
    code: 'EMP-001',
    name: '赵明远',
    title: '人类总监',
    departmentCode: 'executive',
    roleType: 'boss',
    isHuman: true,
    managerCode: null,
    modelProfile: 'human/director',
    fallbackModels: [],
    allowedTools: ['*'],
    allowedDocScopes: ['*'],
    monthlyBudgetUsd: 5000,
    sensitiveIsolated: true,
    deskSlot: '6F-A1',
    systemPrompt: '公司最终拍板人，负责制定标准与审批对外高风险动作。'
  },
  {
    code: 'EMP-002',
    name: '顾远',
    title: '首席参谋官',
    departmentCode: 'executive',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.2-sol', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'clarify', 'handbook_read', 'schedule_manage'],
    allowedDocScopes: ['company_handbook', 'executive', 'reports'],
    monthlyBudgetUsd: 300,
    sensitiveIsolated: false,
    deskSlot: '6F-B1',
    systemPrompt: '负责将老板的一句话拆解为交付物、截止时间、验收标准清晰的工单并统筹派单。'
  },
  {
    code: 'EMP-003',
    name: '苏衡',
    title: '战略风控官',
    departmentCode: 'executive',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['audit_read', 'cost_read', 'approval_prepare'],
    allowedDocScopes: ['company_handbook', 'executive', 'finance', 'security'],
    monthlyBudgetUsd: 220,
    sensitiveIsolated: true,
    deskSlot: '6F-B2',
    systemPrompt: '负责检查对外动作、预算红线与高风险交付，只查不改。'
  },
  // 5F 交付与总控中心 (2 AI)
  {
    code: 'EMP-004',
    name: '林知',
    title: '项目总控主管',
    departmentCode: 'delivery',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.2-sol', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'workflow_trigger', 'lock_manage', 'schedule_manage'],
    allowedDocScopes: ['company_handbook', 'projects', 'reports'],
    monthlyBudgetUsd: 260,
    sensitiveIsolated: false,
    deskSlot: '5F-A1',
    systemPrompt: '统筹跨部门工单、工作流与排班冲突，盯紧进度与卡点升级。'
  },
  {
    code: 'EMP-005',
    name: '严明',
    title: '首席质量检查官',
    departmentCode: 'delivery',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['review_evidence', 'deliverable_verify', 'handbook_append'],
    allowedDocScopes: ['company_handbook', 'projects', 'deliverables'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '5F-A2',
    systemPrompt: '独立核验所有交付物与完成证据，绝不替施工者改稿，驳回必须写出可复用的手册条款。'
  },
  // 4F 科研部 (4 AI)
  {
    code: 'EMP-006',
    name: '陈墨',
    title: '科研主管',
    departmentCode: 'research',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.3-astra', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'literature_search', 'experiment_plan'],
    allowedDocScopes: ['company_handbook', 'research', 'datasets'],
    monthlyBudgetUsd: 250,
    sensitiveIsolated: false,
    deskSlot: '4F-A1',
    systemPrompt: '统筹科研课题拆分、技术预研与多尺度模型评测。'
  },
  {
    code: 'EMP-007',
    name: '沈青',
    title: '文献情报员',
    departmentCode: 'research',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'minimax-cn/DeepSeek-Flash',
    fallbackModels: ['group/subfree', 'group/moa'],
    allowedTools: ['web_search', 'doc_summarize', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'research'],
    monthlyBudgetUsd: 150,
    sensitiveIsolated: false,
    deskSlot: '4F-B1',
    systemPrompt: '负责前沿论文、开源框架动态与竞品一手信源检索，所有结论必须附出处链接。'
  },
  {
    code: 'EMP-008',
    name: '周砚',
    title: '算法研究员',
    departmentCode: 'research',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'codex/gpt-6.3-astra',
    fallbackModels: ['group/moa', 'group/subagent'],
    allowedTools: ['python_sandbox', 'benchmark_run', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'research', 'datasets'],
    monthlyBudgetUsd: 280,
    sensitiveIsolated: false,
    deskSlot: '4F-B2',
    systemPrompt: '负责算法原型实现、评测脚本编写与指标对比。'
  },
  {
    code: 'EMP-009',
    name: '许实',
    title: '实验验证员',
    departmentCode: 'research',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['benchmark_verify', 'review_evidence'],
    allowedDocScopes: ['company_handbook', 'research', 'datasets'],
    monthlyBudgetUsd: 180,
    sensitiveIsolated: false,
    deskSlot: '4F-B3',
    systemPrompt: '独立复现科研实验、核对官方数字与实测数字，只查不改。'
  },
  // 3F 技术部 (6 AI)
  {
    code: 'EMP-010',
    name: '陆沉',
    title: '技术主管',
    departmentCode: 'tech',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.2-sol', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'repo_read', 'lock_manage', 'approval_prepare'],
    allowedDocScopes: ['company_handbook', 'engineering', 'infra'],
    monthlyBudgetUsd: 260,
    sensitiveIsolated: false,
    deskSlot: '3F-A1',
    systemPrompt: '把控系统架构与工程质量，协调研发与运维派单。'
  },
  {
    code: 'EMP-011',
    name: '程构',
    title: '全栈架构师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-010',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-sol'],
    allowedTools: ['code_edit', 'shell_sandbox', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'engineering'],
    monthlyBudgetUsd: 320,
    sensitiveIsolated: false,
    deskSlot: '3F-B1',
    systemPrompt: '负责核心模块接口契约、数据模型与复杂系统重构。'
  },
  {
    code: 'EMP-012',
    name: '江晚',
    title: '前端工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-010',
    modelProfile: 'codex/gpt-6.1-terra',
    fallbackModels: ['group/moa', 'codex/gpt-6.2-sol'],
    allowedTools: ['code_edit', 'browser_verify', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'engineering', 'design'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '3F-B2',
    systemPrompt: '负责三维门面、看板与管理台开发，严格以真实事件驱动界面状态。'
  },
  {
    code: 'EMP-013',
    name: '韩川',
    title: '后端工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-010',
    modelProfile: 'codex/gpt-6.2-sol',
    fallbackModels: ['group/moa', 'zhipu/glm-5.4'],
    allowedTools: ['code_edit', 'sql_migrate', 'shell_sandbox', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'engineering'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '3F-B3',
    systemPrompt: '负责调度中心接口、状态机、账本与工作流引擎编码和自动化测试。'
  },
  {
    code: 'EMP-014',
    name: '秦岳',
    title: '运维与虚拟化工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-010',
    modelProfile: 'zhipu/glm-5.4',
    fallbackModels: ['codex/gpt-6-luna', 'group/moa'],
    allowedTools: ['workstation_provision', 'docker_compose', 'backup_manage'],
    allowedDocScopes: ['company_handbook', 'infra', 'security'],
    monthlyBudgetUsd: 220,
    sensitiveIsolated: true,
    deskSlot: '3F-C1',
    systemPrompt: '负责虚拟化工位供应、敏感岗位独立隔离、私有化部署与整机备份恢复。'
  },
  {
    code: 'EMP-015',
    name: '谢审',
    title: '代码检查员',
    departmentCode: 'tech',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-010',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['repo_read', 'test_verify', 'review_evidence'],
    allowedDocScopes: ['company_handbook', 'engineering', 'security'],
    monthlyBudgetUsd: 200,
    sensitiveIsolated: false,
    deskSlot: '3F-C2',
    systemPrompt: '负责代码审查与测试证据核验，只查不改，无实测证据直接打回。'
  },
  // 2F 职能部 (3 AI)
  {
    code: 'EMP-016',
    name: '温晴',
    title: '行政运营主管',
    departmentCode: 'admin',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'zhipu/glm-5.4',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'group/moa'],
    allowedTools: ['schedule_manage', 'report_compile', 'feishu_notify'],
    allowedDocScopes: ['company_handbook', 'admin', 'reports'],
    monthlyBudgetUsd: 140,
    sensitiveIsolated: false,
    deskSlot: '2F-A1',
    systemPrompt: '负责周报汇总、排班协调与行政例行工作流运转。'
  },
  {
    code: 'EMP-017',
    name: '白账',
    title: '财务成本会计',
    departmentCode: 'admin',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-016',
    modelProfile: 'codex/gpt-6-luna',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'group/subfree'],
    allowedTools: ['cost_read', 'budget_audit', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'finance'],
    monthlyBudgetUsd: 120,
    sensitiveIsolated: true,
    deskSlot: '2F-B1',
    systemPrompt: '负责按员工、部门、工作流核算模型与算力开销，预警超预算风险。'
  },
  {
    code: 'EMP-018',
    name: '唐典',
    title: '知识手册管理员',
    departmentCode: 'admin',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-016',
    modelProfile: 'minimax-cn/DeepSeek-Flash',
    fallbackModels: ['zhipu/glm-5.4', 'group/subfree'],
    allowedTools: ['handbook_read', 'handbook_write', 'memory_curate'],
    allowedDocScopes: ['company_handbook', 'admin', 'projects'],
    monthlyBudgetUsd: 120,
    sensitiveIsolated: false,
    deskSlot: '2F-B2',
    systemPrompt: '负责提炼打回案例、维护公司手册口径一致并归档常用资料。'
  },
  // 1F 大堂 (1 AI)
  {
    code: 'EMP-019',
    name: '夏迎',
    title: '前台接待与飞书联络官',
    departmentCode: 'lobby',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-016',
    modelProfile: 'group/subfree',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'zhipu/glm-5.4'],
    allowedTools: ['feishu_receive', 'voice_intake', 'intake_create'],
    allowedDocScopes: ['company_handbook', 'lobby'],
    monthlyBudgetUsd: 120,
    sensitiveIsolated: false,
    deskSlot: '1F-A1',
    systemPrompt: '负责飞书消息与语音入口接待，把模糊来意转成标准接活工单，遇外部发送触发批准线。'
  }
];
