// What the Projects home draws besides the cockpit rows: every live project's open
// items (title, state and dates only) and what was finished since a day.
import { and, eq, gte, notInArray, sql } from "drizzle-orm";
import { db as defaultDb, type Db } from "@/core/db/client";
import { cycles, tasks } from "../tasks/schema";
import type { TaskPriority, TaskStatus } from "../tasks/constants";
import { displayTitle } from "../tasks/states";
import { projects } from "./schema";

export interface HomeItem {
  id: string;
  projectId: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  startAt: Date | null;
  dueAt: Date | null;
  sortOrder: number;
  /** The item's cycle, which places it in time when it has no dates of its own. */
  cycleStart: Date | null;
  cycleEnd: Date | null;
}
export interface ProjectsHome {
  open: HomeItem[];
  /** When each item was finished, from `since` on. */
  finished: Date[];
}

export async function getProjectsHome(since: Date, db: Db = defaultDb): Promise<ProjectsHome> {
  const ofActive = and(eq(tasks.projectRef, sql`'projects:' || ${projects.id}`), eq(projects.status, "active"));
  const [open, finished] = await Promise.all([
    db
      .select({
        id: tasks.id,
        projectId: projects.id,
        title: tasks.title,
        shortTitle: tasks.shortTitle,
        shortTitleOf: tasks.shortTitleOf,
        status: tasks.status,
        priority: tasks.priority,
        startAt: tasks.startAt,
        dueAt: tasks.dueAt,
        sortOrder: tasks.sortOrder,
        cycleStart: cycles.startsAt,
        cycleEnd: cycles.endsAt,
      })
      .from(tasks)
      .innerJoin(projects, ofActive)
      .leftJoin(cycles, eq(cycles.id, tasks.cycleId))
      .where(notInArray(tasks.status, ["done", "cancelled"])),
    db
      .select({ at: tasks.completedAt })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectRef, sql`'projects:' || ${projects.id}`))
      .where(and(eq(tasks.status, "done"), gte(tasks.completedAt, since))),
  ]);
  return {
    open: open.map(({ shortTitle, shortTitleOf, ...t }) => ({ ...t, title: displayTitle({ title: t.title, shortTitle, shortTitleOf }) })),
    finished: finished.flatMap((f) => (f.at ? [f.at] : [])),
  };
}
