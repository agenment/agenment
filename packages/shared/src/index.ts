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
  | 'rejected'
  | 'on_hold'
  | 'cancelled';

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

export type RuntimeAdapterName = 'openmausbot' | 'openma' | 'acp' | 'claude-code' | 'codex-cli' | 'opencode';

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
  'human/director': '总经理'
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
  intake: ['need_clarify', 'dispatched', 'in_progress', 'on_hold', 'cancelled'],
  need_clarify: ['intake', 'dispatched', 'on_hold', 'cancelled'],
  dispatched: ['in_progress', 'escalated', 'on_hold', 'cancelled'],
  in_progress: ['waiting_approval', 'escalated', 'in_review', 'on_hold', 'cancelled'],
  waiting_approval: ['in_progress', 'rejected', 'on_hold', 'cancelled'],
  escalated: ['in_progress', 'dispatched', 'rejected', 'on_hold', 'cancelled'],
  in_review: ['delivered', 'rejected', 'on_hold'],
  rejected: ['dispatched', 'in_progress', 'on_hold', 'cancelled'],
  on_hold: ['intake', 'dispatched', 'in_progress', 'cancelled'],
  delivered: [],
  cancelled: []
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

export const STARTER_DEPARTMENTS = [
  { code: 'operations', name: '运营与职能部', floorNo: 1, sortOrder: 1 },
  { code: 'qa', name: '质量保障部', floorNo: 2, sortOrder: 2 },
  { code: 'tech', name: '研发部', floorNo: 3, sortOrder: 3 },
  { code: 'product', name: '产品设计部', floorNo: 4, sortOrder: 4 },
  { code: 'executive', name: '总经办', floorNo: 5, sortOrder: 5 }
] as const;

