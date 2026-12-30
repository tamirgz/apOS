/**
 * Work items — the ONE write path. UI server actions, agent tools, the Plane
 * importer and the repo watcher all go through here, so numbering, activity
 * history and feature lifecycle can't drift between callers.
 *
 * Worker-safe: no "use server", no revalidatePath, db passed in.
 */
import { and, asc, desc, eq, getTableColumns, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { Db } from "@/core/db/client";
import { features, projects } from "@/modules/projects/schema";
import {
  cycles,
  isClosed,
  taskActivity,
  taskAttachments,
  taskLinks,
  taskRelations,
  tasks,
  workCounters,
  type LinkKind,
  type MilestoneCriterion,
  type RelationKind,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "./schema";
import { deriveKey, formatIdentifier, LOOSE_KEY, LOOSE_SCOPE, parseIdentifier } from "./keys";
import { RELATION_SIDE_LABEL, STATUS_META, type RelationSide } from "./states";
import { homeCycle } from "./cycles";

export type { RelationSide };

/** "user" | "agent:<name>" | "system:<source>" */
export type Actor = string;

export type WorkItem = Task & { identifier: string | null };

/**
 * The item's project is active: a paused, done or archived project shelves its
 * work. Project-less items count.
 */
export const inLiveProject = sql`coalesce((select p.status from projects p
  where p.id::text = split_part(${tasks.projectRef}, ':', 2)), 'active') = 'active'`;

export interface WorkItemInput {
  title: string;
  notes?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  dueAt?: Date | null;
  startAt?: Date | null;
  projectRef?: string | null;
  featureRef?: string | null;
  parentId?: string | null;
  estimate?: number | null;
  labels?: string[];
  /** Who is responsible — a person or agent, free text; null = unassigned. */
  assignee?: string | null;
  externalRef?: string | null;
  cycleId?: string | null;
  sortOrder?: number;
  /** For imports that carry their own history. */
  createdAt?: Date;
  completedAt?: Date | null;
  /** A creator's retry key — the same key in the same project returns the existing item. */
  idempotencyKey?: string | null;
  /** Acceptance criteria; an entry without an id is new. Replaces the whole list on update. */
  acceptance?: AcceptanceInput[];
}

export type AcceptanceInput = { id?: string; text: string; done?: boolean; evidence?: string };

/** Trim, drop empties, give new criteria an id. */
export const cleanAcceptance = (list: AcceptanceInput[] | undefined): MilestoneCriterion[] =>
  (list ?? [])
    .filter((c) => c.text?.trim())
    .slice(0, 30)
    .map((c) => ({ id: c.id ?? randomUUID(), text: c.text.trim().slice(0, 500), done: !!c.done, ...(c.evidence?.trim() ? { evidence: c.evidence.trim().slice(0, 2000) } : {}) }));

export type WorkItemPatch = Partial<Omit<WorkItemInput, "externalRef" | "createdAt" | "idempotencyKey">>;

/** An `ifVersion` write that lost the race: the item as it is now. */
export interface WorkItemConflict {
  error: "conflict";
  current: WorkItem;
}

export const projectIdOf = (ref: string | null | undefined) =>
  ref?.startsWith("projects:") ? ref.slice("projects:".length) : null;
const featureIdOf = (ref: string | null | undefined) =>
  ref?.startsWith("features:") ? ref.slice("features:".length) : null;

export const cleanLabels = (labels: string[] | undefined) =>
  [...new Set((labels ?? []).map((l) => l.trim().toLowerCase().replace(/^#/, "")).filter(Boolean))].slice(0, 12);

// ── keys & numbers ─────────────────────────────────────────────────────────

/** The project's identifier key, deriving + persisting one on first need. */
export async function ensureProjectKey(db: Db, projectId: string): Promise<string | null> {
  const [p] = await db
    .select({ key: projects.key, name: projects.name })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!p) return null;
  if (p.key) return p.key;
  for (let attempt = 0; attempt < 3; attempt++) {
    const taken = new Set(
      (await db.select({ key: projects.key }).from(projects)).map((r) => r.key).filter((k): k is string => !!k),
    );
    const key = deriveKey(p.name, taken);
    try {
      const [row] = await db
        .update(projects)
        .set({ key })
        .where(and(eq(projects.id, projectId), isNull(projects.key)))
        .returning({ key: projects.key });
      if (row?.key) return row.key;
      const [again] = await db.select({ key: projects.key }).from(projects).where(eq(projects.id, projectId));
      return again?.key ?? null;
    } catch {
      // unique violation — another writer took the key; retry with a fresh `taken` set
    }
  }
  return null;
}

/** Atomically allocate the next number in a scope (a project id, or "loose"). */
export async function nextNumber(db: Db, scope: string): Promise<number> {
  const [row] = await db
    .insert(workCounters)
    .values({ scope, value: 1 })
    .onConflictDoUpdate({ target: workCounters.scope, set: { value: sql`${workCounters.value} + 1` } })
    .returning({ value: workCounters.value });
  return row.value;
}

async function allocateNumber(db: Db, projectRef: string | null | undefined): Promise<number> {
  const pid = projectIdOf(projectRef);
  if (pid) await ensureProjectKey(db, pid);
  return nextNumber(db, pid ?? LOOSE_SCOPE);
}

// A project's key is write-once (ensureProjectKey only fills a null one), so
// an id → key this process has already read is never stale. Kept per Db.
const keyCache = new WeakMap<object, Map<string, string>>();

/**
 * projectId → key, for rendering identifiers. Given `need` (the project ids
 * about to be rendered), answers from the cache when it knows them all — the
 * table was read on every list and lookup before, ~600k times in two months.
 */
export async function projectKeyMap(db: Db, need?: Iterable<string | null>): Promise<Map<string, string>> {
  const cached = keyCache.get(db);
  if (cached && need) {
    let hit = true;
    for (const id of need) if (id && !cached.has(id)) hit = false;
    if (hit) return cached;
  }
  const rows = await db.select({ id: projects.id, key: projects.key }).from(projects);
  const map = new Map(rows.filter((r) => r.key).map((r) => [r.id, r.key!]));
  keyCache.set(db, map);
  return map;
}

/** The project ids a set of items is rendered under. */
export const projectIdsOf = (rows: Pick<Task, "projectRef">[]) => rows.map((t) => projectIdOf(t.projectRef));

export function identifierOf(t: Pick<Task, "projectRef" | "number">, keys: Map<string, string>): string | null {
  const pid = projectIdOf(t.projectRef);
  return formatIdentifier(pid ? (keys.get(pid) ?? "?") : LOOSE_KEY, t.number);
}

export async function withIdentifiers(db: Db, rows: Task[]): Promise<WorkItem[]> {
  const keys = await projectKeyMap(db, projectIdsOf(rows));
  return rows.map((t) => ({ ...t, identifier: identifierOf(t, keys) }));
}

/** Look up an item by its human identifier ("ETHOS-12", "T-4"). */
export async function findByIdentifier(db: Db, identifier: string): Promise<Task | null> {
  const id = parseIdentifier(identifier);
  if (!id) return null;
  if (id.key === LOOSE_KEY) {
    const [t] = await db
      .select()
      .from(tasks)
      .where(and(isNull(tasks.projectRef), eq(tasks.number, id.number)));
    return t ?? null;
  }
  // One query, not project-then-item: every tool call that names an item starts here.
  const [t] = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.projectRef, sql`(select 'projects:' || p.id from ${projects} p where p.key = ${id.key})`),
        eq(tasks.number, id.number),
      ),
    );
  return t ?? null;
}

// ── feature lifecycle ──────────────────────────────────────────────────────

/**
 * Re-derive a feature's status from its items (see FEATURE_STATUSES). Manual
 * states (paused / cancelled) are left alone.
 */
export async function syncFeatureStatus(db: Db, featureRef: string | null | undefined): Promise<void> {
  const fid = featureIdOf(featureRef);
  if (!fid) return;
  const [f] = await db.select().from(features).where(eq(features.id, fid));
  if (!f || f.status === "paused" || f.status === "cancelled") return;
  const items = await db
    .select({ status: tasks.status, completedAt: tasks.completedAt })
    .from(tasks)
    .where(eq(tasks.featureRef, `features:${fid}`));
  const open = items.filter((t) => !isClosed(t.status));
  let next = f.status;
  let shippedAt = f.shippedAt;
  if (items.length > 0 && open.length === 0) {
    next = "shipped";
    shippedAt ??= new Date();
  } else if (f.status === "shipped") {
    next = "active";
    shippedAt = null;
  } else if (f.status === "planned" && items.some((t) => t.status !== "backlog" && t.status !== "todo")) {
    next = "active";
  }
  if (next !== f.status || shippedAt !== f.shippedAt) {
    await db.update(features).set({ status: next, shippedAt, updatedAt: new Date() }).where(eq(features.id, fid));
  }
}

// ── activity ───────────────────────────────────────────────────────────────

/** The full instant, so a same-day time change shows in the history. */
const instant = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

async function displayValue(db: Db, field: string, v: unknown): Promise<string | null> {
  if (v === null || v === undefined || v === "") return null;
  switch (field) {
    case "status":
      return STATUS_META[v as TaskStatus]?.label ?? String(v);
    case "dueAt":
    case "startAt":
      return instant(v as Date);
    case "labels":
      return (v as string[]).length ? (v as string[]).join(", ") : null;
    case "acceptance":
      return (v as MilestoneCriterion[]).length
        ? (v as MilestoneCriterion[]).map((c) => `${c.done ? "✓" : "○"} ${c.text}`).join("; ").slice(0, 500)
        : null;
    case "projectRef": {
      const pid = projectIdOf(v as string);
      if (!pid) return null;
      const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, pid));
      return p?.name ?? null;
    }
    case "featureRef": {
      const fid = featureIdOf(v as string);
      if (!fid) return null;
      const [f] = await db.select({ name: features.name }).from(features).where(eq(features.id, fid));
      return f?.name ?? null;
    }
    case "cycleId": {
      const [c] = await db.select({ name: cycles.name }).from(cycles).where(eq(cycles.id, v as string));
      return c?.name ?? null;
    }
    case "parentId": {
      const [t] = await db.select().from(tasks).where(eq(tasks.id, v as string));
      if (!t) return null;
      return identifierOf(t, await projectKeyMap(db)) ?? t.title;
    }
    default:
      return String(v);
  }
}

