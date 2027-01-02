import type {
  EscalationReasonType,
  QualityGateStatus,
  RoleType,
  VisualDeskState,
  WorkItemStatus,
  WorkOrderStatus
} from './index.js';

export const ROLE_LABELS: Record<RoleType, string> = {
  boss: '总监',
  manager: '主管',
  worker: '施工员工',
  reviewer: '检查员'
};

export function formatRoleLabel(role: string): string {
  return ROLE_LABELS[role as RoleType] || role;
}

export const WORK_ORDER_STATUS_LABELS: Record<WorkOrderStatus, string> = {
  intake: '待派单',
  need_clarify: '待澄清',
  dispatched: '已派单',
  in_progress: '施工中',
  waiting_approval: '待总监批',
  escalated: '卡住喊人',
  in_review: '检查中',
  delivered: '已交付',
  rejected: '已打回',
  on_hold: '已暂缓',
  cancelled: '已取消'
};

export function formatWorkOrderStatus(status: string): string {
  return WORK_ORDER_STATUS_LABELS[status as WorkOrderStatus] || status;
}

export const WORK_ITEM_STATUS_LABELS: Record<WorkItemStatus, string> = {
  backlog: '待办与接活',
  in_progress: '施工中',
  in_review: '检查中',
  blocked: '待批或卡住',
  done: '已交付'
};

export const ESCALATION_REASON_LABELS: Record<EscalationReasonType, string> = {
  question: '提问求助',
  permission_request: '权限申请',
  model_error: '模型报错',
  timeout: '超时未动'
};

export function formatEscalationReason(reason: string): string {
  return ESCALATION_REASON_LABELS[reason as EscalationReasonType] || reason;
}

export const ESCALATION_STATUS_LABELS: Record<string, string> = {
  open: '待介入',
  acknowledged: '已确认',
  resolved: '已处置'
};

export const APPROVAL_STATUS_LABELS: Record<string, string> = {
  pending: '待总监批',
  approved: '已批准',
  rejected: '已驳回',
  expired: '已超时过期'
};

export function formatApprovalStatus(status: string): string {
  return APPROVAL_STATUS_LABELS[status] || status;
}

export const QUALITY_GATE_STATUS_LABELS: Record<QualityGateStatus, string> = {
  pending: '待检',
  running: '检查中',
  passed: '通过',
  blocked: '阻断'
};

export function formatQualityGateStatus(status: string): string {
  return QUALITY_GATE_STATUS_LABELS[status as QualityGateStatus] || status;
}

export const LOCK_STATUS_LABELS: Record<string, string> = {
  active: '锁定中',
  released: '已释放',
  expired: '已过期'
};

export function formatLockStatus(status: string): string {
  return LOCK_STATUS_LABELS[status] || status;
}

export const WORKFLOW_NODE_STATUS_LABELS: Record<string, string> = {
  pending: '待执行',
  running: '运行中',
  waiting_approval: '待总监批',
  waiting_async_output: '等待异步产物',
  completed: '已完成',
  passed: '已通过',
  rejected: '已打回',
  failed: '执行失败',
  skipped: '已跳过'
};

export function formatWorkflowNodeStatus(status: string): string {
  return WORKFLOW_NODE_STATUS_LABELS[status] || status;
}

export const WORKFLOW_RUN_STATUS_LABELS: Record<string, string> = {
  running: '运行中',
  waiting_approval: '待总监批',
  waiting_async_output: '等待异步产物',
  completed: '已完成',
  failed: '执行失败',
  cancelled: '已取消'
};

export function formatWorkflowRunStatus(status: string): string {
  return WORKFLOW_RUN_STATUS_LABELS[status] || status;
}

export const WORKFLOW_TRIGGER_LABELS: Record<string, string> = {
  manual: '手动触发',
  schedule: '定时触发',
  webhook: 'Webhook 回调',
  message: '消息触发'
};

export function formatWorkflowTrigger(trigger: string): string {
  return WORKFLOW_TRIGGER_LABELS[trigger] || trigger;
}

export const VISUAL_DESK_STATE_LABELS: Record<VisualDeskState, string> = {
  working: '施工中',
  in_review: '检查中',
  waiting_approval: '待总监批',
  stuck_escalated: '卡住喊人',
  idle: '工位待命',
  unknown_stale: '状态未知'
};

export const ENTITY_TYPE_LABELS: Record<string, string> = {
  company: '虚拟公司',
  department: '部门',
  employee: '员工编制',
  project: '项目',
  work_order: '工单',
  work_item: '看板事项',
  workflow: '工作流',
  workflow_run: '流程运行',
  approval_request: '对外审批',
  escalation: '卡住告警',
  deliverable: '交付物',
  resource_lock: '文件锁',
  secret: '密钥',
  secret_grant: '密钥授权',
  backup_snapshot: '备份快照',
  employee_meeting: '员工会议',
  employee_interaction: '同事交流',
  company_handbook: '公司手册',
  workstation_instance: '虚拟化工位',
  schedule: '排班'
};

