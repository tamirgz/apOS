import { and, asc, eq, gte, isNotNull, lt, ne } from "drizzle-orm";
import { db } from "@/core/db/client";
import { projects } from "@/modules/projects/schema";
import { milestoneResolver, milestoneStats } from "@/modules/tasks/milestone-scope";
import { loadMilestoneBundle } from "@/modules/tasks/milestones";
import { tasks } from "@/modules/tasks/schema";
import { localDate } from "./plan";
import { quarterOf, quarterRange } from "./quarter";
import { quarterGoals, type QuarterGoal } from "./schema";

export interface MilestoneChoice {
  id: string;
  name: string;
  project: string;
  href: string;
  /** Percent of its scope that is done. */
  pct: number;
}

export interface QuarterView {
  quarter: string;
  goals: QuarterGoal[];
  milestones: MilestoneChoice[];
  year: number;
  /** Work items finished per local day of the year, "YYYY-MM-DD" → count. */
  shipped: Record<string, number>;
}

export async function getQuarter(param?: string): Promise<QuarterView> {
  const quarter = param && quarterRange(param) ? param : quarterOf(new Date());
  const year = quarterRange(quarter)!.start.getFullYear();
  const [goals, bundle, names, scope, done] = await Promise.all([
    db.select().from(quarterGoals).where(eq(quarterGoals.quarter, quarter)).orderBy(asc(quarterGoals.createdAt)),
    loadMilestoneBundle(db),
    db.select({ id: projects.id, name: projects.name, status: projects.status }).from(projects),
    db
      .select({
        id: tasks.id,
        status: tasks.status,
        featureRef: tasks.featureRef,
        estimate: tasks.estimate,
        createdAt: tasks.createdAt,
        completedAt: tasks.completedAt,
      })
      .from(tasks)
      .where(and(isNotNull(tasks.projectRef), ne(tasks.status, "cancelled"))),
    db
      .select({ at: tasks.completedAt })
      .from(tasks)
      .where(and(eq(tasks.status, "done"), gte(tasks.completedAt, new Date(year, 0, 1)), lt(tasks.completedAt, new Date(year + 1, 0, 1)))),
  ]);

  const shipped: Record<string, number> = {};
  for (const { at } of done) {
    const day = localDate(at!);
    shipped[day] = (shipped[day] ?? 0) + 1;
  }

  const project = new Map(names.map((p) => [p.id, p]));
  const linked = new Set(goals.map((g) => g.milestoneId));
  const resolve = milestoneResolver(bundle, scope);
  const now = Date.now();
  const milestones = bundle.milestones
    // Live ones to choose from, plus whatever a goal already points at.
    .filter((m) => linked.has(m.id) || ((m.status === "planned" || m.status === "active") && project.get(m.projectId)?.status !== "archived"))
    .map((m) => ({
      id: m.id,
      name: m.name,
      project: project.get(m.projectId)?.name ?? "",
      href: `/m/projects/${m.projectId}?tab=milestones&milestone=${m.id}`,
      pct: m.status === "done" ? 100 : Math.round(milestoneStats(m, bundle, resolve, now).pct),
    }));
  return { quarter, goals, milestones, year, shipped };
}
