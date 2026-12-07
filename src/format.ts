const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** "3 hours", "12 days", "4 months", "15 years". */
export function duration(ms: number): string {
  const abs = Math.max(0, ms);
  if (abs < HOUR) return plural(Math.max(1, Math.round(abs / MINUTE)), 'minute');
  if (abs < 2 * DAY) return plural(Math.round(abs / HOUR), 'hour');
  if (abs < 60 * DAY) return plural(Math.round(abs / DAY), 'day');
  if (abs < 730 * DAY) return plural(Math.round(abs / (30.4 * DAY)), 'month');
  return plural(Math.floor(abs / (365.25 * DAY)), 'year');
}

export const ago = (date: Date, now: Date): string => `${duration(now.getTime() - date.getTime())} ago`;

/** 274_000_000 -> "274M", 12_340 -> "12.3k". */
export function count(n: number): string {
  const units: Array<[number, string]> = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'k'],
  ];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const value = n / size;
      return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))}${suffix}`;
    }
  }
  return String(n);
}

export const DAY_MS = DAY;
export const HOUR_MS = HOUR;
