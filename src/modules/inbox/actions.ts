"use server";

import { desc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, sql } from "@/core/db/client";
import { recordUsage } from "@/core/usage";
import { createIdea } from "@/modules/ideas/actions";
import { createNote } from "@/modules/notes/actions";
import { projects } from "@/modules/projects/schema";
import { createWorkItem } from "@/modules/tasks/core";
import { captureInboxItem } from "./core";
import { inboxItems } from "./schema";
import { MAX_ROWS, ROW_KINDS, type DumpRow } from "./split";

export async function listInbox() {
  return db
    .select()
    .from(inboxItems)
    .orderBy(desc(inboxItems.createdAt))
    .limit(100);
}

/** Instant, deterministic save — triage happens async in the worker. */
export async function captureToInbox(input: string) {
  recordUsage("inbox.capture");
  const row = await captureInboxItem({ input });
  if (!row) return { ok: false as const, error: "Nothing to capture" };
  revalidatePath("/m/inbox");
  revalidatePath("/");
  return row;
}

export async function retryTriage(id: string) {
  await db
    .update(inboxItems)
    .set({ status: "new", error: null })
    .where(eq(inboxItems.id, id));
  await sql.notify("inbox_triage", id);
  revalidatePath("/m/inbox");
}

export async function deleteInboxItem(id: string) {
  await db.delete(inboxItems).where(eq(inboxItems.id, id));
  revalidatePath("/m/inbox");
  revalidatePath("/");
}

/** Create the rows the user confirmed from a sorted dump. Reports how many made it. */
export async function createSorted(rows: DumpRow[]) {
  const clean = rows.slice(0, MAX_ROWS).filter((r) => r.title.trim() && ROW_KINDS.includes(r.kind));
  if (!clean.length) return { error: "Nothing to create" };
  recordUsage("inbox.sort");
  const known = new Set((await db.select({ id: projects.id }).from(projects)).map((p) => p.id));
  const left: string[] = [];
  let created = 0;
  for (const r of clean) {
    const projectRef = r.projectId && known.has(r.projectId) ? `projects:${r.projectId}` : null;
    try {
      if (r.kind === "idea") await createIdea({ title: r.title });
      else if (r.kind === "note") await createNote({ title: r.title.slice(0, 120), body: r.title, projectRefs: projectRef ? [projectRef] : [] });
      else {
        const [y, m, d] = (r.day ?? "").split("-").map(Number);
        const time = r.time ?? 18 * 60;
        await createWorkItem(
          db,
          {
            title: r.title,
            status: "todo",
            projectRef,
            priority: r.priority ?? undefined,
            labels: r.labels,
            estimate: r.estimate,
            dueAt: y && m && d ? new Date(y, m - 1, d, Math.floor(time / 60), time % 60) : null,
          },
          "user",
        );
      }
      created++;
    } catch (e) {
      console.error("[inbox] couldn't create a sorted row:", e);
      left.push(r.title);
    }
  }
  revalidatePath("/m/tasks");
  revalidatePath("/m/inbox");
  revalidatePath("/");
  return { created, left };
}
