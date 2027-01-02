// Pure TypeScript 5-field Cron parser & matcher (minute hour dayOfMonth month dayOfWeek).
// Supports wildcard, step (every n), range (a-b), stepped range, and comma-separated lists.

export interface ParsedCron {
  raw: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseField(field: string, min: number, max: number, normalizeDow = false): { values: Set<number>; wildcard: boolean } {
  const trimmed = field.trim();
  const values = new Set<number>();
  if (!trimmed) throw new Error(`Empty cron field`);
  const wildcard = trimmed === '*';

  for (const part of trimmed.split(',')) {
    const [rangePart, stepRaw] = part.trim().split('/');
    const step = stepRaw !== undefined ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step in "${part}"`);
    }

    let start = min;
    let end = max;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [sRaw, eRaw] = rangePart.split('-');
      start = Number(sRaw);
      end = Number(eRaw);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end) {
        throw new Error(`Invalid cron range "${part}"`);
      }
    } else {
      const val = Number(rangePart);
      if (!Number.isInteger(val)) {
        throw new Error(`Invalid cron value "${part}"`);
      }
      start = val;
      end = stepRaw !== undefined ? max : val;
    }

    if (start < min || end > max) {
      throw new Error(`Cron value out of range [${min}..${max}] in "${part}"`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  return { values, wildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: "${expr}"`);
  }
  const min = parseField(parts[0], 0, 59);
  const hour = parseField(parts[1], 0, 23);
  const dom = parseField(parts[2], 1, 31);
  const month = parseField(parts[3], 1, 12);
  const dow = parseField(parts[4], 0, 7, true);
  return {
    raw: expr.trim(),
    minutes: min.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domWildcard: dom.wildcard,
    dowWildcard: dow.wildcard
  };
}

export function matchesCron(expr: string | ParsedCron, date: Date): boolean {
  const parsed = typeof expr === 'string' ? parseCronExpression(expr) : expr;
  const minute = date.getMinutes();
  const hour = date.getHours();
  const dom = date.getDate();
  const month = date.getMonth() + 1;
  const dow = date.getDay();

  if (!parsed.minutes.has(minute)) return false;
  if (!parsed.hours.has(hour)) return false;
  if (!parsed.months.has(month)) return false;

  const domMatch = parsed.daysOfMonth.has(dom);
  const dowMatch = parsed.daysOfWeek.has(dow);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  return domMatch || dowMatch;
}

/**
 * Computes the next minute-aligned Date strictly after `fromDate` matching the 5-field cron expression.
 * Searches up to 366 days ahead; returns null if unreachable.
 */
export function getNextCronDate(expr: string, fromDate = new Date()): Date | null {
  const parsed = parseCronExpression(expr);
  const cursor = new Date(fromDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxMinutes = 366 * 24 * 60;
  for (let i = 0; i < maxMinutes; i++) {
    if (!parsed.months.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (matchesCron(parsed, cursor)) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export function floorToMinuteIso(date: Date): string {
  const d = new Date(date.getTime());
  d.setSeconds(0, 0);
  return d.toISOString();
}
