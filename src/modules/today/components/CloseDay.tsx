"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { act } from "@/core/ui/feedback";
import { cn } from "@/core/ui/cn";
import { closeDay, type BoxOutcome } from "../day-actions";
import type { DayNoteView } from "../day-notes";
import { nextPlanDay } from "../draft-day";
import { hhmm } from "./DayTimeline";

export interface OpenBox {
  id: string;
  title: string;
  start: number;
  end: number;
  /** A repeating box already has its next one, so it can't be carried. */
  repeats: boolean;
}

const dayOf = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d);
};

/** Settle the day: each open box done, carried or left; what's left of the top three; one line to keep. */
export function CloseDay({
  date,
  days,
  note,
  boxes,
  onClose,
}: {
  date: string;
  /** Weekdays that take boxes, to name the day things move to. */
  days: number[];
  note: DayNoteView;
  boxes: OpenBox[];
  onClose: () => void;
}) {
  const router = useRouter();
  const [saving, start] = useTransition();
  const [line, setLine] = useState(note.closingLine ?? "");
  const [out, setOut] = useState<Record<string, BoxOutcome>>({});
  const openTop = note.top.filter((t) => !t.done);
  const [keep, setKeep] = useState<Record<string, boolean>>({});
  const next = nextPlanDay(dayOf(date), new Date(), days);
  const nextName = next.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

  const save = () =>
    start(async () => {
      const r = await act(
        () =>
          closeDay(date, {
            line,
            boxes: Object.fromEntries(boxes.map((b) => [b.id, out[b.id] ?? "leave"])),
            carryTop: openTop.filter((t) => keep[t.id]).map((t) => t.id),
          }),
        {
          failed: "Couldn't close the day",
          done: (x) =>
            [
              "Day closed",
              "carried" in x && x.carried ? ` — ${x.carried} carried to ${nextName}` : "",
              "noRoom" in x && x.noRoom ? `. ${x.noRoom} didn't fit: that day already has its top three` : "",
            ].join(""),
        },
      );
      if (!r.ok) return;
      onClose();
      router.refresh();
    });

  return (
    <form
      data-testid="close-day"
      aria-label="Close the day"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      className="flex flex-col gap-3 border-t border-white/6 px-5 py-4"
    >
      {boxes.length > 0 && (
        <div>
          <div className="mb-1.5 flex items-center gap-3">
            <p className="text-xs text-ink-dim">Boxes still open</p>
            <button
              type="button"
              onClick={() => setOut(Object.fromEntries(boxes.map((b) => [b.id, "done" as const])))}
              className="text-xs text-plasma hover:underline"
            >
              All done
            </button>
          </div>
          <ul className="flex flex-col gap-1">
            {boxes.map((b) => (
              <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                <span className="w-20 shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
                  {hhmm(b.start)}–{hhmm(b.end)}
                </span>
                <span dir="auto" className="min-w-36 flex-1 truncate text-ink">
                  {b.title}
                </span>
                <div role="radiogroup" aria-label={`What happened to ${b.title}`} className="ml-auto flex shrink-0 rounded-md border border-white/10">
                  {(["done", "carry", "leave"] as const)
                    .filter((o) => o !== "carry" || !b.repeats)
                    .map((o) => {
                      const on = (out[b.id] ?? "leave") === o;
                      return (
                        <button
                          key={o}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          title={o === "carry" ? `Draft it at the same time on ${nextName}` : o === "leave" ? "Leave it as it is" : "Mark the box done"}
                          onClick={() => setOut((all) => ({ ...all, [b.id]: o }))}
                          className={cn(
                            "px-2.5 py-1 text-xs transition",
                            !on && "text-ink-faint hover:text-ink",
                            on && (o === "done" ? "bg-plasma/15 text-plasma" : o === "carry" ? "bg-solar/15 text-solar" : "bg-white/8 text-ink"),
                          )}
                        >
                          {o === "done" ? "Done" : o === "carry" ? "Carry" : "Leave"}
                        </button>
                      );
                    })}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {openTop.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-xs text-ink-dim">From the top three, carry to {nextName}</legend>
          <div className="flex flex-col gap-1">
            {openTop.map((t) => (
              <label key={t.id} className="flex items-center gap-2 text-sm text-ink">
                <input
                  type="checkbox"
                  checked={!!keep[t.id]}
                  onChange={(e) => setKeep((all) => ({ ...all, [t.id]: e.target.checked }))}
                  className="size-3.5 accent-plasma"
                />
                <span dir="auto" className="truncate">
                  {t.title}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={line}
          onChange={(e) => setLine(e.target.value)}
          maxLength={500}
          autoFocus
          dir="auto"
          aria-label="One line about the day"
          placeholder="One line about the day (optional)"
          className="min-w-60 flex-1 rounded-lg border border-white/8 bg-white/4 px-3 py-1.5 text-sm text-ink placeholder:text-ink-faint focus:border-plasma/40 focus:outline-none"
        />
        <button type="button" onClick={onClose} disabled={saving} className="rounded-lg px-3 py-1.5 text-[13px] text-ink-faint transition hover:text-ink">
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="btn-primary rounded-lg border border-plasma bg-plasma px-3 py-1.5 text-[13px] font-medium text-void transition hover:bg-plasma/85 disabled:opacity-35"
        >
          {saving ? "Closing…" : note.closed ? "Save" : "Close the day"}
        </button>
      </div>
    </form>
  );
}
