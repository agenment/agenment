export type LightingMode = 'night' | 'dusk' | 'day';
export type CameraProjectionMode = 'isometric' | 'perspective';

export type FloorSpaceRole =
  | 'executive'
  | 'product'
  | 'tech'
  | 'qa'
  | 'ops'
  | 'operations'
  | 'admin'
  | 'lobby'
  | 'general';

export type BuildingMeetingScope = 'executive' | 'floor' | 'workorder';

export interface FloorDescriptor {
  floorNo: number;
  departmentCode: string;
  departmentName: string;
  spaceRole?: FloorSpaceRole;
}

export interface SpaceRoleTheme {
  spaceRole: FloorSpaceRole;
  fasciaColor: number;
  fasciaHex: string;
  floorType: 'wood' | 'carpet' | 'marble';
  floorBaseHex: string;
  rugHex: string;
  wallHex: string;
  accentLightHex: number;
  subtitle: string;
  buildWallBoardTitle: (floorNo: number, departmentName: string, companyName?: string) => string;
  wallBoardLines: string[];
}

export interface FloorTheme {
  floorNo: number;
  spaceRole: FloorSpaceRole;
  fasciaColor: number;
  fasciaHex: string;
  floorType: 'wood' | 'carpet' | 'marble';
  floorBaseHex: string;
  rugHex: string;
  wallHex: string;
  accentLightHex: number;
  subtitle: string;
  wallBoardTitle: string;
  wallBoardLines: string[];
}

const CODE_TO_SPACE_ROLE: Record<string, FloorSpaceRole> = {
  executive: 'executive',
  exec: 'executive',
  board: 'executive',
  hq: 'executive',
  product: 'product',
  design: 'product',
  ux: 'product',
  ui: 'product',
  data: 'product',
  analytics: 'product',
  qa: 'qa',
  quality: 'qa',
  test: 'qa',
  delivery: 'qa',
  pmo: 'qa',
  control: 'qa',
  tech: 'tech',
  engineering: 'tech',
  dev: 'tech',
  rnd: 'tech',
  ops: 'ops',
  infra: 'ops',
  sre: 'ops',
  compute: 'ops',
  operations: 'operations',
  growth: 'operations',
  marketing: 'operations',
  support: 'operations',
  admin: 'admin',
  finance: 'admin',
  hr: 'admin',
  legal: 'admin',
  lobby: 'lobby',
  reception: 'lobby',
  frontdesk: 'lobby'
};

export function resolveFloorSpaceRole(
  departmentCode: string,
  departmentName = ''
): FloorSpaceRole {
  const code = departmentCode.trim().toLowerCase();
  if (CODE_TO_SPACE_ROLE[code]) return CODE_TO_SPACE_ROLE[code];

  const name = departmentName.trim();
  if (/总经办|决策|总裁|董事|高管|管理层/.test(name)) return 'executive';
  if (/产品|设计|交互|视觉|数据|分析|增长/.test(name)) return 'product';
  if (/质量|测试|验收|交付|品控|审计|风控/.test(name)) return 'qa';
  if (/运维|算力|机房|基础设施|网管/.test(name)) return 'ops';
  if (/研发|技术|工程|开发/.test(name)) return 'tech';
  if (/运营|市场|渠道|客户/.test(name)) return 'operations';
  if (/职能|行政|财务|人事|法务|综合/.test(name)) return 'admin';
  if (/大堂|前台|迎宾|接待/.test(name)) return 'lobby';
  return 'general';
}

export function resolveMeetingFloor<T extends FloorDescriptor>(
  floors: ReadonlyArray<T>,
  scope: BuildingMeetingScope,
  preferredFloorNo?: number | null
): T | null {
  if (floors.length === 0) return null;
  const sortedAsc = [...floors].sort((a, b) => a.floorNo - b.floorNo);
  const roleOf = (f: T): FloorSpaceRole =>
    f.spaceRole ?? resolveFloorSpaceRole(f.departmentCode, f.departmentName);

  if (scope === 'executive') {
    return (
      sortedAsc.find((f) => roleOf(f) === 'executive') ??
      sortedAsc[sortedAsc.length - 1]
    );
  }
  if (scope === 'workorder') {
    return (
      sortedAsc.find((f) => roleOf(f) === 'qa') ??
      sortedAsc.find((f) => roleOf(f) === 'tech' || roleOf(f) === 'product' || roleOf(f) === 'ops') ??
      sortedAsc[sortedAsc.length - 1]
    );
  }
  if (preferredFloorNo != null) {
    const exact = sortedAsc.find((f) => f.floorNo === preferredFloorNo);
    if (exact) return exact;
  }
  return (
    sortedAsc.find((f) => roleOf(f) === 'tech' || roleOf(f) === 'product' || roleOf(f) === 'ops') ??
    sortedAsc.find((f) => roleOf(f) !== 'lobby') ??
    sortedAsc[0]
  );
}

