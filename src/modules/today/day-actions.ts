"use server";

import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, sql } from "@/core/db/client";
import { requestTimeboxSync } from "@/modules/calendar/timebox-sync";
import { updateWorkItem } from "@/modules/tasks/core";
import { resolveTop } from "./day-notes";
import { nextPlanDay } from "./draft-day";
import { dayRange, localDate, parseDay } from "./plan";
import { endRepeat, fillRepeats } from "./repeats";
import { attentionItems, dayNotes, TIMEBOX_KINDS, timeboxes, timeboxRepeats, type TimeboxKind, type TopItem } from "./schema";
import { getTimeboxSettings } from "./timebox-settings";

/**
 * The user's own decisions about a day: its top three, how it closed, and what
 * repeats. Agents never call these.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOP = 3;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function changed() {
  await sql.notify("calendar_changed", "day");
  revalidatePath("/");
  revalidatePath("/m/today/plan");
  revalidatePath("/m/calendar");
}

/** Read the day's top three under a row lock, and write back what `edit` returns. */
async function editTop(tx: Tx, date: string, edit: (top: TopItem[]) => TopItem[]) {
  await tx.insert(dayNotes).values({ date }).onConflictDoNothing();
  const [row] = await tx.select({ top: dayNotes.top }).from(dayNotes).where(eq(dayNotes.date, date)).for("update");
  await tx.update(dayNotes).set({ top: edit(row.top), updatedAt: new Date() }).where(eq(dayNotes.date, date));
}

export async function addTop(date: string, item: { title: string; ref?: string }) {
  const title = item.title.trim().slice(0, 300);
  if (!DATE.test(date) || !title) return { error: "Write what it is" };
  let error: string | null = null;
  await db.transaction((tx) =>
    editTop(tx, date, (top) => {
      if (item.ref && top.some((t) => t.ref === item.ref)) return top;
      if (top.length >= TOP) {
        error = "The day already has its three. Remove one first";
        return top;
      }
      return [...top, { id: randomUUID(), title, ...(item.ref ? { ref: item.ref } : {}) }];
    }),
  );
  if (error) return { error };
  await changed();
  return { ok: true };
}

export async function removeTop(date: string, id: string) {
  await db.transaction((tx) => editTop(tx, date, (top) => top.filter((t) => t.id !== id)));
  await changed();
  return { ok: true };
}

/** Tick one of the three. A work item or card is finished (or reopened) itself. */
export async function setTopDone(date: string, id: string, done: boolean) {
  const [row] = await db.select({ top: dayNotes.top }).from(dayNotes).where(eq(dayNotes.date, date));
  const item = row?.top.find((t) => t.id === id);
  if (!item) return { error: "That's no longer in the day's three" };
  const [kind, refId] = item.ref?.split(":") ?? [];
  if (kind === "task") {
    const task = await updateWorkItem(db, refId, { status: done ? "done" : "todo" }, "user");
    if (!task) return { error: "That work item no longer exists" };
    revalidatePath("/m/tasks");
  } else if (kind === "attention") {
    await db
      .update(attentionItems)
      .set({ status: done ? "done" : "open", updatedAt: new Date() })
      .where(eq(attentionItems.id, refId));
    await sql.notify("attention_changed", "");
  } else {
    await db.transaction((tx) => editTop(tx, date, (top) => top.map((t) => (t.id === id ? { ...t, done } : t))));
  }
  await changed();
  return { ok: true };
}

export type BoxOutcome = "done" | "carry" | "leave";

/**
 * Close a day. Each box gets what the user chose: done, carried (a draft at the
 * same time on the next day that takes boxes) or left as it was. A repeating box
 * is never carried: it already has its next one. What's unfinished in the top
 * three moves along when asked, as far as the next day has room. Closing again
 * keeps what was settled: those boxes are no longer planned.
 */