const TRACKED: (keyof WorkItemPatch)[] = [
  "title",
  "status",
  "priority",
  "dueAt",
  "startAt",
  "projectRef",
  "featureRef",
  "parentId",
  "cycleId",
  "estimate",
  "labels",
  "assignee",
  "notes",
  "acceptance",
];

function same(a: unknown, b: unknown): boolean {
  // By instant, not by day: moving a start from 06:00 to 10:00 is a change.
  if (a instanceof Date || b instanceof Date) return (a ? +new Date(a as Date) : null) === (b ? +new Date(b as Date) : null);
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  return (a ?? null) === (b ?? null);
}

export async function listActivity(db: Db, taskId: string) {
  return db
    .select()
    .from(taskActivity)
    .where(eq(taskActivity.taskId, taskId))
    .orderBy(asc(taskActivity.createdAt));
}

// ── writes ─────────────────────────────────────────────────────────────────

async function assertParent(db: Db, id: string | null, parentId: string | null | undefined) {
  if (!parentId) return;
  if (parentId === id) throw new Error("An item can't be its own parent");
  let cur: string | null = parentId;
  for (let depth = 0; cur && depth < 20; depth++) {
    if (cur === id) throw new Error("That would make a loop of sub-items");
    const [row] = await db.select({ parentId: tasks.parentId }).from(tasks).where(eq(tasks.id, cur));
    if (!row) throw new Error("Parent item not found");
    cur = row.parentId;
  }
}