export const SPACE_ROLE_THEMES: Record<FloorSpaceRole, SpaceRoleTheme> = {
  executive: {
    spaceRole: 'executive',
    fasciaColor: 0xff9f2e,
    fasciaHex: '#ff9f2e',
    floorType: 'wood',
    floorBaseHex: '#9c6b43',
    rugHex: '#b37a4c',
    wallHex: '#594534',
    accentLightHex: 0xffcf87,
    subtitle: '经营决策与项目统筹',
    buildWallBoardTitle: (floorNo) => `${floorNo}F 总经办驾驶舱 · 项目总览`,
    wallBoardLines: ['全公司项目进度与战略路由', '对外动作批准线 · 总经理终审', '实时算力与项目成本总览']
  },
  product: {
    spaceRole: 'product',
    fasciaColor: 0x10e898,
    fasciaHex: '#10e898',
    floorType: 'wood',
    floorBaseHex: '#877660',
    rugHex: '#287a60',
    wallHex: '#334d47',
    accentLightHex: 0xd8fff0,
    subtitle: '产品规划与体验设计',
    buildWallBoardTitle: () => '产品路线与体验设计看板',
    wallBoardLines: ['需求规划与原型评审', '核心指标监控 · 漏斗分析', '跨端交互规范与用户洞察']
  },
  qa: {
    spaceRole: 'qa',
    fasciaColor: 0xb05cff,
    fasciaHex: '#b05cff',
    floorType: 'wood',
    floorBaseHex: '#8d6647',
    rugHex: '#c7a4e8',
    wallHex: '#433b56',
    accentLightHex: 0xffe0b2,
    subtitle: '测试验收与安全审计',
    buildWallBoardTitle: () => '四道质量闸门与测试验收',
    wallBoardLines: ['单元测试 → Lint → 类型检查', '异岗代码审查 · 只查不改', '安全合规把关与交付物入库']
  },
  tech: {
    spaceRole: 'tech',
    fasciaColor: 0xff3b8d,
    fasciaHex: '#ff3b8d',
    floorType: 'wood',
    floorBaseHex: '#7d6352',
    rugHex: '#63324b',
    wallHex: '#3c3040',
    accentLightHex: 0xffdcb8,
    subtitle: '架构研发与基础设施',
    buildWallBoardTitle: () => '研发工程与项目协同看板',
    wallBoardLines: ['多项目并行研发 · 架构评审', '代码资源锁 · 冲突检测', '容器编排运维 · 异岗代码复核']
  },
  ops: {
    spaceRole: 'ops',
    fasciaColor: 0xff3b8d,
    fasciaHex: '#ff3b8d',
    floorType: 'wood',
    floorBaseHex: '#756158',
    rugHex: '#5a3149',
    wallHex: '#352d3e',
    accentLightHex: 0xffdcb8,
    subtitle: '算力运维与基础设施',
    buildWallBoardTitle: (floorNo) => `${floorNo}F 算力运维与基础设施看板`,
    wallBoardLines: ['算力节点巡检 · 虚拟化调度', '容器资源隔离 · 安全边界审计', '集群健康监控 · 故障快速恢复']
  },
  operations: {
    spaceRole: 'operations',
    fasciaColor: 0x14e8d8,
    fasciaHex: '#14e8d8',
    floorType: 'wood',
    floorBaseHex: '#8a745b',
    rugHex: '#2f588a',
    wallHex: '#303f54',
    accentLightHex: 0xdbeeff,
    subtitle: '运营增长与综合职能',
    buildWallBoardTitle: () => '运营周报、成本账与渠道对接',
    wallBoardLines: ['按项目/员工计量实采花费', '飞书日常接活 · 对外批准线', '例行周报排班与知识手册维护']
  },
  admin: {
    spaceRole: 'admin',
    fasciaColor: 0x22b8ff,
    fasciaHex: '#22b8ff',
    floorType: 'wood',
    floorBaseHex: '#8a745b',
    rugHex: '#2f588a',
    wallHex: '#303f54',
    accentLightHex: 0xdbeeff,
    subtitle: '行政财务与综合支持',
    buildWallBoardTitle: () => '项目成本账与公司手册',
    wallBoardLines: ['按项目/员工计量实采花费', '部门打回教训自动沉淀', '全员共享规范与排班冲突']
  },
  lobby: {
    spaceRole: 'lobby',
    fasciaColor: 0x14e8d8,
    fasciaHex: '#14e8d8',
    floorType: 'marble',
    floorBaseHex: '#dfd8cc',
    rugHex: '#a61e34',
    wallHex: '#36444b',
    accentLightHex: 0xffe9c7,
    subtitle: '迎宾与对外联络',
    buildWallBoardTitle: (_floorNo, _departmentName, companyName) =>
      `${companyName ? companyName.slice(0, 8) : '虚拟公司'} · 迎宾接待`,
    wallBoardLines: ['飞书日常入口 · 语音接活派单', '项目进度速览 · 验收标准锁死']
  },
  general: {
    spaceRole: 'general',
    fasciaColor: 0x38bdf8,
    fasciaHex: '#38bdf8',
    floorType: 'wood',
    floorBaseHex: '#85715c',
    rugHex: '#2b5170',
    wallHex: '#313d4f',
    accentLightHex: 0xdbeeff,
    subtitle: '综合协同办公区',
    buildWallBoardTitle: (floorNo, departmentName) => `${floorNo}F ${departmentName} · 协同看板`,
    wallBoardLines: ['部门在办项目与工单进度', '异岗复核与质量闸门状态', '实时成员协同与交付归档']
  }
};