export async function closeDay(date: string, input: { line: string; boxes: Record<string, BoxOutcome>; carryTop: string[] }) {
  if (!DATE.test(date)) return { error: "Unknown day" };
  const day = parseDay(date);
  const { start, end } = dayRange(day);
  const settings = await getTimeboxSettings();
  const to = nextPlanDay(day, new Date(), settings.days);
  const toDate = localDate(to);
  const line = input.line.trim().slice(0, 500) || null;

  const [note] = await db.select({ top: dayNotes.top }).from(dayNotes).where(eq(dayNotes.date, date));
  const chosen = (note?.top ?? []).filter((t) => input.carryTop.includes(t.id));
  const open = new Set((await resolveTop(chosen)).filter((t) => !t.done).map((t) => t.id));
  const left = chosen.filter((t) => open.has(t.id));

  let noRoom = 0;
  const boxes = await db.transaction(async (tx) => {
    const of = (o: BoxOutcome) => Object.keys(input.boxes).filter((id) => input.boxes[id] === o);
    const ofDay = (ids: string[]) =>
      and(inArray(timeboxes.id, ids), eq(timeboxes.status, "planned"), gt(timeboxes.endAt, start), lt(timeboxes.startAt, end));
    const doneIds = of("done");
    if (doneIds.length) await tx.update(timeboxes).set({ status: "done", updatedAt: new Date() }).where(ofDay(doneIds));
    const carryIds = of("carry");
    const moved = carryIds.length
      ? await tx.update(timeboxes).set({ status: "pushed", syncState: "pending", updatedAt: new Date() }).where(and(ofDay(carryIds), isNull(timeboxes.repeatId))).returning()
      : [];
    if (moved.length) {
      await tx.insert(timeboxes).values(
        moved.map((b) => {
          const startAt = new Date(to.getFullYear(), to.getMonth(), to.getDate(), b.startAt.getHours(), b.startAt.getMinutes());
          return {
            title: b.title,
            taskId: b.taskId,
            attentionId: b.attentionId,
            kind: b.kind,
            endMode: b.endMode,
            startAt,
            endAt: new Date(startAt.getTime() + b.endAt.getTime() - b.startAt.getTime()),
            status: "draft" as const,
          };
        }),
      );
    }

    if (left.length) {
      await editTop(tx, toDate, (top) => {
        const fresh = left.filter((t) => !top.some((x) => x.id === t.id || (t.ref && x.ref === t.ref)));
        const next = [...top, ...fresh].slice(0, TOP);
        noRoom = top.length + fresh.length - next.length;
        return next;
      });
    }
    const closed = { closingLine: line, closedAt: new Date(), updatedAt: new Date() };
    await tx.insert(dayNotes).values({ date, ...closed }).onConflictDoUpdate({ target: dayNotes.date, set: closed });
    return moved.length;
  });
  if (boxes) await requestTimeboxSync();
  await changed();
  return { carried: boxes + left.length - noRoom, noRoom };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function createRepeat(input: { title: string; days: number[]; startTime: string; minutes: number; kind?: TimeboxKind }) {
  const title = input.title.trim().slice(0, 300);
  const days = [...new Set(input.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
  if (!title) return { error: "A box needs a title" };
  if (!days.length || !HHMM.test(input.startTime)) return { error: "A repeating box needs its days and a time" };
  const [rule] = await db
    .insert(timeboxRepeats)
    .values({
      title,
      days,
      startTime: input.startTime,
      minutes: Math.max(15, Math.min(Math.round(input.minutes), 12 * 60)),
      kind: input.kind && TIMEBOX_KINDS.includes(input.kind) ? input.kind : "personal",
    })
    .returning({ id: timeboxRepeats.id });
  const added = await fillRepeats(rule.id);
  await requestTimeboxSync();
  await changed();
  return { id: rule.id, added };
}

export async function stopRepeat(id: string) {
  const dropped = await endRepeat(id);
  await requestTimeboxSync();
  await changed();
  return { dropped };
}