export async function createWorkItem(
  db: Db,
  input: WorkItemInput,
  actor: Actor,
): Promise<WorkItem & { deduplicated?: true }> {
  const title = input.title.trim();
  if (!title) throw new Error("Title is required");
  let projectRef = input.projectRef ?? null;
  let featureRef = input.featureRef ?? null;
  if (input.parentId) {
    await assertParent(db, null, input.parentId);
    const [parent] = await db.select().from(tasks).where(eq(tasks.id, input.parentId));
    projectRef ??= parent?.projectRef ?? null;
    featureRef ??= parent?.featureRef ?? null;
  }
  if (featureRef && !projectRef) {
    const [f] = await db.select({ projectId: features.projectId }).from(features).where(eq(features.id, featureIdOf(featureRef)!));
    if (f) projectRef = `projects:${f.projectId}`;
  }
  const key = input.idempotencyKey?.trim() || null;
  const byKey = async () => {
    const [hit] = await db
      .select()
      .from(tasks)
      .where(and(sql`coalesce(${tasks.projectRef}, '') = ${projectRef ?? ""}`, eq(tasks.idempotencyKey, key!)));
    return hit ? { ...(await withIdentifiers(db, [hit]))[0], deduplicated: true as const } : null;
  };
  if (key) {
    const hit = await byKey();
    if (hit) return hit;
  }
  const status = input.status ?? "todo";
  const completedAt = isClosed(status) ? (input.completedAt ?? new Date()) : null;
  // A done item lives in the cycle of its done date (homeCycle).
  const cycleId = input.cycleId && status === "done" ? await homeCycle(db, input.cycleId, completedAt!) : (input.cycleId ?? null);
  const number = await allocateNumber(db, projectRef);
  const insert = db
    .insert(tasks)
    .values({
      title,
      notes: input.notes?.trim() || null,
      status,
      priority: input.priority ?? "medium",
      dueAt: input.dueAt ?? null,
      startAt: input.startAt ?? null,
      projectRef,
      featureRef,
      parentId: input.parentId ?? null,
      estimate: input.estimate ?? null,
      labels: cleanLabels(input.labels),
      assignee: input.assignee?.trim() || null,
      acceptance: cleanAcceptance(input.acceptance),
      externalRef: input.externalRef ?? null,
      cycleId,
      sortOrder: input.sortOrder ?? Date.now() / 1000,
      number,
      idempotencyKey: key,
      createdAt: input.createdAt ?? new Date(),
      updatedAt: new Date(),
      completedAt,
    })
    .returning();
  let row: Task;
  try {
    [row] = await insert;
  } catch (e) {
    // Two creates with one key raced past the lookup; the index let one in.
    const hit = key && (e as { code?: string }).code === "23505" ? await byKey() : null;
    if (hit) return hit;
    throw e;
  }
  await db.insert(taskActivity).values({ taskId: row.id, actor, kind: "created" });
  await syncFeatureStatus(db, featureRef);
  const [item] = await withIdentifiers(db, [row]);
  return item;
}

