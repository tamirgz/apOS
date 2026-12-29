/**
 * Agent tools for teams that work on the tracker from outside apOS: what
 * changed since they last looked (tasks.changes), who gets told when it does
 * (webhooks.*), and what their work took and how it was judged (runs.*).
 */
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AiToolContext, AiToolDef } from "@/core/modules/types.server";
import { projects } from "@/modules/projects/schema";
import { cursorAt, EVENT_DAYS, formatCursor, headCursor, isStale, parseCursor, readEvents } from "./changes";
import { identifierOf, projectIdOf, projectKeyMap } from "./core";
import { effortStats, listRuns, recordRun } from "./runs";
import { TASK_STATUSES, tasks, WORK_EVENT_OPS, WORK_RUN_KINDS, WORK_RUN_STATUSES, WORK_RUN_VERDICTS, webhooks, workRuns, type Webhook, type WorkRun } from "./schema";
import { actorOf, resolveProject, resolveTask } from "./tools";
import { createWebhook, displayUrl, isLocal, listWebhooks, pingWebhook, renderEvents, setWebhookActive } from "./webhooks";

const PROJECT = z.string().optional().describe("Project NAME or key; omit for all projects");
const dateIn = (s: string | undefined): Date | undefined | { error: string } => {
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isNaN(+d) ? { error: `Not a date: "${s}". Use ISO 8601.` } : d;
};
const isError = (x: unknown): x is { error: string } => !!x && typeof x === "object" && "error" in x;

async function nameOf(ctx: AiToolContext, projectId: string | null) {
  if (!projectId) return null;
  const [p] = await ctx.db.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId));
  return p?.name ?? null;
}

// ── runs ───────────────────────────────────────────────────────────────────
const RUN_FIELDS = {
  kind: z.enum(WORK_RUN_KINDS).optional().describe("What the run did; default build"),
  status: z.enum(WORK_RUN_STATUSES).optional().describe("Default succeeded. 'running' opens a run to close later with the same externalId"),
  role: z.string().max(80).optional().describe("The job in your team, e.g. 'backend builder', 'verifier'"),
  model: z.string().max(80).optional().describe("Model that did it, e.g. 'claude-opus-5-6'"),
  verdict: z.enum(WORK_RUN_VERDICTS).optional().describe("The judgement, for a qa or review run (or a build that was judged)"),
  score: z.number().min(0).max(1).optional().describe("0–1, when the judge gives one"),
  summary: z.string().max(2_000).optional().describe("What was done or found, in a sentence or two. No secrets"),
  findings: z.array(z.string().max(1_000)).max(50).optional().describe("What the judge found wrong, one entry each"),
  evidence: z.string().max(2_000).optional().describe("Where the proof is: a PR or CI URL, a commit, a file path"),
  minutes: z.number().min(0).max(100_000).optional().describe("Working time; computed from startedAt/endedAt when omitted"),
  inputTokens: z.number().int().min(0).optional(),
  outputTokens: z.number().int().min(0).optional(),
  costUsd: z.number().min(0).max(100_000).optional().describe("Real or list-price cost in US dollars"),
  startedAt: z.string().optional().describe("ISO 8601"),
  endedAt: z.string().optional().describe("ISO 8601; default now for a finished run"),
};

function runView(r: WorkRun, item: string | null) {
  const all = {
    // `id` came first and stays; `externalId` is the name runs.record and runs.delete take.
    id: r.externalId ?? r.id,
    externalId: r.externalId,
    item,
    kind: r.kind,
    status: r.status,
    role: r.role,
    model: r.model,
    verdict: r.verdict,
    score: r.score,
    summary: r.summary,
    findings: r.findings?.length ? r.findings : null,
    evidence: r.evidence,
    minutes: r.minutes,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    costUsd: r.costUsd,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    by: r.actor,
  };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null));
}

// ── webhooks ───────────────────────────────────────────────────────────────
const webhookView = (w: Webhook, project: string | null) => ({
  name: w.name,
  url: displayUrl(w.url),
  project: project ?? "all projects",
  ops: w.ops ?? "all",
  toStatuses: w.toStatuses ?? "all",
  active: w.active,
  ...(w.pausedReason ? { pausedReason: w.pausedReason } : {}),
  delivered: w.delivered,
  lastDeliveredAt: w.lastDeliveredAt,
  ...(w.lastError ? { lastError: w.lastError, failuresInARow: w.failures, nextAttemptAt: w.nextAttemptAt } : {}),
});