export function formatEntityType(entityType: string): string {
  return ENTITY_TYPE_LABELS[entityType] || entityType;
}

export const LEDGER_EVENT_LABELS: Record<string, string> = {
  'company.initialized': '公司初始化',
  'company.created': '新建虚拟公司',
  'company.settings_updated': '更新公司配置',
  'department.created': '新增部门楼层',
  'employee.heartbeat': '员工心跳上报',
  'employee.hired': '新员工入编',
  'employee.profile_updated': '更新员工配置',
  'employee.cloned_from_template': '模板复制入编',
  'employee.offboarded_secrets_revoked': '员工停用并回收资源',
  'employee.moved_to_collaborate': '起身走动交流',
  'employee.peer_replied': '同事交流答复',
  'employee.returned_to_desk': '交流结束回工位',
  'permission.denied': '权限越界拦截',
  'project.created': '项目立项',
  'project.updated': '更新项目状态',
  'work_order.clarification_requested': '接活追问要素',
  'work_order.intake_ready': '工单建单锁定',
  'work_order.clarified_and_locked': '澄清并锁死标准',
  'work_order.acceptance_tamper_blocked': '拦截私改验收标准',
  'work_order.dispatched': '派发执行工单',
  'work_order.dispatched_human': '派发真人协同工单',
  'work_order.in_progress': '工单进入施工',
  'work_order.in_review': '工单进入检查',
  'work_order.review_assigned': '指派异岗检查员',
  'work_order.evidence_submitted': '提交完成证据',
  'work_order.review_gate_blocked_no_evidence': '无证据拦截送检',
  'work_order.review_gate_blocked_quality_gate': '闸门未过拦截送检',
  'work_order.gate_updated': '更新质量闸门',
  'work_order.gate_blocked': '质量闸门阻断',
  'work_order.gates_all_passed': '四道质量闸门全过',
  'work_order.submitted_for_review': '提交异岗检查',
  'work_order.delivered': '验收通过交付入库',
  'work_order.rejected_handbook_captured': '打回并沉淀手册',
  'work_order.runtime_completed': '执行底座完成回写',
  'work_order.runtime_failed': '执行底座运行失败',
  'work_item.created': '创建看板事项',
  'work_item.updated': '更新看板事项',
  'work_item.moved': '拖拽变更看板状态',
  'workflow.created': '新建工作流草稿',
  'workflow.published': '工作流正式发布',
  'workflow.dry_run_completed': '工作流试运行通过',
  'workflow.dry_run_failed': '工作流试运行失败',
  'workflow.production_completed': '工作流正式运行完成',
  'workflow.production_waiting_approval': '工作流暂停待批',
  'workflow.production_failed': '工作流正式运行失败',
  'approval.requested': '触发对外审批线',
  'approval.approved': '总监批准放行',
  'approval.rejected': '总监驳回申请',
  'approval.expired': '审批超期自动失效',
  'escalation.raised': '员工卡住喊人',
  'escalation.resolved': '告警处置恢复',
  'escalation.timeout_detected': '巡检检出超时工单',
  'feishu.work_order_received': '飞书消息接活建单',
  'feishu.approval_approved': '飞书卡片批准放行',
  'feishu.approval_rejected': '飞书卡片驳回申请',
  'voice.work_order_created': '语音派活建单',
  'deliverable.stored': '成品入交付物库',
  'handbook.entry_created': '写入公司手册',
  'resource_lock.acquired': '获取文件资源锁',
  'resource_lock.released': '释放文件资源锁',
  'secret.stored_or_rotated': '入库或轮换密钥',
  'secret.granted': '授权员工使用密钥',
  'secret.revoked': '吊销员工密钥授权',
  'model.fallback_switched': '模型故障自动切备用',
  'budget.exceeded_halted': '超预算自动停派',
  'dispatch.blocked_budget_exceeded': '超预算拦截派单',
  'workstation.sensitive_isolated': '开通敏感岗位独立工位',
  'runtime.bots_synced': '同步 AI Bot 编组',
  'backup.exported': '导出数据备份快照',
  'backup.restored': '恢复数据备份快照',
  'recovery.replay_completed': '完成崩溃幂等回放',
  'meeting.joined': '召集并加入会议',
  'meeting.ended': '散会并归档纪要'
};

export function formatLedgerEventLabel(eventType: string): string {
  return LEDGER_EVENT_LABELS[eventType] || eventType;
}

export function formatDurationSec(seconds: number | null | undefined): string {
  const sec = Math.max(0, Math.round(Number(seconds || 0)));
  if (sec < 60) return `${sec}秒`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}分${remSec}秒` : `${mins}分钟`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs}小时${remMin}分` : `${hrs}小时`;
}

export function formatLatencyMs(ms: number | null | undefined): string {
  const val = Math.max(0, Math.round(Number(ms || 0)));
  if (val < 1000) return `${val}ms`;
  return `${(val / 1000).toFixed(1)}s`;
}
