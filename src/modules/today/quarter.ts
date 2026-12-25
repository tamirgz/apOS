/** Quarters as the Quarter page names them: "2027-Q1". Pure. */

const MONTH = new Intl.DateTimeFormat("en-GB", { month: "short" });

export const quarterOf = (d: Date) => `${d.getFullYear()}-Q${Math.floor(d.getMonth() / 3) + 1}`;

/** The quarter's bounds (end exclusive); null for anything that isn't one. */
export function quarterRange(q: string): { start: Date; end: Date } | null {
  const m = /^(\d{4})-Q([1-4])$/.exec(q);
  if (!m) return null;
  const month = (Number(m[2]) - 1) * 3;
  return { start: new Date(Number(m[1]), month, 1), end: new Date(Number(m[1]), month + 3, 1) };
}

export function shiftQuarter(q: string, by: number): string {
  const { start } = quarterRange(q)!;
  return quarterOf(new Date(start.getFullYear(), start.getMonth() + by * 3, 1));
}

/** "Jan – Mar 2027" */
export function quarterLabel(q: string): string {
  const { start, end } = quarterRange(q)!;
  return `${MONTH.format(start)} – ${MONTH.format(new Date(end.getFullYear(), end.getMonth() - 1, 1))} ${start.getFullYear()}`;
}

/** Which week of the quarter `now` falls in, "week 5 of 13"; null outside it. */
export function quarterWeek(q: string, now: Date): { week: number; of: number } | null {
  const { start, end } = quarterRange(q)!;
  if (now < start || now >= end) return null;
  const days = (a: Date, b: Date) => Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000);
  return { week: Math.floor(days(start, now) / 7) + 1, of: Math.ceil(days(start, end) / 7) };
}