/**
 * Apply a patch. Every change bumps `version`. With `ifVersion`, the write
 * lands only if the item is still at that version — otherwise nothing changes
 * and the caller gets `{ error: "conflict", current }`. A caller that has just
 * read the item passes the row as `cur`, which saves reading it again.
 */
export async function updateWorkItem(db: Db, id: string, patch: WorkItemPatch, actor: Actor): Promise<WorkItem | null>;
export async function updateWorkItem(
  db: Db,
  id: string,
  patch: WorkItemPatch,
  actor: Actor,
  opts: { ifVersion?: number; cur?: Task },
): Promise<WorkItem | WorkItemConflict | null>;
export async function updateWorkItem(
  db: Db,
  id: string,
  patch: WorkItemPatch,
  actor: Actor,
  opts: { ifVersion?: number; cur?: Task } = {},
): Promise<WorkItem | WorkItemConflict | null> {
  const cur = opts.cur ?? (await db.select().from(tasks).where(eq(tasks.id, id)))[0];
  if (!cur) return null;
  const { ifVersion } = opts;
  const conflict = async (row: Task): Promise<WorkItemConflict> => ({
    error: "conflict",
    current: (await withIdentifiers(db, [row]))[0],
  });
  if (ifVersion !== undefined && cur.version !== ifVersion) return conflict(cur);

  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (k === "title") {
      const t = String(v).trim();
      if (!t) throw new Error("Title is required");
      next.title = t;
    } else if (k === "notes" || k === "assignee") next[k] = (v as string | null)?.trim() || null;
    else if (k === "labels") next.labels = cleanLabels(v as string[]);
    else if (k === "acceptance") next.acceptance = cleanAcceptance(v as AcceptanceInput[]);
    else next[k] = v;
  }
  if ("parentId" in next) await assertParent(db, id, next.parentId as string | null);

  // Moving projects: new number in the new scope; a feature from the old
  // project can't come along.
  if ("projectRef" in next && !same(next.projectRef, cur.projectRef)) {
    next.number = await allocateNumber(db, next.projectRef as string | null);
    if (!("featureRef" in next)) next.featureRef = null;
  }
  if ("status" in next && next.status !== cur.status) {
    const closedNow = isClosed(next.status as TaskStatus);
    if (closedNow && !isClosed(cur.status)) next.completedAt = patch.completedAt ?? new Date();
    if (!closedNow) next.completedAt = null;
  }
  // A done item lives in the cycle of its done date — finishing a slipped item
  // moves it to the cycle it was finished in, and planning a done item lands
  // it in the cycle it was done in. With no such cycle it stays put.
  if ("status" in next || "cycleId" in next) {
    const status = (next.status ?? cur.status) as TaskStatus;
    const cycleId = ("cycleId" in next ? next.cycleId : cur.cycleId) as string | null;
    const doneAt = ("completedAt" in next ? next.completedAt : cur.completedAt) as Date | null;
    if (status === "done" && cycleId && doneAt) {
      const home = await homeCycle(db, cycleId, doneAt);
      if (home !== cycleId) next.cycleId = home;
    }
  }

  const changed = TRACKED.filter((f) => f in next && !same(next[f], cur[f as keyof Task]));
  const moved = "sortOrder" in next && next.sortOrder !== cur.sortOrder;
  if (!changed.length && !moved) return (await withIdentifiers(db, [cur]))[0];

  // The version check is in the UPDATE itself, so two writers holding the
  // same version can't both pass it.
  const [row] = await db
    .update(tasks)
    .set({ ...next, version: sql`${tasks.version} + 1`, updatedAt: new Date() })
    .where(and(eq(tasks.id, id), ifVersion !== undefined ? eq(tasks.version, ifVersion) : undefined))
    .returning();
  if (!row) {
    const [now] = await db.select().from(tasks).where(eq(tasks.id, id));
    return now && ifVersion !== undefined ? conflict(now) : null;
  }

  // History and the module's status don't wait for each other.
  const logged = async () => {
    if (!changed.length) return;
    const rows = await Promise.all(
      changed.map(async (field) => ({
        taskId: id,
        actor,
        kind: "changed" as const,
        field,
        // Notes are free text — record that they changed, not the whole body twice.
        fromValue: field === "notes" ? null : await displayValue(db, field, cur[field as keyof Task]),
        toValue: field === "notes" ? null : await displayValue(db, field, next[field]),
      })),
    );
    await db.insert(taskActivity).values(rows);
  };
  const synced = async () => {
    if (!changed.includes("status") && !changed.includes("featureRef")) return;
    await syncFeatureStatus(db, cur.featureRef);
    if (row.featureRef !== cur.featureRef) await syncFeatureStatus(db, row.featureRef);
  };
  await Promise.all([logged(), synced()]);
  return (await withIdentifiers(db, [row]))[0];
}

