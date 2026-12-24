"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRight, Check, ChevronLeft, ChevronRight, Flag, Plus, Trash2, X } from "lucide-react";
import { act } from "@/core/ui/feedback";
import { cn } from "@/core/ui/cn";
import { useLiveEvents } from "@/core/ui/useLiveEvents";
import { useNow } from "@/core/ui/useNow";
import { addGoal, addStep, removeGoal, removeStep, setStep, updateGoal } from "../quarter-actions";
import type { MilestoneChoice } from "../quarter-data";
import { quarterLabel, quarterOf, quarterWeek, shiftQuarter } from "../quarter";
import type { QuarterGoal } from "../schema";

const FIELD =
  "rounded-lg border border-white/8 bg-white/4 px-3 py-1.5 text-sm text-ink placeholder:text-ink-faint focus:border-plasma/40 focus:outline-none";
const ICON_BTN = "rounded p-1 text-ink-faint transition hover:text-ink disabled:opacity-35";

type Run = (fn: () => Promise<unknown>, failed: string, done?: string) => void;

/** The quarter's goals, in the user's words, each with its steps and the milestone it rides on. */
export function QuarterBoard({ quarter, goals, milestones }: { quarter: string; goals: QuarterGoal[]; milestones: MilestoneChoice[] }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [title, setTitle] = useState("");
  const now = useNow(3_600_000);
  useLiveEvents(["calendar_changed", "work_changed"]);

  const run: Run = (fn, failed, done) =>
    start(async () => {
      await act(fn, { failed, done });
      router.refresh();
    });

  const current = quarterOf(new Date(now));
  const week = quarterWeek(quarter, new Date(now));
  const live = goals.filter((g) => g.status !== "dropped");
  const met = live.filter((g) => g.status === "done").length;

  return (
    <section data-testid="quarter" className="glass overflow-hidden rounded-2xl">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/6 bg-white/2 px-4 py-3">
        <div className="flex items-center">
          <Link href={`/m/today/quarter/${shiftQuarter(quarter, -1)}`} aria-label="Previous quarter" className={ICON_BTN}>
            <ChevronLeft className="size-4" />
          </Link>
          <Link href={`/m/today/quarter/${shiftQuarter(quarter, 1)}`} aria-label="Next quarter" className={ICON_BTN}>
            <ChevronRight className="size-4" />
          </Link>
        </div>
        <h1 className="text-[15px] font-semibold text-ink">{quarterLabel(quarter)}</h1>
        <p className="text-[13px] text-ink-dim">
          {[week && `week ${week.week} of ${week.of}`, live.length > 0 && `${met} of ${live.length} goal${live.length === 1 ? "" : "s"} done`].filter(Boolean).join(" · ")}
        </p>
        <div className="ml-auto flex items-center gap-3 text-[13px]">
          {quarter !== current && (
            <Link href="/m/today/quarter" className="text-plasma transition hover:underline">
              This quarter
            </Link>
          )}
          <Link href="/m/today/plan" className="text-ink-faint transition hover:text-ink">
            Plan today →
          </Link>
        </div>
      </header>

      {goals.length > 0 && (
        <ul className="divide-y divide-white/6">
          {goals.map((g) => (
            <Goal key={g.id} goal={g} milestones={milestones} busy={busy} run={run} />
          ))}
        </ul>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const v = title.trim();
          if (!v || busy) return;
          start(async () => {
            const r = await act(() => addGoal(quarter, v), { failed: "Couldn't add the goal" });
            if (r.ok) setTitle("");
            router.refresh();
          });
        }}
        className={cn("flex items-center gap-2 px-4 py-3", goals.length > 0 && "border-t border-white/6")}
      >
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          aria-label="Add a goal for the quarter"
          placeholder={goals.length ? "Another goal" : "What should be true by then?"}
          dir="auto"
          className={cn(FIELD, "min-w-0 flex-1")}
        />
        <button
          type="submit"
          disabled={busy || !title.trim()}
          className="btn-primary rounded-lg border border-plasma bg-plasma px-3 py-1.5 text-[13px] font-medium text-void transition hover:bg-plasma/85 disabled:opacity-35"
        >
          Add goal
        </button>
      </form>
    </section>
  );
}

