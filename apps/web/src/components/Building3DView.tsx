import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  Eye,
  EyeOff,
  FolderKanban,
  Hand,
  Home,
  LayoutPanelTop,
  MessageCircle,
  Mic,
  MicOff,
  Minus,
  Moon,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Share2,
  ShieldAlert,
  SlidersHorizontal,
  Sun,
  Sunset,
  Tag,
  UserCheck,
  Users,
  X
} from 'lucide-react';
import {
  apiFetch,
  DESK_STATE_META,
  formatLedgerEventLabel,
  formatQualityGateStatus,
  type ApiContext
} from '../lib/api';
import {
  LIGHTING_PRESETS,
  STATE_VISUALS,
  resolveFloorTheme,
  resolveMeetingFloor,
  type CameraProjectionMode,
  type FloorSpaceRole,
  type LightingMode
} from './building3d/constants';
import {
  BuildingSceneController,
  type ActiveMeetingState,
  type DragMode,
  type HoverInfo,
  type MeetingScope
} from './building3d/BuildingSceneController';

export interface BuildingProject {
  id: string;
  code: string;
  name: string;
  summary: string;
  status: 'planning' | 'active' | 'on_hold' | 'completed';
  accent_color: string;
  lead_employee_id: string | null;
  lead_name: string | null;
  lead_title: string | null;
  lead_floor_no: number | null;
  target_date: string | null;
  total_work_orders: number;
  delivered_work_orders: number;
  in_progress_work_orders: number;
  in_review_work_orders: number;
  blocked_work_orders: number;
  deliverable_count: number;
  total_cost_usd: number;
  progress_pct: number;
  member_ids: string[];
  members: Array<{
    employeeId: string;
    code: string;
    name: string;
    title: string;
    floorNo: number;
    departmentName: string;
  }>;
  work_orders: Array<{
    id: string;
    code: string;
    title: string;
    status: string;
    assignee_name: string | null;
    reviewer_name: string | null;
  }>;
}

export interface BuildingDesk {
  employeeId: string;
  code: string;
  name: string;
  title: string;
  roleType: string;
  isHuman: boolean;
  departmentId: string;
  departmentCode?: string;
  departmentName: string;
  spaceRole?: FloorSpaceRole;
  floorNo: number;
  deskSlot: string;
  modelProfile: string;
  sensitiveIsolated: boolean;
  visualState: string;
  statusLabel: string;
  isStale: boolean;
  ageSec: number | null;
  locationMode?: 'desk' | 'in_meeting' | 'visiting_colleague';
  activeMeetingId?: string | null;
  visitingEmployeeId?: string | null;
  projects?: Array<{ id: string; code: string; name: string; color: string; progressPct: number }>;
  latestLedgerEvent: { seq: number; eventType: string; createdAt: string } | null;
  activeWorkOrder: {
    id: string;
    code: string;
    title: string;
    status: string;
    assignee_id?: string | null;
    reviewer_id?: string | null;
    project_id?: string | null;
    project_code?: string | null;
    project_name?: string | null;
    project_color?: string | null;
  } | null;
}

export interface BackendMeetingRecord {
  id: string;
  topic: string;
  floor_no: number;
  host_employee_id: string | null;
  participant_ids: string[];
  transcript_json: Array<{ speakerId?: string; speakerCode?: string; speakerName?: string; speakerTitle?: string; message?: string; at?: string }>;
  minutes_summary: string;
  started_at: string;
}

export interface BackendInteractionRecord {
  id: string;
  from_employee_id: string;
  to_employee_id: string;
  interaction_type: string;
  topic: string;
  message: string;
  reply: string;
  created_at: string;
}

export interface BuildingSnapshot {
  company: {
    id: string;
    name: string;
    runtimeAdapter: string;
    workstationProvider: string;
    staleThresholdSec: number;
  };
  generatedAt: string;
  summary: {
    floorCount?: number;
    totalEmployees: number;
    humanEmployees?: number;
    aiEmployees?: number;
    working: number;
    inReview: number;
    waitingApproval: number;
    stuckEscalated: number;
    unknownStale: number;
    idle: number;
    activeMeetings?: number;
    activeInteractions?: number;
    activeProjects?: number;
    staleCount?: number;
    workOrderStats?: {
      total: number;
      backlog: number;
      inProgress: number;
      inReview: number;
      blocked: number;
      delivered: number;
    };
  };
  projects?: BuildingProject[];
  activeMeetings?: BackendMeetingRecord[];
  activeInteractions?: BackendInteractionRecord[];
  floors: Array<{
    floorNo: number;
    departmentId: string;
    departmentCode: string;
    departmentName: string;
    spaceRole?: FloorSpaceRole;
    workOrderStats?: {
      total: number;
      backlog: number;
      inProgress: number;
      inReview: number;
      blocked: number;
      delivered: number;
    };
    projects?: Array<{
      id: string;
      code: string;
      name: string;
      color: string;
      progressPct: number;
      totalWorkOrders: number;
      deliveredWorkOrders: number;
    }>;
    desks: BuildingDesk[];
  }>;
}

interface Props {
  isActive?: boolean;
  ctx: ApiContext;
  snapshot: BuildingSnapshot | null;
  lightingMode: LightingMode;
  focusedProjectId?: string | null;
  onSelectProject?: (projectId: string | null) => void;
  onLightingModeChange: (mode: LightingMode) => void;
  onOpenControlPlane?: () => void;
  onRefresh: () => void;
  onToast: (msg: string, isError?: boolean) => void;
}

const LIGHTING_ORDER: LightingMode[] = ['night', 'dusk', 'day'];

