import type { WorkItem } from "./core";
import type { MilestoneBundle } from "./milestone-scope";
import type { WorkData } from "./queries";

/**
 * A project page sends every work item to the browser (boards, cycles, modules
 * and milestones all count the finished ones), and as plain objects a big
 * project is close to a megabyte of repeated field names and repeated values.
 * Packed by column it is a fraction of that: a field that is always empty is
 * left out, one that never changes is sent once, and one with few distinct
 * values is sent as a list of values plus an index per row.
 *
 * The result is ONE string, so React sees "nothing changed" by comparing it.
 */

type Row = Record<string, unknown>;

/** v = plain values, c = the same value in every row, k + i = values by index; d = dates as numbers. */
type Column = { d?: 1 } & ({ v: unknown[] } | { c: unknown } | { k: unknown[]; i: number[] });
export type PackedRows = { n: number; cols: Record<string, Column> };

export function packRows<T extends object>(rows: readonly T[], drop: readonly (keyof T & string)[] = []): PackedRows {
  const skip = new Set<string>(drop);
  const keys = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (!skip.has(k)) keys.add(k);

  const cols: Record<string, Column> = {};
  for (const key of keys) {
    let dates = false;
    let any = false;
    const values = rows.map((r) => {
      const v = (r as Row)[key];
      if (v === null || v === undefined) return null;
      any = true;
      if (v instanceof Date) {
        dates = true;
        return +v;
      }
      return v;
    });
    // Kept as a column even when empty, so the field reads null and not undefined.
    const flag = dates ? { d: 1 as const } : {};
    if (!any) {
      cols[key] = { c: null };
      continue;
    }
    const index = new Map<string, number>();
    const distinct: unknown[] = [];
    const at = values.map((v) => {
      const id = JSON.stringify(v);
      let i = index.get(id);
      if (i === undefined) {
        i = distinct.length;
        index.set(id, i);
        distinct.push(v);
      }
      return i;
    });
    if (distinct.length === 1) cols[key] = { ...flag, c: distinct[0] };
    else if (distinct.length * 2 < rows.length) cols[key] = { ...flag, k: distinct, i: at };
    else cols[key] = { ...flag, v: values };
  }
  return { n: rows.length, cols };
}

export function unpackRows<T extends object>(packed: PackedRows, empty: readonly (keyof T & string)[] = []): T[] {
  const rows: Row[] = Array.from({ length: packed.n }, () => ({}));
  for (const key of empty) for (const r of rows) r[key] = null;
  for (const [key, col] of Object.entries(packed.cols)) {
    const read = (v: unknown) => (col.d && v !== null ? new Date(v as number) : v);
    if ("c" in col) {
      const v = read(col.c);
      for (const r of rows) r[key] = v;
    } else if ("k" in col) {
      const values = col.k.map(read);
      rows.forEach((r, i) => (r[key] = values[col.i[i]]));
    } else rows.forEach((r, i) => (r[key] = read(col.v[i])));
  }
  return rows as T[];
}

/** Item fields no list, board or chart reads: they arrive as null, and the item's own drawer loads them. */
const NOT_LISTED = [
  "notes",
  "acceptance",
  "assignee",
  "externalRef",
  "idempotencyKey",
  "version",
] as const satisfies readonly (keyof WorkItem)[];

export type PackedWorkData = Omit<WorkData, "items" | "milestones"> & { packed: string };

export function packWork({ items, milestones, ...rest }: WorkData): PackedWorkData {
  return {
    ...rest,
    packed: JSON.stringify({
      items: packRows(items, NOT_LISTED),
      milestones: packRows(milestones.milestones),
      capabilities: packRows(milestones.capabilities),
      content: packRows(milestones.content),
    }),
  };
}

export function unpackWork(packed: string): Pick<WorkData, "items" | "milestones"> {
  const p = JSON.parse(packed) as Record<"items" | "milestones" | "capabilities" | "content", PackedRows>;
  return {
    items: unpackRows<WorkItem>(p.items, NOT_LISTED),
    milestones: {
      milestones: unpackRows<MilestoneBundle["milestones"][number]>(p.milestones),
      capabilities: unpackRows<MilestoneBundle["capabilities"][number]>(p.capabilities),
      content: unpackRows<MilestoneBundle["content"][number]>(p.content),
    },
  };
}