function Goal({ goal: g, milestones, busy, run }: { goal: QuarterGoal; milestones: MilestoneChoice[]; busy: boolean; run: Run }) {
  const [title, setTitle] = useState(g.title);
  const [step, setStepText] = useState("");
  const [removing, setRemoving] = useState(false);
  const ms = milestones.find((m) => m.id === g.milestoneId);
  const done = g.status === "done";
  const closed = g.status !== "open";
  const doneSteps = g.steps.filter((s) => s.done).length;
  const next = shiftQuarter(g.quarter, 1);

  return (
    <li data-goal={g.id} className="px-4 py-3">
      <div className="flex items-center gap-2.5">
        <Tick
          on={done}
          big
          disabled={busy}
          label={done ? `Reopen ${g.title}` : `Mark ${g.title} done`}
          onClick={() => run(() => updateGoal(g.id, { status: done ? "open" : "done" }), "Couldn't change the goal")}
        />
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            const v = title.trim();
            if (!v) return setTitle(g.title);
            if (v !== g.title) run(() => updateGoal(g.id, { title: v }), "Couldn't rename the goal");
          }}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          aria-label="Goal"
          dir="auto"
          className={cn("min-w-0 flex-1 rounded bg-transparent text-[15px] font-medium focus:outline-none focus-visible:bg-white/4", closed ? "text-ink-faint line-through" : "text-ink")}
        />
        {g.steps.length > 0 && (
          <span className="shrink-0 text-[13px] tabular-nums text-ink-dim">
            {doneSteps}/{g.steps.length}
          </span>
        )}
        {removing ? (
          <span className="flex shrink-0 items-center gap-2 text-[13px]">
            <button type="button" disabled={busy} onClick={() => run(() => removeGoal(g.id), "Couldn't delete the goal")} className="text-flare transition hover:underline">
              Delete
            </button>
            <button type="button" onClick={() => setRemoving(false)} className="text-ink-dim transition hover:text-ink">
              Keep
            </button>
          </span>
        ) : (
          <>
            {g.status === "open" && (
              <button
                type="button"
                disabled={busy}
                title={`Move it to ${quarterLabel(next)}`}
                aria-label={`Move ${g.title} to ${quarterLabel(next)}`}
                onClick={() => run(() => updateGoal(g.id, { quarter: next }), "Couldn't move the goal", `Moved to ${quarterLabel(next)}`)}
                className={ICON_BTN}
              >
                <ArrowRight className="pointer-events-none size-3.5" />
              </button>
            )}
            <button type="button" aria-label={`Delete ${g.title}`} title="Delete the goal" onClick={() => setRemoving(true)} className={cn(ICON_BTN, "hover:text-flare")}>
              <Trash2 className="pointer-events-none size-3.5" />
            </button>
          </>
        )}
      </div>

      <ul className="mt-2 ml-7 flex flex-col gap-1.5">
        {g.steps.map((s) => (
          <li key={s.id} className="group flex items-center gap-2 text-sm">
            <Tick
              on={s.done}
              disabled={busy}
              label={s.done ? `Untick ${s.title}` : `Tick ${s.title}`}
              onClick={() => run(() => setStep(g.id, s.id, !s.done), "Couldn't change the step")}
            />
            <span dir="auto" className={cn("min-w-0", s.done ? "text-ink-faint line-through" : "text-ink-dim")}>
              {s.title}
            </span>
            <button
              type="button"
              disabled={busy}
              aria-label={`Remove the step ${s.title}`}
              title="Remove the step"
              onClick={() => run(() => removeStep(g.id, s.id), "Couldn't remove the step")}
              className="rounded p-0.5 text-ink-faint opacity-0 transition group-hover:opacity-100 hover:text-flare focus-visible:opacity-100"
            >
              <X className="pointer-events-none size-3.5" />
            </button>
          </li>
        ))}
      </ul>

      <div className="mt-2 ml-7 flex flex-wrap items-center gap-x-4 gap-y-2">
        {!closed && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const v = step.trim();
              if (!v || busy) return;
              setStepText("");
              run(() => addStep(g.id, v), "Couldn't add the step");
            }}
            className="flex min-w-48 flex-1 items-center gap-2"
          >
            <Plus aria-hidden className="size-3.5 shrink-0 text-ink-faint" />
            <input
              value={step}
              onChange={(e) => setStepText(e.target.value)}
              aria-label={`Add a step to ${g.title}`}
              placeholder="Add a step"
              dir="auto"
              className="min-w-0 flex-1 bg-transparent py-1 text-sm text-ink placeholder:text-ink-faint focus:outline-none"
            />
          </form>
        )}
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <Flag aria-hidden className={cn("size-3.5 shrink-0", ms ? "text-plasma" : "text-ink-faint")} />
          <select
            value={g.milestoneId ?? ""}
            disabled={busy}
            aria-label={`Milestone for ${g.title}`}
            onChange={(e) => {
              const id = e.target.value || null;
              run(() => updateGoal(g.id, { milestoneId: id }), "Couldn't link the milestone");
            }}
            className="max-w-56 truncate rounded bg-transparent py-1 text-ink-dim focus:outline-none focus-visible:bg-white/4"
          >
            <option value="">No milestone</option>
            {milestones.map((m) => (
              <option key={m.id} value={m.id}>
                {m.project ? `${m.project}: ${m.name}` : m.name}
              </option>
            ))}
          </select>
          {ms && (
            <Link href={ms.href} title="Open the milestone" className="group/ms flex items-center gap-2 text-ink-dim transition hover:text-ink">
              <span className="h-1.5 w-20 overflow-hidden rounded-full bg-white/8">
                <span className="block h-full rounded-full bg-plasma" style={{ width: `${ms.pct}%` }} />
              </span>
              <span className="tabular-nums">{ms.pct}%</span>
            </Link>
          )}
        </div>
      </div>
    </li>
  );
}

function Tick({ on, big, disabled, label, onClick }: { on: boolean; big?: boolean; disabled?: boolean; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-[5px] border transition",
        big ? "size-[18px]" : "size-4",
        on ? "border-plasma bg-plasma text-void" : "border-white/20 hover:border-plasma",
      )}
    >
      {on && <Check className="pointer-events-none size-3" strokeWidth={3} />}
    </button>
  );
}