/** A claim attempt that lost: someone else holds the item until `until`. */
export interface WorkItemClaimed {
  error: "claimed";
  by: string;
  until: Date;
}

/** Does the item carry a live (unexpired) claim? */
export const activeClaim = (t: Pick<Task, "claimedBy" | "claimExpiresAt">, now = new Date()) =>
  t.claimedBy && t.claimExpiresAt && t.claimExpiresAt > now ? { by: t.claimedBy, until: t.claimExpiresAt } : null;

/**
 * Claim an item for `ttlMinutes`: one worker at a time. Taking it moves a todo
 * item to doing. The holder re-claiming extends the claim; anyone else gets
 * `{ error: "claimed", by, until }` until it's released or expires. The check
 * is in the UPDATE, so two claimers racing can't both win. With `todoOnly` the
 * item must still be a todo nobody holds, or the answer is null (tasks.next).
 */
export async function claimWorkItem(
  db: Db,
  id: string,
  actor: Actor,
  ttlMinutes = 60,
  opts: { cur?: Task; todoOnly?: boolean } = {},
): Promise<WorkItem | WorkItemClaimed | null> {
  const cur = opts.cur ?? (await db.select().from(tasks).where(eq(tasks.id, id)))[0];
  if (!cur) return null;
  const now = new Date();
  const until = new Date(now.getTime() + ttlMinutes * 60_000);
  const [row] = await db
    .update(tasks)
    .set({
      claimedBy: actor,
      claimExpiresAt: until,
      status: sql`case when ${tasks.status} = 'todo' then 'doing' else ${tasks.status} end`,
      version: sql`${tasks.version} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.id, id),
        or(isNull(tasks.claimedBy), opts.todoOnly ? undefined : eq(tasks.claimedBy, actor), lt(tasks.claimExpiresAt, now)),
        opts.todoOnly ? eq(tasks.status, "todo") : undefined,
      ),
    )
    .returning();
  if (!row && opts.todoOnly) return null;
  if (!row) {
    const [held] = await db.select().from(tasks).where(eq(tasks.id, id));
    const c = held && activeClaim(held, now);
    // Released or expired between the two reads: try once more.
    return c ? { error: "claimed", ...c } : claimWorkItem(db, id, actor, ttlMinutes);
  }

  const log: (typeof taskActivity.$inferInsert)[] = [];
  if (!activeClaim(cur, now) || cur.claimedBy !== actor)
    log.push({ taskId: id, actor, kind: "changed", field: "claim", fromValue: activeClaim(cur, now)?.by ?? null, toValue: actor });
  if (row.status !== cur.status) {
    log.push({
      taskId: id,
      actor,
      kind: "changed",
      field: "status",
      fromValue: await displayValue(db, "status", cur.status),
      toValue: await displayValue(db, "status", row.status),
    });
  }
  await Promise.all([
    log.length ? db.insert(taskActivity).values(log) : null,
    row.status !== cur.status ? syncFeatureStatus(db, row.featureRef) : null,
  ]);
  return (await withIdentifiers(db, [row]))[0];
}

/**
 * Drop a claim. Only its holder may — or anyone once it has expired; `force`
 * (the user, in the UI) releases whoever holds it. Status is left as is.
 */
export async function releaseWorkItem(
  db: Db,
  id: string,
  actor: Actor,
  opts: { force?: boolean } = {},
): Promise<WorkItem | WorkItemClaimed | null> {
  const [cur] = await db.select().from(tasks).where(eq(tasks.id, id));
  if (!cur) return null;
  const held = activeClaim(cur);
  if (held && held.by !== actor && !opts.force) return { error: "claimed", ...held };
  if (!cur.claimedBy) return (await withIdentifiers(db, [cur]))[0];
  const [row] = await db
    .update(tasks)
    .set({ claimedBy: null, claimExpiresAt: null, version: sql`${tasks.version} + 1`, updatedAt: new Date() })
    .where(eq(tasks.id, id))
    .returning();
  if (held) await db.insert(taskActivity).values({ taskId: id, actor, kind: "changed", field: "claim", fromValue: held.by, toValue: null });
  return (await withIdentifiers(db, [row]))[0];
}

/** Clear claims past their expiry, noting each in the item's history. */
export async function expireClaims(db: Db): Promise<number> {
  const now = new Date();
  const stale = await db
    .select({ id: tasks.id, by: tasks.claimedBy })
    .from(tasks)
    .where(lt(tasks.claimExpiresAt, now));
  if (!stale.length) return 0;
  // Re-checked in the UPDATE: a claim renewed since the read is kept.
  const gone = await db
    .update(tasks)
    .set({ claimedBy: null, claimExpiresAt: null, version: sql`${tasks.version} + 1` })
    .where(and(inArray(tasks.id, stale.map((t) => t.id)), lt(tasks.claimExpiresAt, now)))
    .returning({ id: tasks.id });
  const by = new Map(stale.map((t) => [t.id, t.by]));
  if (gone.length)
    await db.insert(taskActivity).values(
      gone.map((g) => ({
        taskId: g.id,
        actor: "system:claims",
        kind: "changed" as const,
        field: "claim",
        fromValue: `${by.get(g.id) ?? "?"} (expired)`,
        toValue: null,
      })),
    );
  return gone.length;
}

export async function addComment(db: Db, taskId: string, body: string, actor: Actor) {
  const text = body.trim();
  if (!text) throw new Error("Comment is empty");
  const [[row]] = await Promise.all([
    db.insert(taskActivity).values({ taskId, actor, kind: "comment", body: text }).returning(),
    db.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, taskId)),
  ]);
  return row;
}

/**
 * Delete one comment on an item. The comment goes; the item's history keeps a
 * "deleted a comment" line, and files attached to it are hidden, not erased.
 * Null when the item has no such comment.
 */
export async function deleteComment(db: Db, taskId: string, commentId: string, actor: Actor) {
  const [row] = await db
    .delete(taskActivity)
    .where(and(eq(taskActivity.id, commentId), eq(taskActivity.taskId, taskId), eq(taskActivity.kind, "comment")))
    .returning();
  if (!row) return null;
  const files = await db
    .update(taskAttachments)
    .set({ deletedAt: new Date(), deletedBy: actor })
    .where(and(eq(taskAttachments.commentId, commentId), isNull(taskAttachments.deletedAt)))
    .returning({ id: taskAttachments.id });
  const excerpt = (row.body ?? "").replace(/\s+/g, " ").slice(0, 120);
  await db.insert(taskActivity).values({ taskId, actor, kind: "changed", field: "comment", fromValue: excerpt });
  await db.update(tasks).set({ updatedAt: new Date() }).where(eq(tasks.id, taskId));
  return { comment: row, hiddenFiles: files.map((f) => f.id) };
}

export async function deleteWorkItem(db: Db, id: string, actor: Actor): Promise<boolean> {
  const [row] = await db.delete(tasks).where(eq(tasks.id, id)).returning();
  if (!row) return false;
  // Children survive as top-level items; history goes with the item. None of these
  // reads another's result, so they travel together instead of one round trip each.
  await Promise.all([
    db.update(tasks).set({ parentId: null, version: sql`${tasks.version} + 1` }).where(eq(tasks.parentId, id)),
    db.delete(taskActivity).where(eq(taskActivity.taskId, id)),
    // Attachments outlive the item, hidden (their bytes are evidence; never hard-deleted).
    db
      .update(taskAttachments)
      .set({ deletedAt: new Date(), deletedBy: "system:item-deleted" })
      .where(and(eq(taskAttachments.taskId, id), isNull(taskAttachments.deletedAt))),
    db.delete(taskLinks).where(eq(taskLinks.taskId, id)),
    signed(db, actor, (tx) => tx.delete(taskRelations).where(or(eq(taskRelations.fromId, id), eq(taskRelations.toId, id)))),
  ]);
  await syncFeatureStatus(db, row.featureRef);
  return true;
}

// ── relations ──────────────────────────────────────────────────────────────


/** Store a relation the way a user states it from `id`'s side. */
/**
 * Run a relation write with its author known to the database: the row has no
 * author column, and a deleted one couldn't say who deleted it. The trigger that
 * writes the change feed reads it (work_event_side, migration 0085).
 */
function signed<T>(db: Db, actor: Actor, write: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('apos.actor', ${actor}, true)`);
    return write(tx as unknown as Db);
  });
}

