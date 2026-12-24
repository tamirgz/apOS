import { eq, inArray } from "drizzle-orm";
import { db } from "@/core/db/client";
import { identifierOf, projectKeyMap } from "@/modules/tasks/core";
import { tasks } from "@/modules/tasks/schema";
import { attentionItems, dayNotes, type TopItem } from "./schema";

/** A day's top-three entry with its live title and state. */
export interface TopView {
  id: string;
  title: string;
  ref: string | null;
  identifier: string | null;
  href: string | null;
  done: boolean;
}

export interface DayNoteView {
  top: TopView[];
  closingLine: string | null;
  closed: boolean;
}

/**
 * The day's top three and closing line. A work item or card is shown as it is
 * now, so finishing it anywhere in apOS ticks it here too.
 */
export async function getDayNote(date: string): Promise<DayNoteView> {
  const [row] = await db.select().from(dayNotes).where(eq(dayNotes.date, date));
  return { top: await resolveTop(row?.top ?? []), closingLine: row?.closingLine ?? null, closed: !!row?.closedAt };
}

export async function resolveTop(top: TopItem[]): Promise<TopView[]> {
  const ids = (kind: string) => top.flatMap((t) => (t.ref?.startsWith(`${kind}:`) ? [t.ref.slice(kind.length + 1)] : []));
  const taskIds = ids("task");
  const cardIds = ids("attention");
  const [items, keys, cards] = await Promise.all([
    taskIds.length
      ? db
          .select({
            id: tasks.id,
            title: tasks.title,
            shortTitle: tasks.shortTitle,
            status: tasks.status,
            projectRef: tasks.projectRef,
            number: tasks.number,
          })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : [],
    taskIds.length ? projectKeyMap(db) : new Map<string, string>(),
    cardIds.length
      ? db
          .select({ id: attentionItems.id, title: attentionItems.title, status: attentionItems.status })
          .from(attentionItems)
          .where(inArray(attentionItems.id, cardIds))
      : [],
  ]);
  return top.map((t) => {
    const id = t.ref?.split(":")[1];
    const task = items.find((x) => x.id === id);
    if (task) {
      return {
        id: t.id,
        ref: t.ref!,
        title: task.shortTitle || task.title,
        identifier: identifierOf(task, keys),
        href: `/m/tasks/${task.id}`,
        done: task.status === "done",
      };
    }
    const card = cards.find((x) => x.id === id);
    if (card) {
      return { id: t.id, ref: t.ref!, title: card.title, identifier: null, href: "/m/today/queue", done: card.status === "done" };
    }
    return { id: t.id, ref: null, title: t.title, identifier: null, href: null, done: !!t.done };
  });
}