export function resolveFloorTheme(
  floor: FloorDescriptor,
  companyName?: string
): FloorTheme {
  const spaceRole =
    floor.spaceRole ?? resolveFloorSpaceRole(floor.departmentCode, floor.departmentName);
  const spec = SPACE_ROLE_THEMES[spaceRole] || SPACE_ROLE_THEMES.general;
  return {
    floorNo: floor.floorNo,
    spaceRole,
    fasciaColor: spec.fasciaColor,
    fasciaHex: spec.fasciaHex,
    floorType: spec.floorType,
    floorBaseHex: spec.floorBaseHex,
    rugHex: spec.rugHex,
    wallHex: spec.wallHex,
    accentLightHex: spec.accentLightHex,
    subtitle: spec.subtitle,
    wallBoardTitle: spec.buildWallBoardTitle(floor.floorNo, floor.departmentName, companyName),
    wallBoardLines: spec.wallBoardLines
  };
}

export interface StateVisualStyle {
  color: number;
  hex: string;
  screenBg: string;
  screenAccent: string;
  label: string;
  shortLabel: string;
  emissiveIntensity: number;
}

export const STATE_VISUALS: Record<string, StateVisualStyle> = {
  working: {
    color: 0x10e898,
    hex: '#10e898',
    screenBg: '#082c24',
    screenAccent: '#34f5b2',
    label: '施工中',
    shortLabel: '施工',
    emissiveIntensity: 0.92
  },
  in_review: {
    color: 0xa855f7,
    hex: '#a855f7',
    screenBg: '#25144a',
    screenAccent: '#c084fc',
    label: '检查中',
    shortLabel: '检查',
    emissiveIntensity: 0.88
  },
  waiting_approval: {
    color: 0xfbbf24,
    hex: '#fbbf24',
    screenBg: '#422806',
    screenAccent: '#fde047',
    label: '待老板批',
    shortLabel: '待批',
    emissiveIntensity: 0.95
  },
  stuck_escalated: {
    color: 0xff3b6b,
    hex: '#ff3b6b',
    screenBg: '#4a0b1c',
    screenAccent: '#fb7185',
    label: '卡住喊人',
    shortLabel: '喊人',
    emissiveIntensity: 1.05
  },
  idle: {
    color: 0x38bdf8,
    hex: '#38bdf8',
    screenBg: '#10203a',
    screenAccent: '#60a5fa',
    label: '工位待命',
    shortLabel: '待命',
    emissiveIntensity: 0.55
  },
  unknown_stale: {
    color: 0x64748b,
    hex: '#64748b',
    screenBg: '#16181d',
    screenAccent: '#3f4552',
    label: '状态未知',
    shortLabel: '未知',
    emissiveIntensity: 0
  }
};

