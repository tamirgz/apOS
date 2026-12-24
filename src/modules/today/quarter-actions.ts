"use server";

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, sql } from "@/core/db/client";
import { milestones } from "@/modules/tasks/schema";
import { quarterRange } from "./quarter";
import { quarterGoals, type GoalStep } from "./schema";

/** The quarter's goals are the user's own words. Agents never call these. */

const STEPS = 20;
const clean = (s: string) => s.trim().slice(0, 300);

async function changed() {
  await sql.notify("calendar_changed", "quarter");
  revalidatePath("/m/today/quarter");
}

export async function addGoal(quarter: string, title: string) {
  if (!quarterRange(quarter)) return { error: "Unknown quarter" };
  if (!clean(title)) return { error: "Write the goal" };
  await db.insert(quarterGoals).values({ quarter, title: clean(title) });
  await changed();
  return { ok: true };
}

export async function updateGoal(
  id: string,
  patch: { title?: string; status?: "open" | "done" | "dropped"; milestoneId?: string | null; quarter?: string },
) {
  const set: Partial<typeof quarterGoals.$inferInsert> = { updatedAt: new Date() };
  if (patch.title !== undefined) {
    if (!clean(patch.title)) return { error: "A goal needs a title" };
    set.title = clean(patch.title);
  }
  if (patch.status && ["open", "done", "dropped"].includes(patch.status)) set.status = patch.status;
  if (patch.quarter !== undefined) {
    if (!quarterRange(patch.quarter)) return { error: "Unknown quarter" };
    set.quarter = patch.quarter;
  }
  if (patch.milestoneId !== undefined) {
    if (patch.milestoneId) {
      const [m] = await db.select({ id: milestones.id }).from(milestones).where(eq(milestones.id, patch.milestoneId));
      if (!m) return { error: "That milestone no longer exists" };
    }
    set.milestoneId = patch.milestoneId || null;
  }
  const rows = await db.update(quarterGoals).set(set).where(eq(quarterGoals.id, id)).returning({ id: quarterGoals.id });
  if (!rows.length) return { error: "That goal no longer exists" };
  await changed();
  return { ok: true };
}

export async function removeGoal(id: string) {
  await db.delete(quarterGoals).where(eq(quarterGoals.id, id));
  await changed();
  return { ok: true };
}

/** Change the steps under a row lock, so two quick ticks can't undo each other. */
async function editSteps(id: string, edit: (steps: GoalStep[]) => GoalStep[]) {
  const found = await db.transaction(async (tx) => {
    const [g] = await tx.select({ steps: quarterGoals.steps }).from(quarterGoals).where(eq(quarterGoals.id, id)).for("update");
    if (!g) return false;
    await tx.update(quarterGoals).set({ steps: edit(g.steps), updatedAt: new Date() }).where(eq(quarterGoals.id, id));
    return true;
  });
  if (!found) return { error: "That goal no longer exists" };
  await changed();
  return { ok: true };
}

export async function addStep(id: string, title: string) {
  if (!clean(title)) return { error: "Write the step" };
  return editSteps(id, (steps) => [...steps, { id: randomUUID(), title: clean(title), done: false }].slice(0, STEPS));
}

export async function setStep(id: string, stepId: string, done: boolean) {
  return editSteps(id, (steps) => steps.map((s) => (s.id === stepId ? { ...s, done } : s)));
}

export async function removeStep(id: string, stepId: string) {
  return editSteps(id, (steps) => steps.filter((s) => s.id !== stepId));
}
