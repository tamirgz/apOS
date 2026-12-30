import { and, asc, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/core/db/client";
import { features, projects, type FeatureStatus, type ProjectStatus } from "@/modules/projects/schema";
import { listWorkItems, type WorkItem } from "./core";
import { listCycles, type CycleSummary } from "./cycles";
import type { MilestoneBundle } from "./milestone-scope";
import { loadMilestoneBundle } from "./milestones";
import { taskLinks, workViews, type WorkView } from "./schema";

export interface WorkProject {
  id: string;
  name: string;
  key: string | null;
  kind: "project" | "area";
  status: ProjectStatus;
  /** The saved colour; null = the default (projectColor). */
  color: string | null;
}

export interface WorkFeature {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  status: FeatureStatus;
  startAt: Date | null;
  targetAt: Date | null;
  shippedAt: Date | null;
  sortOrder: number;
}

export interface WorkCommit {
  ref: string;
  title: string | null;
  url: string | null;
  at: Date;
}

export interface WorkData {
  items: WorkItem[];
  projects: WorkProject[];
  features: WorkFeature[];
  cycles: CycleSummary[];
  /** Open items with an open blocker. */
  blocked: string[];
  /** itemId → latest Workbench run status (queued/running/review/…) for delegated items. */
  delegated: Record<string, string>;
  /** Saved views for this surface (the project's, or all-work ones). */
  views: WorkView[];
  /** Open "blocks" relations (blocker → blocked, both still open): the blocked marker and timeline dependency lines. */
  deps: { from: string; to: string }[];
  /** itemId → its latest linked commit (from the repo watcher). */
  commits: Record<string, WorkCommit>;
  /** The newest linked commits, newest first — the "Repo" line of the cycle strip. */
  recentCommits: (WorkCommit & { taskId: string })[];
  /** Milestones (named product stages) with their capabilities and content rows. */
  milestones: MilestoneBundle;
}

/** The project picker's rows: every project that isn't archived. */
export function listWorkProjects(): Promise<WorkProject[]> {
  return db
    .select({ id: projects.id, name: projects.name, key: projects.key, kind: projects.kind, status: projects.status, color: projects.color })
    .from(projects)
    .where(ne(projects.status, "archived"))
    .orderBy(asc(projects.name));
}

/** Everything a Work view needs: items (+identifiers), the project picker, features. */
export async function loadWorkData(projectId?: string): Promise<WorkData> {
  // One project's page reads that project's rows only, not every project's.
  const ref = projectId ? `projects:${projectId}` : null;
  const linkInScope = ref ? sql`${taskLinks.taskId} in (select id from tasks where project_ref = ${ref})` : undefined;
  const [items, projectRows, featureRows, cycleRows, wbLinks, views, depRows, commitRows, milestoneBundle] = await Promise.all([
    // Descriptions are ~60% of the table's bytes and only the drawer shows one
    // (it loads its item fresh), so the list goes without.
    listWorkItems(db, { projectId, notes: false }),
    listWorkProjects(),
    db
      .select({
        id: features.id,
        projectId: features.projectId,
        name: features.name,
        description: features.description,
        status: features.status,
        startAt: features.startAt,
        targetAt: features.targetAt,
        shippedAt: features.shippedAt,
        sortOrder: features.sortOrder,
      })
      .from(features)
      .where(projectId ? eq(features.projectId, projectId) : undefined)
      .orderBy(asc(features.sortOrder), asc(features.createdAt)),
    // A project page shows its own cycles and the cross-project ones.
    listCycles(db, projectId ? { projectId, shared: true } : undefined),
    db
      .select({ taskId: taskLinks.taskId, state: taskLinks.state, createdAt: taskLinks.createdAt })
      .from(taskLinks)
      .where(and(eq(taskLinks.kind, "workbench"), linkInScope))
      .orderBy(asc(taskLinks.createdAt)),
    db
      .select()
      .from(workViews)
      .where(projectId ? eq(workViews.projectId, projectId) : isNull(workViews.projectId))
      .orderBy(asc(workViews.sortOrder), asc(workViews.createdAt)),
    db.execute<{ from: string; to: string }>(sql`
      select r.from_id as "from", r.to_id as "to"
      from task_relations r
      join tasks b on b.id = r.from_id
      join tasks t on t.id = r.to_id
      where r.kind = 'blocks'
        and b.status not in ('done','cancelled')
        and t.status not in ('done','cancelled')
        ${ref ? sql`and (b.project_ref = ${ref} or t.project_ref = ${ref})` : sql``}`),
    db
      .select({ taskId: taskLinks.taskId, ref: taskLinks.ref, title: taskLinks.title, url: taskLinks.url, at: taskLinks.createdAt })
      .from(taskLinks)
      .where(and(eq(taskLinks.kind, "commit"), linkInScope))
      .orderBy(desc(taskLinks.createdAt))
      .limit(500),
    loadMilestoneBundle(db, projectId),
  ]);
  const inScope = new Set(items.map((t) => t.id));
  const commits: Record<string, WorkCommit> = {};
  const recentCommits: WorkData["recentCommits"] = [];
  for (const c of commitRows) {
    if (!inScope.has(c.taskId)) continue;
    const row = { ref: c.ref, title: c.title, url: c.url, at: c.at };
    commits[c.taskId] ??= row; // newest first, so the first one wins
    if (recentCommits.length < 3) recentCommits.push({ ...row, taskId: c.taskId });
  }
  const delegated: Record<string, string> = {};
  for (const l of wbLinks) delegated[l.taskId] = l.state ?? "queued"; // later rows win
  return {
    items,
    projects: projectRows,
    features: featureRows,
    cycles: cycleRows,
    // Both ends of a dep are open, so the blocked items are its far ends.
    blocked: [...new Set([...depRows].map((r) => r.to))],
    delegated,
    views,
    deps: [...depRows].map((r) => ({ from: r.from, to: r.to })),
    commits,
    recentCommits,
    milestones: milestoneBundle,
  };
}
