import { and, asc, eq, gt } from "drizzle-orm";
import { db } from "@/core/db/client";
import { endModeFor, occurrences } from "./draft-day";
import { timeboxes, timeboxRepeats } from "./schema";

/**
 * Repeating boxes. A rule is the user's own decision, so its days come out as
 * planned boxes, not drafts, and go to Google like any other. Each rule makes one
 * box per day (unique on rule + day): a day the user removed or moved is never
 * made again.
 */

/** Make the missing boxes of every rule (or one). Returns how many were added. */
export async function fillRepeats(ruleId?: string): Promise<number> {
  const rules = await db
    .select()
    .from(timeboxRepeats)
    .where(ruleId ? eq(timeboxRepeats.id, ruleId) : undefined);
  const now = new Date();
  const rows = rules.flatMap((r) =>
    occurrences(r, now).map((o) => ({
      title: r.title,
      kind: r.kind,
      endMode: endModeFor(r.kind),
      startAt: o.startAt,
      endAt: o.endAt,
      status: "planned" as const,
      syncState: "pending" as const,
      repeatId: r.id,
      repeatDate: o.date,
    })),
  );
  if (!rows.length) return 0;
  const added = await db.insert(timeboxes).values(rows).onConflictDoNothing().returning({ id: timeboxes.id });
  return added.length;
}

/** End a rule: its boxes still ahead are dropped, the past stays. */
export async function endRepeat(ruleId: string): Promise<number> {
  return db.transaction(async (tx) => {
    await tx.delete(timeboxRepeats).where(eq(timeboxRepeats.id, ruleId));
    const dropped = await tx
      .update(timeboxes)
      .set({ status: "dropped", syncState: "pending", updatedAt: new Date() })
      .where(and(eq(timeboxes.repeatId, ruleId), eq(timeboxes.status, "planned"), gt(timeboxes.startAt, new Date())))
      .returning({ id: timeboxes.id });
    return dropped.length;
  });
}

export const listRepeats = () => db.select().from(timeboxRepeats).orderBy(asc(timeboxRepeats.startTime));
