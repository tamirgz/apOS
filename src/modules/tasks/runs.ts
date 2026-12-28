import { and, desc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@/core/db/client";
import { workRuns, type WorkRun } from "./schema";

/**
 * Runs: what a piece of work took and how it was judged, reported by whoever
 * did it (`work_runs`), plus the Workbench's own attempts for the items they
 * were delegated from. Together they are an item's actuals.
 */
type RunValues = Omit<typeof workRuns.$inferInsert, "id" | "createdAt" | "updatedAt">;
export type RunInput = Pick<RunValues, "projectId"> & Partial<RunValues>;

const minutesBetween = (a?: Date | null, b?: Date | null) =>
  a && b && b > a ? Math.round(((b.getTime() - a.getTime()) / 60_000) * 10) / 10 : null;

/**
 * Record a run, or update the one the reporter already sent under the same
 * externalId: only the fields given change, so a run can be opened as
 * "running" and closed later with its verdict and cost.
 */
export async function recordRun(db: Db, input: RunInput): Promise<{ run: WorkRun; isNew: boolean } | { error: string }> {
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as RunInput;
  const existing = given.externalId
    ? (
        await db
          .select()
          .from(workRuns)
          .where(and(eq(workRuns.projectId, given.projectId), eq(workRuns.externalId, given.externalId)))
      )[0]
    : undefined;
  const now = new Date();
  const status = given.status ?? existing?.status ?? "succeeded";
  const startedAt = given.startedAt ?? existing?.startedAt ?? (status === "running" ? now : null);
  // A run that was open here and closes now has an end, given or not.
  const endedAt = given.endedAt ?? existing?.endedAt ?? (status === "running" ? null : now);
  if (startedAt && endedAt && endedAt < startedAt) return { error: "endedAt is before startedAt." };
  const minutes = given.minutes ?? minutesBetween(startedAt, endedAt) ?? existing?.minutes ?? null;
  const derived = { status, startedAt, endedAt, minutes };

  if (existing) {
    const [run] = await db
      .update(workRuns)
      .set({ ...given, ...derived, updatedAt: now })
      .where(eq(workRuns.id, existing.id))
      .returning();
    return { run, isNew: false };
  }
  const [run] = await db
    .insert(workRuns)
    .values({ ...given, ...derived, kind: given.kind ?? "build", actor: given.actor ?? "unknown" })
    .onConflictDoNothing()
    .returning();
  // Two reports of one new run at the same moment: the second updates the first.
  return run ? { run, isNew: true } : recordRun(db, input);
}

export async function listRuns(
  db: Db,
  f: { projectId?: string; taskId?: string; kind?: WorkRun["kind"]; verdict?: WorkRun["verdict"]; since?: Date; limit: number; offset?: number },
): Promise<{ runs: WorkRun[]; total: number }> {
  const where: SQL[] = [];
  if (f.projectId) where.push(eq(workRuns.projectId, f.projectId));
  if (f.taskId) where.push(eq(workRuns.taskId, f.taskId));
  if (f.kind) where.push(eq(workRuns.kind, f.kind));
  if (f.verdict) where.push(eq(workRuns.verdict, f.verdict));
  if (f.since) where.push(gte(workRuns.createdAt, f.since));
  const [runs, [{ n }]] = await Promise.all([
    db
      .select()
      .from(workRuns)
      .where(and(...where))
      .orderBy(desc(workRuns.createdAt), workRuns.id)
      .limit(f.limit)
      .offset(f.offset ?? 0),
    db.select({ n: sql<number>`count(*)::int` }).from(workRuns).where(and(...where)),
  ]);
  return { runs, total: n };
}

export type Actuals = {
  runs: number;
  minutes: number;
  costUsd: number;
  tokens: number;
  /** The newest qa/review verdict, or the Workbench judge's when that is all there is. */
  verdict: string | null;
};

/**
 * Actuals per item. A Workbench task that several items were delegated to is
 * split evenly between them, so a project's total isn't counted twice.
 */
export async function actualsFor(db: Db, taskIds: string[]): Promise<Map<string, Actuals>> {
  if (!taskIds.length) return new Map();
  const [reported, bench] = await Promise.all([
    db
      .select({
        taskId: workRuns.taskId,
        runs: sql<number>`count(*)::int`,
        minutes: sql<number>`coalesce(sum(${workRuns.minutes}), 0)::float8`,
        cost: sql<number>`coalesce(sum(${workRuns.costUsd}), 0)::float8`,
        tokens: sql<number>`coalesce(sum(coalesce(${workRuns.inputTokens}, 0) + coalesce(${workRuns.outputTokens}, 0)), 0)::float8`,
        verdict: sql<string | null>`(array_agg(${workRuns.verdict} order by ${workRuns.createdAt} desc) filter (where ${workRuns.verdict} is not null))[1]`,
      })
      .from(workRuns)
      .where(inArray(workRuns.taskId, taskIds))
      .groupBy(workRuns.taskId),
    db.execute(sql`
      select l.task_id as "taskId", count(*)::int as runs,
        coalesce(sum(extract(epoch from a.ended_at - a.started_at) / 60 / n.items), 0)::float8 as minutes,
        coalesce(sum(case when a.cost_usd ~ '^[0-9]+(\\.[0-9]+)?$' then a.cost_usd::numeric else 0 end / n.items), 0)::float8 as cost,
        coalesce(sum((coalesce(a.input_tokens, 0) + coalesce(a.output_tokens, 0))::numeric / n.items), 0)::float8 as tokens,
        (array_agg(case when (a.judge_verdict->>'pass')::boolean then 'pass' else 'fail' end order by a.started_at desc)
          filter (where a.judge_verdict is not null))[1] as verdict
      from task_links l
      join lateral (select count(*) as items from task_links o where o.kind = 'workbench' and o.ref = l.ref) n on true
      join task_attempts a on a.task_id::text = l.ref
      where l.kind = 'workbench' and l.task_id in (${sql.join(taskIds.map((id) => sql`${id}::uuid`), sql`, `)})
      group by l.task_id`) as unknown as Promise<{ taskId: string; runs: number; minutes: number; cost: number; tokens: number; verdict: string | null }[]>,
  ]);
  const out = new Map<string, Actuals>();
  for (const r of [...reported, ...bench]) {
    if (!r.taskId) continue;
    const cur = out.get(r.taskId) ?? { runs: 0, minutes: 0, costUsd: 0, tokens: 0, verdict: null };
    out.set(r.taskId, {
      runs: cur.runs + r.runs,
      minutes: cur.minutes + r.minutes,
      costUsd: cur.costUsd + r.cost,
      tokens: cur.tokens + r.tokens,
      verdict: cur.verdict ?? r.verdict,
    });
  }
  for (const a of out.values()) {
    a.minutes = Math.round(a.minutes * 10) / 10;
    a.costUsd = Math.round(a.costUsd * 10_000) / 10_000;
    a.tokens = Math.round(a.tokens);
  }
  return out;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const round = (n: number | null, d = 1) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);

/** Fewer finished, estimated items than this and a forecast would be a guess. */
export const MIN_SAMPLE = 5;

/**
 * What finished items really took per point, and what that says about the open
 * ones. Medians, so one runaway item doesn't move the forecast.
 */
export async function effortStats(db: Db, projectId: string) {
  const items = (await db.execute(sql`
    select id, status, estimate from tasks
    where project_ref = ${`projects:${projectId}`} and status <> 'cancelled'`)) as unknown as { id: string; status: string; estimate: number | null }[];
  const done = items.filter((t) => t.status === "done" && t.estimate);
  const actuals = await actualsFor(db, done.map((t) => t.id));
  const minutes: number[] = [];
  const cost: number[] = [];
  for (const t of done) {
    const a = actuals.get(t.id);
    if (a?.minutes) minutes.push(a.minutes / t.estimate!);
    if (a?.costUsd) cost.push(a.costUsd / t.estimate!);
  }
  const open = items.filter((t) => t.status !== "done");
  const openPoints = open.reduce((n, t) => n + (t.estimate ?? 0), 0);
  const m = median(minutes);
  const c = median(cost);

  const groups = await db
    .select({
      kind: workRuns.kind,
      role: workRuns.role,
      model: workRuns.model,
      runs: sql<number>`count(*)::int`,
      judged: sql<number>`count(${workRuns.verdict})::int`,
      passed: sql<number>`(count(*) filter (where ${workRuns.verdict} = 'pass'))::int`,
      minutes: sql<number>`coalesce(sum(${workRuns.minutes}), 0)::float8`,
      costUsd: sql<number>`coalesce(sum(${workRuns.costUsd}), 0)::float8`,
    })
    .from(workRuns)
    .where(eq(workRuns.projectId, projectId))
    .groupBy(workRuns.kind, workRuns.role, workRuns.model)
    .orderBy(desc(sql`count(*)`));
  return {
    perPoint: {
      minutes: round(m),
      costUsd: round(c, 4),
      sample: { minutes: minutes.length, costUsd: cost.length },
    },
    open: { items: open.length, points: openPoints, withoutEstimate: open.filter((t) => !t.estimate).length },
    forecast: {
      minutes: m !== null && minutes.length >= MIN_SAMPLE ? round(m * openPoints) : null,
      costUsd: c !== null && cost.length >= MIN_SAMPLE ? round(c * openPoints, 2) : null,
      ...(minutes.length < MIN_SAMPLE && cost.length < MIN_SAMPLE
        ? { note: `Needs ${MIN_SAMPLE} finished items with an estimate and recorded runs.` }
        : {}),
    },
    byRunner: groups.map((g) => ({
      ...g,
      minutes: round(g.minutes),
      costUsd: round(g.costUsd, 4),
      passRate: g.judged ? round(g.passed / g.judged, 2) : null,
    })),
  };
}
