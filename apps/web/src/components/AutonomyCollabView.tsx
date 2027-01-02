import React, { useEffect, useState } from 'react';
import {
  Bot,
  CheckCircle2,
  Compass,
  Hand,
  Hash,
  MessageSquare,
  OctagonAlert,
  Pause,
  Play,
  Radio,
  Send,
  Sparkles,
  Target,
  Users
} from 'lucide-react';
import { apiFetch, type ApiContext } from '../lib/api';

interface ChannelRow {
  id: string;
  slug: string;
  name: string;
  channel_type: string;
  message_count: number;
}

interface ChannelMsgRow {
  id: string;
  sender_name: string;
  sender_role: string;
  message_type: string;
  content: string;
  reactions: Array<{ signal: string; employeeId: string; note: string }>;
  created_at: string;
}

interface DiscussionRow {
  id: string;
  topic: string;
  trigger_source: string;
  current_stage: string;
  round_count: number;
  max_rounds: number;
  spent_usd: number;
  budget_cap_usd: number;
  repetition_score: number;
  consensus_summary: string;
  status: string;
  host_name: string | null;
  turn_count: number;
}

interface DiscussionTurnRow {
  id: string;
  round_no: number;
  stage: string;
  speaker_name: string;
  speaker_title: string;
  is_human: boolean;
  content: string;
  tool_calls_json: Array<{ tool: string; resultSummary: string }>;
  citations_json: string[];
  semantic_signal: string;
}

interface SignalRow {
  id: string;
  signal_source: string;
  title: string;
  summary: string;
  status: string;
  matched_employee_name: string | null;
  work_order_code: string | null;
}

interface CollabReqRow {
  id: string;
  title: string;
  detail: string;
  status: string;
  requester_name: string;
  target_name: string;
  child_work_order_code: string | null;
  response_summary: string;
}

interface GoalRow {
  id: string;
  title: string;
  project_code: string | null;
  project_name: string | null;
  status: string;
  closing_summary: string;
  check_report_json: { deliveredCount?: number; totalOrders?: number; blockedCodes?: string[] };
}

interface RuntimeSessionRow {
  id: string;
  employee_name: string;
  employee_code: string;
  workspace_key: string;
  status: string;
  work_order_code: string | null;
  steering_notes_json: Array<{ by: string; instruction: string }>;
}

interface HandoffRow {
  id: string;
  title: string;
  reason_type: string;
  instructions: string;
  portable_url: string;
  status: string;
  requester_name: string;
  target_human_name: string | null;
}

const STAGE_LABELS: Record<string, string> = {
  clarify: '议题澄清',
  evidence: '举证发言',
  challenge: '异议质询',
  draft_consensus: '共识草案',
  finalized: '已定稿',
  escalated_human: '已升级人类拍板'
};