export async function addRelation(db: Db, id: string, side: RelationSide, otherId: string, actor: Actor) {
  if (id === otherId) throw new Error("An item can't relate to itself");
  const [fromId, toId, kind]: [string, string, RelationKind] =
    side === "blocks" ? [id, otherId, "blocks"]
    : side === "blocked_by" ? [otherId, id, "blocks"]
    : side === "duplicates" ? [id, otherId, "duplicates"]
    : side === "duplicated_by" ? [otherId, id, "duplicates"]
    : [id, otherId, "relates"];
  if (kind === "blocks") {
    const [reverse] = await db
      .select({ id: taskRelations.id })
      .from(taskRelations)
      .where(and(eq(taskRelations.fromId, toId), eq(taskRelations.toId, fromId), eq(taskRelations.kind, "blocks")));
    if (reverse) throw new Error("Those two items would block each other");
  }
  const [row] = await signed(db, actor, (tx) => tx.insert(taskRelations).values({ fromId, toId, kind }).onConflictDoNothing().returning());
  if (row) {
    const keys = await projectKeyMap(db);
    const [other] = await db.select().from(tasks).where(eq(tasks.id, otherId));
    await db.insert(taskActivity).values({
      taskId: id,
      actor,
      kind: "changed",
      field: "relation",
      toValue: `${RELATION_SIDE_LABEL[side]} ${other ? (identifierOf(other, keys) ?? other.title) : "?"}`,
    });
  }
  return row ?? null;
}