export const Building3DView: React.FC<Props> = ({
  isActive = true,
  ctx,
  snapshot,
  lightingMode,
  focusedProjectId = null,
  onSelectProject,
  onLightingModeChange,
  onOpenControlPlane,
  onRefresh,
  onToast
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<BuildingSceneController | null>(null);

  const [selectedFloor, setSelectedFloor] = useState<number | null>(null);
  const [selectedDesk, setSelectedDesk] = useState<BuildingDesk | null>(null);
  const [hoverInfo, setHoverInfo] = useState<HoverInfo | null>(null);
  const [localProjectId, setLocalProjectId] = useState<string | null>(focusedProjectId);

  const activeProjectId = onSelectProject ? focusedProjectId : localProjectId;
  const setActiveProjectId = useCallback(
    (pid: string | null) => {
      if (onSelectProject) onSelectProject(pid);
      else setLocalProjectId(pid);
    },
    [onSelectProject]
  );

  const [autoRotate, setAutoRotate] = useState(false);
  const [dragMode, setDragMode] = useState<DragMode>('orbit');
  const [projectionMode, setProjectionMode] = useState<CameraProjectionMode>('isometric');
  const [showLabels, setShowLabels] = useState(true);
  const [showInteractions, setShowInteractions] = useState(true);
  const [showViewTools, setShowViewTools] = useState(false);
  const [statusCycleIdx, setStatusCycleIdx] = useState<Record<string, number>>({});

  // Meeting UI state
  const [showMeetingMenu, setShowMeetingMenu] = useState(false);
  const [meetingTopic, setMeetingTopic] = useState('');
  const [meetingBusy, setMeetingBusy] = useState(false);
  const [activeMeeting, setActiveMeeting] = useState<ActiveMeetingState | null>(null);

  // Peer-to-peer colleague interaction popover state
  const [showChatMenu, setShowChatMenu] = useState(false);
  const [chatFromId, setChatFromId] = useState('');
  const [chatToId, setChatToId] = useState('');
  const [chatMsg, setChatMsg] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  // Quick inline assign bubble + full drawer toggle & 4-gate strip
  const [showFullDrawer, setShowFullDrawer] = useState(false);
  const [quickTaskText, setQuickTaskText] = useState('');
  const [quickProjectId, setQuickProjectId] = useState('');
  const [quickAckBadge, setQuickAckBadge] = useState<string | null>(null);
  const [deskGates, setDeskGates] = useState<Array<{ gate_key: string; label: string; status: string; summary: string }>>([]);

  // Dispatch drawer form state
  const [dispatchTitle, setDispatchTitle] = useState('');
  const [dispatchSpec, setDispatchSpec] = useState('');
  const [dispatchCriteria, setDispatchCriteria] = useState('附实测日志与完整交付文档');
  const [reviewerId, setReviewerId] = useState('');
  const [dispatching, setDispatching] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState('');

  const allDesks = useMemo(
    () => (snapshot ? snapshot.floors.flatMap((f) => f.desks) : []),
    [snapshot]
  );

  const sortedFloorsDesc = useMemo(
    () => (snapshot ? [...snapshot.floors].sort((a, b) => b.floorNo - a.floorNo) : []),
    [snapshot]
  );

  const execMeetingFloor = useMemo(
    () => (snapshot ? resolveMeetingFloor(snapshot.floors, 'executive') : null),
    [snapshot]
  );
  const deptMeetingFloor = useMemo(
    () => (snapshot ? resolveMeetingFloor(snapshot.floors, 'floor', selectedFloor) : null),
    [snapshot, selectedFloor]
  );
  const reviewMeetingFloor = useMemo(
    () => (snapshot ? resolveMeetingFloor(snapshot.floors, 'workorder') : null),
    [snapshot]
  );

  const projects = useMemo(() => snapshot?.projects || [], [snapshot]);
  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) || null,
    [projects, activeProjectId]
  );

  // Reset transient selection/popover state whenever user switches to another company
  useEffect(() => {
    setSelectedFloor(null);
    setSelectedDesk(null);
    setHoverInfo(null);
    setShowMeetingMenu(false);
    setShowChatMenu(false);
    setShowFullDrawer(false);
    setQuickAckBadge(null);
    setQuickProjectId('');
    setChatFromId('');
    setChatToId('');
    setActiveMeeting(null);
    controllerRef.current?.setSelection(null, null);
  }, [ctx.companyId]);

  useEffect(() => {
    if (allDesks.length < 2) {
      setChatFromId('');
      setChatToId('');
      return;
    }
    const validFrom = allDesks.some((d) => d.employeeId === chatFromId);
    const validTo = allDesks.some((d) => d.employeeId === chatToId);
    if (!validFrom || !validTo || chatFromId === chatToId) {
      const first =
        allDesks.find((d) => d.roleType === 'worker') ||
        allDesks[allDesks.length - 1];
      const second =
        allDesks.find((d) => d.roleType === 'reviewer' && d.employeeId !== first.employeeId) ||
        allDesks.find((d) => d.employeeId !== first.employeeId) ||
        allDesks[0];
      setChatFromId(first.employeeId);
      setChatToId(second.employeeId);
    }
  }, [allDesks, chatFromId, chatToId]);

  useEffect(() => {
    controllerRef.current?.setSelectedProject(activeProjectId || null);
  }, [activeProjectId]);

  useEffect(() => {
    const validQuick = projects.some((p) => p.id === quickProjectId);
    if ((!quickProjectId || !validQuick) && projects.length > 0) {
      setQuickProjectId(activeProjectId || projects[0].id);
    } else if (projects.length === 0 && quickProjectId) {
      setQuickProjectId('');
    }
  }, [projects, activeProjectId, quickProjectId]);

  useEffect(() => {
    if (activeProjectId) setQuickProjectId(activeProjectId);
  }, [activeProjectId]);

  const isDark = LIGHTING_PRESETS[lightingMode].isDarkChrome;

  useEffect(() => {
    if (!selectedDesk) return;
    const fresh = allDesks.find((d) => d.employeeId === selectedDesk.employeeId);
    if (fresh) setSelectedDesk(fresh);
  }, [allDesks, selectedDesk?.employeeId]);

  useEffect(() => {
    if (!selectedDesk) return;
    setShowFullDrawer(false);
    setQuickAckBadge(null);
    const candidate =
      allDesks.find((d) => d.roleType === 'reviewer' && d.employeeId !== selectedDesk.employeeId) ||
      allDesks.find((d) => d.employeeId !== selectedDesk.employeeId && d.title !== selectedDesk.title);
    if (candidate) setReviewerId(candidate.employeeId);

    if (selectedDesk.activeWorkOrder?.id) {
      apiFetch<{ gates: typeof deskGates }>(`/api/work-orders/${selectedDesk.activeWorkOrder.id}/gates`, ctx)
        .then((res) => setDeskGates(res.gates || []))
        .catch(() => setDeskGates([]));
    } else {
      setDeskGates([]);
    }
  }, [selectedDesk?.employeeId, selectedDesk?.activeWorkOrder?.id, allDesks]);

  const handleFocusOverview = useCallback(() => {
    setShowMeetingMenu(false);
    setShowChatMenu(false);
    setShowViewTools(false);
    setSelectedFloor(null);
    setSelectedDesk(null);
    controllerRef.current?.setSelection(null, null);
    controllerRef.current?.focusOverview(false);
  }, []);

  const handleFocusFloor = useCallback((floorNo: number) => {
    setShowMeetingMenu(false);
    setShowChatMenu(false);
    setShowViewTools(false);
    setSelectedFloor(floorNo);
    setSelectedDesk(null);
    controllerRef.current?.setSelection(floorNo, null);
    controllerRef.current?.focusFloor(floorNo);
  }, []);

  const handleFocusDesk = useCallback((desk: BuildingDesk) => {
    setShowMeetingMenu(false);
    setShowChatMenu(false);
    setShowViewTools(false);
    setSelectedFloor(desk.floorNo);
    setSelectedDesk(desk);
    controllerRef.current?.setSelection(desk.floorNo, desk.employeeId);
    controllerRef.current?.focusDesk(desk.employeeId);
  }, []);

  const handleStartMeeting = async (scope: MeetingScope) => {
    setShowMeetingMenu(false);
    setSelectedDesk(null);
    if (!snapshot || snapshot.floors.length === 0) return;

    const floorObj = resolveMeetingFloor(snapshot.floors, scope, selectedFloor);
    if (!floorObj) return;
    const targetFloorNo = floorObj.floorNo;

    const defaultTopic =
      scope === 'executive'
        ? `${floorObj.departmentName}高管调度与卡点拍板会`
        : scope === 'workorder'
          ? '在办工单与四道闸门联合评审会'
          : `${targetFloorNo}F ${floorObj.departmentName} 站立碰头会`;
    const topic = meetingTopic.trim() || defaultTopic;
    setMeetingTopic('');

    let participantDesks: BuildingDesk[] = [];
    if (scope === 'executive') {
      participantDesks = allDesks
        .filter((d) => d.floorNo === targetFloorNo || d.roleType === 'manager' || d.roleType === 'boss')
        .slice(0, 6);
    } else if (scope === 'workorder') {
      const ids = new Set<string>();
      for (const d of allDesks) {
        if (d.floorNo === targetFloorNo) ids.add(d.employeeId);
        if (d.activeWorkOrder?.assignee_id) ids.add(d.activeWorkOrder.assignee_id);
        if (d.activeWorkOrder?.reviewer_id) ids.add(d.activeWorkOrder.reviewer_id);
      }
      participantDesks = allDesks.filter((d) => ids.has(d.employeeId)).slice(0, 6);
    } else {
      participantDesks = allDesks.filter((d) => d.floorNo === targetFloorNo).slice(0, 6);
    }
    if (participantDesks.length < 2) {
      participantDesks = allDesks.slice(0, Math.min(4, allDesks.length));
    }
    if (participantDesks.length < 2) {
      onToast('当前公司编制不足 2 人，暂无法组织多人会议', true);
      return;
    }

    setMeetingBusy(true);
    try {
      const woRef = allDesks.find((d) => d.activeWorkOrder)?.activeWorkOrder?.id;
      const res = await apiFetch<{ meeting: { id: string; topic: string; floor_no: number } }>(
        '/api/building/meetings',
        ctx,
        {
          method: 'POST',
          body: {
            topic,
            floorNo: targetFloorNo,
            hostEmployeeId: participantDesks[0].employeeId,
            workOrderId: scope === 'workorder' ? woRef : undefined,
            participantIds: participantDesks.map((d) => d.employeeId)
          }
        }
      );
      onToast(`已召开真实会议「${res.meeting.topic}」（已写入审计账本并生成讨论纪要）`);
      controllerRef.current?.focusFloor(res.meeting.floor_no);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '组织会议失败', true);
    } finally {
      setMeetingBusy(false);
    }
  };

  const handleEndMeeting = async () => {
    const meetingId = activeMeeting?.meetingId || snapshot?.activeMeetings?.[0]?.id;
    if (meetingId) {
      try {
        await apiFetch(`/api/building/meetings/${meetingId}/end`, ctx, { method: 'POST' });
        controllerRef.current?.endMeeting();
        onToast('会议已结束，纪要已自动入交付物库，参会员工正在返回工位');
        onRefresh();
        return;
      } catch (err) {
        onToast(err instanceof Error ? err.message : '散会失败', true);
        return;
      }
    }
    controllerRef.current?.endMeeting();
    onToast('会议已结束，参会员工正在有序返回各自工位');
  };

  const handleTriggerPeerChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatFromId || !chatToId || chatFromId === chatToId) {
      onToast('请选择两位不同的同事进行互动交流', true);
      return;
    }
    const fromEmp = allDesks.find((d) => d.employeeId === chatFromId);
    const toEmp = allDesks.find((d) => d.employeeId === chatToId);
    const msg =
      chatMsg.trim() ||
      `同步「${activeProject?.name || '在办项目'}」当前进度与核验标准`;
    setChatBusy(true);
    try {
      await apiFetch('/api/building/interactions', ctx, {
        method: 'POST',
        body: {
          fromEmployeeId: chatFromId,
          toEmployeeId: chatToId,
          interactionType: 'peer_chat',
          topic: activeProject ? `${activeProject.code} 项目协同` : '跨岗位交流',
          message: msg
        }
      });
      setShowChatMenu(false);
      setChatMsg('');
      if (toEmp) {
        controllerRef.current?.focusFloor(toEmp.floorNo);
        setSelectedFloor(toEmp.floorNo);
      }
      onToast(`${fromEmp?.name || '同事'} 正在前往 ${toEmp?.name || '同事'} 工位交流（真实对话已记账本）`);
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发起同事交流失败', true);
    } finally {
      setChatBusy(false);
    }
  };

  const handleQuickBubbleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDesk || !quickTaskText.trim()) return;
    const text = quickTaskText.trim();
    setDispatching(true);
    try {
      const intake = await apiFetch<{ workOrder: { id: string; code: string } }>(
        '/api/work-orders/intake',
        ctx,
        {
          method: 'POST',
          body: {
            title: text.slice(0, 48),
            rawRequest: text,
            deliverableSpec: `由 ${selectedDesk.name} 交付「${text}」`,
            dueAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
            acceptanceCriteria: ['按要求完成正文交付', '附实测输出或核验证据'],
            projectId: quickProjectId || activeProjectId || undefined
          }
        }
      );
      if (reviewerId) {
        const dRes = await apiFetch<{ pendingAsync?: boolean; humanAssigned?: boolean }>(`/api/work-orders/${intake.workOrder.id}/dispatch`, ctx, {
          method: 'POST',
          body: { assigneeId: selectedDesk.employeeId, reviewerId, autoExecute: true }
        });
        setQuickAckBadge(
          `已接单 · ${intake.workOrder.code}${
            dRes.humanAssigned ? '（真人协同）' : dRes.pendingAsync ? '（后台执行中）' : ''
          }`
        );
        onToast(
          dRes.humanAssigned
            ? `已派发真人协同工单 ${intake.workOrder.code} 给 ${selectedDesk.name}（不触发 AI 计费）`
            : dRes.pendingAsync
              ? `${selectedDesk.name} 已接单 ${intake.workOrder.code}，执行底座正在后台处理`
              : `${selectedDesk.name} 已接单 ${intake.workOrder.code} 并完成初始执行`
        );
      } else {
        setQuickAckBadge(`已接单 · ${intake.workOrder.code}`);
        onToast(`已建单 ${intake.workOrder.code}`);
      }
      setQuickTaskText('');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '快捷派活失败', true);
    } finally {
      setDispatching(false);
    }
  };

  // Mount Three.js controller ONCE
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const controller = new BuildingSceneController(container, {
      onSelectDesk: (desk) => {
        setShowMeetingMenu(false);
        setShowChatMenu(false);
        setShowViewTools(false);
        setSelectedFloor(desk.floorNo);
        setSelectedDesk(desk);
        controller.setSelection(desk.floorNo, desk.employeeId);
        controller.focusDesk(desk.employeeId);
      },
      onSelectFloor: (floorNo) => {
        setShowMeetingMenu(false);
        setShowChatMenu(false);
        setShowViewTools(false);
        setSelectedFloor(floorNo);
        setSelectedDesk(null);
        controller.setSelection(floorNo, null);
        controller.focusFloor(floorNo);
      },
      onClearSelection: () => {
        setShowMeetingMenu(false);
        setShowChatMenu(false);
        setShowViewTools(false);
        setSelectedDesk(null);
        controller.setSelection(null, null);
        setSelectedFloor(null);
      },
      onHover: (info) => setHoverInfo(info),
      onAutoRotateInterrupted: () => setAutoRotate(false),
      onMeetingUpdate: (state) => setActiveMeeting(state)
    });

    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setPaused(!isActive);
  }, [isActive]);

  useEffect(() => {
    if (snapshot && controllerRef.current) {
      controllerRef.current.updateSnapshot(snapshot);
    }
  }, [snapshot]);

  useEffect(() => {
    controllerRef.current?.applyLightingMode(lightingMode);
  }, [lightingMode]);

  useEffect(() => {
    controllerRef.current?.setProjectionMode(projectionMode);
  }, [projectionMode]);

  useEffect(() => {
    controllerRef.current?.setAutoRotate(autoRotate);
  }, [autoRotate]);

  useEffect(() => {
    controllerRef.current?.setShowLabels(showLabels);
  }, [showLabels]);

  useEffect(() => {
    controllerRef.current?.setShowInteractions(showInteractions);
  }, [showInteractions]);

  useEffect(() => {
    controllerRef.current?.applyDragMode(dragMode);
  }, [dragMode]);

  // Keyboard shortcuts + Space-hold temporary pan mode + Up/Down arrow vertical pan
  useEffect(() => {
    const isTyping = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      return Boolean(
        el &&
          (el.tagName === 'INPUT' ||
            el.tagName === 'TEXTAREA' ||
            el.tagName === 'SELECT' ||
            el.isContentEditable)
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isActive || isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.code === 'Space') {
        e.preventDefault();
        controllerRef.current?.applyDragMode('pan');
        return;
      }

      if (e.key >= '1' && e.key <= '9') {
        const floorNo = Number(e.key);
        if (snapshot?.floors.some((f) => f.floorNo === floorNo)) {
          handleFocusFloor(floorNo);
        }
      } else if (e.key === '0' || e.key.toLowerCase() === 'r') {
        handleFocusOverview();
      } else if (e.key === 'ArrowUp' || e.key.toLowerCase() === 'w') {
        e.preventDefault();
        controllerRef.current?.panVertical(0.8);
      } else if (e.key === 'ArrowDown' || e.key.toLowerCase() === 's') {
        e.preventDefault();
        controllerRef.current?.panVertical(-0.8);
      } else if (e.key.toLowerCase() === 'h') {
        setDragMode((prev) => (prev === 'orbit' ? 'pan' : 'orbit'));
      } else if (e.key === '=' || e.key === '+') {
        controllerRef.current?.zoomBy(0.84);
      } else if (e.key === '-') {
        controllerRef.current?.zoomBy(1.18);
      } else if (e.key.toLowerCase() === 'm') {
        setAutoRotate((prev) => !prev);
      } else if (e.key.toLowerCase() === 't') {
        const nextIdx = (LIGHTING_ORDER.indexOf(lightingMode) + 1) % LIGHTING_ORDER.length;
        onLightingModeChange(LIGHTING_ORDER[nextIdx]);
      } else if (e.key.toLowerCase() === 'p') {
        setProjectionMode((prev) => (prev === 'isometric' ? 'perspective' : 'isometric'));
      } else if (e.key.toLowerCase() === 'f') {
        setSelectedFloor(null);
        setSelectedDesk(null);
        controllerRef.current?.setSelection(null, null);
        controllerRef.current?.focusFrontElevation();
      } else if (e.key.toLowerCase() === 'i') {
        setShowInteractions((prev) => !prev);
      } else if (e.key === 'Escape') {
        if (showMeetingMenu) {
          setShowMeetingMenu(false);
        } else if (selectedDesk) {
          setSelectedDesk(null);
          controllerRef.current?.setSelection(selectedFloor, null);
        } else if (selectedFloor !== null) {
          handleFocusOverview();
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        controllerRef.current?.applyDragMode(dragMode);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    snapshot,
    lightingMode,
    dragMode,
    selectedDesk,
    selectedFloor,
    showMeetingMenu,
    handleFocusFloor,
    handleFocusOverview,
    onLightingModeChange
  ]);

  const cycleLighting = () => {
    const nextIdx = (LIGHTING_ORDER.indexOf(lightingMode) + 1) % LIGHTING_ORDER.length;
    onLightingModeChange(LIGHTING_ORDER[nextIdx]);
  };

  const jumpToStatus = (visualState: string) => {
    const matches = allDesks.filter((d) => d.visualState === visualState);
    if (matches.length === 0) return;
    const idx = (statusCycleIdx[visualState] ?? 0) % matches.length;
    setStatusCycleIdx((prev) => ({ ...prev, [visualState]: idx + 1 }));
    handleFocusDesk(matches[idx]);
  };

  const handleDirectDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDesk || !dispatchTitle.trim()) return;
    setDispatching(true);
    try {
      const intake = await apiFetch<{ workOrder: { id: string; code: string } }>(
        '/api/work-orders/intake',
        ctx,
        {
          method: 'POST',
          body: {
            title: dispatchTitle.trim(),
            rawRequest: dispatchTitle.trim(),
            deliverableSpec: dispatchSpec.trim() || `由 ${selectedDesk.name} 交付「${dispatchTitle.trim()}」`,
            dueAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
            acceptanceCriteria: dispatchCriteria
              .split(/[\n；;]/)
              .map((s) => s.trim())
              .filter(Boolean),
            projectId: quickProjectId || activeProjectId || undefined
          }
        }
      );
      if (reviewerId) {
        const dRes = await apiFetch<{ pendingAsync?: boolean }>(`/api/work-orders/${intake.workOrder.id}/dispatch`, ctx, {
          method: 'POST',
          body: { assigneeId: selectedDesk.employeeId, reviewerId, autoExecute: true }
        });
        setQuickAckBadge(`已接单 · ${intake.workOrder.code}`);
        onToast(
          dRes.pendingAsync
            ? `已派单 ${intake.workOrder.code}，执行引擎正在后台处理，完成后自动回写结果与真实用量`
            : `已向 ${selectedDesk.name} 派单 ${intake.workOrder.code} 并锁定验收标准`
        );
      } else {
        onToast(`已接活建单 ${intake.workOrder.code}`);
      }
      setDispatchTitle('');
      setDispatchSpec('');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '派活失败', true);
    } finally {
      setDispatching(false);
    }
  };

  const handleVoiceDispatch = async () => {
    const SpeechRec =
      (window as unknown as {
        SpeechRecognition?: new () => unknown;
        webkitSpeechRecognition?: new () => unknown;
      }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;

    if (SpeechRec && !listening) {
      try {
        setListening(true);
        const rec = new SpeechRec() as {
          lang: string;
          onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
          onerror: () => void;
          onend: () => void;
          start: () => void;
        };
        rec.lang = 'zh-CN';
        rec.onresult = async (ev) => {
          const spoken = ev.results[0]?.[0]?.transcript || '';
          setVoiceNote(spoken);
          if (spoken) {
            const res = await apiFetch<{ workOrder: { code: string } }>('/api/voice/dispatch', ctx, {
              method: 'POST',
              body: { transcript: spoken, targetEmployeeId: selectedDesk?.employeeId }
            });
            onToast(`语音派活成功，已建单 ${res.workOrder.code}`);
            onRefresh();
          }
        };
        rec.onerror = () => setListening(false);
        rec.onend = () => setListening(false);
        rec.start();
        return;
      } catch {
        setListening(false);
      }
    }

    // Never silently fabricate a demo work order when browser speech recognition is unavailable and input is empty!
    const text = voiceNote.trim();
    if (!text) {
      onToast('当前浏览器未开启语音识别，请直接在输入框键入指令后再提交', true);
      return;
    }
    try {
      const res = await apiFetch<{ workOrder: { code: string } }>('/api/voice/dispatch', ctx, {
        method: 'POST',
        body: { transcript: text, targetEmployeeId: selectedDesk?.employeeId }
      });
      onToast(`指令派活成功，已建单 ${res.workOrder.code}`);
      setVoiceNote('');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '语音派活失败', true);
    }
  };

  const focusedFloorObj =
    selectedFloor !== null && snapshot
      ? snapshot.floors.find((f) => f.floorNo === selectedFloor) || null
      : null;

  const hudCard = isDark
    ? 'bg-[#111622]/84 text-slate-100 border-white/12 backdrop-blur-md shadow-[0_8px_30px_rgba(0,0,0,0.45)]'
    : 'bg-white/90 text-zinc-800 border-zinc-900/10 backdrop-blur-md shadow-[0_8px_24px_rgba(15,23,42,0.12)]';

  const hudBtnIdle = isDark
    ? 'bg-[#111622]/82 text-slate-200 border-white/12 hover:bg-[#1b2336]/95 hover:text-white'
    : 'bg-white/90 text-zinc-700 border-zinc-900/10 hover:bg-white hover:text-zinc-950';

  const hudBtnActive = isDark
    ? 'bg-white text-slate-950 border-white font-semibold'
    : 'bg-zinc-900 text-white border-zinc-900 font-semibold';

  const lightingIcon =
    lightingMode === 'night' ? (
      <Moon className="w-3.5 h-3.5" />
    ) : lightingMode === 'dusk' ? (
      <Sunset className="w-3.5 h-3.5" />
    ) : (
      <Sun className="w-3.5 h-3.5" />
    );

  const statusChips = snapshot
    ? [
        { key: 'stuck_escalated', count: snapshot.summary.stuckEscalated },
        { key: 'waiting_approval', count: snapshot.summary.waitingApproval },
        { key: 'working', count: snapshot.summary.working },
        { key: 'in_review', count: snapshot.summary.inReview },
        { key: 'unknown_stale', count: snapshot.summary.unknownStale }
      ].filter((item) => item.count > 0)
    : [];

  const humanCount =
    snapshot?.summary.humanEmployees ?? allDesks.filter((d) => d.isHuman).length;
  const aiCount =
    snapshot?.summary.aiEmployees ?? Math.max(0, (snapshot?.summary.totalEmployees ?? 0) - humanCount);
  const floorCount = snapshot?.floors.length ?? 0;

  return (
    <div className="relative w-full h-[calc(100vh-56px)] min-h-[600px] overflow-hidden select-none">
      {/* Full-bleed Three.js 3D Building Canvas */}
      <div
        ref={mountRef}
        className="absolute inset-0 w-full h-full"
        aria-label={floorCount > 0 ? `虚拟公司三维 ${floorCount} 层办公楼` : '虚拟公司三维办公楼'}
      />

      {!snapshot && (
        <div className="absolute inset-0 flex items-center justify-center bg-[#090c14]/90 text-slate-300 text-sm">
          正在加载三维大楼真实账本快照…
        </div>
      )}

      {/* Top-Left HUD: Live Ledger + Headcount + Drag Mode + Vertical Lift + Zoom Controls */}
      <div className="absolute top-4 left-4 z-10 flex flex-col items-start gap-2.5 pointer-events-none">
        {snapshot && (
          <div className="pointer-events-auto flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={onRefresh}
              title="点击刷新最新账本状态"
              className={`flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs transition-colors cursor-pointer ${hudCard}`}
            >
              <span className="w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
              <span className="opacity-80">账本快照</span>
              <span className="font-mono font-medium tabular-nums">
                {new Date(snapshot.generatedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit'
                })}
              </span>
              <RefreshCw className="w-3 h-3 opacity-60 hover:opacity-100" />
            </button>

            <div
              title={`当前公司实编员工与在线人数（真人 ${humanCount} 名 + AI ${aiCount} 名）`}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs tabular-nums ${hudCard}`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  snapshot.summary.unknownStale === 0 ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              <span className="font-semibold">
                在岗 {snapshot.summary.totalEmployees - snapshot.summary.unknownStale}/{snapshot.summary.totalEmployees} 人
              </span>
            </div>
          </div>
        )}

        <div className="pointer-events-auto flex flex-col gap-1.5">
          {/* Toggle Left-Drag between Orbit (旋转) and Vertical/Planar Pan (拖拽上下移动) */}
          <button
            type="button"
            onClick={() => setDragMode((prev) => (prev === 'orbit' ? 'pan' : 'orbit'))}
            title={
              dragMode === 'pan'
                ? '当前为手掌拖拽上下移动模式，点击切回旋转环绕 (H / 按住空格)'
                : '切换为手掌模式，左键直接上下拖拽楼体 (H / 按住空格)'
            }
            aria-label="切换拖拽上下移动与旋转模式"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${
              dragMode === 'pan' ? hudBtnActive : hudBtnIdle
            }`}
          >
            {dragMode === 'pan' ? <Hand className="w-4 h-4" /> : <RotateCw className="w-4 h-4" />}
          </button>

          <button
            type="button"
            onClick={() => controllerRef.current?.panVertical(1)}
            title="上移楼体视角 (↑)"
            aria-label="上移楼体视角"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${hudBtnIdle}`}
          >
            <ChevronUp className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => controllerRef.current?.panVertical(-1)}
            title="下移楼体视角 (↓)"
            aria-label="下移楼体视角"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${hudBtnIdle}`}
          >
            <ChevronDown className="w-4 h-4" />
          </button>

          <div className="h-1" />

          <button
            type="button"
            onClick={() => controllerRef.current?.zoomBy(0.84)}
            title="放大 (+)"
            aria-label="放大视角"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${hudBtnIdle}`}
          >
            <Plus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => controllerRef.current?.zoomBy(1.18)}
            title="缩小 (-)"
            aria-label="缩小视角"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${hudBtnIdle}`}
          >
            <Minus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleFocusOverview}
            title="重置全景视角 (0)"
            aria-label="重置全景视角"
            className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-colors cursor-pointer ${hudBtnIdle}`}
          >
            <Home className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Top-Center Active Meeting Live Pill */}
      {activeMeeting && !selectedDesk && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 max-w-[min(760px,calc(100vw-220px))] pointer-events-auto animate-modal-in">
          <div className={`px-4 py-2 rounded-2xl border flex items-center gap-3 flex-wrap justify-center ${hudCard}`}>
            <span className="flex items-center gap-1.5 text-xs font-semibold text-amber-400">
              <span className="w-2 h-2 rounded-full bg-amber-400" />
              会议中
            </span>
            <span className="text-xs font-semibold">{activeMeeting.title}</span>
            <span className="text-[11px] opacity-70 tabular-nums">
              {activeMeeting.floorNo}F · {activeMeeting.attendeeIds.length} 人参会
            </span>
            {activeMeeting.currentSpeakerName && (
              <span className="text-[11px] opacity-90 max-w-[260px] truncate">
                {activeMeeting.currentSpeakerName}：{activeMeeting.currentLine}
              </span>
            )}
            <button
              type="button"
              onClick={handleEndMeeting}
              className="px-2.5 py-1 rounded-lg bg-rose-500/90 hover:bg-rose-500 text-white text-[11px] font-medium transition-colors cursor-pointer"
            >
              散会回工位
            </button>
          </div>
        </div>
      )}

      {/* Left-Side Floating Project Lens Card (visible in Overview in open left sky, NEVER obscures rooftop neon sign or floor close-ups!) */}
      {projects.length > 0 && !focusedFloorObj && !selectedDesk && (
        <aside
          aria-label="在办项目聚焦栏"
          className="hidden md:flex flex-col gap-2 absolute top-16 left-16 z-10 w-[236px] pointer-events-auto animate-modal-in"
        >
          <div className={`rounded-2xl border p-2.5 space-y-1.5 ${hudCard}`}>
            <div className="flex items-center justify-between px-1 pb-0.5">
              <span className="text-[11px] font-semibold flex items-center gap-1.5 opacity-90">
                <FolderKanban className="w-3.5 h-3.5 text-sky-400" />
                在办项目
              </span>
              {activeProjectId ? (
                <button
                  type="button"
                  onClick={() => setActiveProjectId(null)}
                  className="text-[10px] opacity-70 hover:opacity-100 underline cursor-pointer"
                >
                  看全部
                </button>
              ) : (
                <span className="text-[10px] font-mono opacity-60 tabular-nums">
                  {projects.length} 项
                </span>
              )}
            </div>

            <div className="space-y-1">
              {projects.slice(0, 5).map((p) => {
                const selected = activeProjectId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setActiveProjectId(selected ? null : p.id)}
                    title={`${p.code} ${p.name} · 负责人 ${p.lead_name || '未指定'} · 点击在楼内高亮团队`}
                    className={`w-full text-left px-2.5 py-1.5 rounded-xl border transition-colors cursor-pointer space-y-1 ${
                      selected
                        ? 'bg-white text-slate-950 border-white shadow-sm'
                        : isDark
                          ? 'bg-white/5 border-white/8 text-slate-100 hover:bg-white/12'
                          : 'bg-zinc-900/4 border-zinc-900/8 text-zinc-800 hover:bg-zinc-900/10'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: p.accent_color }}
                        />
                        <span className="text-[11px] font-medium truncate">{p.name}</span>
                      </div>
                      <span className="font-mono text-[10px] font-semibold tabular-nums shrink-0 opacity-80">
                        {p.progress_pct}%
                      </span>
                    </div>
                    <div
                      className={`w-full h-1 rounded-full overflow-hidden ${
                        selected ? 'bg-slate-200' : isDark ? 'bg-white/12' : 'bg-zinc-900/10'
                      }`}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${Math.max(0, Math.min(100, p.progress_pct))}%`,
                          backgroundColor: p.accent_color
                        }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] opacity-70 tabular-nums">
                      <span>{p.code} · {p.members.length}人</span>
                      <span>{p.delivered_work_orders}/{p.total_work_orders}单</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {activeProject && (
            <div className={`rounded-2xl border p-3 space-y-2 animate-modal-in ${hudCard}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold truncate">
                  团队成员 · {activeProject.members.length} 人
                </span>
                <span className="text-[10px] opacity-70 truncate">
                  负责：{activeProject.lead_name || '未指定'}
                </span>
              </div>
              <div className="flex items-center gap-1 flex-wrap">
                {activeProject.members.map((m) => {
                  const desk = allDesks.find((d) => d.employeeId === m.employeeId);
                  return (
                    <button
                      key={m.employeeId}
                      type="button"
                      onClick={() => desk && handleFocusDesk(desk)}
                      className={`px-2 py-0.5 rounded-lg text-[10px] border transition-colors cursor-pointer ${
                        isDark
                          ? 'bg-white/8 border-white/12 hover:bg-white/18 text-slate-100'
                          : 'bg-zinc-900/5 border-zinc-900/10 hover:bg-zinc-900/12 text-zinc-800'
                      }`}
                    >
                      {m.floorNo}F {m.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </aside>
      )}

      {/* Top-Center Contextual Floor Roster Strip (single crisp row!) */}
      {focusedFloorObj && !selectedDesk && !activeMeeting && (
        <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 max-w-[min(820px,calc(100vw-240px))] pointer-events-auto animate-modal-in">
          <div className={`px-3.5 py-2 rounded-2xl border flex items-center gap-2 flex-nowrap overflow-x-auto no-scrollbar ${hudCard}`}>
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{
                backgroundColor: resolveFloorTheme(focusedFloorObj, snapshot?.company.name).fasciaHex
              }}
            />
            <span className="text-xs font-semibold whitespace-nowrap shrink-0">
              {focusedFloorObj.floorNo}F {focusedFloorObj.departmentName}
            </span>
            <span className="opacity-30 shrink-0">|</span>
            <div className="flex items-center gap-1.5 flex-nowrap shrink-0">
              {focusedFloorObj.desks.map((desk) => {
                const st = STATE_VISUALS[desk.visualState] || STATE_VISUALS.unknown_stale;
                return (
                  <button
                    key={desk.employeeId}
                    type="button"
                    onClick={() => handleFocusDesk(desk)}
                    className={`px-2 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 border whitespace-nowrap transition-colors cursor-pointer ${
                      isDark
                        ? 'bg-white/6 border-white/10 hover:bg-white/14 text-slate-100'
                        : 'bg-zinc-900/5 border-zinc-900/10 hover:bg-zinc-900/10 text-zinc-800'
                    }`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: st.hex }} />
                    <span>{desk.name}</span>
                    <span className="opacity-60 font-normal">{st.shortLabel}</span>
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              onClick={handleFocusOverview}
              aria-label="退出楼层聚焦"
              className="ml-0.5 p-1 rounded-lg opacity-60 hover:opacity-100 shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Top-Right HUD: Floor Elevator Rail */}
      {snapshot && !selectedDesk && (
        <nav
          aria-label="楼层快速切换"
          className="absolute top-4 right-4 z-10 flex flex-col gap-1.5 pointer-events-auto"
        >
          {sortedFloorsDesc.map((floor) => {
            const active = selectedFloor === floor.floorNo;
            const hasStuck = floor.desks.some((d) => d.visualState === 'stuck_escalated');
            const hasApproval = floor.desks.some((d) => d.visualState === 'waiting_approval');
            const hasWorking = floor.desks.some(
              (d) => d.visualState === 'working' || d.visualState === 'in_review'
            );
            return (
              <button
                key={floor.floorNo}
                type="button"
                onClick={() => handleFocusFloor(floor.floorNo)}
                title={`${floor.floorNo}F ${floor.departmentName}（${floor.desks.length}人 · 快捷键 ${floor.floorNo}）`}
                className={`relative w-12 h-9 rounded-xl border text-xs font-medium tabular-nums flex items-center justify-center transition-colors cursor-pointer ${
                  active ? hudBtnActive : hudBtnIdle
                }`}
              >
                {floor.floorNo}F
                {(hasStuck || hasApproval || hasWorking) && (
                  <span
                    className={`absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full ${
                      hasStuck
                        ? 'bg-rose-500'
                        : hasApproval
                          ? 'bg-amber-400'
                          : 'bg-emerald-400'
                    }`}
                  />
                )}
              </button>
            );
          })}
          <button
            type="button"
            onClick={handleFocusOverview}
            title={`回到 ${floorCount || 1} 层楼全景（快捷键 0）`}
            className={`w-12 h-9 rounded-xl border text-xs font-medium flex items-center justify-center transition-colors cursor-pointer ${
              selectedFloor === null ? hudBtnActive : hudBtnIdle
            }`}
          >
            全景
          </button>
        </nav>
      )}

      {/* Unified Single-Row Responsive Bottom HUD Container: ZERO overlap at 1440 / 1280 / 1024 / 390! */}
      <div className="absolute bottom-3 left-3 right-3 z-10 flex items-end justify-between gap-2 pointer-events-none">
        {/* Bottom-Left Controls */}
        <div className="flex items-center gap-1.5 pointer-events-auto flex-wrap sm:flex-nowrap">
          <button
            type="button"
            onClick={handleFocusOverview}
            title="重置为全景视角 (0)"
            className={`px-2.5 py-1.5 rounded-xl border text-xs transition-colors cursor-pointer shrink-0 ${
              selectedFloor === null && !selectedDesk ? hudBtnActive : hudBtnIdle
            }`}
          >
            全景
          </button>

          {/* Organize Meeting Popover Trigger */}
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => {
                setShowChatMenu(false);
                setShowViewTools(false);
                if (activeMeeting) {
                  handleEndMeeting();
                } else {
                  setShowMeetingMenu((prev) => !prev);
                }
              }}
              disabled={meetingBusy}
              title={activeMeeting ? '散会并让参会员工回到工位' : '召集数字员工走动集合并开会'}
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 ${
                activeMeeting
                  ? 'bg-amber-400 text-slate-950 border-amber-300 font-semibold'
                  : showMeetingMenu
                    ? hudBtnActive
                    : hudBtnIdle
              }`}
            >
              <Users className="w-3.5 h-3.5" />
              {meetingBusy ? '召开中…' : activeMeeting ? '散会回工位' : '组织开会'}
            </button>

            {showMeetingMenu && !activeMeeting && (
              <div
                className={`absolute bottom-11 left-0 w-72 max-w-[calc(100vw-24px)] rounded-2xl border p-3.5 space-y-2.5 animate-modal-in ${hudCard}`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">召集数字员工开会</span>
                  <button
                    type="button"
                    onClick={() => setShowMeetingMenu(false)}
                    aria-label="关闭开会菜单"
                    className="opacity-60 hover:opacity-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <input
                  value={meetingTopic}
                  onChange={(e) => setMeetingTopic(e.target.value)}
                  placeholder="会议议题（选填，如：周度排期评审）"
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs border focus:outline-none ${
                    isDark
                      ? 'bg-white/8 border-white/15 text-slate-100 placeholder:text-slate-400'
                      : 'bg-white border-stone-200 text-zinc-900 placeholder:text-stone-400'
                  }`}
                />
                <div className="space-y-1.5">
                  {execMeetingFloor && (
                    <button
                      type="button"
                      onClick={() => handleStartMeeting('executive')}
                      className={`w-full text-left px-3 py-2 rounded-xl border text-xs transition-colors cursor-pointer ${
                        isDark
                          ? 'bg-white/6 border-white/10 hover:bg-white/14'
                          : 'bg-stone-50 border-stone-200 hover:bg-stone-100'
                      }`}
                    >
                      <div className="font-semibold">
                        {execMeetingFloor.floorNo}F {execMeetingFloor.departmentName} · 高管会
                      </div>
                      <div className="text-[11px] opacity-70 mt-0.5">
                        {floorCount > 1
                          ? `各层负责人乘观光电梯到 ${execMeetingFloor.floorNo}F 集合`
                          : `管理层在 ${execMeetingFloor.floorNo}F 会议区集合`}
                      </div>
                    </button>
                  )}
                  {deptMeetingFloor && (
                    <button
                      type="button"
                      onClick={() => handleStartMeeting('floor')}
                      className={`w-full text-left px-3 py-2 rounded-xl border text-xs transition-colors cursor-pointer ${
                        isDark
                          ? 'bg-white/6 border-white/10 hover:bg-white/14'
                          : 'bg-stone-50 border-stone-200 hover:bg-stone-100'
                      }`}
                    >
                      <div className="font-semibold">
                        {deptMeetingFloor.floorNo}F {deptMeetingFloor.departmentName} 站立碰头会
                      </div>
                      <div className="text-[11px] opacity-70 mt-0.5">
                        本层在岗员工起身到走廊围成一圈讨论
                      </div>
                    </button>
                  )}
                  {reviewMeetingFloor && (
                    <button
                      type="button"
                      onClick={() => handleStartMeeting('workorder')}
                      className={`w-full text-left px-3 py-2 rounded-xl border text-xs transition-colors cursor-pointer ${
                        isDark
                          ? 'bg-white/6 border-white/10 hover:bg-white/14'
                          : 'bg-stone-50 border-stone-200 hover:bg-stone-100'
                      }`}
                    >
                      <div className="font-semibold">
                        {reviewMeetingFloor.floorNo}F 在办工单联合评审会
                      </div>
                      <div className="text-[11px] opacity-70 mt-0.5">
                        施工者、异岗检查员与负责人在 {reviewMeetingFloor.floorNo}F 核验
                      </div>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Peer-to-Peer Colleague Interaction Popover */}
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => {
                setShowMeetingMenu(false);
                setShowViewTools(false);
                setShowChatMenu((prev) => !prev);
              }}
              disabled={chatBusy}
              title="安排两位员工起身走动并当面互动交流（支持跨楼层乘电梯）"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 ${
                showChatMenu ? hudBtnActive : hudBtnIdle
              }`}
            >
              <MessageCircle className="w-3.5 h-3.5" />
              {chatBusy ? '连线中…' : '同事交流'}
            </button>

            {showChatMenu && (
              <form
                onSubmit={handleTriggerPeerChat}
                className={`absolute bottom-11 left-0 w-76 max-w-[calc(100vw-24px)] rounded-2xl border p-3.5 space-y-2.5 animate-modal-in ${hudCard}`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold">安排员工走动交流</span>
                  <button
                    type="button"
                    onClick={() => setShowChatMenu(false)}
                    aria-label="关闭交流菜单"
                    className="opacity-60 hover:opacity-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  <div>
                    <label className="block text-[10px] opacity-70 mb-1">发起人</label>
                    <select
                      value={chatFromId}
                      onChange={(e) => setChatFromId(e.target.value)}
                      className={`w-full px-2 py-1.5 rounded-lg text-[11px] border ${
                        isDark
                          ? 'bg-slate-900 border-white/15 text-slate-100'
                          : 'bg-white border-stone-200 text-zinc-900'
                      }`}
                    >
                      {allDesks.map((d) => (
                        <option key={d.employeeId} value={d.employeeId}>
                          {d.floorNo}F {d.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] opacity-70 mb-1">交流对象</label>
                    <select
                      value={chatToId}
                      onChange={(e) => setChatToId(e.target.value)}
                      className={`w-full px-2 py-1.5 rounded-lg text-[11px] border ${
                        isDark
                          ? 'bg-slate-900 border-white/15 text-slate-100'
                          : 'bg-white border-stone-200 text-zinc-900'
                      }`}
                    >
                      {allDesks.map((d) => (
                        <option key={d.employeeId} value={d.employeeId}>
                          {d.floorNo}F {d.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <input
                  value={chatMsg}
                  onChange={(e) => setChatMsg(e.target.value)}
                  placeholder="交流内容（如：核对 PRJ-002 四道闸门证据）"
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs border focus:outline-none ${
                    isDark
                      ? 'bg-white/8 border-white/15 text-slate-100 placeholder:text-slate-400'
                      : 'bg-white border-stone-200 text-zinc-900 placeholder:text-stone-400'
                  }`}
                />
                <button
                  type="submit"
                  disabled={chatBusy}
                  className="w-full py-1.5 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-medium transition-colors cursor-pointer"
                >
                  {chatBusy ? '生成实时对话中…' : '立即走动交流'}
                </button>
              </form>
            )}
          </div>

          {/* Inline secondary controls on xl+ (>=1280px) */}
          <div className="hidden xl:flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setAutoRotate((prev) => !prev)}
              title="开启或暂停慢速环绕漫游 (M)"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${
                autoRotate ? hudBtnActive : hudBtnIdle
              }`}
            >
              <Compass className="w-3.5 h-3.5" />
              漫游
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedFloor(null);
                setSelectedDesk(null);
                controllerRef.current?.setSelection(null, null);
                controllerRef.current?.focusFrontElevation();
              }}
              title="正立面平视全楼 (F)"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${hudBtnIdle}`}
            >
              <LayoutPanelTop className="w-3.5 h-3.5" />
              正立面
            </button>
            <button
              type="button"
              onClick={cycleLighting}
              title="切换光影氛围：夜晚 / 黄昏 / 白天 (T)"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${hudBtnIdle}`}
            >
              {lightingIcon}
              {LIGHTING_PRESETS[lightingMode].label}
            </button>
            <button
              type="button"
              onClick={() =>
                setProjectionMode((prev) => (prev === 'isometric' ? 'perspective' : 'isometric'))
              }
              title="切换等距微缩与透视镜头 (P)"
              className={`px-2.5 py-1.5 rounded-xl border text-xs transition-colors cursor-pointer ${
                projectionMode === 'isometric' ? hudBtnActive : hudBtnIdle
              }`}
            >
              {projectionMode === 'isometric' ? '等距微缩' : '透视视角'}
            </button>
            <button
              type="button"
              onClick={() => setShowInteractions((prev) => !prev)}
              title="显示或隐藏跨层与同层员工协作连线 (I)"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${
                showInteractions ? hudBtnActive : hudBtnIdle
              }`}
            >
              <Share2 className="w-3.5 h-3.5" />
              连线
            </button>
            <button
              type="button"
              onClick={() => setShowLabels((prev) => !prev)}
              title="显示或隐藏工位标牌与实时状态气泡"
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${hudBtnIdle}`}
            >
              {showLabels ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              标牌
            </button>
          </div>

          {/* Compact "视图工具" Popover on <1280px (1024px & 390px): eliminates ALL bottom HUD overlap! */}
          <div className="relative xl:hidden shrink-0">
            <button
              type="button"
              onClick={() => {
                setShowMeetingMenu(false);
                setShowChatMenu(false);
                setShowViewTools((v) => !v);
              }}
              className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center gap-1.5 transition-colors cursor-pointer ${
                showViewTools ? hudBtnActive : hudBtnIdle
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              视图工具
            </button>
            {showViewTools && (
              <div className={`absolute bottom-11 left-0 w-56 rounded-2xl border p-2.5 grid grid-cols-2 gap-1.5 animate-modal-in ${hudCard}`}>
                <button
                  type="button"
                  onClick={() => setAutoRotate((prev) => !prev)}
                  className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center justify-center gap-1 cursor-pointer ${
                    autoRotate ? hudBtnActive : hudBtnIdle
                  }`}
                >
                  <Compass className="w-3.5 h-3.5" /> 漫游
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedFloor(null);
                    setSelectedDesk(null);
                    setShowViewTools(false);
                    controllerRef.current?.setSelection(null, null);
                    controllerRef.current?.focusFrontElevation();
                  }}
                  className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center justify-center gap-1 cursor-pointer ${hudBtnIdle}`}
                >
                  <LayoutPanelTop className="w-3.5 h-3.5" /> 正立面
                </button>
                <button
                  type="button"
                  onClick={cycleLighting}
                  className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center justify-center gap-1 cursor-pointer ${hudBtnIdle}`}
                >
                  {lightingIcon} {LIGHTING_PRESETS[lightingMode].label}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setProjectionMode((prev) => (prev === 'isometric' ? 'perspective' : 'isometric'))
                  }
                  className={`px-2.5 py-1.5 rounded-xl border text-xs cursor-pointer ${
                    projectionMode === 'isometric' ? hudBtnActive : hudBtnIdle
                  }`}
                >
                  {projectionMode === 'isometric' ? '等距微缩' : '透视视角'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowInteractions((prev) => !prev)}
                  className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center justify-center gap-1 cursor-pointer ${
                    showInteractions ? hudBtnActive : hudBtnIdle
                  }`}
                >
                  <Share2 className="w-3.5 h-3.5" /> 连线
                </button>
                <button
                  type="button"
                  onClick={() => setShowLabels((prev) => !prev)}
                  className={`px-2.5 py-1.5 rounded-xl border text-xs flex items-center justify-center gap-1 cursor-pointer ${hudBtnIdle}`}
                >
                  {showLabels ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />} 标牌
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Bottom-Right Interactive Live Ledger Status Chips (never collides with Bottom-Left!) */}
        {statusChips.length > 0 && !selectedDesk && (
          <div className="hidden md:flex items-center gap-1.5 pointer-events-auto shrink-0">
            {statusChips.map(({ key, count }) => {
              const st = STATE_VISUALS[key] || STATE_VISUALS.idle;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => jumpToStatus(key)}
                  title={`点击定位到「${st.label}」的员工工位`}
                  className={`px-2.5 py-1.5 rounded-xl border text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${hudBtnIdle}`}
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: st.hex }} />
                  <span>{st.shortLabel}</span>
                  <span className="tabular-nums font-semibold">{count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Cursor Hover Tooltip */}
      {hoverInfo && !selectedDesk && (
        <div
          className="absolute z-20 pointer-events-none px-3 py-1.5 rounded-xl bg-[#0b101d]/92 text-slate-100 border border-white/15 shadow-lg text-xs whitespace-nowrap"
          style={{
            left: Math.min(hoverInfo.screenX + 14, (mountRef.current?.clientWidth || 1000) - 240),
            top: Math.max(hoverInfo.screenY - 40, 12)
          }}
        >
          {hoverInfo.kind === 'desk' && hoverInfo.desk ? (
            <div className="flex items-center gap-2">
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{
                  backgroundColor:
                    (STATE_VISUALS[hoverInfo.desk.visualState] || STATE_VISUALS.unknown_stale).hex
                }}
              />
              <span className="font-semibold">{hoverInfo.desk.name}</span>
              <span className="text-slate-400">{hoverInfo.desk.title}</span>
              <span className="text-slate-500">·</span>
              <span className="text-slate-200">{hoverInfo.desk.statusLabel}</span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <span className="font-semibold">
                {hoverInfo.floorNo}F {hoverInfo.floorName}
              </span>
              <span className="text-slate-400">· 点击拉近查看</span>
            </div>
          )}
        </div>
      )}

      {/* Lightweight Video-Style Inline Quick Assign Bubble when clicking an employee */}
      {selectedDesk && !showFullDrawer && (
        <div
          aria-label="快捷派活气泡"
          className="absolute top-20 right-6 z-20 w-[min(360px,calc(100vw-32px))] rounded-2xl bg-white/96 backdrop-blur-xl text-zinc-900 border border-stone-200 shadow-2xl p-4 space-y-3 animate-modal-in"
        >
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <span className="font-semibold text-sm">{selectedDesk.name}</span>
                <span className="text-xs text-stone-500">{selectedDesk.title}</span>
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-[11px] text-stone-500 flex-wrap">
                <span className="px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200 font-mono">
                  {selectedDesk.isHuman ? '真人编制' : selectedDesk.modelProfile}
                </span>
                <span>{selectedDesk.floorNo}F · {selectedDesk.statusLabel}</span>
              </div>
              {selectedDesk.projects && selectedDesk.projects.length > 0 && (
                <div className="mt-1.5 flex items-center gap-1 flex-wrap">
                  {selectedDesk.projects.map((pr) => (
                    <span
                      key={pr.id}
                      title={`${pr.code} ${pr.name}`}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-stone-100 text-[10px] text-zinc-700 border border-stone-200"
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ backgroundColor: pr.color }}
                      />
                      {pr.code} {pr.name.length > 8 ? `${pr.name.slice(0, 8)}…` : pr.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setSelectedDesk(null);
                controllerRef.current?.setSelection(selectedFloor, null);
              }}
              aria-label="关闭快捷派活"
              className="p-1 rounded-lg text-stone-400 hover:text-zinc-900 hover:bg-stone-100 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {quickAckBadge && (
            <div className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-500 text-white text-xs font-semibold shadow-md shadow-emerald-500/25">
              ✓ {quickAckBadge}
            </div>
          )}

          {projects.length > 0 && (
            <select
              aria-label="选择所属项目"
              value={quickProjectId}
              onChange={(e) => setQuickProjectId(e.target.value)}
              className="w-full px-2.5 py-1.5 text-[11px] rounded-xl border border-stone-200 bg-stone-50 text-zinc-700"
            >
              <option value="">不归属特定项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  归属项目：{p.code} {p.name}（{p.progress_pct}%）
                </option>
              ))}
            </select>
          )}

          <form
            onSubmit={handleQuickBubbleDispatch}
            className="flex items-center gap-1.5 rounded-full border border-stone-200 bg-stone-50/90 pl-2.5 pr-1.5 py-1.5 shadow-inner"
          >
            <button
              type="button"
              onClick={handleVoiceDispatch}
              title="语音派活"
              className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors cursor-pointer ${
                listening
                  ? 'bg-rose-500 text-white'
                  : 'text-stone-500 hover:text-zinc-900 hover:bg-white'
              }`}
            >
              {listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
            <input
              value={quickTaskText}
              onChange={(e) => setQuickTaskText(e.target.value)}
              placeholder={`请输入任务给 ${selectedDesk.name}…`}
              className="flex-1 bg-transparent text-xs focus:outline-none text-zinc-900 placeholder:text-stone-400"
            />
            <button
              type="submit"
              disabled={dispatching || !quickTaskText.trim()}
              aria-label="发送任务"
              className="w-8 h-8 rounded-full bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-white flex items-center justify-center shadow-sm transition-colors cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </form>

          {(selectedDesk.visualState === 'waiting_approval' || selectedDesk.visualState === 'stuck_escalated') && onOpenControlPlane && (
            <button
              type="button"
              onClick={onOpenControlPlane}
              className="w-full py-1.5 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
            >
              {selectedDesk.visualState === 'waiting_approval' ? '去批准线一键审批 →' : '去告警台立即处置 →'}
            </button>
          )}

          {deskGates.length > 0 && (
            <div className="grid grid-cols-4 gap-1">
              {deskGates.map((g) => (
                <div
                  key={g.gate_key}
                  title={g.summary || g.label}
                  className={`py-1 px-1 rounded-lg border text-center text-[10px] ${
                    g.status === 'passed'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : g.status === 'blocked'
                        ? 'bg-rose-50 border-rose-200 text-rose-800'
                        : 'bg-stone-50 border-stone-200 text-stone-600'
                  }`}
                >
                  <div className="font-semibold truncate">{g.label}</div>
                  <div className="text-[9px] opacity-80">{formatQualityGateStatus(g.status)}</div>
                </div>
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowFullDrawer(true)}
            className="w-full py-1.5 rounded-xl border border-stone-200 text-[11px] text-stone-600 hover:text-zinc-900 hover:bg-stone-50 cursor-pointer"
          >
            展开完整派单、账本溯源与四道闸门 →
          </button>
        </div>
      )}

      {/* Contextual Slide-Over Drawer (Full Governance Mode) */}
      {selectedDesk && showFullDrawer && (
        <aside
          aria-label="员工工位详情与派活"
          className="absolute top-3 right-3 bottom-3 z-20 w-[min(376px,calc(100vw-24px))] rounded-2xl bg-white/96 backdrop-blur-xl text-zinc-900 border border-stone-200/90 shadow-2xl flex flex-col overflow-hidden animate-drawer-in"
        >
          <div className="px-5 pt-4 pb-3.5 border-b border-stone-200/80 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-[11px] font-mono text-stone-500">
                <span>{selectedDesk.code}</span>
                <span>·</span>
                <span>{selectedDesk.deskSlot}</span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-sans border ${
                    (DESK_STATE_META[selectedDesk.visualState] || DESK_STATE_META.unknown_stale).bg
                  } ${
                    (DESK_STATE_META[selectedDesk.visualState] || DESK_STATE_META.unknown_stale).color
                  }`}
                >
                  {selectedDesk.statusLabel}
                </span>
              </div>
              <h3 className="text-base font-semibold text-zinc-900 mt-1 truncate">
                {selectedDesk.name}
                <span className="ml-1.5 text-sm font-normal text-stone-500">
                  {selectedDesk.title}
                </span>
              </h3>
              <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                <span className="px-2 py-0.5 rounded-md bg-stone-100 text-stone-700">
                  {selectedDesk.floorNo}F {selectedDesk.departmentName}
                </span>
                <span className="px-2 py-0.5 rounded-md bg-stone-100 text-stone-700">
                  {selectedDesk.isHuman ? '真人总监编制' : selectedDesk.modelProfile}
                </span>
                {selectedDesk.sensitiveIsolated && (
                  <span className="px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200 flex items-center gap-1">
                    <ShieldAlert className="w-3 h-3" /> 独立容器隔离
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setSelectedDesk(null);
                controllerRef.current?.setSelection(selectedFloor, null);
              }}
              aria-label="关闭工位详情"
              className="p-1.5 rounded-xl text-stone-400 hover:text-zinc-900 hover:bg-stone-100 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto thin-scroll px-5 py-4 space-y-4">
            <div className="rounded-xl bg-stone-50 border border-stone-200/80 p-3.5 text-xs space-y-1.5">
              <div className="font-semibold text-zinc-800 flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5 text-stone-500" />
                账本事实溯源
              </div>
              {selectedDesk.latestLedgerEvent ? (
                <div className="text-[11px] text-stone-600 space-y-1 tabular-nums">
                  <div className="flex justify-between">
                    <span>最新事件序号</span>
                    <span className="font-mono font-medium text-zinc-800">
                      #{selectedDesk.latestLedgerEvent.seq}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>事件类型</span>
                    <span className="text-zinc-800">
                      {formatLedgerEventLabel(selectedDesk.latestLedgerEvent.eventType)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>距上次上报</span>
                    <span className="text-zinc-800">{selectedDesk.ageSec ?? 0} 秒</span>
                  </div>
                </div>
              ) : (
                <div className="text-[11px] text-zinc-500">
                  暂无账本事件，工位自动保持灰态标未知。
                </div>
              )}

              {selectedDesk.activeWorkOrder && (
                <div className="mt-2 pt-2 border-t border-stone-200/80 flex items-start gap-2 text-[11px]">
                  <Tag className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="font-mono text-zinc-500">
                      当前工单 · {selectedDesk.activeWorkOrder.code}
                    </div>
                    <div className="text-zinc-900 font-medium leading-snug mt-0.5">
                      {selectedDesk.activeWorkOrder.title}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {(selectedDesk.visualState === 'waiting_approval' || selectedDesk.visualState === 'stuck_escalated') && onOpenControlPlane && (
              <button
                type="button"
                onClick={onOpenControlPlane}
                className="w-full py-2 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
              >
                {selectedDesk.visualState === 'waiting_approval' ? '前往批准与底座一键审批 →' : '前往批准与底座解除告警 →'}
              </button>
            )}

            {/* Complete Four-Gate Quality Pipeline inside Full Drawer */}
            {selectedDesk.activeWorkOrder && (
              <div className="rounded-xl bg-stone-50 border border-stone-200/80 p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-zinc-900">四道质量闸门流水线</span>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!selectedDesk.activeWorkOrder) return;
                      try {
                        const r = await apiFetch<{ allPassed: boolean; gates: typeof deskGates }>(
                          `/api/work-orders/${selectedDesk.activeWorkOrder.id}/gates/run`,
                          ctx,
                          { method: 'POST', body: { useModelDiffReview: false } }
                        );
                        setDeskGates(r.gates || []);
                        onToast(r.allPassed ? '四道质量闸门全部通过' : '闸门已阻断并短路后续环节', !r.allPassed);
                        onRefresh();
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : '运行闸门失败', true);
                      }
                    }}
                    className="px-2 py-1 rounded-lg bg-zinc-900 text-white text-[10px] hover:bg-zinc-800 cursor-pointer"
                  >
                    运行四道闸门
                  </button>
                </div>
                {deskGates.length === 0 ? (
                  <div className="text-[11px] text-stone-400">暂无闸门运行记录，点击右上角即可一键检测。</div>
                ) : (
                  <div className="grid grid-cols-4 gap-1.5">
                    {deskGates.map((g) => (
                      <div
                        key={g.gate_key}
                        title={g.summary || g.label}
                        className={`py-1.5 px-1 rounded-lg border text-center text-[10px] ${
                          g.status === 'passed'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : g.status === 'blocked'
                              ? 'bg-rose-50 border-rose-200 text-rose-800'
                              : 'bg-white border-stone-200 text-stone-600'
                        }`}
                      >
                        <div className="font-semibold truncate">{g.label}</div>
                        <div className="text-[9px] opacity-80">{formatQualityGateStatus(g.status)}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <form onSubmit={handleDirectDispatch} className="space-y-2.5">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-stone-500" />
                直接给 {selectedDesk.name} 派活
              </div>
              <input
                value={dispatchTitle}
                onChange={(e) => setDispatchTitle(e.target.value)}
                placeholder="要办的事（如：输出本周算力巡检报告）"
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white focus:outline-none focus:border-zinc-900"
                required
              />
              <input
                value={dispatchSpec}
                onChange={(e) => setDispatchSpec(e.target.value)}
                placeholder="交付物说明（选填，默认按标题生成）"
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white focus:outline-none focus:border-zinc-900"
              />
              <textarea
                rows={2}
                value={dispatchCriteria}
                onChange={(e) => setDispatchCriteria(e.target.value)}
                placeholder="验收标准（接活后写死不可改，分号分隔）"
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white focus:outline-none focus:border-zinc-900 resize-none"
              />
              {projects.length > 0 && (
                <div>
                  <label className="block text-[11px] text-stone-500 mb-1">归属项目</label>
                  <select
                    value={quickProjectId}
                    onChange={(e) => setQuickProjectId(e.target.value)}
                    className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                  >
                    <option value="">不指定项目</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.code} · {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label className="block text-[11px] text-stone-500 mb-1">
                  指定异岗检查员（只查不改）
                </label>
                <select
                  value={reviewerId}
                  onChange={(e) => setReviewerId(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs rounded-xl border border-stone-200 bg-white"
                >
                  {allDesks
                    .filter(
                      (d) =>
                        d.employeeId !== selectedDesk.employeeId && d.title !== selectedDesk.title
                    )
                    .map((d) => (
                      <option key={d.employeeId} value={d.employeeId}>
                        {d.name} · {d.title}（{d.code}）
                      </option>
                    ))}
                </select>
              </div>
              <button
                type="submit"
                disabled={dispatching}
                className="w-full py-2.5 px-3 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 disabled:opacity-50 flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                {dispatching ? '派单与分配算力中…' : '立即派单并锁定验收标准'}
              </button>
            </form>

            <div className="pt-3.5 border-t border-stone-200/80 space-y-2">
              <div className="text-xs font-semibold text-zinc-900">语音派活</div>
              <input
                value={voiceNote}
                onChange={(e) => setVoiceNote(e.target.value)}
                placeholder="点下方按钮口述指令，或直接输入语音文本…"
                className="w-full px-3 py-2 text-xs rounded-xl border border-stone-200 bg-white"
              />
              <button
                type="button"
                onClick={handleVoiceDispatch}
                className={`w-full py-2 px-3 rounded-xl text-xs font-medium border flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                  listening
                    ? 'bg-rose-50 border-rose-300 text-rose-700'
                    : 'bg-stone-50 border-stone-200 text-zinc-800 hover:bg-stone-100'
                }`}
              >
                {listening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                {listening ? '正在聆听语音…' : '开始语音派活'}
              </button>
            </div>
          </div>
        </aside>
      )}
    </div>
  );
};