export const AutonomyCollabView: React.FC<{
  ctx: ApiContext;
  employees: Array<{ id: string; code: string; name: string; title: string; is_human?: boolean }>;
  onToast: (msg: string, isError?: boolean) => void;
}> = ({ ctx, employees, onToast }) => {
  const [subTab, setSubTab] = useState<'collab' | 'autonomy' | 'fifo'>('collab');
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [activeChannelId, setActiveChannelId] = useState('');
  const [messages, setMessages] = useState<ChannelMsgRow[]>([]);
  const [msgText, setMsgText] = useState('');

  const [discussions, setDiscussions] = useState<DiscussionRow[]>([]);
  const [selectedDiscId, setSelectedDiscId] = useState('');
  const [discTurns, setDiscTurns] = useState<DiscussionTurnRow[]>([]);
  const [discTopic, setDiscTopic] = useState('');
  const [interveneText, setInterveneText] = useState('');

  const [signals, setSignals] = useState<SignalRow[]>([]);
  const [collabReqs, setCollabReqs] = useState<CollabReqRow[]>([]);
  const [goals, setGoals] = useState<GoalRow[]>([]);
  const [sigTitle, setSigTitle] = useState('');
  const [sigSource, setSigSource] = useState<'channel_action_item' | 'backlog_pool' | 'external_event' | 'upstream_handoff'>('external_event');
  const [sigSummary, setSigSummary] = useState('');
  const [collabTargetId, setCollabTargetId] = useState('');
  const [collabTitle, setCollabTitle] = useState('');

  const [sessions, setSessions] = useState<RuntimeSessionRow[]>([]);
  const [handoffs, setHandoffs] = useState<HandoffRow[]>([]);
  const [wsKey, setWsKey] = useState('repo-core-main');
  const [steerInputBySess, setSteerInputBySess] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  const aiEmps = employees.filter((e) => !e.is_human);

  const loadCollab = async () => {
    const [chRes, dRes] = await Promise.all([
      apiFetch<{ channels: ChannelRow[] }>('/api/channels', ctx),
      apiFetch<{ discussions: DiscussionRow[] }>('/api/discussions', ctx)
    ]);
    setChannels(chRes.channels);
    const chId = activeChannelId && chRes.channels.some((c) => c.id === activeChannelId)
      ? activeChannelId
      : (chRes.channels[0]?.id || '');
    setActiveChannelId(chId);
    if (chId) {
      const mRes = await apiFetch<{ messages: ChannelMsgRow[] }>(`/api/channels/${chId}/messages`, ctx);
      setMessages(mRes.messages);
    }
    setDiscussions(dRes.discussions);
    const dId = selectedDiscId && dRes.discussions.some((d) => d.id === selectedDiscId)
      ? selectedDiscId
      : (dRes.discussions[0]?.id || '');
    setSelectedDiscId(dId);
    if (dId) {
      const dt = await apiFetch<{ turns: DiscussionTurnRow[] }>(`/api/discussions/${dId}`, ctx);
      setDiscTurns(dt.turns);
    }
  };

  const loadAutonomy = async () => {
    const [sRes, cRes, gRes] = await Promise.all([
      apiFetch<{ signals: SignalRow[] }>('/api/orchestration/signals', ctx),
      apiFetch<{ collabRequests: CollabReqRow[] }>('/api/orchestration/collab-requests', ctx),
      apiFetch<{ goals: GoalRow[] }>('/api/orchestration/goals', ctx)
    ]);
    setSignals(sRes.signals);
    setCollabReqs(cRes.collabRequests);
    setGoals(gRes.goals);
  };

  const loadFifo = async () => {
    const qRes = await apiFetch<{ sessions: RuntimeSessionRow[]; handoffs: HandoffRow[] }>('/api/runtime/queue', ctx);
    setSessions(qRes.sessions);
    setHandoffs(qRes.handoffs);
  };

  useEffect(() => {
    loadCollab().catch(() => undefined);
    loadAutonomy().catch(() => undefined);
    loadFifo().catch(() => undefined);
  }, [ctx.companyId]);

  useEffect(() => {
    if (!activeChannelId) return;
    apiFetch<{ messages: ChannelMsgRow[] }>(`/api/channels/${activeChannelId}/messages`, ctx)
      .then((r) => setMessages(r.messages))
      .catch(() => undefined);
  }, [activeChannelId]);

  useEffect(() => {
    if (!selectedDiscId) return;
    apiFetch<{ turns: DiscussionTurnRow[] }>(`/api/discussions/${selectedDiscId}`, ctx)
      .then((r) => setDiscTurns(r.turns))
      .catch(() => undefined);
  }, [selectedDiscId]);

  useEffect(() => {
    if (!collabTargetId && aiEmps[0]?.id) setCollabTargetId(aiEmps[0].id);
  }, [employees]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeChannelId || !msgText.trim()) return;
    setBusy('send-msg');
    try {
      await apiFetch(`/api/channels/${activeChannelId}/messages`, ctx, { method: 'POST', body: { content: msgText.trim() } });
      setMsgText('');
      await loadCollab();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发送失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleStartDiscussion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!discTopic.trim() || aiEmps.length < 2) return;
    setBusy('start-disc');
    try {
      const pIds = aiEmps.slice(0, 3).map((e) => e.id);
      const res = await apiFetch<{ discussion: DiscussionRow }>('/api/discussions', ctx, {
        method: 'POST',
        body: { topic: discTopic.trim(), channelId: activeChannelId || null, participantIds: pIds, maxRounds: 5, budgetCapUsd: 0.5 }
      });
      setDiscTopic('');
      setSelectedDiscId(res.discussion.id);
      onToast('已拉起多智能体独立讨论，各岗位将以独立会话带只读工具举证发言');
      await loadCollab();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '发起失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleStepDiscussion = async (id: string) => {
    setBusy(`step-${id}`);
    try {
      const res = await apiFetch<{ escalated: boolean; guardrailReason?: string }>(`/api/discussions/${id}/step`, ctx, { method: 'POST', body: {} });
      onToast(res.escalated ? `讨论触发护栏：${res.guardrailReason}` : '本轮各数字员工已完成只读工具查证与独立发言', res.escalated);
      await loadCollab();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '推进失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleIntervene = async (id: string, signal: 'agree' | 'veto' | 'pause' | 'redirect') => {
    const content = interveneText.trim() || `人类负责人发出语义指令：${signal}`;
    setBusy(`int-${id}`);
    try {
      await apiFetch(`/api/discussions/${id}/intervene`, ctx, { method: 'POST', body: { content, signal } });
      setInterveneText('');
      onToast('已注入真人约束，下一轮数字员工立即吸收');
      await loadCollab();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '介入失败', true);
    } finally {
      setBusy(null);
    }
  };

  const handleFinalizeDiscussion = async (id: string) => {
    setBusy(`fin-${id}`);
    try {
      const res = await apiFetch<{ createdSignals: unknown[] }>(`/api/discussions/${id}/finalize`, ctx, {
        method: 'POST',
        body: { convertToSignals: true }
      });
      onToast(`讨论已定稿归档公司手册，并提取 ${res.createdSignals.length} 条待办信号入池`);
      await Promise.all([loadCollab(), loadAutonomy()]);
    } catch (err) {
      onToast(err instanceof Error ? err.message : '定稿失败', true);
    } finally {
      setBusy(null);
    }
  };

  const activeDisc = discussions.find((d) => d.id === selectedDiscId) || discussions[0];

  return (
    <div className="space-y-5">
      <div className="bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900 flex items-center gap-1.5">
            <Bot className="w-4 h-4 text-zinc-700" /> 频道协作与数字员工自治中枢
          </h2>
          <p className="text-xs text-stone-500 mt-0.5">
            多智能体带工具独立讨论、四类信号自主认领与拆单、点对点同事协作、FIFO 防撞车队列、毫秒级急停与非阻塞人机交接。
          </p>
        </div>
        <div className="flex gap-1.5">
          {[
            { id: 'collab', label: '频道与独立讨论' },
            { id: 'autonomy', label: `自主接活与目标看护 (${signals.filter((s) => s.status === 'open').length})` },
            { id: 'fifo', label: `FIFO 队列与人机交接 (${handoffs.filter((h) => h.status === 'pending').length})` }
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as typeof subTab)}
              className={`px-3 py-1.5 rounded-xl text-xs cursor-pointer transition ${
                subTab === t.id ? 'bg-zinc-900 text-white font-medium' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'collab' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Channels & Message Stream */}
          <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-4 flex flex-col gap-3">
            <div className="flex items-center gap-1.5 flex-wrap">
              {channels.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setActiveChannelId(c.id)}
                  className={`px-2.5 py-1 rounded-lg text-xs inline-flex items-center gap-1 cursor-pointer ${
                    activeChannelId === c.id ? 'bg-zinc-900 text-white' : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
                  }`}
                >
                  <Hash className="w-3 h-3" /> {c.name}
                </button>
              ))}
            </div>
            <div className="flex-1 min-h-[260px] max-h-[380px] overflow-y-auto space-y-2 pr-1">
              {messages.length === 0 ? (
                <div className="py-10 text-center text-xs text-stone-400">频道暂无发言，在下方抛出议题或同步进展。</div>
              ) : (
                messages.map((m) => (
                  <div key={m.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-xs space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-zinc-900">{m.sender_name}</span>
                      <span className="text-stone-400">{new Date(m.created_at).toLocaleTimeString()}</span>
                    </div>
                    <div className="text-stone-700 leading-relaxed">{m.content}</div>
                    <div className="flex items-center gap-1.5 pt-1">
                      {(['agree', 'veto', 'pause', 'redirect'] as const).map((sig) => (
                        <button
                          key={sig}
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/channels/messages/${m.id}/react`, ctx, { method: 'POST', body: { signal: sig } });
                            await loadCollab();
                          }}
                          className="px-1.5 py-0.5 rounded bg-white border border-stone-200 text-[10px] text-stone-600 hover:border-zinc-400 cursor-pointer"
                        >
                          {sig === 'agree' ? '同意' : sig === 'veto' ? '否决' : sig === 'pause' ? '暂停' : '转向'}
                          {m.reactions.filter((r) => r.signal === sig).length > 0 ? ` ${m.reactions.filter((r) => r.signal === sig).length}` : ''}
                        </button>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
            <form onSubmit={handleSendMessage} className="flex gap-2">
              <input
                value={msgText}
                onChange={(e) => setMsgText(e.target.value)}
                placeholder="在频道发言或同步进展…"
                className="flex-1 px-3 py-2 text-xs rounded-xl border border-stone-200"
              />
              <button type="submit" disabled={busy === 'send-msg'} className="px-3 py-2 rounded-xl bg-zinc-900 text-white text-xs inline-flex items-center gap-1 cursor-pointer">
                <Send className="w-3.5 h-3.5" /> 发送
              </button>
            </form>
          </div>

          {/* Right: Multi-Agent Independent Discussion Engine */}
          <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <MessageSquare className="w-4 h-4 text-zinc-700" /> 多智能体独立举证讨论（五步收敛）
              </div>
              <form onSubmit={handleStartDiscussion} className="flex gap-1.5">
                <input
                  value={discTopic}
                  onChange={(e) => setDiscTopic(e.target.value)}
                  placeholder="输入议题拉起多角色独立讨论…"
                  className="px-2.5 py-1 text-xs rounded-lg border border-stone-200 w-56"
                />
                <button type="submit" disabled={busy === 'start-disc'} className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-xs cursor-pointer">
                  拉起讨论
                </button>
              </form>
            </div>

            {discussions.length > 0 && (
              <div className="flex gap-1.5 flex-wrap">
                {discussions.slice(0, 5).map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => setSelectedDiscId(d.id)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] border cursor-pointer ${
                      activeDisc?.id === d.id ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-stone-50 text-stone-700 border-stone-200'
                    }`}
                  >
                    {d.topic.slice(0, 22)} · {STAGE_LABELS[d.current_stage] || d.current_stage} ({d.round_count}/{d.max_rounds})
                  </button>
                ))}
              </div>
            )}

            {activeDisc ? (
              <div className="space-y-3">
                <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-zinc-900">{activeDisc.topic}</div>
                    <div className="text-[11px] text-stone-500 mt-0.5 tabular-nums">
                      阶段：{STAGE_LABELS[activeDisc.current_stage] || activeDisc.current_stage} · 轮次 {activeDisc.round_count}/{activeDisc.max_rounds} · 预算 ${Number(activeDisc.spent_usd).toFixed(4)}/${Number(activeDisc.budget_cap_usd).toFixed(2)} · 重复度 {(Number(activeDisc.repetition_score) * 100).toFixed(0)}%
                    </div>
                  </div>
                  <div className="flex gap-1.5">
                    {activeDisc.status === 'active' && (
                      <button type="button" disabled={busy === `step-${activeDisc.id}`} onClick={() => handleStepDiscussion(activeDisc.id)} className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer">
                        <Play className="w-3 h-3" /> 推进一轮举证
                      </button>
                    )}
                    {activeDisc.status !== 'closed' && (
                      <button type="button" disabled={busy === `fin-${activeDisc.id}`} onClick={() => handleFinalizeDiscussion(activeDisc.id)} className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer">
                        <CheckCircle2 className="w-3 h-3" /> 定稿并转待办
                      </button>
                    )}
                  </div>
                </div>

                <div className="max-h-60 overflow-y-auto space-y-2 pr-1">
                  {discTurns.map((t) => (
                    <div key={t.id} className={`p-2.5 rounded-xl border text-xs space-y-1 ${t.is_human ? 'bg-amber-50/70 border-amber-200' : 'bg-white border-stone-200'}`}>
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-zinc-900">{t.speaker_name}（{t.speaker_title}）</span>
                        <span className="text-stone-400">R{t.round_no} · {STAGE_LABELS[t.stage] || t.stage}</span>
                      </div>
                      <p className="text-stone-700 leading-relaxed">{t.content}</p>
                      {t.tool_calls_json && t.tool_calls_json.length > 0 && (
                        <div className="flex flex-wrap gap-1 pt-0.5">
                          {t.tool_calls_json.map((tc, i) => (
                            <span key={i} className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-[10px] font-mono text-sky-900">
                              tool:{tc.tool}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {activeDisc.status !== 'closed' && (
                  <div className="flex flex-wrap gap-1.5 pt-1 border-t border-stone-200">
                    <input
                      value={interveneText}
                      onChange={(e) => setInterveneText(e.target.value)}
                      placeholder="真人随时插话补充约束…"
                      className="flex-1 min-w-[180px] px-2.5 py-1.5 text-xs rounded-lg border border-stone-200"
                    />
                    <button type="button" onClick={() => handleIntervene(activeDisc.id, 'redirect')} className="px-2.5 py-1.5 rounded-lg bg-amber-600 text-white text-[11px] cursor-pointer">插话改向</button>
                    <button type="button" onClick={() => handleIntervene(activeDisc.id, 'agree')} className="px-2.5 py-1.5 rounded-lg border border-emerald-300 text-emerald-800 text-[11px] cursor-pointer">同意放行</button>
                    <button type="button" onClick={() => handleIntervene(activeDisc.id, 'pause')} className="px-2.5 py-1.5 rounded-lg border border-rose-300 text-rose-800 text-[11px] cursor-pointer">暂停讨论</button>
                  </div>
                )}
              </div>
            ) : (
              <div className="py-12 text-center text-xs text-stone-400 border border-dashed border-stone-200 rounded-xl">
                输入议题拉起一场多智能体独立讨论，观察各岗位调用只读工具实证发言。
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'autonomy' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <Radio className="w-4 h-4 text-zinc-700" /> 四类任务信号池与自主认领 / 拆单
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!sigTitle.trim()) return;
                setBusy('add-sig');
                try {
                  await apiFetch('/api/orchestration/signals', ctx, {
                    method: 'POST',
                    body: { signalSource: sigSource, title: sigTitle.trim(), summary: sigSummary.trim() }
                  });
                  setSigTitle('');
                  setSigSummary('');
                  onToast('信号已进入自治待办池并完成能力匹配评分');
                  await loadAutonomy();
                } catch (err) {
                  onToast(err instanceof Error ? err.message : '入池失败', true);
                } finally {
                  setBusy(null);
                }
              }}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2 p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs"
            >
              <select value={sigSource} onChange={(e) => setSigSource(e.target.value as typeof sigSource)} className="sm:col-span-3 px-2 py-1.5 rounded-lg border border-stone-200 bg-white">
                <option value="external_event">外部告警/Issue</option>
                <option value="channel_action_item">频道行动项</option>
                <option value="backlog_pool">项目待办池</option>
                <option value="upstream_handoff">上游交接</option>
              </select>
              <input value={sigTitle} onChange={(e) => setSigTitle(e.target.value)} placeholder="任务信号标题（如：修复后端鉴权超时）" className="sm:col-span-4 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white" />
              <input value={sigSummary} onChange={(e) => setSigSummary(e.target.value)} placeholder="详细背景（留空将自动触发拆单讨论）" className="sm:col-span-3 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white" />
              <button type="submit" disabled={busy === 'add-sig'} className="sm:col-span-2 px-3 py-1.5 rounded-lg bg-zinc-900 text-white cursor-pointer">发布信号</button>
            </form>
            <div className="space-y-2 max-h-72 overflow-y-auto">
              {signals.map((s) => (
                <div key={s.id} className="p-3 rounded-xl border border-stone-200 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-zinc-900 flex items-center gap-1.5">
                      <span className="px-1.5 py-0.5 rounded bg-stone-100 text-[10px] font-mono">{s.signal_source}</span>
                      <span className="truncate">{s.title}</span>
                    </div>
                    <div className="text-[11px] text-stone-500 mt-0.5">
                      推荐岗位：{s.matched_employee_name || '待匹配'} · 状态：{s.status} {s.work_order_code ? `· ${s.work_order_code}` : ''}
                    </div>
                  </div>
                  {s.status === 'open' && (
                    <button
                      type="button"
                      disabled={busy === `triage-${s.id}`}
                      onClick={async () => {
                        setBusy(`triage-${s.id}`);
                        try {
                          const r = await apiFetch<{ mode: string }>(`/api/orchestration/signals/${s.id}/auto-triage`, ctx, { method: 'POST', body: {} });
                          onToast(r.mode === 'auto_claimed' ? '高置信度任务已由最优岗位自主认领开工' : '复杂需求已自动拆分子工单并拉起澄清讨论');
                          await Promise.all([loadAutonomy(), loadCollab()]);
                        } catch (err) {
                          onToast(err instanceof Error ? err.message : '分诊失败', true);
                        } finally {
                          setBusy(null);
                        }
                      }}
                      className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] shrink-0 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Sparkles className="w-3 h-3" /> 自主认领/拆单
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Users className="w-4 h-4 text-zinc-700" /> 点对点跨岗位同事协作单
              </div>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!collabTitle.trim() || !collabTargetId) return;
                  setBusy('add-collab');
                  try {
                    await apiFetch('/api/orchestration/collab-requests', ctx, {
                      method: 'POST',
                      body: { targetEmployeeId: collabTargetId, title: collabTitle.trim(), detail: collabTitle.trim() }
                    });
                    setCollabTitle('');
                    onToast('已向同事直发协作单并生成子工单，无需人工传话');
                    await loadAutonomy();
                  } catch (err) {
                    onToast(err instanceof Error ? err.message : '发起协作失败', true);
                  } finally {
                    setBusy(null);
                  }
                }}
                className="flex flex-wrap gap-1.5 text-xs"
              >
                <select value={collabTargetId} onChange={(e) => setCollabTargetId(e.target.value)} className="px-2 py-1.5 rounded-lg border border-stone-200 bg-white">
                  {aiEmps.map((e) => <option key={e.id} value={e.id}>{e.name} · {e.title}</option>)}
                </select>
                <input value={collabTitle} onChange={(e) => setCollabTitle(e.target.value)} placeholder="协作事项（如：同步接口字段变更）" className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-lg border border-stone-200" />
                <button type="submit" disabled={busy === 'add-collab'} className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white cursor-pointer">发起</button>
              </form>
              <div className="space-y-1.5 max-h-40 overflow-y-auto">
                {collabReqs.map((cr) => (
                  <div key={cr.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-medium text-zinc-900 truncate">{cr.title}</div>
                      <div className="text-stone-500">{cr.requester_name} → {cr.target_name} · {cr.child_work_order_code || ''} · {cr.status}</div>
                    </div>
                    {cr.status !== 'completed' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/orchestration/collab-requests/${cr.id}/complete`, ctx, { method: 'POST', body: { responseSummary: '已完成跨岗位协作并交付结果' } });
                          onToast('同事协作单已回传交付');
                          await loadAutonomy();
                        }}
                        className="px-2 py-0.5 rounded bg-emerald-700 text-white text-[10px] shrink-0 cursor-pointer"
                      >
                        交付回传
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-2.5">
              <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
                <Target className="w-4 h-4 text-zinc-700" /> 父目标看护与自动结项（{goals.length}）
              </div>
              {goals.length === 0 ? (
                <div className="py-4 text-center text-xs text-stone-400">暂无登记父目标看护项</div>
              ) : (
                goals.map((g) => (
                  <div key={g.id} className="p-2.5 rounded-xl bg-stone-50 border border-stone-200 text-[11px] flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-zinc-900">{g.title}</div>
                      <div className="text-stone-500">{g.closing_summary || `状态：${g.status}`}</div>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const r = await apiFetch<{ goal: GoalRow }>(`/api/orchestration/goals/${g.id}/inspect`, ctx, { method: 'POST', body: {} });
                        onToast(r.goal.closing_summary);
                        await loadAutonomy();
                      }}
                      className="px-2 py-1 rounded-lg border border-stone-300 bg-white text-[10px] shrink-0 cursor-pointer"
                    >
                      巡检闭环
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === 'fifo' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <div className="lg:col-span-7 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-zinc-900">防撞车 FIFO 执行会话（暂停 / 转向 / 毫秒急停 / 人机交接）</div>
              <div className="flex gap-1.5">
                <input value={wsKey} onChange={(e) => setWsKey(e.target.value)} placeholder="工作区标识" className="px-2.5 py-1 text-xs font-mono rounded-lg border border-stone-200 w-36" />
                <button
                  type="button"
                  disabled={busy === 'enqueue' || !aiEmps[0]}
                  onClick={async () => {
                    setBusy('enqueue');
                    try {
                      const r = await apiFetch<{ startedImmediately: boolean }>('/api/runtime/queue/enqueue', ctx, {
                        method: 'POST',
                        body: { workspaceKey: wsKey.trim() || 'default', employeeId: aiEmps[0]?.id }
                      });
                      onToast(r.startedImmediately ? '工作区空闲，任务立即启动执行' : '同工作区运行中，任务已安全排入 FIFO 队列');
                      await loadFifo();
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '入队失败', true);
                    } finally {
                      setBusy(null);
                    }
                  }}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-xs cursor-pointer"
                >
                  派入 FIFO 队列
                </button>
              </div>
            </div>

            <div className="space-y-2 max-h-80 overflow-y-auto">
              {sessions.length === 0 ? (
                <div className="py-8 text-center text-xs text-stone-400">暂无运行中或排队的 FIFO 执行会话</div>
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="p-3 rounded-xl border border-stone-200 bg-stone-50/50 text-xs space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="font-semibold text-zinc-900">{s.employee_name}</span>
                        <span className="text-stone-500 font-mono"> · ws:{s.workspace_key}</span>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                        s.status === 'running' ? 'bg-emerald-100 text-emerald-800' :
                        s.status === 'stopped_estop' ? 'bg-rose-100 text-rose-800' :
                        s.status === 'handoff_waiting' ? 'bg-amber-100 text-amber-800' : 'bg-stone-200 text-stone-700'
                      }`}>{s.status}</span>
                    </div>
                    {!['completed', 'stopped_estop'].includes(s.status) && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          value={steerInputBySess[s.id] || ''}
                          onChange={(e) => setSteerInputBySess((prev) => ({ ...prev, [s.id]: e.target.value }))}
                          placeholder="输入转向指令…"
                          className="flex-1 min-w-[120px] px-2 py-1 text-[11px] rounded-lg border border-stone-200 bg-white"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/runtime/sessions/${s.id}/steer`, ctx, {
                              method: 'POST',
                              body: { instruction: steerInputBySess[s.id]?.trim() || '优先补充边界单元测试' }
                            });
                            onToast('已动态注入转向指令');
                            await loadFifo();
                          }}
                          className="px-2 py-1 rounded-lg border border-stone-300 bg-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Compass className="w-3 h-3" /> 转向
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/runtime/sessions/${s.id}/pause`, ctx, { method: 'POST', body: {} });
                            onToast('会话已暂停并保存断点');
                            await loadFifo();
                          }}
                          className="px-2 py-1 rounded-lg border border-stone-300 bg-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Pause className="w-3 h-3" /> 暂停
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/runtime/sessions/${s.id}/handoff`, ctx, {
                              method: 'POST',
                              body: { reasonType: 'external_login', title: '外部控制台登录授权', instructions: '请完成第三方平台 SSO 登录确认后点回传续跑', portableUrl: 'https://auth.example.internal/login' }
                            });
                            onToast('已挂起当前分支发起人机交接，队列下一任务自动顶上不阻塞算力');
                            await loadFifo();
                          }}
                          className="px-2 py-1 rounded-lg bg-amber-600 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Hand className="w-3 h-3" /> 人机交接
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await apiFetch<{ estopLatencyMs: number }>(`/api/runtime/sessions/${s.id}/estop`, ctx, { method: 'POST', body: { reason: '人工一键急停' } });
                            onToast(`一键急停生效（耗时 ${r.estopLatencyMs}ms），算力与文件锁已回收`);
                            await loadFifo();
                          }}
                          className="px-2 py-1 rounded-lg bg-rose-600 text-white text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <OctagonAlert className="w-3 h-3" /> 急停
                        </button>
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="lg:col-span-5 bg-white rounded-2xl border border-[#e6e3dc] p-5 space-y-3">
            <div className="text-xs font-semibold text-zinc-900 flex items-center gap-1.5">
              <Hand className="w-4 h-4 text-amber-600" /> 待处理人机交接队列（{handoffs.filter((h) => h.status === 'pending').length}）
            </div>
            <div className="space-y-2 max-h-80 overflow-y-auto">
              {handoffs.length === 0 ? (
                <div className="py-8 text-center text-xs text-stone-400">当前无待人工处理交接项</div>
              ) : (
                handoffs.map((h) => (
                  <div key={h.id} className="p-3 rounded-xl border border-stone-200 bg-amber-50/40 text-xs space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-zinc-900">{h.title}</span>
                      <span className="px-1.5 py-0.5 rounded bg-white border border-stone-200 text-[10px]">{h.status}</span>
                    </div>
                    <p className="text-[11px] text-stone-600">{h.instructions}</p>
                    {h.portable_url && <div className="text-[10px] font-mono text-sky-700 truncate">{h.portable_url}</div>}
                    {h.status === 'pending' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await apiFetch(`/api/runtime/handoffs/${h.id}/complete`, ctx, { method: 'POST', body: { resolutionNote: '真人已完成验证，继续自动推进' } });
                          onToast('人工交接已完成，原挂起分支已自动唤醒续跑');
                          await loadFifo();
                        }}
                        className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white text-[11px] cursor-pointer"
                      >
                        我已处理完，唤醒原会话续跑
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
