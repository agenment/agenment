import React, { useEffect, useState } from 'react';
import {
  Building2,
  Compass,
  HelpCircle,
  Keyboard,
  Layers,
  ShieldCheck,
  X
} from 'lucide-react';
import { STATE_VISUALS } from './building3d/constants';

interface HelpModalProps {
  open: boolean;
  onClose: () => void;
  staleThresholdSec?: number;
  runtimeAdapter?: string;
  workstationProvider?: string;
  floors?: Array<{ floorNo: number; departmentName: string }>;
}

type HelpSection = 'guide' | 'legend' | 'shortcuts' | 'faq';

export const HelpModal: React.FC<HelpModalProps> = ({
  open,
  onClose,
  staleThresholdSec = 1800,
  runtimeAdapter = 'openmausbot',
  workstationProvider = 'pve',
  floors = []
}) => {
  const [section, setSection] = useState<HelpSection>('guide');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const staleMinutes = Math.round(staleThresholdSec / 60);
  const sortedFloorsDesc = [...floors].sort((a, b) => b.floorNo - a.floorNo);
  const floorCount = sortedFloorsDesc.length;
  const maxFloorNo = floorCount > 0 ? sortedFloorsDesc[0].floorNo : 5;
  const floorListSummary =
    floorCount > 0
      ? sortedFloorsDesc.map((f) => `${f.floorNo}F ${f.departmentName}`).join('、')
      : '总经办、产品设计部、研发部、质量保障部与运营与职能部';

  const SECTIONS: Array<{ id: HelpSection; label: string; icon: React.ReactNode }> = [
    { id: 'guide', label: '快速上手', icon: <Compass className="w-3.5 h-3.5" /> },
    { id: 'legend', label: '大楼状态图例', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'shortcuts', label: '快捷键与操作', icon: <Keyboard className="w-3.5 h-3.5" /> },
    { id: 'faq', label: '常见场景', icon: <ShieldCheck className="w-3.5 h-3.5" /> }
  ];

  const STATE_EXPLANATIONS: Array<{ key: string; desc: string }> = [
    { key: 'working', desc: '员工正在执行工单，屏幕亮翠绿光并展示当前工单编号。' },
    { key: 'in_review', desc: '异岗检查员正在核验交付证据，遵循「只查不改」原则。' },
    { key: 'waiting_approval', desc: '涉及对外发消息、合并代码或花钱动作，已停下等待总监批准。' },
    { key: 'stuck_escalated', desc: '员工遇到模型报错、申请权限或超时卡住，已主动发出喊人提醒。' },
    { key: 'idle', desc: '工位心跳正常，当前处于待命状态，点击工位即可直接派活。' },
    {
      key: 'unknown_stale',
      desc: `超过 ${staleMinutes} 分钟未收到真实账本事件，系统自动熄灭工位并灰态标未知。`
    }
  ];

  const SHORTCUTS: Array<{ keys: string[]; action: string }> = [
    { keys: ['左键拖动'], action: '360° 环绕观察办公楼（手掌模式下上下平移）' },
    { keys: ['右键', '或', '空格+拖动'], action: '上下左右自由拖拽平移楼体位置' },
    { keys: ['H'], action: '切换左键旋转环绕 / 手掌上下拖拽模式' },
    { keys: ['↑', '/', '↓'], action: '上下平滑升降楼体观察视角' },
    { keys: ['滚轮 / 双指'], action: '平滑放大或拉远视角' },
    { keys: ['点击楼层'], action: '拉近至对应部门并展开该层员工列表' },
    { keys: ['点击员工'], action: '打开工位详情、账本溯源与文字/语音派活抽屉' },
    {
      keys: maxFloorNo > 1 ? ['1', '–', String(Math.min(9, maxFloorNo))] : ['1'],
      action:
        maxFloorNo > 1
          ? `快速切换 1F 至 ${Math.min(9, maxFloorNo)}F 楼层视角`
          : '快速定位 1F 楼层视角'
    },
    { keys: ['0', '或', 'R'], action: `一键回到${floorCount > 0 ? ` ${floorCount} 层楼` : '大楼'}全景` },
    { keys: ['F'], action: '切换至正立面完整居中视角' },
    { keys: ['I'], action: '显示或隐藏员工协作互动连线' },
    { keys: ['+', '/', '-'], action: '缩放镜头焦距' },
    { keys: ['M'], action: '开启或暂停慢速环绕漫游' },
    { keys: ['T'], action: '切换夜晚 / 黄昏 / 白天光影氛围' },
    { keys: ['P'], action: '切换等距微缩与透视镜头' },
    { keys: ['?'], action: '随时打开或关闭本帮助面板' },
    { keys: ['Esc'], action: '关闭抽屉、弹窗或退出楼层聚焦' }
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="help-modal-title"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-2xl bg-white text-zinc-900 border border-stone-200 shadow-2xl overflow-hidden animate-modal-in"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-stone-200/90 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-zinc-900 text-white flex items-center justify-center">
              <HelpCircle className="w-4 h-4" />
            </div>
            <div>
              <h2 id="help-modal-title" className="text-sm font-semibold text-zinc-900">
                Agenment 使用帮助与操作指南
              </h2>
              <p className="text-[11px] text-stone-500">
                站在总监视角看清全公司：派活、检查、批准与账本溯源
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭帮助"
            className="p-1.5 rounded-xl text-stone-400 hover:text-zinc-900 hover:bg-stone-100 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Section Tabs */}
        <div className="px-6 pt-3 pb-2 border-b border-stone-100 flex items-center gap-1.5 overflow-x-auto bg-stone-50/60">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSection(s.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors shrink-0 cursor-pointer ${
                section === s.id
                  ? 'bg-zinc-900 text-white'
                  : 'text-stone-600 hover:bg-stone-200/70 hover:text-zinc-900'
              }`}
            >
              {s.icon}
              {s.label}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="p-6 max-h-[65vh] overflow-y-auto thin-scroll space-y-4 text-xs leading-relaxed text-zinc-700">
          {section === 'guide' && (
            <>
              <div className="rounded-xl bg-stone-50 border border-stone-200/80 p-4 space-y-2">
                <div className="font-semibold text-zinc-900 flex items-center gap-1.5">
                  <Building2 className="w-4 h-4 text-zinc-700" />
                  为什么首页只展示三维大楼
                </div>
                <p className="text-stone-600">
                  大楼是当前公司运行状态的实时全貌：当前共 {floorCount || 5} 层，分别为 {floorListSummary}。不用在一堆表格里翻找，抬头就能看到谁在干活、谁卡住喊人、谁在等你拍板；需要派单时直接点人即可。
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="rounded-xl border border-stone-200/90 p-3.5 space-y-1">
                  <div className="font-semibold text-zinc-900">1. 点员工直接派活</div>
                  <p className="text-stone-600">
                    在大楼里点击任意员工，会先弹出快捷派活气泡；需要填写完整交付要求、指定异岗检查员或查看四道质量闸门与账本溯源时，可一键展开右侧完整工位抽屉。
                  </p>
                </div>
                <div className="rounded-xl border border-stone-200/90 p-3.5 space-y-1">
                  <div className="font-semibold text-zinc-900">2. 老板只在关键节点出场</div>
                  <p className="text-stone-600">
                    接活时写死验收标准，施工者不能私改；对外发消息、合并代码、花钱会触发批准线停下等你点批；卡住喊人会在楼层与右下角标红提醒。
                  </p>
                </div>
                <div className="rounded-xl border border-stone-200/90 p-3.5 space-y-1">
                  <div className="font-semibold text-zinc-900">3. 项目聚焦、同事交流与会议</div>
                  <p className="text-stone-600">
                    首页左侧「在办项目」卡片可一键切换项目聚焦，立即高亮跨楼层项目团队与协作弧线；左下角可随时发起「同事交流」或「组织开会」，查看真实走动协同与会议纪要入库。
                  </p>
                </div>
                <div className="rounded-xl border border-stone-200/90 p-3.5 space-y-1">
                  <div className="font-semibold text-zinc-900">4. 编制、手册与底座管控</div>
                  <p className="text-stone-600">
                    在「编制排班」复制岗位模板或查冲突；「手册与考核」看打回沉淀和人效；「批准与底座」处理审批、成本账、密钥与整机备份。
                  </p>
                </div>
              </div>
            </>
          )}

          {section === 'legend' && (
            <>
              <p className="text-stone-600">
                大楼内每一盏工位灯、每一块显示器屏幕和每一条状态气泡，都严格来自 PostgreSQL 审计账本里的真实事件，绝不演虚假动画。点击首页右下角的状态数字芯片可直接飞到对应工位。
              </p>
              <div className="space-y-2">
                {STATE_EXPLANATIONS.map(({ key, desc }) => {
                  const st = STATE_VISUALS[key] || STATE_VISUALS.unknown_stale;
                  return (
                    <div
                      key={key}
                      className="flex items-start gap-3 p-3 rounded-xl border border-stone-200/80 bg-stone-50/70"
                    >
                      <span
                        className="w-3 h-3 rounded-full mt-0.5 shrink-0"
                        style={{ backgroundColor: st.hex }}
                      />
                      <div>
                        <div className="font-semibold text-zinc-900">{st.label}</div>
                        <div className="text-stone-600 mt-0.5">{desc}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {section === 'shortcuts' && (
            <div className="divide-y divide-stone-100 border border-stone-200/80 rounded-xl overflow-hidden">
              {SHORTCUTS.map((item, idx) => (
                <div
                  key={idx}
                  className="px-4 py-2.5 flex items-center justify-between gap-4 bg-white"
                >
                  <span className="text-zinc-700">{item.action}</span>
                  <div className="flex items-center gap-1 shrink-0">
                    {item.keys.map((k, ki) =>
                      k === '–' || k === '或' || k === '/' ? (
                        <span key={ki} className="text-stone-400 text-[11px] px-0.5">
                          {k}
                        </span>
                      ) : (
                        <kbd
                          key={ki}
                          className="px-2 py-0.5 rounded-md bg-stone-100 border border-stone-300/80 font-mono text-[11px] text-zinc-800"
                        >
                          {k}
                        </kbd>
                      )
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {section === 'faq' && (
            <div className="space-y-3">
              <div className="rounded-xl border border-stone-200/80 p-3.5 space-y-1">
                <div className="font-semibold text-zinc-900">
                  如何同时管理多家虚拟公司
                </div>
                <p className="text-stone-600">
                  点击顶部菜单栏左侧的公司下拉框可随时切换公司，点击旁边的「+」可新建公司，支持按标准互联网公司模板初始化或单部门起步按需扩编。不同公司的编制、工单、手册与审计账本完全隔离。
                </p>
              </div>
              <div className="rounded-xl border border-stone-200/80 p-3.5 space-y-1">
                <div className="font-semibold text-zinc-900">
                  当前执行底座与算力供应怎么切换
                </div>
                <p className="text-stone-600">
                  当前公司正在使用执行框架 <span className="font-mono text-zinc-900">{runtimeAdapter}</span>，算力底座为 <span className="font-mono text-zinc-900">{workstationProvider}</span>。前往顶部「批准与底座」可随时在 OpenMausBot 与 OpenMA 之间热切换，不改公司控制面。
                </p>
              </div>
              <div className="rounded-xl border border-stone-200/80 p-3.5 space-y-1">
                <div className="font-semibold text-zinc-900">
                  为什么楼里有员工显示灰态「状态未知」
                </div>
                <p className="text-stone-600">
                  系统内置真实性保护：当某个工位超过 {staleMinutes} 分钟未上报心跳或账本事件时，会自动灰化并标为未知，避免让你误以为他还在正常运转。
                </p>
              </div>
              <div className="rounded-xl border border-stone-200/80 p-3.5 space-y-1">
                <div className="font-semibold text-zinc-900">
                  飞书日常入口和语音派活怎么配合
                </div>
                <p className="text-stone-600">
                  日常在飞书里发语音、批卡片、看交付；需要俯瞰全公司进度或给特定岗位临时派单时，打开三维大楼点人即可，两边共用同一份实时账本。
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-stone-200/80 bg-stone-50/70 flex items-center justify-between text-[11px] text-stone-500">
          <span>提示：随时按键盘 ? 键可快速打开帮助</span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-zinc-900 text-white text-xs font-medium hover:bg-zinc-800 transition-colors cursor-pointer"
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  );
};