export async function removeRelation(db: Db, relationId: string, actor: Actor) {
  await signed(db, actor, (tx) => tx.delete(taskRelations).where(eq(taskRelations.id, relationId)));
}

/** Every relation touching `id`, read from its side, with the other item. */
export async function listRelations(db: Db, id: string) {
  const rows = await db
    .select()
    .from(taskRelations)
    .where(or(eq(taskRelations.fromId, id), eq(taskRelations.toId, id)));
  if (!rows.length) return [];
  const otherIds = rows.map((r) => (r.fromId === id ? r.toId : r.fromId));
  const others = await withIdentifiers(db, await db.select().from(tasks).where(inArray(tasks.id, otherIds)));
  const byId = new Map(others.map((o) => [o.id, o]));
  return rows
    .map((r) => {
      const outgoing = r.fromId === id;
      const side: RelationSide =
        r.kind === "relates" ? "relates"
        : r.kind === "blocks" ? (outgoing ? "blocks" : "blocked_by")
        : outgoing ? "duplicates" : "duplicated_by";
      const other = byId.get(outgoing ? r.toId : r.fromId);
      return other ? { id: r.id, side, other } : null;
    })
    .filter((r) => r !== null);
}

/**
 * The current "blocks" relations of many items in one round: per item, what
 * blocks it and what it blocks, each with the other item's identifier and
 * status. Done/cancelled blockers are included — the caller decides.
 */
export async function blockingRelations(db: Db, ids: string[]) {
  type Edge = { identifier: string | null; status: string };
  const out = new Map<string, { blockedBy: Edge[]; blocks: Edge[] }>(
    ids.map((id) => [id, { blockedBy: [], blocks: [] }]),
  );
  if (!ids.length) return out;
  const rows = await db
    .select({ fromId: taskRelations.fromId, toId: taskRelations.toId })
    .from(taskRelations)
    .where(
      and(
        eq(taskRelations.kind, "blocks"),
        or(inArray(taskRelations.fromId, ids), inArray(taskRelations.toId, ids)),
      ),
    );
  if (!rows.length) return out;
  const otherIds = [...new Set(rows.flatMap((r) => [r.fromId, r.toId]))];
  const others = await withIdentifiers(db, await db.select().from(tasks).where(inArray(tasks.id, otherIds)));
  const byId = new Map(others.map((o) => [o.id, { identifier: o.identifier, status: o.status }]));
  for (const r of rows) {
    const from = byId.get(r.fromId);
    const to = byId.get(r.toId);
    if (from) out.get(r.toId)?.blockedBy.push(from);
    if (to) out.get(r.fromId)?.blocks.push(to);
  }
  return out;
}