export interface LightingPreset {
  label: string;
  bgColor: number;
  fogColor: number;
  fogDensity: number;
  ambientColor: number;
  ambientIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  sunColor: number;
  sunIntensity: number;
  sunPos: [number, number, number];
  fillColor: number;
  fillIntensity: number;
  interiorLightIntensity: number;
  starsVisible: boolean;
  moonVisible: boolean;
  streetLampIntensity: number;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  exposure: number;
  isDarkChrome: boolean;
}

export const LIGHTING_PRESETS: Record<LightingMode, LightingPreset> = {
  night: {
    label: '夜晚',
    bgColor: 0x071022,
    fogColor: 0x0b1630,
    fogDensity: 0.0042,
    ambientColor: 0x86a8e2,
    ambientIntensity: 0.42,
    hemiSky: 0x385796,
    hemiGround: 0x1a1f2e,
    hemiIntensity: 0.62,
    sunColor: 0xb2d0ff,
    sunIntensity: 0.95,
    sunPos: [26, 38, 22],
    fillColor: 0xffc682,
    fillIntensity: 0.44,
    interiorLightIntensity: 2.3,
    starsVisible: true,
    moonVisible: true,
    streetLampIntensity: 1.9,
    bloomStrength: 0.34,
    bloomRadius: 0.46,
    bloomThreshold: 1.06,
    exposure: 1.1,
    isDarkChrome: true
  },
  dusk: {
    label: '黄昏',
    bgColor: 0x1a1f3c,
    fogColor: 0x2a2444,
    fogDensity: 0.0038,
    ambientColor: 0xf4c8a4,
    ambientIntensity: 0.56,
    hemiSky: 0xe69578,
    hemiGround: 0x222436,
    hemiIntensity: 0.74,
    sunColor: 0xffab66,
    sunIntensity: 1.38,
    sunPos: [28, 18, 20],
    fillColor: 0x89b4fa,
    fillIntensity: 0.48,
    interiorLightIntensity: 1.92,
    starsVisible: true,
    moonVisible: true,
    streetLampIntensity: 1.4,
    bloomStrength: 0.26,
    bloomRadius: 0.42,
    bloomThreshold: 1.08,
    exposure: 1.12,
    isDarkChrome: true
  },
  day: {
    label: '白天',
    bgColor: 0xcbe0f7,
    fogColor: 0xd6e6f8,
    fogDensity: 0.0028,
    ambientColor: 0xffffff,
    ambientIntensity: 0.85,
    hemiSky: 0xf4f9ff,
    hemiGround: 0x9aa9b8,
    hemiIntensity: 0.88,
    sunColor: 0xfff7e6,
    sunIntensity: 1.85,
    sunPos: [22, 38, 24],
    fillColor: 0xbcd8ff,
    fillIntensity: 0.5,
    interiorLightIntensity: 1.0,
    starsVisible: false,
    moonVisible: false,
    streetLampIntensity: 0.15,
    bloomStrength: 0.12,
    bloomRadius: 0.3,
    bloomThreshold: 1.12,
    exposure: 1.04,
    isDarkChrome: false
  }
};

export interface CharacterPersona {
  gender: 'male' | 'female';
  skinHex: string;
  skinColor: number;
  hairHex: string;
  hairColor: number;
  hairStyle: 'executive' | 'curly' | 'long_wave' | 'ponytail' | 'bob' | 'short_part' | 'taper';
  facialHair: 'director_beard' | 'goatee' | 'none';
  glasses: 'gold' | 'dark' | 'tortoise' | 'none';
  outfitStyle: 'exec_suit' | 'blazer' | 'design_jacket' | 'tech_hoodie' | 'smart_shirt' | 'reception_blazer';
  primaryColor: number;
  innerColor: number;
  accentColor: number;
  pantsColor: number;
  chairColor: number;
  lipHex: string;
  standingDefault?: boolean;
}

