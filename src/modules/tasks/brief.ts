/**
 * projects.brief: where a project stands, in one short reply. An agent that
 * takes up a project used to make about eight list calls to learn this.
 */
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AiToolDef } from "@/core/modules/types.server";
import { features, projectDecisions, projectDocs, projects } from "@/modules/projects/schema";
import { formatCursor, headCursor } from "./changes";
import { cycles, milestones, OPEN_STATUSES, priorityRank, tasks } from "./schema";
import { actorOf, readyFilters, resolveProject } from "./tools";

const NOW = 12;
const NEXT = 5;
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : undefined);
const cut = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const blocked = sql`exists (select 1 from task_relations r join tasks b on b.id = r.from_id
  where r.to_id = ${tasks.id} and r.kind = 'blocks' and b.status not in ('done', 'cancelled'))`;

export const briefTools: AiToolDef[] = [
  {
    name: "projects.brief",
    description:
      "Where one project stands, in one short reply — call it first when you take up a project, instead of several lists: item counts by state, what is in progress and in review (and who holds it), the most urgent items that can start now, blocked and overdue items, the current cycle, active modules, the next milestone, the latest decisions, its documents, and the `changes` cursor to follow it from here with tasks.changes. Lists are capped; `counts` is complete.",
    input: z.object({ project: z.string().optional().describe("Project NAME or key (default: the focused project)") }),
    async execute(input, ctx) {
      const { db } = ctx;
      // The cursor first, never beside the lists: a change that lands between
      // the two must come up again in tasks.changes, not be missed.
      const [p, cursor] = await Promise.all([resolveProject(ctx, input.project), headCursor(db)]);
      if (p && "error" in p) return p;
      if (!p) return { error: "Which project? Pass `project` (its NAME or key)." };
      const now = new Date();
      const inProject = eq(tasks.projectRef, `projects:${p.id}`);
      const pick = (limit: number, ...where: SQL[]) =>
        db
          .select({ number: tasks.number, title: tasks.title, status: tasks.status, priority: tasks.priority, assignee: tasks.assignee, claimedBy: tasks.claimedBy, claimExpiresAt: tasks.claimExpiresAt, dueAt: tasks.dueAt })
          .from(tasks)
          .where(and(inProject, ...where))
          .orderBy(priorityRank, asc(tasks.sortOrder), asc(tasks.id))
          .limit(limit);
      const [[project], counts, active, ready, stuck, late, [cycle], modules, [milestone], decisions, docs] = await Promise.all([
        db.select({ name: projects.name, key: projects.key, status: projects.status }).from(projects).where(eq(projects.id, p.id)),
        db.select({ status: tasks.status, n: sql<number>`count(*)::int` }).from(tasks).where(inProject).groupBy(tasks.status),
        pick(NOW, inArray(tasks.status, ["doing", "review"])),
        pick(NEXT, eq(tasks.status, "todo"), ...readyFilters(actorOf(ctx))),
        pick(NOW, inArray(tasks.status, [...OPEN_STATUSES]), blocked),
        pick(NOW, inArray(tasks.status, [...OPEN_STATUSES]), lt(tasks.dueAt, now)),
        db
          .select({
            name: cycles.name,
            endsAt: cycles.endsAt,
            goal: cycles.goal,
            done: sql<number>`(select count(*)::int from tasks t where t.cycle_id = ${cycles.id} and t.status = 'done')`,
            total: sql<number>`(select count(*)::int from tasks t where t.cycle_id = ${cycles.id} and t.status <> 'cancelled')`,
          })
          .from(cycles)
          .where(and(eq(cycles.projectId, p.id), sql`${cycles.startsAt} <= now()`, gte(cycles.endsAt, now)))
          .orderBy(asc(cycles.startsAt))
          .limit(1),
        db
          .select({
            name: features.name,
            targetAt: features.targetAt,
            open: sql<number>`(select count(*)::int from tasks t where t.feature_ref = 'features:' || ${features.id} and t.status not in ('done', 'cancelled'))`,
          })
          .from(features)
          .where(and(eq(features.projectId, p.id), eq(features.status, "active")))
          .orderBy(asc(features.sortOrder), asc(features.createdAt))
          .limit(NOW),
        db
          .select({ name: milestones.name, targetAt: milestones.targetAt, status: milestones.status })
          .from(milestones)
          .where(and(eq(milestones.projectId, p.id), notInArray(milestones.status, ["done", "cancelled"] as never[])))
          .orderBy(asc(milestones.sortOrder), asc(milestones.createdAt))
          .limit(1),
        db
          .select({ number: projectDecisions.number, decidedAt: projectDecisions.decidedAt, question: projectDecisions.question, answer: projectDecisions.answer })
          .from(projectDecisions)
          .where(and(eq(projectDecisions.projectId, p.id), isNull(projectDecisions.deletedAt), isNull(projectDecisions.supersededBy)))
          .orderBy(desc(projectDecisions.decidedAt), desc(projectDecisions.number))
          .limit(3),
        db
          .select({ key: projectDocs.key, version: projectDocs.version, updatedAt: projectDocs.updatedAt })
          .from(projectDocs)
          .where(and(eq(projectDocs.projectId, p.id), isNull(projectDocs.deletedAt), ne(projectDocs.key, "")))
          .orderBy(desc(projectDocs.updatedAt))
          .limit(NOW),
      ]);
      if (!project) return { error: "project not found" };
      const items = (rows: typeof active) =>
        rows.length
          ? rows.map((t) => ({
              identifier: project.key && t.number != null ? `${project.key}-${t.number}` : undefined,
              title: t.title,
              status: t.status,
              priority: t.priority,
              assignee: t.assignee ?? undefined,
              heldBy: t.claimedBy && t.claimExpiresAt && t.claimExpiresAt > now ? t.claimedBy : undefined,
              due: day(t.dueAt),
            }))
          : undefined;
      return {
        project: project.name,
        key: project.key ?? undefined,
        status: project.status,
        counts: Object.fromEntries(counts.map((c) => [c.status, c.n])),
        inProgress: items(active),
        ready: items(ready),
        blocked: items(stuck),
        overdue: items(late),
        cycle: cycle && { name: cycle.name, ends: day(cycle.endsAt), done: cycle.done, total: cycle.total, goal: cycle.goal ? cut(cycle.goal, 200) : undefined },
        modules: modules.length ? modules.map((m) => ({ name: m.name, open: m.open, target: day(m.targetAt) })) : undefined,
        nextMilestone: milestone && { name: milestone.name, status: milestone.status, target: day(milestone.targetAt) },
        decisions: decisions.length
          ? decisions.map((d) => ({ ref: `D${d.number}`, decided: day(d.decidedAt), question: cut(d.question, 160), answer: cut(d.answer, 200) }))
          : undefined,
        docs: docs.length ? docs.map((d) => `${d.key} (v${d.version}, ${day(d.updatedAt)})`) : undefined,
        changes: formatCursor(cursor),
      };
    },
  },
];