async function findWebhook(ctx: AiToolContext, name: string): Promise<Webhook | { error: string }> {
  const [w] = await ctx.db.select().from(webhooks).where(eq(webhooks.name, name.trim()));
  return w ?? { error: `No webhook named "${name}". webhooks.list shows them.` };
}

export const feedTools: AiToolDef[] = [
  {
    name: "tasks.changes",
    description: `What changed on work items since you last looked, oldest first — instead of re-reading the project. Call it once without \`since\`: it returns no changes, only \`next\`, a cursor for "now". Keep that, and pass it as \`since\` next time; each answer carries the new \`next\`, and \`more: true\` means call again at once. (\`since\` also takes an ISO date to start from the past.) A change is {id, at, op, item, title, project, status, fromStatus, fields, by}: \`op\` is ${WORK_EVENT_OPS.join(" / ")}; \`fields\` names what changed, not the values — tasks.get has those. related / unrelated add \`relation\` and \`other\`, read from \`item\`: relation 'blocked_by', other KEY-7 means KEY-7 blocks it; the other item gets its own change, seen from its side. A deleted item still shows, with its identifier. Nothing is skipped or repeated. Kept ${EVENT_DAYS} days; an older cursor answers \`expired: true\`, which means re-read the project with tasks.list.`,
    input: z.object({
      since: z.string().optional().describe("The `next` of your last call, or an ISO 8601 date; omit to get a starting cursor"),
      project: PROJECT,
      ops: z.array(z.enum(WORK_EVENT_OPS)).optional().describe("Only these kinds of change"),
      toStatuses: z.array(z.enum(TASK_STATUSES)).optional().describe("Only items that just entered one of these statuses, e.g. ['done']"),
      limit: z.number().int().min(1).max(500).default(100),
    }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (isError(p)) return p;
      if (!input.since) return { changes: [], next: formatCursor(await headCursor(ctx.db)), more: false };
      let after = parseCursor(input.since);
      if (!after) {
        const at = dateIn(input.since);
        if (!at || isError(at)) return { error: "`since` must be the `next` of an earlier call, or an ISO 8601 date." };
        if (Date.now() - +at > EVENT_DAYS * 86_400_000) return { error: `Changes are kept for ${EVENT_DAYS} days. Read the project with tasks.list.` };
        after = await cursorAt(ctx.db, at);
      } else if (await isStale(ctx.db, after)) {
        return {
          expired: true,
          changes: [],
          next: formatCursor(await headCursor(ctx.db)),
          more: false,
          note: "Older changes have been trimmed. Re-read the project with tasks.list, then continue from this `next`.",
        };
      }
      const page = await readEvents(ctx.db, after, { projectId: p?.id, ops: input.ops, toStatuses: input.toStatuses }, input.limit);
      return { changes: await renderEvents(ctx.db, page.events), next: formatCursor(page.next), more: page.more };
    },
  },
  {
    name: "webhooks.list",
    description: "The outgoing webhooks: where apOS posts work-item changes, for which project and kinds of change, and how delivery is going.",
    input: z.object({}),
    async execute(_input, ctx) {
      const rows = await listWebhooks(ctx.db);
      return Promise.all(rows.map(async (w) => webhookView(w, await nameOf(ctx, w.projectId))));
    },
  },
  {
    name: "webhooks.create",
    description:
      "Have apOS POST work-item changes to a URL within a couple of seconds, so a team wakes up instead of polling. An address on this Mac (http://localhost or 127.0.0.1) works at once; any other must be https and stays off until the user switches it on in Settings → Connections. The body is {type: 'work.changed', webhook, cursor, more, events: [...]}, events exactly as tasks.changes returns them (titles and field names, never notes). Delivered in order and at least once: answer 2xx within 10 s to accept a batch, or the same batch comes again, later each time; drop repeats by event `id`. The answer to this call holds `secret`, shown only now: verify `X-Apos-Signature` = 'sha256=' + HMAC-SHA256(secret, X-Apos-Timestamp + '.' + raw body). Missed something? tasks.changes with the last `cursor` continues from there.",
    input: z.object({
      name: z.string().trim().min(1).max(80).describe("Unique name, e.g. 'ethos-kit wake'"),
      url: z.string().max(2_000),
      project: PROJECT,
      ops: z.array(z.enum(WORK_EVENT_OPS)).optional().describe("Only these kinds of change; omit for all"),
      toStatuses: z.array(z.enum(TASK_STATUSES)).optional().describe("Only items that just entered one of these statuses"),
    }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (isError(p)) return p;
      const [taken] = await ctx.db.select({ id: webhooks.id }).from(webhooks).where(eq(webhooks.name, input.name));
      if (taken) return { error: `A webhook named "${input.name}" already exists. Delete it first, or pick another name.` };
      const r = await createWebhook(ctx.db, { ...input, projectId: p?.id ?? null, by: actorOf(ctx), byUser: ctx.userPresent });
      if ("error" in r) return r;
      return { created: webhookView(r.webhook, await nameOf(ctx, r.webhook.projectId)), secret: r.secret };
    },
  },
  {
    name: "webhooks.test",
    description: "Send one signed {type: 'ping'} to an active webhook and return what it answered. Changes no item and doesn't move its place in the feed.",
    input: z.object({ name: z.string() }),
    async execute(input, ctx) {
      const w = await findWebhook(ctx, input.name);
      if ("error" in w) return w;
      if (!w.active) return { error: `"${w.name}" is off (${w.pausedReason ?? "paused"}).` };
      const r = await pingWebhook(w);
      return { ok: !r.error, status: r.status, ...(r.error ? { error: r.error } : {}) };
    },
  },
  {
    name: "webhooks.pause",
    description: "Switch a webhook off. Its place is kept: switched on again in Settings (or by webhooks.resume, for an address on this Mac) it continues from there.",
    input: z.object({ name: z.string() }),
    async execute(input, ctx) {
      const w = await findWebhook(ctx, input.name);
      if ("error" in w) return w;
      // One that waits for the user must keep saying so, or resume could skip the wait.
      if (!w.active) return { paused: w.name, note: w.pausedReason ?? "already off" };
      await setWebhookActive(ctx.db, w.id, false, `paused by ${actorOf(ctx)}`);
      return { paused: w.name };
    },
  },
  {
    name: "webhooks.resume",
    description: "Switch a paused webhook on again, for an address on this Mac. Any other address is switched on by the user, in Settings → Connections.",
    input: z.object({ name: z.string() }),
    async execute(input, ctx) {
      const w = await findWebhook(ctx, input.name);
      if ("error" in w) return w;
      if (!isLocal(w.url) && !ctx.userPresent) return { error: "Only the user can switch this one on: Settings → Connections → Webhooks." };
      await setWebhookActive(ctx.db, w.id, true);
      return { active: w.name };
    },
  },
  {
    name: "webhooks.delete",
    description: "Delete a webhook. The change feed itself is untouched.",
    input: z.object({ name: z.string() }),
    async execute(input, ctx) {
      const w = await findWebhook(ctx, input.name);
      if ("error" in w) return w;
      await ctx.db.delete(webhooks).where(eq(webhooks.id, w.id));
      return { deleted: w.name };
    },
  },
  {
    name: "runs.record",
    description:
      "Record a run your team did outside the Workbench: what it was, who and which model did it, how long it took, what it cost, and the verdict of a QA or review. Runs on an item become its actuals (tasks.get `actuals`), and runs.summary turns them into pass rates and forecasts. Give `item`, or `project` for work on no single item. Pass your own `externalId` (session, CI run or dispatch id): sending it again updates that run, so a retry never counts twice and a 'running' one can be closed later. A verdict here is a record — it doesn't change the item's status or tick its acceptance criteria. Workbench runs are counted already; don't record those. The answer names the run as `externalId`, and also as `id`.",
    input: z.object({
      item: z.string().optional().describe("Identifier ('ETHOS-12') or list ref"),
      project: z.string().optional().describe("Project NAME or key, when there is no item"),
      externalId: z.string().min(1).max(200).optional(),
      ...RUN_FIELDS,
    }),
    async execute(input, ctx) {
      const { item, project, startedAt, endedAt, ...rest } = input;
      const from = dateIn(startedAt);
      if (isError(from)) return from;
      const to = dateIn(endedAt);
      if (isError(to)) return to;
      let taskId: string | undefined;
      let projectId: string | undefined;
      if (item) {
        const t = await resolveTask(ctx, item);
        if ("error" in t) return t;
        const [row] = await ctx.db.select({ projectRef: tasks.projectRef }).from(tasks).where(eq(tasks.id, t.id));
        taskId = t.id;
        projectId = projectIdOf(row?.projectRef ?? null) ?? undefined;
        if (!projectId) return { error: `${item} is in no project. Runs are kept per project, so file it in one first.` };
      }
      if (project || !item) {
        const p = await resolveProject(ctx, project);
        if (isError(p)) return p;
        if (!p) return { error: "Give `item` or `project`." };
        if (projectId && p.id !== projectId) return { error: `${item} isn't in that project.` };
        projectId = p.id;
      }
      const r = await recordRun(ctx.db, { ...rest, projectId: projectId!, taskId, startedAt: from, endedAt: to, actor: actorOf(ctx) });
      if ("error" in r) return r;
      return { [r.isNew ? "recorded" : "updated"]: runView(r.run, item ? item.toUpperCase() : null) };
    },
  },
  {
    name: "runs.list",
    description: "Recorded runs, newest first, for an item or a project: kind, role, model, verdict, findings, evidence, time and cost, and its `externalId` when it was recorded with one (`id` is the same, or apOS's own id without one). Returns {runs, total, next}; pass `next` as `cursor` for the next page.",
    input: z.object({
      item: z.string().optional().describe("Identifier or list ref"),
      project: PROJECT,
      kind: z.enum(WORK_RUN_KINDS).optional(),
      verdict: z.enum(WORK_RUN_VERDICTS).optional(),
      since: z.string().optional().describe("ISO 8601: recorded on or after"),
      limit: z.number().int().min(1).max(200).default(50),
      cursor: z.string().regex(/^\d{1,9}$/).optional(),
    }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (isError(p)) return p;
      const since = dateIn(input.since);
      if (isError(since)) return since;
      const t = input.item ? await resolveTask(ctx, input.item) : null;
      if (t && "error" in t) return t;
      const offset = Number(input.cursor ?? 0);
      const { runs, total } = await listRuns(ctx.db, {
        projectId: p?.id,
        taskId: t?.id,
        kind: input.kind,
        verdict: input.verdict,
        since,
        limit: input.limit,
        offset,
      });
      const ids = [...new Set(runs.flatMap((r) => (r.taskId ? [r.taskId] : [])))];
      const [items, keys] = await Promise.all([
        ids.length ? ctx.db.select().from(tasks).where(inArray(tasks.id, ids)) : [],
        projectKeyMap(ctx.db),
      ]);
      const label = new Map(items.map((i) => [i.id, identifierOf(i, keys) ?? i.title]));
      const end = offset + runs.length;
      return { runs: runs.map((r) => runView(r, r.taskId ? (label.get(r.taskId) ?? "deleted item") : null)), total, next: end < total ? String(end) : null };
    },
  },
  {
    name: "runs.summary",
    description:
      "What work in a project really takes: median minutes and cost per estimate point over finished items (recorded runs plus Workbench attempts), a forecast for the open points once there are enough finished ones, and pass rate, time and cost per kind × role × model.",
    input: z.object({ project: z.string().describe("Project NAME or key") }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (!p || isError(p)) return p ?? { error: "Name the project." };
      return effortStats(ctx.db, p.id);
    },
  },
  {
    name: "runs.delete",
    description: "Delete one recorded run by its externalId — for a run recorded by mistake.",
    input: z.object({ project: z.string().describe("Project NAME or key"), externalId: z.string().min(1) }),
    async execute(input, ctx) {
      const p = await resolveProject(ctx, input.project);
      if (!p || isError(p)) return p ?? { error: "Name the project." };
      const gone = await ctx.db
        .delete(workRuns)
        .where(and(eq(workRuns.projectId, p.id), eq(workRuns.externalId, input.externalId)))
        .returning({ id: workRuns.id });
      return gone.length ? { deleted: input.externalId } : { error: "No run with that externalId in this project." };
    },
  },
];