export const PERSONA_BY_CODE: Record<string, CharacterPersona> = {
  // 5F 总经办 (2)
  'EMP-001': {
    gender: 'male',
    skinHex: '#f1c29b',
    skinColor: 0xf1c29b,
    hairHex: '#64748b',
    hairColor: 0x64748b,
    hairStyle: 'executive',
    facialHair: 'director_beard',
    glasses: 'gold',
    outfitStyle: 'exec_suit',
    primaryColor: 0x1b2944,
    innerColor: 0xf8fafc,
    accentColor: 0xf59e0b,
    pantsColor: 0x131d31,
    chairColor: 0x3b261d,
    lipHex: '#c9866e'
  },
  'EMP-002': {
    gender: 'male',
    skinHex: '#f4c7a2',
    skinColor: 0xf4c7a2,
    hairHex: '#2c1e16',
    hairColor: 0x2c1e16,
    hairStyle: 'short_part',
    facialHair: 'none',
    glasses: 'tortoise',
    outfitStyle: 'blazer',
    primaryColor: 0x334155,
    innerColor: 0xe0f2fe,
    accentColor: 0x0284c7,
    pantsColor: 0x1e293b,
    chairColor: 0x272e3d,
    lipHex: '#cc8a73'
  },
  // 4F 产品设计部 (3) — Modern studio jackets & creative casual styling
  'EMP-003': {
    gender: 'male',
    skinHex: '#f2c59f',
    skinColor: 0xf2c59f,
    hairHex: '#231915',
    hairColor: 0x231915,
    hairStyle: 'short_part',
    facialHair: 'none',
    glasses: 'tortoise',
    outfitStyle: 'design_jacket',
    primaryColor: 0x0f766e,
    innerColor: 0xf8fafc,
    accentColor: 0x34d399,
    pantsColor: 0x1e293b,
    chairColor: 0x233036,
    lipHex: '#c7856e'
  },
  'EMP-004': {
    gender: 'female',
    skinHex: '#f6ceb2',
    skinColor: 0xf6ceb2,
    hairHex: '#3c2114',
    hairColor: 0x3c2114,
    hairStyle: 'long_wave',
    facialHair: 'none',
    glasses: 'dark',
    outfitStyle: 'design_jacket',
    primaryColor: 0xbe123c,
    innerColor: 0xfff1f2,
    accentColor: 0xfbbf24,
    pantsColor: 0x273042,
    chairColor: 0x26323a,
    lipHex: '#e36478'
  },
  'EMP-005': {
    gender: 'male',
    skinHex: '#ebb891',
    skinColor: 0xebb891,
    hairHex: '#181412',
    hairColor: 0x181412,
    hairStyle: 'curly',
    facialHair: 'goatee',
    glasses: 'none',
    outfitStyle: 'design_jacket',
    primaryColor: 0x0369a1,
    innerColor: 0xf0f9ff,
    accentColor: 0x38bdf8,
    pantsColor: 0x1e293b,
    chairColor: 0x222d36,
    lipHex: '#c37f69'
  },
  // 3F 研发部 (4) — Tech hoodies & engineering studio jackets
  'EMP-006': {
    gender: 'male',
    skinHex: '#f2c49e',
    skinColor: 0xf2c49e,
    hairHex: '#1e1b18',
    hairColor: 0x1e1b18,
    hairStyle: 'executive',
    facialHair: 'none',
    glasses: 'dark',
    outfitStyle: 'blazer',
    primaryColor: 0x1e293b,
    innerColor: 0x38bdf8,
    accentColor: 0x22d3ee,
    pantsColor: 0x111827,
    chairColor: 0x292536,
    lipHex: '#c9866f'
  },
  'EMP-007': {
    gender: 'female',
    skinHex: '#f7cfb4',
    skinColor: 0xf7cfb4,
    hairHex: '#331d19',
    hairColor: 0x331d19,
    hairStyle: 'bob',
    facialHair: 'none',
    glasses: 'none',
    outfitStyle: 'tech_hoodie',
    primaryColor: 0x831843,
    innerColor: 0xbe185d,
    accentColor: 0xf9a8d4,
    pantsColor: 0x1f2433,
    chairColor: 0x302336,
    lipHex: '#e56d84'
  },
  'EMP-008': {
    gender: 'male',
    skinHex: '#f1c29b',
    skinColor: 0xf1c29b,
    hairHex: '#1d1917',
    hairColor: 0x1d1917,
    hairStyle: 'taper',
    facialHair: 'none',
    glasses: 'none',
    outfitStyle: 'tech_hoodie',
    primaryColor: 0x0f5156,
    innerColor: 0x115e59,
    accentColor: 0x34f5b2,
    pantsColor: 0x18202c,
    chairColor: 0x222d36,
    lipHex: '#c6836e'
  },
  'EMP-009': {
    gender: 'male',
    skinHex: '#eebc95',
    skinColor: 0xeebc95,
    hairHex: '#241e1a',
    hairColor: 0x241e1a,
    hairStyle: 'short_part',
    facialHair: 'none',
    glasses: 'dark',
    outfitStyle: 'tech_hoodie',
    primaryColor: 0x1e3a5f,
    innerColor: 0x0284c7,
    accentColor: 0x38bdf8,
    pantsColor: 0x17202e,
    chairColor: 0x242c3b,
    lipHex: '#c6836c'
  },
  // 2F 质量保障部 (2)
  'EMP-010': {
    gender: 'male',
    skinHex: '#efc09a',
    skinColor: 0xefc09a,
    hairHex: '#1c1917',
    hairColor: 0x1c1917,
    hairStyle: 'taper',
    facialHair: 'none',
    glasses: 'dark',
    outfitStyle: 'smart_shirt',
    primaryColor: 0x2563eb,
    innerColor: 0xf8fafc,
    accentColor: 0x1e3a8a,
    pantsColor: 0x1e293b,
    chairColor: 0x242c3b,
    lipHex: '#c88670'
  },
  'EMP-011': {
    gender: 'female',
    skinHex: '#f6ceb0',
    skinColor: 0xf6ceb0,
    hairHex: '#241812',
    hairColor: 0x241812,
    hairStyle: 'ponytail',
    facialHair: 'none',
    glasses: 'none',
    outfitStyle: 'blazer',
    primaryColor: 0x4338ca,
    innerColor: 0xfefce8,
    accentColor: 0xfbbf24,
    pantsColor: 0x1e1b4b,
    chairColor: 0x252b3b,
    lipHex: '#e06c7a'
  },
  // 1F 运营与职能部 (3)
  'EMP-012': {
    gender: 'female',
    skinHex: '#f6ceb2',
    skinColor: 0xf6ceb2,
    hairHex: '#2b1b14',
    hairColor: 0x2b1b14,
    hairStyle: 'ponytail',
    facialHair: 'none',
    glasses: 'none',
    outfitStyle: 'smart_shirt',
    primaryColor: 0x38bdf8,
    innerColor: 0xf0f9ff,
    accentColor: 0x0284c7,
    pantsColor: 0x1e293b,
    chairColor: 0x232d3d,
    lipHex: '#e46d82'
  },
  'EMP-013': {
    gender: 'male',
    skinHex: '#f3c6a2',
    skinColor: 0xf3c6a2,
    hairHex: '#1f1a17',
    hairColor: 0x1f1a17,
    hairStyle: 'short_part',
    facialHair: 'none',
    glasses: 'dark',
    outfitStyle: 'smart_shirt',
    primaryColor: 0xeef2f6,
    innerColor: 0xffffff,
    accentColor: 0x1d4ed8,
    pantsColor: 0x1e293b,
    chairColor: 0x252d3c,
    lipHex: '#c88670'
  },
  'EMP-014': {
    gender: 'female',
    skinHex: '#f7cfb5',
    skinColor: 0xf7cfb5,
    hairHex: '#3b1f15',
    hairColor: 0x3b1f15,
    hairStyle: 'long_wave',
    facialHair: 'none',
    glasses: 'none',
    outfitStyle: 'reception_blazer',
    primaryColor: 0xec1d7e,
    innerColor: 0xffffff,
    accentColor: 0xfde047,
    pantsColor: 0x1e293b,
    chairColor: 0x2e2336,
    lipHex: '#e65579'
  }
};

export const FALLBACK_PERSONAS: CharacterPersona[] = Object.values(PERSONA_BY_CODE);

export function resolveCharacterPersona(code: string, index: number, isHuman: boolean): CharacterPersona {
  if (PERSONA_BY_CODE[code]) return PERSONA_BY_CODE[code];
  if (isHuman) return PERSONA_BY_CODE['EMP-001'];
  return FALLBACK_PERSONAS[index % FALLBACK_PERSONAS.length];
}

// Building physical dimensions (extra-tall double-height lofts for easy clicking, walking & meetings)
export const BUILDING_DIMS = {
  slabW: 13.6,
  slabD: 9.0,
  floorH: 3.88,
  slabThickness: 0.28,
  baseY: 0.35
};