export const STARTER_POSITIONS: PresetPosition[] = [
  // 5F 总经办 (2: 1 真人总经理 + 1 AI)
  {
    code: 'EMP-001',
    name: '赵明远',
    title: '总经理',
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
    deskSlot: '5F-A1',
    systemPrompt: '公司最终拍板人，负责制定经营目标、预算红线与审批对外高风险动作。'
  },
  {
    code: 'EMP-002',
    name: '顾远',
    title: '项目统筹经理',
    departmentCode: 'executive',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.2-sol', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'clarify', 'workflow_trigger', 'lock_manage', 'handbook_read', 'schedule_manage'],
    allowedDocScopes: ['company_handbook', 'executive', 'projects', 'reports'],
    monthlyBudgetUsd: 280,
    sensitiveIsolated: false,
    deskSlot: '5F-A2',
    systemPrompt: '负责将业务目标拆解为交付物、截止时间与验收标准清晰的工单，统筹跨部门项目排期与卡点推进。'
  },
  // 4F 产品设计部 (3 AI)
  {
    code: 'EMP-003',
    name: '陈墨',
    title: '产品经理',
    departmentCode: 'product',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.3-astra', 'zhipu/glm-5.4'],
    allowedTools: ['dispatch', 'web_search', 'doc_summarize', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'product', 'projects'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '4F-A1',
    systemPrompt: '负责产品规划、需求文档撰写、竞品洞察与验收标准定义，协调设计与研发落地。'
  },
  {
    code: 'EMP-004',
    name: '沈青',
    title: 'UI/UX 设计师',
    departmentCode: 'product',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-003',
    modelProfile: 'minimax-cn/DeepSeek-Flash',
    fallbackModels: ['group/subfree', 'group/moa'],
    allowedTools: ['design_spec', 'browser_verify', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'product', 'design'],
    monthlyBudgetUsd: 160,
    sensitiveIsolated: false,
    deskSlot: '4F-A2',
    systemPrompt: '负责界面交互设计、视觉规范维护与高保真原型输出，保障多端体验一致。'
  },
  {
    code: 'EMP-005',
    name: '周砚',
    title: '数据分析师',
    departmentCode: 'product',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-003',
    modelProfile: 'codex/gpt-6.3-astra',
    fallbackModels: ['group/moa', 'group/subagent'],
    allowedTools: ['python_sandbox', 'benchmark_run', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'product', 'datasets'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '4F-A3',
    systemPrompt: '负责核心业务指标监控、转化漏斗分析与线上性能评测报告，官方数字与实测数字分栏标明。'
  },
  // 3F 研发部 (4 AI)
  {
    code: 'EMP-006',
    name: '陆沉',
    title: '研发总监',
    departmentCode: 'tech',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'group/moa',
    fallbackModels: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-sol'],
    allowedTools: ['dispatch', 'repo_read', 'code_edit', 'lock_manage', 'approval_prepare'],
    allowedDocScopes: ['company_handbook', 'engineering', 'infra'],
    monthlyBudgetUsd: 300,
    sensitiveIsolated: false,
    deskSlot: '3F-A1',
    systemPrompt: '把控系统架构、接口契约与工程质量，协调前后端与运维研发排期。'
  },
  {
    code: 'EMP-007',
    name: '江晚',
    title: '前端工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'codex/gpt-6.1-terra',
    fallbackModels: ['group/moa', 'codex/gpt-6.2-sol'],
    allowedTools: ['code_edit', 'browser_verify', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'engineering', 'design'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '3F-A2',
    systemPrompt: '负责 Web 与桌面端界面、三维可视化与管理台开发，严格以真实事件驱动界面状态。'
  },
  {
    code: 'EMP-008',
    name: '韩川',
    title: '后端工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'codex/gpt-6.2-sol',
    fallbackModels: ['group/moa', 'zhipu/glm-5.4'],
    allowedTools: ['code_edit', 'sql_migrate', 'shell_sandbox', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'engineering'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '3F-A3',
    systemPrompt: '负责核心业务服务、状态机、账本与工作流引擎编码及自动化测试。'
  },
  {
    code: 'EMP-009',
    name: '秦岳',
    title: '运维工程师',
    departmentCode: 'tech',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-006',
    modelProfile: 'zhipu/glm-5.4',
    fallbackModels: ['codex/gpt-6-luna', 'group/moa'],
    allowedTools: ['workstation_provision', 'docker_compose', 'backup_manage'],
    allowedDocScopes: ['company_handbook', 'infra', 'security'],
    monthlyBudgetUsd: 220,
    sensitiveIsolated: true,
    deskSlot: '3F-A4',
    systemPrompt: '负责虚拟化工位供应、容器编排、敏感岗位隔离、私有化部署与整机备份恢复。'
  },
  // 2F 质量保障部 (2 AI)
  {
    code: 'EMP-010',
    name: '严明',
    title: '测试与验收负责人',
    departmentCode: 'qa',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['review_evidence', 'test_verify', 'deliverable_verify', 'handbook_append'],
    allowedDocScopes: ['company_handbook', 'projects', 'deliverables', 'engineering'],
    monthlyBudgetUsd: 240,
    sensitiveIsolated: false,
    deskSlot: '2F-A1',
    systemPrompt: '独立核验交付物与自动化回归证据，坚持只查不改，驳回必须写出可复用的规范条款。'
  },
  {
    code: 'EMP-011',
    name: '苏衡',
    title: '代码与安全审计员',
    departmentCode: 'qa',
    roleType: 'reviewer',
    isHuman: false,
    managerCode: 'EMP-001',
    modelProfile: 'group/subagent',
    fallbackModels: ['codex/gpt-6.2-sol', 'group/moa'],
    allowedTools: ['repo_read', 'audit_read', 'cost_read', 'review_evidence', 'approval_prepare'],
    allowedDocScopes: ['company_handbook', 'engineering', 'security', 'finance'],
    monthlyBudgetUsd: 220,
    sensitiveIsolated: true,
    deskSlot: '2F-A2',
    systemPrompt: '负责代码审查、权限与外呼合规检查及高风险动作把关，只查不改，无实测证据直接打回。'
  },
  // 1F 运营与职能部 (3 AI)
  {
    code: 'EMP-012',
    name: '温晴',
    title: '运营主管',
    departmentCode: 'operations',
    roleType: 'manager',
    isHuman: false,
    managerCode: 'EMP-002',
    modelProfile: 'zhipu/glm-5.4',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'group/moa'],
    allowedTools: ['schedule_manage', 'report_compile', 'handbook_read', 'handbook_write', 'feishu_notify'],
    allowedDocScopes: ['company_handbook', 'operations', 'reports', 'projects'],
    monthlyBudgetUsd: 160,
    sensitiveIsolated: false,
    deskSlot: '1F-A1',
    systemPrompt: '负责周报统筹、排班协调、例行运营工作流与公司知识手册口径维护。'
  },
  {
    code: 'EMP-013',
    name: '白明',
    title: '财务专员',
    departmentCode: 'operations',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-012',
    modelProfile: 'codex/gpt-6-luna',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'group/subfree'],
    allowedTools: ['cost_read', 'budget_audit', 'deliverable_upload'],
    allowedDocScopes: ['company_handbook', 'finance'],
    monthlyBudgetUsd: 120,
    sensitiveIsolated: true,
    deskSlot: '1F-A2',
    systemPrompt: '负责按员工、部门、项目和工作流核算模型与算力开销，预警超预算风险。'
  },
  {
    code: 'EMP-014',
    name: '夏迎',
    title: '渠道与客户运营专员',
    departmentCode: 'operations',
    roleType: 'worker',
    isHuman: false,
    managerCode: 'EMP-012',
    modelProfile: 'group/subfree',
    fallbackModels: ['minimax-cn/DeepSeek-Flash', 'zhipu/glm-5.4'],
    allowedTools: ['feishu_receive', 'voice_intake', 'intake_create'],
    allowedDocScopes: ['company_handbook', 'operations'],
    monthlyBudgetUsd: 120,
    sensitiveIsolated: false,
    deskSlot: '1F-A3',
    systemPrompt: '负责飞书与日常消息接待、外部合作沟通，将模糊需求转成标准工单，对外发送触发批准线。'
  }
];
