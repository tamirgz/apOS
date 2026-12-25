/**
 * Worker-safe inbox capture — no `use server`, no next/cache. Both the web
 * actions and background intakes (Slack, etc.) funnel through here; only the
 * web action adds revalidatePath on top. Triage runs async via the
 * `inbox_triage` NOTIFY, exactly as a manual capture does.
 */
import { asc, eq, ne } from "drizzle-orm";
import { db, sql } from "@/core/db/client";
import { projects } from "@/modules/projects/schema";
import { inboxItems, type InboxItem } from "./schema";
import type { DumpProject } from "./split";

export async function captureInboxItem(input: {
  input: string;
  source?: string | null;
}): Promise<InboxItem | null> {
  const trimmed = input.input.trim();
  if (!trimmed) return null;

  // Idempotency for programmatic sources: never file the same message twice.
  if (input.source) {
    const [existing] = await db
      .select()
      .from(inboxItems)
      .where(eq(inboxItems.source, input.source))
      .limit(1);
    if (existing) return existing;
  }

  const [row] = await db
    .insert(inboxItems)
    .values({ input: trimmed, source: input.source ?? null })
    .returning();
  await sql.notify("inbox_triage", row.id);
  return row;
}

/** The projects a sorted line can go to. */
export async function dumpProjects(): Promise<DumpProject[]> {
  return db
    .select({ id: projects.id, name: projects.name, key: projects.key })
    .from(projects)
    .where(ne(projects.status, "archived"))
    .orderBy(asc(projects.name));
}
