import { z } from "zod";
import { and, asc, desc, eq, getTableColumns, gte, ilike, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { AiToolContext, AiToolDef } from "@/core/modules/types.server";
import { isUuid, registerRefs, resolveRef } from "@/core/ai/refs";
import { resolveProjectByName } from "@/modules/projects/subject";
import { features, projects } from "@/modules/projects/schema";
import {
  activeClaim,
  addComment,
  addRelation,
  blockingRelations,
  claimWorkItem,
  createWorkItem,
  deleteComment,
  deleteWorkItem,
  findByIdentifier,
  getWorkItem,
  identifierOf,
  listRelations,
  projectIdsOf,
  projectKeyMap,
  releaseWorkItem,
  removeRelation,
  updateWorkItem,
  type AcceptanceInput,
  type WorkItemPatch,
} from "./core";
import { ACCEPTED_EXTENSIONS, addAttachment, attachmentMeta, decodeBase64, readLocalFile, typeOf } from "./attachments";
import { cycleStatus } from "./cycles";
import { milestoneResolver, orderMilestones } from "./milestone-scope";
import { loadMilestoneBundle } from "./milestones";
import { delegateWorkItem } from "./delegate";
import { parseIdentifier } from "./keys";
import {
  cycles,
  OPEN_STATUSES,
  priorityRank,
  tasks,
  TASK_PRIORITIES,
  TASK_STATUSES,
  ATTACHMENT_KINDS,
  type MilestoneCriterion,
  type Task,
} from "./schema";
import { actualsFor } from "./runs";
import { describeError } from "@/core/ai/invoke-tool";
import { leanRow } from "@/core/ai/compact";

const RELATION_SIDES = ["blocks", "blocked_by", "relates", "duplicates", "duplicated_by"] as const;

export const actorOf = (ctx: AiToolContext) => (ctx.agentName ? `agent:${ctx.agentName}` : "agent");

/** One file to attach — from a local path (read on this Mac) or inline base64. */
export const fileInput = {
  path: z.string().optional().describe("Absolute path of a file on this Mac — the apOS MCP server runs locally and reads it directly"),
  contentBase64: z.string().optional().describe("The file's bytes, base64 — when the file isn't on this Mac"),
  name: z.string().optional().describe("File name with extension (defaults to the path's file name); re-using a name adds a new version"),
  kind: z.enum(ATTACHMENT_KINDS).default("other"),
  caption: z.string().optional(),
};

/** Resolve a fileInput to bytes + name, validated before anything is written. */
export async function loadFile(f: { path?: string; contentBase64?: string; name?: string }) {
  if (!!f.path === !!f.contentBase64) return { error: "Give exactly one of `path` or `contentBase64`." } as const;
  let bytes: Buffer;
  let sourcePath: string | null = null;
  if (f.path) {
    const r = await readLocalFile(f.path);
    if ("error" in r) return r;
    bytes = r.bytes;
    sourcePath = r.path;
  } else {
    const b = decodeBase64(f.contentBase64!);
    if ("error" in b) return b;
    bytes = b;
  }
  const name = f.name?.trim() || (f.path ? f.path.split("/").pop()! : "");
  if (!name) return { error: "`name` is required with contentBase64." } as const;
  if (!typeOf(name)) return { error: `Not attached: "${name}" isn't an accepted type (${ACCEPTED_EXTENSIONS}).` } as const;
  return { bytes, name, sourcePath } as const;
}

/** A work item is targeted by its list `ref` (t3) or its identifier (ETHOS-12) — never a raw id. */
export async function resolveTask(ctx: AiToolContext, ref: string): Promise<{ id: string } | { error: string }> {
  if (parseIdentifier(ref)) {
    const t = await findByIdentifier(ctx.db, ref);
    return t ? { id: t.id } : { error: `No work item ${ref.toUpperCase()}` };
  }
  return resolveRef(ctx, "task", ref);
}

/** resolveTask, with the item's row: the lookup reads it anyway, so a write needn't read it again. */
export async function resolveTaskRow(ctx: AiToolContext, ref: string): Promise<{ id: string; row: Task } | { error: string }> {
  if (parseIdentifier(ref)) {
    const row = await findByIdentifier(ctx.db, ref);
    return row ? { id: row.id, row } : { error: `No work item ${ref.toUpperCase()}` };
  }
  const t = resolveRef(ctx, "task", ref);
  if ("error" in t) return t;
  const [row] = await ctx.db.select().from(tasks).where(eq(tasks.id, t.id));
  return row ? { id: row.id, row } : { error: "work item not found" };
}

/**
 * A scheduled background agent (ctx.agentRunId) may demote or re-prioritise
 * open work nobody is on, never close it or pull it out from under whoever is
 * working on it (doing/review, either way). Task
 * triage on local models marked six ETHOS doing/review items done and cancelled
 * two others (2026-11 agent eval). Chat, MCP sessions and inbox triage carry no
 * agentRunId and are unaffected.
 */
export async function agentStatusRefusal(
  ctx: AiToolContext,
  taskId: string,
  target: string,
): Promise<{ error: string } | null> {
  if (!ctx.agentRunId) return null;
  if (target === "done" || target === "cancelled") {
    return { error: `Not changed: a background agent never sets an item ${target} — closing work is the user's call. Mention it in your report instead.` };
  }
  const [row] = await ctx.db
    .select({ status: tasks.status, projectStatus: projects.status })
    .from(tasks)
    .leftJoin(projects, sql`${tasks.projectRef} = 'projects:' || ${projects.id}`)
    .where(eq(tasks.id, taskId));
  if (row?.status === target) return null; // an echo of the current status changes nothing
  if (row?.status === "doing" || row?.status === "review") {
    return { error: `Not changed: the item is in ${row.status} — someone is working on it, so a background agent leaves it as it is.` };
  }
  if (row?.projectStatus && row.projectStatus !== "active") {
    return { error: `Not changed: the item's project is ${row.projectStatus}, so a background agent leaves its items as they are.` };
  }
  return null;
}

/** Project by name, by key (ETHOS), or — when omitted — the focused subject. */
export async function resolveProject(
  ctx: AiToolContext,
  name: string | undefined,
): Promise<{ id: string } | { error: string } | null> {
  if (name === undefined) return ctx.subject?.kind === "project" ? { id: ctx.subject.id } : null;
  if (/^[A-Za-z]{2,5}$/.test(name.trim())) {
    const [p] = await ctx.db.select({ id: projects.id }).from(projects).where(eq(projects.key, name.trim().toUpperCase()));
    if (p) return p;
  }
  return resolveProjectByName(ctx, name);
}

/** A module/feature by its list ref (m2) or its NAME within the project. */
export async function resolveFeature(ctx: AiToolContext, projectId: string | null, name: string) {
  if (/^m\d+$/.test(name.trim()) || isUuid(name)) {
    const r = resolveRef(ctx, "module", name);
    return "error" in r ? r : { ref: `features:${r.id}` };
  }
  if (!projectId) return { error: "a module needs a project" };
  const [f] = await ctx.db
    .select({ id: features.id })
    .from(features)
    .where(and(eq(features.projectId, projectId), sql`lower(${features.name}) = ${name.trim().toLowerCase()}`));
  return f ? { ref: `features:${f.id}` } : { error: `No module "${name}" in that project` };
}

/**
 * A cycle by its list ref (c1), "current" (the project's running cycle, else a
 * cross-project one), or its NAME (case-insensitive).
 */
export async function resolveCycle(ctx: AiToolContext, projectId: string | null, name: string): Promise<{ id: string } | { error: string }> {
  const key = name.trim();
  if (/^c\d+$/.test(key) || isUuid(key)) return resolveRef(ctx, "cycle", key);
  const rows = await ctx.db.select().from(cycles);
  const scoped = rows.filter((c) => !c.projectId || !projectId || c.projectId === projectId);
  if (key.toLowerCase() === "current") {
    const cur = scoped.filter((c) => cycleStatus(c) === "current").sort((a, b) => Number(!!b.projectId) - Number(!!a.projectId));
    return cur[0] ? { id: cur[0].id } : { error: "No cycle is running now" };
  }
  const hit = scoped.find((c) => c.name.toLowerCase() === key.toLowerCase());
  return hit ? { id: hit.id } : { error: `No cycle "${name}"` };
}

/**
 * A done item is filed under the cycle of its done date (homeCycle). Say so
 * when that overrode the cycle the caller meant — the one asked for, or the
 * one it was in.
 */
async function refiled(ctx: AiToolContext, row: Task, meant: string | null) {
  if (row.status !== "done" || !row.cycleId || row.cycleId === meant) return {};
  const [home] = await ctx.db.select({ name: cycles.name }).from(cycles).where(eq(cycles.id, row.cycleId));
  return home ? { cycle: home.name, note: `filed under "${home.name}", the cycle that holds its done date` } : {};
}

const projectIdOfRef = (ref: string | null | undefined) => (ref?.startsWith("projects:") ? ref.slice(9) : null);

const summary = (t: Task & { identifier: string | null }) => ({
  id: t.id,
  identifier: t.identifier,
  title: t.title,
  status: t.status,
  priority: t.priority,
  estimate: t.estimate,
  labels: t.labels,
  assignee: t.assignee,
  startAt: t.startAt,
  dueAt: t.dueAt,
  completedAt: t.completedAt,
  hasParent: !!t.parentId,
  version: t.version,
  ...(t.acceptance.length ? { acceptance: t.acceptance.map((c) => ({ text: c.text, done: c.done, ...(c.evidence ? { evidence: c.evidence } : {}) })) } : {}),
  ...(activeClaim(t) ? { claimedBy: t.claimedBy, claimedUntil: t.claimExpiresAt } : {}),
});

const ACCEPTANCE = z
  .array(z.union([z.string().min(1), z.object({ text: z.string().min(1), done: z.boolean().optional(), evidence: z.string().max(2000).optional().describe("What shows it is met: a link, a commit, a test result") })]))
  .max(30)
  .optional()
  .describe(
    "Optional acceptance criteria — what must be true for the item to count as done, one checkable statement each. When the item is delegated, the Workbench judge rules on every one.",
  );

/** Tool input → criteria; on an update an unchanged text keeps its id, tick and evidence. */
const toAcceptance = (
  input: z.infer<typeof ACCEPTANCE>,
  current: MilestoneCriterion[] = [],
): AcceptanceInput[] | undefined =>
  input?.map((c) => {
    const text = typeof c === "string" ? c : c.text;
    const was = current.find((x) => x.text === text.trim());
    const done = typeof c === "string" ? was?.done : c.done;
    const evidence = (typeof c === "string" ? undefined : c.evidence) ?? was?.evidence;
    return { id: was?.id, text, done: done ?? false, evidence };
  });

const IF_VERSION = z
  .number()
  .int()
  .optional()
  .describe(
    "Optional: the item's `version` from tasks.get/list. The change applies only if nobody changed the item since; otherwise you get {error:'conflict', current} — re-read and decide again.",
  );

/** A write that lost to a newer change: say so, with the item as it is now. */
const conflictResult = (ctx: AiToolContext, current: Task & { identifier: string | null }) => ({
  error: "conflict",
  message: `${current.identifier ?? "This item"} changed since that version (now v${current.version}) — nothing was written.`,
  current: registerRefs(ctx, "task", "t", [summary(current)])[0],
});

const isoOrNull = (s: string | undefined) => (s === undefined ? undefined : s ? new Date(s) : null);

/**
 * The milestones an item counts toward: named on its own, through its module,
 * or through a nested milestone. Resolved with just this item — membership
 * doesn't depend on the others — and whatever its state (the resolver leaves
 * cancelled items out of progress, not out of membership).
 */
function milestonesOf(ctx: AiToolContext, bundle: Awaited<ReturnType<typeof loadMilestoneBundle>>, item: Task) {
  if (!bundle.milestones.length) return [];
  const resolve = milestoneResolver(bundle, [{ ...item, status: "todo" as const }]);
  const capName = new Map(bundle.capabilities.map((c) => [c.id, c.name]));
  const hits = orderMilestones(bundle.milestones).flatMap((m) => {
    const hit = resolve(m.id).items[0];
    if (!hit) return [];
    const rows = bundle.content.filter((r) => r.milestoneId === m.id && !r.exclude);
    const via = rows.some((r) => r.kind === "item" && r.targetId === item.id)
      ? "item"
      : rows.some((r) => r.kind === "module" && item.featureRef === `features:${r.targetId}`)
        ? "module"
        : "nested milestone";
    const capability = hit.capabilityId ? (capName.get(hit.capabilityId) ?? null) : null;
    return [{ id: m.id, name: m.name, status: m.status, capability, via }];
  });
  return registerRefs(ctx, "milestone", "ms", hits);
}

/**
 * The ids of every item a milestone counts — named on their own, through a
 * module or a nested milestone — whatever their state (cancelled ones too:
 * tasks.list's own status filter decides what shows).
 */
async function milestoneScope(ctx: AiToolContext, projectId: string | null, key: string): Promise<string[] | { error: string }> {
  const k = key.trim();
  const ref = /^ms\d+$/i.test(k) ? ctx.refs?.[k.toLowerCase()] : undefined;
  if (/^ms\d+$/i.test(k) && ref?.kind !== "milestone") return { error: `Unknown milestone ref "${k}" — list milestones first` };
  const bundle = await loadMilestoneBundle(ctx.db, ref ? undefined : (projectId ?? undefined));
  const hits = bundle.milestones.filter((m) => (ref ? m.id === ref.id : m.name.trim().toLowerCase() === k.toLowerCase()));
  if (!hits.length) return { error: `No milestone "${k}"` };
  if (hits.length > 1) return { error: `"${k}" names milestones in several projects — pass project` };
  const rows = await ctx.db.select().from(tasks).where(eq(tasks.projectRef, `projects:${hits[0].projectId}`));
  const resolve = milestoneResolver(bundle, rows.map((t) => ({ ...t, status: "todo" as const })));
  return resolve(hits[0].id).items.map((x) => x.item.id);
}

/** Per item, the names of the milestones it counts toward, in roadmap order. */
async function milestoneNames(ctx: AiToolContext, items: Task[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(items.map((t) => [t.id, []]));
  const bundle = await loadMilestoneBundle(ctx.db);
  if (!bundle.milestones.length || !items.length) return out;
  // Membership of one item never depends on the others, so the listed items are enough.
  const resolve = milestoneResolver(bundle, items.map((t) => ({ ...t, status: "todo" as const })));
  for (const m of orderMilestones(bundle.milestones)) for (const x of resolve(m.id).items) out.get(x.item.id)?.push(m.name);
  return out;
}

// ── tasks.list paging ──────────────────────────────────────────────────────
// Keyset, not offset: items move while a caller pages through hundreds, and an
// offset would skip one for each that left the earlier pages.
type ListPlace = { rank: number; place: string; id: string };
const PRIORITY_ORDER = ["urgent", "high", "medium", "low"];
const listCursor = (byDate: boolean, r: { priority: string; place: string; id: string }) => {
  const rank = PRIORITY_ORDER.indexOf(r.priority);
  return Buffer.from(JSON.stringify([byDate ? "d" : "p", rank < 0 ? 3 : rank, r.place, r.id])).toString("base64url");
};
function readListCursor(cursor: string, byDate: boolean): ListPlace | null {
  try {
    const [kind, rank, place, id] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (kind !== (byDate ? "d" : "p") || typeof rank !== "number" || typeof place !== "string") return null;
    if (!/^[0-9a-f-]{36}$/.test(id) || !(byDate ? !Number.isNaN(Date.parse(place)) : Number.isFinite(Number(place)))) return null;
    return { rank, place, id };
  } catch {
    return null;
  }
}
const afterPlace = (a: ListPlace, byDate: boolean) =>
  byDate
    ? sql`(${tasks.completedAt} < ${a.place}::timestamptz or (${tasks.completedAt} = ${a.place}::timestamptz and ${tasks.id} > ${a.id}::uuid))`
    : sql`(${priorityRank}, ${tasks.sortOrder}, ${tasks.id}) > (${a.rank}::int, ${a.place}::double precision, ${a.id}::uuid)`;

/** On top of the todo state: nothing in the way, and nobody else on it. */
export const readyFilters = (actor: string) => [
  sql`(${tasks.startAt} is null or ${tasks.startAt} <= now())`,
  sql`(${tasks.claimedBy} is null or ${tasks.claimExpiresAt} < now() or ${tasks.claimedBy} = ${actor})`,
  sql`not exists (select 1 from task_relations r join tasks b on b.id = r.from_id
      where r.to_id = ${tasks.id} and r.kind = 'blocks' and b.status not in ('done', 'cancelled'))`,
  sql`not exists (select 1 from tasks c where c.parent_id = ${tasks.id} and c.status not in ('done', 'cancelled'))`,
];

/** The lookups a write needs. A batch passes a memoised set, so 50 items in one cycle resolve it once. */
const LOOKUPS = { resolveProject, resolveFeature, resolveCycle };
type Lookups = typeof LOOKUPS;
function memoLookups(): Lookups {
  const seen = new Map<string, Promise<unknown>>();
  const memo = <A extends unknown[], R>(name: string, fn: (ctx: AiToolContext, ...a: A) => Promise<R>) =>
    (ctx: AiToolContext, ...a: A): Promise<R> => {
      const key = JSON.stringify([name, ...a]);
      if (!seen.has(key)) seen.set(key, fn(ctx, ...a));
      return seen.get(key) as Promise<R>;
    };
  return {
    resolveProject: memo("project", resolveProject),
    resolveFeature: memo("feature", resolveFeature),
    resolveCycle: memo("cycle", resolveCycle),
  };
}

/**
 * Done with acceptance criteria still open: said to the caller, not refused —
 * the user may have dropped one on purpose, and a refusal teaches a model to
 * tick boxes to get past it (the invented-"blocked" lesson).
 */
function openCriteria(item: { acceptance: MilestoneCriterion[] | null }) {
  const all = item.acceptance ?? [];
  const open = all.filter((c) => !c.done).map((c) => c.text);
  if (!open.length) return {};
  return {
    warning: `Closed with ${open.length} of ${all.length} acceptance criteria still open. Tell the user which. Tick one only when it is met, or reopen the item.`,
    openCriteria: open,
  };
}

const CREATE_INPUT = z.object({
  title: z.string().min(1).describe("Short imperative title"),
  notes: z.string().optional().describe("Extra details (markdown)"),
  status: z.enum(TASK_STATUSES).default("todo"),
  priority: z.enum(TASK_PRIORITIES).default("medium"),
  estimate: z.number().int().min(0).max(100).optional().describe("Size in points (1,2,3,5,8)"),
  labels: z.array(z.string()).optional(),
  assignee: z.string().optional().describe("Who is responsible — a person or agent name (free text)"),
  dueAt: z.string().optional().describe("Due date-time in ISO 8601, if known"),
  startAt: z.string().optional().describe("Start date in ISO 8601 (with dueAt, its bar on the timeline)"),
  project: z
    .string()
    .optional()
    .describe("Project/area NAME or key (validated) — never a raw id. Omit to use the focused project; required when none is focused."),
  feature: z.string().optional().describe("Module (feature) NAME within that project, or its ref from modules.list ('m2')"),
  cycle: z.string().optional().describe("Cycle NAME, its ref from cycles.list ('c1'), or 'current'"),
  parent: z.string().optional().describe("Parent item (ref like 't3' or identifier like 'ETHOS-4') to make this a sub-item"),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Optional retry key. A repeat create with the same key in the same project returns the first item instead of a duplicate."),
  acceptance: ACCEPTANCE,
});
/** For a batch: a zod default survives .partial(), and would beat the call's own `defaults`. */
const BATCH_INPUT = CREATE_INPUT.partial().extend({
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
});
const UPDATE_INPUT = z.object({
  ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).optional(),
  estimate: z.number().int().min(0).max(100).nullable().optional(),
  labels: z.array(z.string()).optional().describe("Replaces the label set"),
  assignee: z.string().optional().describe("Who is responsible — a person or agent name; empty string unassigns"),
  acceptance: ACCEPTANCE.describe("Replaces the acceptance criteria (see tasks.create)"),
  dueAt: z.string().optional().describe("ISO 8601; empty string clears it"),
  startAt: z.string().optional().describe("ISO 8601; empty string clears it"),
  project: z
    .string()
    .optional()
    .describe(
      "MOVES the item to this project (NAME or key) — it is not a filter; omit it to leave the item where it is. Moving gives the item the new project's next identifier. Empty string unfiles it.",
    ),
  feature: z.string().optional().describe("Module (feature) NAME in its project or 'm2'; empty string detaches"),
  cycle: z.string().optional().describe("Cycle NAME, 'c1' or 'current'; empty string takes it out of its cycle"),
  parent: z.string().optional().describe("Parent item ('t3' / 'ETHOS-4') to nest it under; empty string makes it top-level"),
  ifVersion: IF_VERSION,
});

async function createFromInput(ctx: AiToolContext, input: z.infer<typeof CREATE_INPUT>, look: Lookups = LOOKUPS) {
  const p = await look.resolveProject(ctx, input.project);
  if (p && "error" in p) return p;
  let featureRef: string | null = null;
  if (input.feature) {
    const f = await look.resolveFeature(ctx, p?.id ?? null, input.feature);
    if ("error" in f) return f;
    featureRef = f.ref;
  }
  let cycleId: string | null = null;
  if (input.cycle) {
    const c = await look.resolveCycle(ctx, p?.id ?? null, input.cycle);
    if ("error" in c) return c;
    cycleId = c.id;
  }
  let parentId: string | null = null;
  if (input.parent) {
    const t = await resolveTask(ctx, input.parent);
    if ("error" in t) return t;
    parentId = t.id;
  }
  // An unfiled item is invisible to every project's lists; it has only ever
  // been a caller that forgot `project`. A parent or module still files it.
  if (!p && !parentId && !featureRef) return { error: "No project: pass project (its NAME or key — projects.list lists them)." };
  const item = await createWorkItem(
    ctx.db,
    {
      title: input.title,
      notes: input.notes,
      status: input.status,
      priority: input.priority,
      estimate: input.estimate,
      labels: input.labels,
      assignee: input.assignee,
      dueAt: input.dueAt ? new Date(input.dueAt) : null,
      startAt: input.startAt ? new Date(input.startAt) : null,
      projectRef: p ? `projects:${p.id}` : null,
      featureRef,
      cycleId,
      parentId,
      idempotencyKey: input.idempotencyKey,
      acceptance: toAcceptance(input.acceptance),
    },
    actorOf(ctx),
  );
  return {
    created: { identifier: item.identifier, title: item.title, status: item.status, version: item.version, ...(item.assignee ? { assignee: item.assignee } : {}) },
    ...(item.status === "done" && !item.deduplicated ? openCriteria(item) : {}),
    ...(item.deduplicated ? { deduplicated: true } : {}),
  };
}

/** Move an item to a state: tasks.setStatus, and tasks.comment with a `status`. */
async function moveTo(ctx: AiToolContext, cur: Task, status: Task["status"], ifVersion: number | undefined) {
  const refused = await agentStatusRefusal(ctx, cur.id, status);
  if (refused) return refused;
  const row = await updateWorkItem(ctx.db, cur.id, { status }, actorOf(ctx), { ifVersion, cur });
  if (row && "error" in row) return conflictResult(ctx, row.current);
  if (!row) return { error: "work item not found" };
  return {
    updated: { identifier: row.identifier, status: row.status, version: row.version },
    ...(status === "done" ? openCriteria(row) : {}),
    ...(await refiled(ctx, row, cur.cycleId)),
  };
}

async function updateFromInput(ctx: AiToolContext, input: z.infer<typeof UPDATE_INPUT>, look: Lookups = LOOKUPS) {
  const t = await resolveTaskRow(ctx, input.ref);
  if ("error" in t) return t;
  const cur = t.row;
  if (input.status) {
    const refused = await agentStatusRefusal(ctx, t.id, input.status);
    if (refused) return refused;
  }
  const patch: WorkItemPatch = {
    title: input.title,
    notes: input.notes,
    status: input.status,
    priority: input.priority,
    estimate: input.estimate,
    labels: input.labels,
    assignee: input.assignee === undefined ? undefined : input.assignee.trim() || null,
    acceptance: toAcceptance(input.acceptance, cur.acceptance),
    dueAt: isoOrNull(input.dueAt),
    startAt: isoOrNull(input.startAt),
  };
  let projectId: string | null | undefined;
  if (input.project !== undefined) {
    if (input.project === "") {
      patch.projectRef = null;
      projectId = null;
    } else {
      const p = await look.resolveProject(ctx, input.project);
      if (!p || "error" in p) return p ?? { error: "project not found" };
      patch.projectRef = `projects:${p.id}`;
      projectId = p.id;
    }
  }
  if (input.feature !== undefined) {
    if (input.feature === "") patch.featureRef = null;
    else {
      if (projectId === undefined) projectId = projectIdOfRef(cur.projectRef);
      const f = await look.resolveFeature(ctx, projectId, input.feature);
      if ("error" in f) return f;
      patch.featureRef = f.ref;
    }
  }
  if (input.cycle !== undefined) {
    if (input.cycle === "") patch.cycleId = null;
    else {
      if (projectId === undefined) projectId = projectIdOfRef(cur.projectRef);
      const c = await look.resolveCycle(ctx, projectId, input.cycle);
      if ("error" in c) return c;
      patch.cycleId = c.id;
    }
  }
  if (input.parent !== undefined) {
    if (input.parent === "") patch.parentId = null;
    else {
      const parent = await resolveTask(ctx, input.parent);
      if ("error" in parent) return parent;
      if (parent.id === t.id) return { error: "an item can't be its own parent" };
      patch.parentId = parent.id;
    }
  }
  if (Object.values(patch).every((v) => v === undefined)) return { error: "nothing to update" };
  const row = await updateWorkItem(ctx.db, t.id, patch, actorOf(ctx), { ifVersion: input.ifVersion, cur });
  if (row && "error" in row) return conflictResult(ctx, row.current);
  if (!row) return { error: "work item not found" };
  return {
    updated: { identifier: row.identifier, title: row.title, version: row.version, ...(patch.assignee !== undefined ? { assignee: row.assignee } : {}) },
    ...(input.status === "done" ? openCriteria(row) : {}),
    ...(await refiled(ctx, row, patch.cycleId !== undefined ? patch.cycleId : cur.cycleId)),
  };
}

/** Module / cycle / label / assignee, as filters on tasks. Shared by tasks.list and tasks.next. */
async function placeFilters(
  ctx: AiToolContext,
  projectId: string | null,
  input: { module?: string; cycle?: string; label?: string; assignee?: string },
): Promise<SQL[] | { error: string }> {
  const out: SQL[] = [];
  if (input.module === "none") out.push(isNull(tasks.featureRef));
  else if (input.module) {
    const f = await resolveFeature(ctx, projectId, input.module);
    if ("error" in f) return { error: f.error };
    out.push(eq(tasks.featureRef, f.ref));
  }
  if (input.cycle === "none") out.push(isNull(tasks.cycleId));
  else if (input.cycle) {
    const c = await resolveCycle(ctx, projectId, input.cycle);
    if ("error" in c) return c;
    out.push(eq(tasks.cycleId, c.id));
  }
  if (input.label) out.push(sql`${input.label.toLowerCase()} = any(${tasks.labels})`);
  const assignee = input.assignee?.trim().toLowerCase();
  if (assignee) out.push(assignee === "none" ? isNull(tasks.assignee) : sql`lower(${tasks.assignee}) = ${assignee}`);
  return out;
}

/** How many ready items tasks.next tries before it gives up: each lost one was claimed by someone in between. */
const NEXT_TRIES = 10;

/** Everything tasks.get shows, in one stage: the row is known, so nothing waits for anything else. */
async function loadDetail(ctx: AiToolContext, row: Task) {
  const fid = row.featureRef?.startsWith("features:") ? row.featureRef.slice(9) : null;
  const [d, [feature], [cycle], actuals] = await Promise.all([
    getWorkItem(ctx.db, row.id),
    fid ? ctx.db.select({ name: features.name }).from(features).where(eq(features.id, fid)) : [],
    row.cycleId ? ctx.db.select({ name: cycles.name }).from(cycles).where(eq(cycles.id, row.cycleId)) : [],
    actualsFor(ctx.db, [row.id]),
  ]);
  return d && { ...d, module: feature?.name ?? null, cycle: cycle?.name ?? null, actuals: actuals.get(row.id) ?? null };
}
type Detail = NonNullable<Awaited<ReturnType<typeof loadDetail>>>;

/** Events of the full shape's history; comments and other changes of the short one's. */
const HISTORY = 20;
const SHORT_HISTORY = 3;
/** Older comments listed by their first words. */
const OLDER_LINES = 20;

/**
 * An item's history: the last events, plus as many of its latest comments as
 * the caller asked for. The short shape shows 3 of each and lists the comments
 * before them, one line each — in 14% of past reads the agent used one of
 * those (2026-12-30 review), so it must see they exist and how to read them.
 */
function historyOf(d: Detail, short: boolean, comments: number | "all" | undefined) {
  const all = d.activity.filter((a) => a.kind === "comment");
  const wanted = comments === "all" ? all.length : (comments ?? (short ? SHORT_HISTORY : 0));
  const full = new Set(wanted ? all.slice(-wanted) : []);
  const recent = new Set(short ? d.activity.filter((a) => a.kind !== "comment").slice(-SHORT_HISTORY) : d.activity.slice(-HISTORY));
  const activity = d.activity.filter((a) => full.has(a) || recent.has(a));
  const older = short ? all.slice(0, all.length - full.size) : [];
  if (!older.length) return { activity };
  const lines = older.slice(-OLDER_LINES).map((c, i, shown) => {
    const text = (c.body ?? "").replace(/\s+/g, " ").trim();
    return `${full.size + shown.length - i}: ${c.createdAt.toISOString().slice(0, 10)} ${c.actor.replace(/^agent:/, "").split(/[/#]/)[0]} — ${text.length > 80 ? `${text.slice(0, 80)}…` : text}`;
  });
  return {
    activity,
    olderComments: {
      count: older.length,
      note: `${older.length} older comment${older.length === 1 ? "" : "s"}, cut to the first words. To read one in full, pass the number before it as \`comments\`, or comments: "all".`,
      lines,
    },
  };
}

function detailOf(ctx: AiToolContext, d: Detail, bundle: Awaited<ReturnType<typeof loadMilestoneBundle>>, comments?: number | "all") {
  const short = !!ctx.compact;
  const [item] = registerRefs(ctx, "task", "t", [summary(d.item)]);
  const brief = (a: Detail["attachments"][number]) => ({ id: a.id, name: a.name, version: a.version, kind: a.kind, sizeBytes: a.sizeBytes, sha256: a.sha256 });
  const byComment = Map.groupBy(d.attachments.filter((a) => a.commentId), (a) => a.commentId!);
  const rows = <T extends object>(list: T[]) => (short ? list.map(leanRow) : list);
  const { activity, ...older } = historyOf(d, short, comments);
  const out = {
    ...item,
    notes: d.item.notes,
    module: d.module,
    cycle: d.cycle,
    milestones: rows(milestonesOf(ctx, bundle, d.item)),
    // What it really took: recorded runs plus Workbench attempts.
    actuals: d.actuals,
    parent: d.parent ? { identifier: d.parent.identifier, title: d.parent.title } : null,
    subItems: rows(registerRefs(ctx, "task", "t", d.children.map(summary))),
    // Current state, read from the relations table — not from `activity`,
    // which is capped.
    relations: d.relations.map((r) => ({
      relation: r.side,
      identifier: r.other.identifier,
      title: r.other.title,
      status: r.other.status,
    })),
    attachments: d.attachments.filter((a) => !a.commentId).map(brief),
    ...older,
    activity: rows(
      activity.map((a) =>
        a.kind === "comment"
          ? {
              at: a.createdAt,
              by: a.actor,
              commentId: a.id,
              comment: a.body,
              ...(byComment.has(a.id) ? { attachments: byComment.get(a.id)!.map(brief) } : {}),
            }
          : { at: a.createdAt, by: a.actor, [a.kind]: a.field ?? true, from: a.fromValue, to: a.toValue },
      ),
    ),
  };
  return short ? leanRow(out) : out;
}

export const taskTools: AiToolDef[] = [
  {
    name: "tasks.create",
    description:
      "Create a work item. Files under the named project (or the project you are focused on, or its parent's / module's); with none of those it is refused. Returns its identifier (e.g. ETHOS-12).",
    input: CREATE_INPUT,
    execute: (input, ctx) => createFromInput(ctx, input),
  },
  {
    name: "tasks.createMany",
    description:
      "Create up to 50 work items in one call — a plan, a module's breakdown. Each takes the fields of tasks.create; `defaults` fills in what an item leaves out (project, cycle, module, labels…). Give an item a `key` of your own to point at it from others in the same call: `parent: '#api'` nests under it, `blockedBy: ['#api', 'ETHOS-12']` makes it wait. Items are created in order; one that fails doesn't stop the rest. Returns {created, failed, results} with one result per item, in your order. To make a retry safe give each item an `idempotencyKey`.",
    input: z.object({
      defaults: BATCH_INPUT.omit({ title: true, idempotencyKey: true, parent: true, acceptance: true }).strict().optional(),
      items: z
        .array(
          BATCH_INPUT.required({ title: true })
            .extend({
              key: z.string().regex(/^[\w.-]{1,40}$/).optional().describe("Your own name for this item within this call; others refer to it as '#key'"),
              blockedBy: z.array(z.string()).max(20).optional().describe("Items that must finish first: '#key' of any item in this call, or an identifier"),
            })
            .strict(),
        )
        .min(1)
        .max(50),
    }),
    async execute(input, ctx) {
      const keys = input.items.flatMap((i: { key?: string }) => (i.key ? [i.key] : []));
      const twice = keys.find((k: string, n: number) => keys.indexOf(k) !== n);
      if (twice) return { error: `Two items have the key "${twice}". Nothing was created.` };
      const look = memoLookups();
      const made = new Map<string, string>();
      const local = (ref: string) => (ref.startsWith("#") ? made.get(ref.slice(1)) : ref);
      const results: Record<string, unknown>[] = [];
      for (const { key, blockedBy: _later, ...item } of input.items) {
        const tag = key ? { key } : {};
        // A default the item doesn't set; the schema's own defaults come last.
        const given = Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined));
        const parent = item.parent ? local(item.parent) : undefined;
        if (item.parent && !parent) {
          results.push({ ...tag, title: item.title, error: `No parent ${item.parent}: list it before this item, and check it was created.` });
          continue;
        }
        try {
          const r = await createFromInput(ctx, CREATE_INPUT.parse({ ...input.defaults, ...given, ...(parent ? { parent } : {}) }), look);
          if ("created" in r && r.created?.identifier && key) made.set(key, r.created.identifier);
          results.push("created" in r ? { ...tag, ...r.created, ...("deduplicated" in r ? { deduplicated: true } : {}), ...("warning" in r ? { warning: r.warning } : {}) } : { ...tag, title: item.title, ...r });
        } catch (e) {
          results.push({ ...tag, title: item.title, error: describeError(e) });
        }
      }
      // Links last, so an item can wait for one listed after it.
      for (const [n, item] of input.items.entries()) {
        const id = results[n].identifier;
        if (!item.blockedBy?.length || typeof id !== "string") continue;
        const failed: string[] = [];
        for (const ref of item.blockedBy) {
          const to = local(ref);
          const [a, b] = await Promise.all([resolveTask(ctx, id), to ? resolveTask(ctx, to) : { error: `${ref} wasn't created in this call` }]);
          if ("error" in a) failed.push(a.error);
          else if ("error" in b) failed.push(b.error);
          else await addRelation(ctx.db, a.id, "blocked_by", b.id, actorOf(ctx)).catch((e) => failed.push(`${ref}: ${describeError(e)}`));
        }
        if (failed.length) results[n].notLinked = failed;
      }
      const created = results.filter((r) => !r.error).length;
      return { created, failed: results.length - created, results };
    },
  },
  {
    name: "tasks.updateMany",
    description:
      "Edit up to 100 work items in one call: move a batch into a cycle, re-prioritise, close what shipped. Each entry takes the fields of tasks.update; or give `refs` and one `set` to apply the same change to all of them. One that fails doesn't stop the rest. Returns {updated, failed, results}, one result per item in your order; an item closed with open acceptance criteria carries a `warning`.",
    input: z.object({
      items: z.array(UPDATE_INPUT.strict()).min(1).max(100).optional().describe("One entry per item, each with its own changes"),
      refs: z.array(z.string()).min(1).max(100).optional().describe("Or: the items that all get `set`"),
      set: UPDATE_INPUT.omit({ ref: true, ifVersion: true, title: true }).strict().optional(),
    }),
    async execute(input, ctx) {
      if (!!input.items === !!(input.refs && input.set) || (input.items && (input.refs || input.set))) {
        return { error: "Give either `items`, or `refs` together with `set`." };
      }
      const list: z.infer<typeof UPDATE_INPUT>[] = input.items ?? input.refs.map((ref: string) => ({ ref, ...input.set }));
      const look = memoLookups();
      const results: Record<string, unknown>[] = [];
      for (const item of list) {
        try {
          const r = await updateFromInput(ctx, item, look);
          if ("updated" in r) {
            const { updated, ...rest } = r;
            results.push({ ref: item.ref, ...updated, ...rest });
          } else results.push({ ref: item.ref, ...r });
        } catch (e) {
          results.push({ ref: item.ref, error: describeError(e) });
        }
      }
      const updated = results.filter((r) => !r.error).length;
      return { updated, failed: results.length - updated, results };
    },
  },
  {
    name: "tasks.list",
    description:
      "List work items. Defaults to OPEN items (backlog/todo/doing/review) of the named project, or the focused project, or all. Each comes back with a `ref` (t1…) and an `identifier` (KEY-N) — use either to target it. " +
      "Filter by module, cycle, milestone (every item it counts: its own, its modules', its nested milestones'), label or assignee; withMilestones adds the milestones each item counts toward. " +
      "`ready: true` answers 'what can be started now', most important first. To read everything, page: pass `page: true` and you get {items, total, next} instead of a bare list; pass `next` as `cursor` until it is null.",
    input: z.object({
      status: z
        .enum([...TASK_STATUSES, "open", "all"])
        .default("open")
        .describe("A single state, 'open' (default) or 'all'"),
      project: z.string().optional().describe("Project NAME or key; omit for the focused project (or all)"),
      search: z.string().optional().describe("Case-insensitive title filter"),
      label: z.string().optional(),
      module: z.string().optional().describe("Only items in this module (NAME or 'm2'); 'none' = items in no module"),
      cycle: z.string().optional().describe("Only items in this cycle (NAME, 'c1' or 'current'); 'none' = unplanned"),
      milestone: z.string().optional().describe("Only items this milestone counts (ref 'ms1' or NAME)"),
      assignee: z.string().optional().describe("Only items assigned to this person or agent (case-insensitive); 'none' = unassigned"),
      withMilestones: z.boolean().default(false).describe("Also return each item's `milestones` (names, roadmap order)"),
      completedSince: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Only items completed on or after this date (YYYY-MM-DD), newest first — e.g. what got done this week. Combine with status 'done' or 'all'."),
      priority: z
        .union([z.enum(TASK_PRIORITIES), z.array(z.enum(TASK_PRIORITIES)).min(1)])
        .optional()
        .describe("Only this priority, or any of a list: ['urgent', 'high']"),
      ready: z
        .boolean()
        .default(false)
        .describe(
          "Only items that can be started now: in todo (or backlog, with status 'backlog'), every blocker closed, start date not ahead, no open sub-items (those are the work), and not claimed by someone else",
        ),
      limit: z.number().int().min(1).max(200).default(50),
      page: z.boolean().default(false).describe("Return {items, total, next} so nothing is left out unseen"),
      cursor: z.string().max(400).optional().describe("The `next` of the previous page, with the same filters (implies `page`)"),
      relations: z
        .boolean()
        .default(false)
        .describe("Also return each item's blockedBy / blocks (identifier + status), in one round"),
      slipping: z
        .boolean()
        .default(false)
        .describe("Only OPEN items that are slipping: untouched for 7+ days AND either past their due date or sitting in doing/review (status is ignored)"),
    }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (p && "error" in p) return p;
      const placed = await placeFilters(ctx, p?.id ?? null, input);
      if (!Array.isArray(placed)) return placed;
      let milestoneFilter;
      if (input.milestone) {
        const ids = await milestoneScope(ctx, p?.id ?? null, input.milestone);
        if (!Array.isArray(ids)) return ids;
        milestoneFilter = ids.length ? inArray(tasks.id, ids) : sql`false`;
      }
      // Only open work can slip; a model that asked for slipping + "all" got a
      // page of done items and reported nothing slipping.
      const status = input.ready ? (input.status === "backlog" ? "backlog" : "todo") : input.slipping ? "open" : input.status;
      const byDate = !!input.completedSince;
      const paged = input.page || !!input.cursor;
      const after = input.cursor ? readListCursor(input.cursor, byDate) : null;
      if (input.cursor && !after) return { error: "That `cursor` isn't from a tasks.list page with these filters. Start again with `page: true`." };
      const priorities = input.priority ? [input.priority].flat() : null;
      const statusFilter =
        status === "all"
          ? undefined
          : status === "open"
            ? inArray(tasks.status, [...OPEN_STATUSES])
            : eq(tasks.status, status);
      const filters = [
        statusFilter,
        p ? eq(tasks.projectRef, `projects:${p.id}`) : undefined,
        input.search ? ilike(tasks.title, `%${input.search}%`) : undefined,
        ...placed,
        milestoneFilter,
        input.completedSince ? gte(tasks.completedAt, new Date(input.completedSince)) : undefined,
        priorities ? inArray(tasks.priority, priorities) : undefined,
        ...(input.ready ? readyFilters(actorOf(ctx)) : []),
        input.slipping
          ? sql`(${tasks.updatedAt} < now() - interval '7 days' and (${tasks.dueAt} < now() or ${tasks.status} in ('doing', 'review')))`
          : undefined,
        // A background agent sweeping "all my work" reads active projects only:
        // a paused project's hundreds of stale items buried the real ones and
        // drew status changes nobody asked for (2026-11 agent eval). Naming the
        // project still reads it.
        !p && ctx.agentRunId
          ? sql`(${tasks.projectRef} is null or ${tasks.projectRef} in (select 'projects:' || id from projects where status = 'active'))`
          : undefined,
      ].filter((f) => f !== undefined);
      // One round trip: the summary never shows notes (up to 14 KB an item, most
      // of the bytes), and the module and cycle names come joined instead of
      // reading both whole tables after.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped from the select on purpose
      const { notes: _notes, ...lean } = getTableColumns(tasks);
      const rows = await ctx.db
        .select({
          ...lean,
          moduleName: features.name,
          cycleName: cycles.name,
          // The place in the order, exact: a JS Date would lose the microseconds.
          place: byDate ? sql<string>`${tasks.completedAt}::text` : sql<string>`${tasks.sortOrder}::text`,
        })
        .from(tasks)
        .leftJoin(features, sql`${tasks.featureRef} = 'features:' || ${features.id}`)
        .leftJoin(cycles, eq(cycles.id, tasks.cycleId))
        .where(and(...filters, after ? afterPlace(after, byDate) : undefined))
        .orderBy(...(byDate ? [desc(tasks.completedAt), asc(tasks.id)] : [priorityRank, asc(tasks.sortOrder), asc(tasks.id)]))
        .limit(input.limit + 1);
      // One row more than asked for: that's how a full page knows it isn't the end.
      const more = rows.length > input.limit;
      if (more) rows.length = input.limit;
      const [keys, total] = await Promise.all([
        projectKeyMap(ctx.db, projectIdsOf(rows)),
        paged || more ? ctx.db.$count(tasks, and(...filters)) : rows.length,
      ]);
      const items = rows.map((t) => ({ ...t, notes: null, identifier: identifierOf(t, keys) }));
      const [rels, inMilestones] = await Promise.all([
        input.relations ? blockingRelations(ctx.db, items.map((t) => t.id)) : null,
        input.withMilestones ? milestoneNames(ctx, items) : null,
      ]);
      const listed = registerRefs(
        ctx,
        "task",
        "t",
        items.map((t) => ({
          ...summary(t),
          module: t.moduleName ?? null,
          cycle: t.cycleName ?? null,
          ...(inMilestones ? { milestones: inMilestones.get(t.id) ?? [] } : {}),
          ...(rels ? rels.get(t.id) : {}),
        })),
      );
      const last = rows.at(-1);
      const next = more && last ? listCursor(byDate, last) : null;
      if (paged) return { items: listed, total, next };
      if (next) {
        (ctx.notices ??= []).push(
          `This list is cut: it shows ${listed.length} of ${total} matching items. For the rest call tasks.list again with the same filters and cursor "${next}" (that page comes as {items, total, next}).`,
        );
      }
      return listed;
    },
  },
  {
    name: "tasks.get",
    description:
      "Full detail of one work item (`ref`), or of up to 20 in one call (`refs` → {items, failed}): notes, module, cycle, the milestones it counts toward (with capability, and whether it's in by itself, through its module or through a nested milestone), sub-items, parent, relations (the full current set — blocks / blocked_by / relates / duplicates / duplicated_by, each with the other item's status), attachments (on the item and on each comment), and its recent history and comments. " +
      "When `olderComments` is there, those comments are cut to one line each: read them in full with `comments: 'all'` or the number shown before the one you need. A field that is absent is empty.",
    input: z.object({
      ref: z.string().optional().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
      refs: z.array(z.string()).min(1).max(20).optional().describe("Instead of `ref`: several items at once"),
      comments: z
        .union([z.literal("all"), z.number().int().min(0).max(500)])
        .optional()
        .describe("How many of the latest comments to return in full, or 'all'"),
    }),
    async execute(input, ctx) {
      if (!!input.ref === !!input.refs) return { error: "Give either `ref` (one item) or `refs` (several)." };
      const targets: string[] = input.refs ?? [input.ref];
      const bundle = loadMilestoneBundle(ctx.db);
      bundle.catch(() => {}); // awaited below; a bad ref returns before that
      const loaded = await Promise.all(
        targets.map(async (ref) => {
          const t = await resolveTaskRow(ctx, ref);
          return "error" in t ? t : ((await loadDetail(ctx, t.row)) ?? { error: "work item not found" });
        }),
      );
      const b = await bundle;
      const shaped = loaded.map((d) => ("error" in d ? d : detailOf(ctx, d, b, input.comments)));
      if (input.ref) return shaped[0];
      const failed = shaped.flatMap((x, n) => ("error" in x ? [{ ref: targets[n], error: x.error }] : []));
      return { items: shaped.filter((x) => !("error" in x)), ...(failed.length ? { failed } : {}) };
    },
  },
  {
    name: "tasks.next",
    description:
      "Take the next piece of work: finds the project's most urgent item that can start now (a todo, started, unblocked, with no open sub-items and nobody on it — the order of tasks.list `ready: true`), claims it for you, moves it to doing, and returns it in full as {claimed, item}. Two agents calling at once get different items. {claimed: null} when nothing is ready. Release it with tasks.release if you won't do it.",
    input: z.object({
      project: z.string().optional().describe("Project NAME or key (default: the focused project)"),
      module: z.string().optional().describe("Only from this module (NAME or 'm2')"),
      cycle: z.string().optional().describe("Only from this cycle (NAME, 'c1' or 'current')"),
      label: z.string().optional(),
      assignee: z.string().optional().describe("Only items assigned to this person or agent; 'none' = unassigned"),
      priority: z.enum(TASK_PRIORITIES).optional(),
      ttlMinutes: z.number().int().min(1).max(24 * 60).optional().describe("How long the claim lasts (default 60)"),
    }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (p && "error" in p) return p;
      if (!p) return { error: "Which project? Pass `project` (its NAME or key)." };
      const scope = await placeFilters(ctx, p.id, input);
      if (!Array.isArray(scope)) return scope;
      const rows = await ctx.db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.projectRef, `projects:${p.id}`),
            eq(tasks.status, "todo"),
            input.priority ? eq(tasks.priority, input.priority) : undefined,
            ...scope,
            ...readyFilters(actorOf(ctx)),
          ),
        )
        .orderBy(priorityRank, asc(tasks.sortOrder), asc(tasks.id))
        .limit(NEXT_TRIES);
      for (const cur of rows) {
        const got = await claimWorkItem(ctx.db, cur.id, actorOf(ctx), input.ttlMinutes ?? 60, { cur, todoOnly: true });
        if (!got || "error" in got) continue; // another agent was faster
        const claimed = { identifier: got.identifier, status: got.status, until: got.claimExpiresAt, version: got.version };
        const [d, b] = await Promise.all([loadDetail(ctx, got), loadMilestoneBundle(ctx.db)]);
        return { claimed, item: d ? detailOf(ctx, d, b) : null };
      }
      return {
        claimed: null,
        note: rows.length === NEXT_TRIES
          ? "Other agents took every item this looked at. Call it again."
          : "Nothing is ready in that scope: what is left is not a todo, starts later, is blocked, has open sub-items, or is held by someone.",
      };
    },
  },
  {
    name: "tasks.claim",
    description:
      "Claim a work item before working on it, so no other agent picks it up. A todo item moves to doing. Lasts `ttlMinutes` (default 60); claim again to extend it, and tasks.release when done. If someone else holds it you get {error:'claimed', by, until} — pick another item.",
    input: z.object({
      ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
      ttlMinutes: z.number().int().min(1).max(24 * 60).optional().describe("How long the claim lasts (default 60)"),
    }),
    async execute(input, ctx) {
      const t = await resolveTaskRow(ctx, input.ref);
      if ("error" in t) return t;
      const row = await claimWorkItem(ctx.db, t.id, actorOf(ctx), input.ttlMinutes ?? 60, { cur: t.row });
      if (!row) return { error: "work item not found" };
      if ("error" in row) return row;
      return { claimed: { identifier: row.identifier, status: row.status, until: row.claimExpiresAt, version: row.version } };
    },
  },
  {
    name: "tasks.release",
    description: "Release your claim on a work item (from tasks.claim), so others can pick it up. The item's state is unchanged.",
    input: z.object({
      ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
    }),
    async execute(input, ctx) {
      const t = await resolveTask(ctx, input.ref);
      if ("error" in t) return t;
      const row = await releaseWorkItem(ctx.db, t.id, actorOf(ctx));
      if (!row) return { error: "work item not found" };
      if ("error" in row) return row;
      return { released: { identifier: row.identifier, status: row.status, version: row.version } };
    },
  },
  {
    name: "tasks.setStatus",
    description:
      "Move a work item to a state: backlog | todo | doing | review | done | cancelled. Identify it by its `ref` ('t3') or identifier ('ETHOS-12').",
    input: z.object({
      ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
      status: z.enum(TASK_STATUSES),
      ifVersion: IF_VERSION,
    }),
    async execute(input, ctx) {
      const t = await resolveTaskRow(ctx, input.ref);
      if ("error" in t) return t;
      return moveTo(ctx, t.row, input.status, input.ifVersion);
    },
  },
  {
    name: "tasks.update",
    description:
      "Edit a work item. Pass only the fields to change. Identify it by its `ref` ('t3') or identifier ('ETHOS-12').",
    input: UPDATE_INPUT,
    execute: (input, ctx) => updateFromInput(ctx, input),
  },
  {
    name: "tasks.comment",
    description:
      "Add a markdown comment to a work item's discussion (findings, a brief, a question, a status note — up to 100 KB+). Optional `attachments` are stored durably and linked to this comment in the same call. Pass `status` to move the item in the same call (as tasks.setStatus does).",
    input: z.object({
      ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
      body: z.string().min(1).describe("Markdown"),
      attachments: z.array(z.object(fileInput)).max(20).optional(),
      status: z.enum(TASK_STATUSES).optional().describe("Also move the item to this state"),
      ifVersion: IF_VERSION,
    }),
    async execute(input, ctx) {
      const t = await resolveTaskRow(ctx, input.ref);
      if ("error" in t) return t;
      // Read + validate every file first, so a bad one leaves no half-made comment.
      const files = [];
      for (const f of input.attachments ?? []) {
        const r = await loadFile(f);
        if ("error" in r) return { error: `${r.error} Nothing was posted.` };
        files.push({ ...r, kind: f.kind, caption: f.caption });
      }
      if (!input.body.trim()) return { error: "Comment is empty" };
      // The move first: it is the part that can be refused, and then nothing is posted.
      const moved = input.status ? await moveTo(ctx, t.row, input.status, input.ifVersion) : null;
      if (moved && "error" in moved) return moved;
      if (!moved && input.ifVersion !== undefined && t.row.version !== input.ifVersion) {
        const keys = await projectKeyMap(ctx.db, projectIdsOf([t.row]));
        return conflictResult(ctx, { ...t.row, identifier: identifierOf(t.row, keys) });
      }
      let c;
      try {
        c = await addComment(ctx.db, t.id, input.body, actorOf(ctx));
      } catch (e) {
        if (!moved) throw e;
        return { error: `The item is now ${input.status}, but the comment was NOT posted (${describeError(e)}). Post it again without \`status\`.` };
      }
      const attached = [];
      const failed = [];
      for (const f of files) {
        try {
          const a = await addAttachment(ctx.db, { taskId: t.id, commentId: c.id, actor: actorOf(ctx), ...f });
          attached.push((({ id, name, version, sha256, sizeBytes, url }) => ({ id, name, version, sha256, sizeBytes, url }))(attachmentMeta(a)));
        } catch (e) {
          failed.push({ name: f.name, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return { commented: true, commentId: c.id, ...moved, ...(files.length ? { attached } : {}), ...(failed.length ? { failed } : {}) };
    },
  },
  {
    name: "tasks.deleteComment",
    description:
      "Delete one comment on a work item — one posted by mistake, twice, or on the wrong item. Take its `commentId` from tasks.comment or from the item's activity in tasks.get. " +
      "The comment is removed for good; the item's history keeps a 'deleted a comment' line, and files attached to the comment are hidden (soft-deleted), not erased. Needs confirm: true.",
    input: z.object({
      ref: z.string().describe("The item the comment is on: ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
      commentId: z.string().describe("The comment's id (commentId in tasks.get activity)"),
      confirm: z.literal(true).describe("Must be true"),
    }),
    async execute(input, ctx) {
      const t = await resolveTask(ctx, input.ref);
      if ("error" in t) return t;
      if (!isUuid(input.commentId)) return { error: `Not a comment id: ${input.commentId}` };
      const r = await deleteComment(ctx.db, t.id, input.commentId.trim(), actorOf(ctx));
      if (!r) return { error: `No comment ${input.commentId} on ${input.ref}` };
      return { deleted: true, commentId: r.comment.id, ...(r.hiddenFiles.length ? { hiddenAttachments: r.hiddenFiles } : {}) };
    },
  },
  {
    name: "tasks.relate",
    description:
      "Link two work items: 'blocks' / 'blocked_by' (dependencies — a blocked item shows as blocked until its blocker closes), 'relates', 'duplicates' / 'duplicated_by'. Read as: <ref> <relation> <other>.",
    input: z.object({
      ref: z.string().describe("The item ('t3' or 'ETHOS-12')"),
      relation: z.enum(RELATION_SIDES),
      other: z.string().describe("The other item ('t5' or 'ETHOS-14')"),
    }),
    async execute(input, ctx) {
      const a = await resolveTask(ctx, input.ref);
      if ("error" in a) return a;
      const b = await resolveTask(ctx, input.other);
      if ("error" in b) return b;
      try {
        const row = await addRelation(ctx.db, a.id, input.relation, b.id, actorOf(ctx));
        return { related: !!row, note: row ? undefined : "they were already related that way" };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  },
  {
    name: "tasks.unrelate",
    description: "Remove every relation between two work items.",
    input: z.object({
      ref: z.string().describe("The item ('t3' or 'ETHOS-12')"),
      other: z.string().describe("The other item ('t5' or 'ETHOS-14')"),
    }),
    async execute(input, ctx) {
      const a = await resolveTask(ctx, input.ref);
      if ("error" in a) return a;
      const b = await resolveTask(ctx, input.other);
      if ("error" in b) return b;
      const hits = (await listRelations(ctx.db, a.id)).filter((r) => r.other.id === b.id);
      for (const r of hits) await removeRelation(ctx.db, r.id, actorOf(ctx));
      return { removed: hits.length };
    },
  },
  {
    name: "tasks.delegate",
    description:
      "Hand a work item (and its open sub-items) to the Workbench: starts a coding/research agent run in the project's repo, moves the item to In progress, and writes the outcome back (review → In review, done → Done). Starts real work — use only when asked.",
    risk: "approval",
    input: z.object({
      ref: z.string().describe("The item ('t3' or 'ETHOS-12')"),
      instructions: z.string().optional().describe("Extra instructions for the run"),
    }),
    async execute(input, ctx) {
      const t = await resolveTask(ctx, input.ref);
      if ("error" in t) return t;
      try {
        const wb = await delegateWorkItem(ctx.db, t.id, actorOf(ctx), input.instructions);
        return { delegated: true, workbenchTask: wb.id };
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    },
  },
  {
    name: "tasks.delete",
    description: "Delete a work item permanently. Identify it by its `ref` ('t3') or identifier ('ETHOS-12').",
    risk: "approval",
    input: z.object({
      ref: z.string().describe("Ref from tasks.list ('t3') or identifier ('ETHOS-12')"),
    }),
    async execute(input, ctx) {
      const t = await resolveTask(ctx, input.ref);
      if ("error" in t) return t;
      return (await deleteWorkItem(ctx.db, t.id, actorOf(ctx))) ? { deleted: true } : { error: "work item not found" };
    },
  },
];
