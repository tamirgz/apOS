import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/core/db/client";
import { appSettings } from "@/core/db/schema/app-settings";
import { workEvents, type WorkEvent, type WorkEventOp } from "./schema";

/**
 * Reading the change feed (`work_events`, written by DB triggers).
 *
 * A cursor is "<transaction>.<row>". Rows are only handed out once every
 * transaction older than them has finished, so a cursor never steps past a
 * change that was still being written: nothing is skipped, nothing repeats.
 */
export type Cursor = { xid: number; seq: number };

/** Events older than this are trimmed; a cursor from before that is refused. */
export const EVENT_DAYS = 45;

export const formatCursor = (c: Cursor) => `${c.xid}.${c.seq}`;

export function parseCursor(raw: string): Cursor | null {
  const m = /^(\d{1,15})\.(\d{1,15})$/.exec(raw.trim());
  return m ? { xid: Number(m[1]), seq: Number(m[2]) } : null;
}

const MAX_SEQ = 999_999_999_999_999;

/** Only rows whose transaction, and every older one, is finished. */
const settled = sql`${workEvents.xid} < (pg_snapshot_xmin(pg_current_snapshot())::text)::bigint`;

/** "Everything up to now": the place a new reader starts from. */
export async function headCursor(db: Db): Promise<Cursor> {
  const [row] = (await db.execute(
    sql`select (pg_snapshot_xmin(pg_current_snapshot())::text)::bigint - 1 as xid`,
  )) as unknown as { xid: string | number }[];
  return { xid: Number(row.xid), seq: MAX_SEQ };
}

/** Where a reader who was last here at `at` should start. */
export async function cursorAt(db: Db, at: Date): Promise<Cursor> {
  const [row] = await db
    .select({ xid: workEvents.xid, seq: workEvents.seq })
    .from(workEvents)
    .where(and(sql`${workEvents.at} >= ${at.toISOString()}::timestamptz`, settled))
    .orderBy(workEvents.xid, workEvents.seq)
    .limit(1);
  return row ? { xid: row.xid, seq: row.seq - 1 } : headCursor(db);
}

export type EventFilter = {
  projectId?: string | null;
  ops?: WorkEventOp[] | null;
  /** Only changes that put an item into one of these statuses. */
  toStatuses?: string[] | null;
};

function filterSql(f: EventFilter): SQL[] {
  const out: SQL[] = [];
  if (f.projectId) out.push(eq(workEvents.projectId, f.projectId));
  if (f.ops?.length) out.push(inArray(workEvents.op, f.ops));
  if (f.toStatuses?.length) {
    out.push(
      and(
        inArray(workEvents.status, f.toStatuses),
        or(sql`${workEvents.fromStatus} is not null`, eq(workEvents.op, "created")),
      )!,
    );
  }
  return out;
}

export type EventPage = { events: (WorkEvent & { who: string | null })[]; next: Cursor; more: boolean };

/**
 * The events after `after`, oldest first. `next` is where to continue; with
 * nothing left it is the head, so a quiet, filtered reader still moves on.
 */
export async function readEvents(db: Db, after: Cursor, filter: EventFilter, limit: number): Promise<EventPage> {
  // The head is taken first: anything landing in between is read next time.
  const head = await headCursor(db);
  const rows = await db
    .select()
    .from(workEvents)
    .where(
      and(
        sql`(${workEvents.xid}, ${workEvents.seq}) > (${after.xid}, ${after.seq})`,
        sql`${workEvents.xid} <= ${head.xid}`,
        ...filterSql(filter),
      ),
    )
    .orderBy(workEvents.xid, workEvents.seq)
    .limit(limit + 1);
  const more = rows.length > limit;
  const page = more ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  const next = more && last ? { xid: last.xid, seq: last.seq } : head.xid >= after.xid ? head : after;
  return { events: await withActors(db, page), next, more };
}

/** Item rows don't carry who wrote them; the activity log, written right after, does. */
async function withActors(db: Db, rows: WorkEvent[]): Promise<EventPage["events"]> {
  const open = rows.filter((r) => !r.actor && (r.op === "created" || r.op === "changed"));
  const who = new Map<number, string>();
  if (open.length) {
    const found = (await db.execute(sql`
      select e.seq, a.actor from work_events e
      cross join lateral (
        select actor from task_activity a
        where a.task_id = e.task_id and a.kind = e.op
          and a.created_at between e.at - interval '2 seconds' and e.at + interval '10 seconds'
        order by abs(extract(epoch from a.created_at - e.at)) limit 1
      ) a
      where e.seq in (${sql.join(open.map((r) => sql`${r.seq}`), sql`, `)})`)) as unknown as { seq: string | number; actor: string }[];
    for (const f of found) who.set(Number(f.seq), f.actor);
  }
  return rows.map((r) => ({ ...r, who: r.actor ?? who.get(r.seq) ?? null }));
}

const TRIM_KEY = "work_events_trimmed";

/** True when events after this cursor have been trimmed, so a reader would miss some. */
export async function isStale(db: Db, c: Cursor): Promise<boolean> {
  const [row] = await db.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, TRIM_KEY));
  return !!row && c.xid < Number(row.value);
}

/** Drop events past their keep date, remembering how far that went. */
export async function trimEvents(db: Db): Promise<number> {
  const gone = await db
    .delete(workEvents)
    .where(sql`${workEvents.at} < now() - make_interval(days => ${EVENT_DAYS})`)
    .returning({ xid: workEvents.xid });
  if (!gone.length) return 0;
  const upTo = String(gone.reduce((m, g) => Math.max(m, g.xid), 0));
  await db
    .insert(appSettings)
    .values({ key: TRIM_KEY, value: upTo })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: upTo, updatedAt: new Date() } });
  return gone.length;
}

const FIELD_NAMES: Record<string, string> = {
  project_ref: "project", feature_ref: "feature", cycle_id: "cycle", parent_id: "parent",
  due_at: "dueAt", start_at: "startAt", claimed_by: "claim", completed_at: "completedAt",
  external_ref: "externalRef", idempotency_key: "idempotencyKey",
};

/** The shape agents and webhook receivers see. */
export function publicEvent(e: EventPage["events"][number], projectName?: string | null) {
  return {
    id: String(e.seq),
    at: e.at.toISOString(),
    op: e.op,
    item: e.identifier ?? `deleted-${e.taskId.slice(0, 8)}`,
    title: e.title,
    ...(projectName ? { project: projectName } : {}),
    status: e.status,
    ...(e.fromStatus ? { fromStatus: e.fromStatus } : {}),
    ...(e.fields ? { fields: e.fields.map((f) => FIELD_NAMES[f] ?? f) } : {}),
    ...(e.relation ? { relation: e.relation } : {}),
    ...(e.other ? { other: e.other } : {}),
    ...(e.who ? { by: e.who } : {}),
  };
}