/** Ids of open items that still have an open blocker. */
export async function blockedItemIds(db: Db): Promise<Set<string>> {
  const rows = await db.execute<{ id: string }>(sql`
    select r.to_id as id
    from task_relations r
    join tasks b on b.id = r.from_id
    join tasks t on t.id = r.to_id
    where r.kind = 'blocks'
      and b.status not in ('done','cancelled')
      and t.status not in ('done','cancelled')`);
  return new Set(rows.map((r) => r.id));
}

// ── links (commits, Workbench runs) ────────────────────────────────────────

export async function addLink(
  db: Db,
  taskId: string,
  link: { kind: LinkKind; ref: string; title?: string | null; url?: string | null; state?: string | null },
) {
  const [row] = await db
    .insert(taskLinks)
    .values({ taskId, ...link })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

// ── reads ──────────────────────────────────────────────────────────────────

export async function getWorkItem(db: Db, id: string) {
  // One stage: nothing waits for the item's own row (the DB is remote, so each
  // extra step costs a round trip) — the parent is found by a subquery.
  const [[row], [parentRow], children, activity, relations, links, attachments] = await Promise.all([
    db.select().from(tasks).where(eq(tasks.id, id)),
    db.select().from(tasks).where(eq(tasks.id, sql`(select c.parent_id from tasks c where c.id = ${id})`)),
    db.select().from(tasks).where(eq(tasks.parentId, id)).orderBy(asc(tasks.sortOrder)),
    listActivity(db, id),
    listRelations(db, id),
    db.select().from(taskLinks).where(eq(taskLinks.taskId, id)).orderBy(desc(taskLinks.createdAt)),
    db
      .select()
      .from(taskAttachments)
      .where(and(eq(taskAttachments.taskId, id), isNull(taskAttachments.deletedAt)))
      .orderBy(desc(taskAttachments.createdAt)),
  ]);
  if (!row) return null;
  const parent = parentRow ?? null;
  const [item, ...rest] = await withIdentifiers(db, [row, ...children, ...(parent ? [parent] : [])]);
  return {
    item,
    children: rest.slice(0, children.length),
    parent: parent ? rest[children.length] : null,
    activity,
    relations,
    links,
    attachments,
  };
}

export async function listWorkItems(
  db: Db,
  opts: {
    projectId?: string;
    statuses?: TaskStatus[];
    limit?: number;
    /** false: leave out descriptions (null) — most of the table's bytes, and a
     *  list view never shows them. */
    notes?: boolean;
  } = {},
): Promise<WorkItem[]> {
  const where = [
    opts.projectId ? eq(tasks.projectRef, `projects:${opts.projectId}`) : undefined,
    opts.statuses?.length ? inArray(tasks.status, opts.statuses) : undefined,
  ].filter((w) => w !== undefined);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped from the select on purpose
  const { notes: _notes, ...lean } = getTableColumns(tasks);
  // The key lookup doesn't depend on the rows, so both go in one round trip.
  const [rows, keys] = await Promise.all([
    (opts.notes === false
      ? db.select(lean).from(tasks).$dynamic()
      : db.select().from(tasks).$dynamic()
    )
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(tasks.sortOrder), desc(tasks.createdAt))
      .limit(opts.limit ?? 2000),
    projectKeyMap(db),
  ]);
  return rows.map((t) => ({ notes: null, ...t, identifier: identifierOf(t, keys) }));
}

// ── maintenance ────────────────────────────────────────────────────────────

/**
 * Idempotent: give every project a key and every item a number. Covers rows
 * written before numbering existed and any writer that bypassed this module.
 * Numbers follow creation order per scope, continuing from the counter.
 */
export async function backfillWork(db: Db): Promise<{ keys: number; numbers: number }> {
  let keys = 0;
  for (const p of await db.select({ id: projects.id }).from(projects).where(isNull(projects.key))) {
    if (await ensureProjectKey(db, p.id)) keys++;
  }
  const missing = await db
    .select({ id: tasks.id, projectRef: tasks.projectRef })
    .from(tasks)
    .where(isNull(tasks.number))
    .orderBy(asc(tasks.createdAt));
  for (const t of missing) {
    const n = await nextNumber(db, projectIdOf(t.projectRef) ?? LOOSE_SCOPE);
    await db.update(tasks).set({ number: n }).where(and(eq(tasks.id, t.id), isNull(tasks.number)));
  }
  return { keys, numbers: missing.length };
}
