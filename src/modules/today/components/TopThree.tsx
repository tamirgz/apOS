"use client";

import { useOptimistic, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Plus, X } from "lucide-react";
import { act } from "@/core/ui/feedback";
import { cn } from "@/core/ui/cn";
import type { TopView } from "../day-notes";
import { addTop, removeTop, setTopDone } from "../day-actions";

/**
 * The day's top three. The user picks them; nothing fills them in. Ticking one
 * that stands for a work item or a card finishes the item itself.
 */
export function TopThree({
  date,
  top,
  inline = false,
  locked = false,
}: {
  date: string;
  top: TopView[];
  /** One wrapping row, for the Now strip. */
  inline?: boolean;
  /** The day is closed: tick only. */
  locked?: boolean;
}) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [shown, tick] = useOptimistic(top, (cur, next: { id: string; done: boolean }) => cur.map((t) => (t.id === next.id ? { ...t, done: next.done } : t)));
  const [title, setTitle] = useState("");

  const run = (fn: () => Promise<unknown>, failed: string, first?: () => void) =>
    start(async () => {
      first?.();
      await act(fn, { failed });
      router.refresh();
    });

  return (
    <ul data-testid="top-three" className={cn(inline ? "order-last flex w-full min-w-0 flex-wrap items-center gap-x-5 gap-y-1.5 sm:order-none sm:w-auto sm:flex-1" : "flex flex-col gap-1")}>
      {shown.map((t) => (
        <li key={t.id} className={cn("group flex min-w-0 items-center gap-2 text-sm", inline && "max-sm:w-full", !inline && "rounded-lg border border-white/8 bg-white/3 py-1.5 pr-1.5 pl-2.5")}>
          <button
            type="button"
            role="checkbox"
            aria-checked={t.done}
            aria-label={t.title}
            disabled={busy}
            title={t.done ? "Not done after all" : t.ref ? "Done — finishes the item too" : "Done"}
            onClick={() => run(() => setTopDone(date, t.id, !t.done), "Couldn't change that", () => tick({ id: t.id, done: !t.done }))}
            className={cn(
              "flex size-4 shrink-0 items-center justify-center rounded border transition",
              t.done ? "border-plasma bg-plasma text-void" : "border-white/25 hover:border-plasma",
            )}
          >
            {t.done && <Check className="pointer-events-none size-3" strokeWidth={3} />}
          </button>
          <span dir="auto" title={t.title} className={cn("min-w-0 truncate", inline ? "max-sm:flex-1 sm:max-w-72" : "flex-1", t.done ? "text-ink-faint line-through" : "text-ink")}>
            {t.title}
          </span>
          {t.identifier && t.href && (
            <Link href={t.href} className="shrink-0 font-mono text-[10px] text-ink-faint transition hover:text-plasma">
              {t.identifier}
            </Link>
          )}
          {!locked && (
            <button
              type="button"
              disabled={busy}
              aria-label={`Take ${t.title} out of the top three`}
              title="Take it out of the top three"
              onClick={() => run(() => removeTop(date, t.id), "Couldn't take it out")}
              className="rounded p-0.5 text-ink-faint transition hover:text-flare"
            >
              <X className="pointer-events-none size-3.5" />
            </button>
          )}
        </li>
      ))}
      {!locked && shown.length < 3 && (
        <li className={cn(inline && "w-full sm:w-auto sm:min-w-56 sm:flex-1")}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = title.trim();
              if (!v) return;
              setTitle("");
              run(() => addTop(date, { title: v }), "Couldn't add it");
            }}
            className="flex items-center gap-2 rounded-lg border border-dashed border-white/12 py-1 pr-1.5 pl-2.5 focus-within:border-plasma/40"
          >
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              aria-label="Add to the top three"
              placeholder={
                inline
                  ? shown.length
                    ? "Another one"
                    : "What matters most today? Pick up to three"
                  : shown.length
                    ? "Another one, or pin an item below"
                    : "What matters most? Or pin an item below"
              }
              dir="auto"
              className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-ink-faint focus:outline-none"
            />
            <button type="submit" disabled={busy || !title.trim()} aria-label="Add it" className="rounded p-0.5 text-ink-dim transition hover:text-plasma disabled:opacity-35">
              <Plus className="pointer-events-none size-3.5" />
            </button>
          </form>
        </li>
      )}
    </ul>
  );
}
