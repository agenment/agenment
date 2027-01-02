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

/**
 * Decouples a department's architectural/functional role from its physical floor number.
 * A 2-floor subsidiary with 1F Ops + 2F Executive gets Ops racks on 1F and Executive suite on 2F,
 * never forcing Executive onto a fixed top floor.
 */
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
  if (/运营|市场|渠道|客户|增长/.test(name)) return 'operations';
  if (/职能|行政|财务|人事|法务|综合/.test(name)) return 'admin';
  if (/大堂|前台|迎宾|接待/.test(name)) return 'lobby';
  return 'general';
}

export function formatFloorLabel(floorNo: number): string {
  return `${Math.max(1, Math.trunc(floorNo))}F`;
}

export function formatDepartmentGroupLabel(floorNo: number, departmentName: string): string {
  return `${formatFloorLabel(floorNo)}-${departmentName.trim()}`;
}

/**
 * Generates a deterministic desk slot anchored to the department's real physical floor number,
 * e.g. floor 2 seat 0 -> "2F-A1", seat 1 -> "2F-A2", seat 4 -> "2F-B1".
 */
export function formatDeskSlot(floorNo: number, seatIndexOnFloor: number): string {
  const safeIdx = Math.max(0, Math.trunc(seatIndexOnFloor));
  const rowLetter = String.fromCharCode(65 + Math.floor(safeIdx / 4));
  const seatNum = (safeIdx % 4) + 1;
  return `${formatFloorLabel(floorNo)}-${rowLetter}${seatNum}`;
}

/**
 * Extracts an explicit floor prefix (e.g. "5F-A1" -> 5) if present, or null when unprefixed.
 */
export function parseDeskSlotFloor(deskSlot: string): number | null {
  const match = deskSlot.trim().match(/^(\d+)F-/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Rewrites or prepends the floor prefix on a desk slot so it always matches its department's real floor.
 */
export function alignDeskSlotToFloor(deskSlot: string, floorNo: number): string {
  const trimmed = deskSlot.trim();
  const suffix = trimmed.replace(/^\d+F-/i, '') || 'A1';
  return `${formatFloorLabel(floorNo)}-${suffix}`;
}

/**
 * Resolves the appropriate real meeting floor for any company regardless of how many floors it has.
 * Guarantees meetings never target a non-existent floor in a compact company.
 */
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
