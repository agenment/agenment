export type FloorSpaceRole =
  | 'executive'
  | 'delivery'
  | 'research'
  | 'tech'
  | 'ops'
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
  delivery: 'delivery',
  qa: 'delivery',
  quality: 'delivery',
  pmo: 'delivery',
  control: 'delivery',
  research: 'research',
  lab: 'research',
  science: 'research',
  ai: 'research',
  tech: 'tech',
  engineering: 'tech',
  dev: 'tech',
  rnd: 'tech',
  ops: 'ops',
  infra: 'ops',
  sre: 'ops',
  compute: 'ops',
  admin: 'admin',
  finance: 'admin',
  hr: 'admin',
  legal: 'admin',
  operations: 'admin',
  lobby: 'lobby',
  reception: 'lobby',
  frontdesk: 'lobby'
};

/**
 * Decouples a department's architectural/functional role from its physical floor number.
 * A 2-floor subsidiary with 1F Ops + 2F Executive gets Ops racks on 1F and Executive suite on 2F,
 * never mistaking 1F for a reception lobby or forcing Executive onto 6F.
 */
export function resolveFloorSpaceRole(
  departmentCode: string,
  departmentName = ''
): FloorSpaceRole {
  const code = departmentCode.trim().toLowerCase();
  if (CODE_TO_SPACE_ROLE[code]) return CODE_TO_SPACE_ROLE[code];

  const name = departmentName.trim();
  if (/决策|总裁|董事|高管|管理层/.test(name)) return 'executive';
  if (/交付|品控|质量|总控|验收/.test(name)) return 'delivery';
  if (/科研|研究|算法|实验/.test(name)) return 'research';
  if (/运维|算力|机房|基础设施|网管/.test(name)) return 'ops';
  if (/技术|研发|工程|开发|产品/.test(name)) return 'tech';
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
 * Extracts an explicit floor prefix (e.g. "6F-A1" -> 6) if present, or null when unprefixed.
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
 * Guarantees meetings never target a non-existent floor like 6F or 5F in a 2-floor company.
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
      sortedAsc.find((f) => roleOf(f) === 'delivery') ??
      sortedAsc.find((f) => roleOf(f) === 'ops' || roleOf(f) === 'tech' || roleOf(f) === 'research') ??
      sortedAsc[sortedAsc.length - 1]
    );
  }

  if (preferredFloorNo != null) {
    const exact = sortedAsc.find((f) => f.floorNo === preferredFloorNo);
    if (exact) return exact;
  }

  return (
    sortedAsc.find((f) => roleOf(f) === 'tech' || roleOf(f) === 'ops') ??
    sortedAsc.find((f) => roleOf(f) !== 'lobby') ??
    sortedAsc[0]
  );
}
