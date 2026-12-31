"use client";

import { useState, useTransition } from "react";
import { Plus } from "lucide-react";
import { errorText } from "@/core/ui/feedback";
import { shortDate } from "@/core/ui/time";
import { useNow } from "@/core/ui/useNow";
import { daysIntoWeek } from "@/core/work-week";
import { createCycleAction } from "../../actions";
import type { WorkItem } from "../../core";
import type { CycleSummary } from "../../cycles";
import type { WorkProject } from "../../queries";
import { CycleCard, CycleForm, CycleHero, dateInput, nextCycleFor } from "../CyclePanel";
import { useWorkRefresh } from "../work-live";

const DAY = 86_400_000;

/**
 * Cycles: the running cycle up top in full (progress, burndown, the read),
 * then upcoming and completed ones as cards. Click any cycle to open its page
 * with its items below; a finished one offers to roll its leftovers over.
 */
export function CyclesView({
  cycles,
  items,
  blocked,
  projects,
  onSelect,
  onOpenItem,
}: {
  cycles: CycleSummary[];
  items: WorkItem[];
  blocked: string[];
  projects: WorkProject[];
  onSelect: (cycleId: string) => void;
  onOpenItem?: (id: string) => void;
}) {
  const refresh = useWorkRefresh();
  const now = useNow();
  const [pending, start] = useTransition();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectName = new Map(projects.map((p) => [p.id, p.key ?? p.name]));
  const nameFor = (c: CycleSummary) => (c.projectId ? (projectName.get(c.projectId) ?? null) : null);

  const byStart = (a: CycleSummary, b: CycleSummary) => +new Date(a.startsAt) - +new Date(b.startsAt);
  const current = cycles.filter((c) => c.status === "current").sort(byStart);
  const upcoming = cycles.filter((c) => c.status === "upcoming").sort(byStart);
  const completed = cycles.filter((c) => c.status === "completed").sort((a, b) => byStart(b, a));

  // Default a new cycle to the first week start (Sunday) after the latest one
  // ends (or from today), two weeks long — Sunday → Saturday.
  const latestEnd = Math.max(0, ...cycles.map((c) => +new Date(c.endsAt)));
  const after = latestEnd > now ? latestEnd + DAY : now;
  const startDefault = after + ((7 - daysIntoWeek(new Date(after))) % 7) * DAY;
  const n = cycles.length + 1;

  const grid = (list: CycleSummary[]) => (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
      {list.map((c) => (
        <CycleCard key={c.id} c={c} items={items} next={nextCycleFor(cycles, c)} projectName={nameFor(c)} onSelect={() => onSelect(c.id)} />
      ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-[13px] text-ink-faint">
          Every cycle. Items join one from their drawer.
        </p>
        <button type="button" onClick={() => setAdding((v) => !v)} className="wk-btn primary ml-auto !py-1.5 text-xs">
          <Plus className="size-3.5" /> New cycle
        </button>
      </div>
      {adding && (
        <CycleForm
          initial={{ name: `Cycle ${n}`, startsAt: dateInput(startDefault), endsAt: dateInput(startDefault + 13 * DAY), goal: "", capacity: null }}
          pending={pending}
          onCancel={() => setAdding(false)}
          onSubmit={(v) =>
            start(async () => {
              setError(null);
              try {
                await createCycleAction({ ...v, projectId: null });
                setAdding(false);
                refresh();
              } catch (e) {
                setError(errorText(e));
              }
            })
          }
        />
      )}
      {error && <p className="text-xs text-flare">{error}</p>}

      {cycles.length === 0 && !adding && (
        <div className="glass flex flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center">
          <p className="max-w-md text-sm text-ink-dim">
            No cycles yet. A cycle is a time-box — usually one or two weeks — you plan items into, so you can see whether you&apos;ll finish
            them.
          </p>
          <button type="button" onClick={() => setAdding(true)} className="wk-btn primary text-xs">
            <Plus className="size-3.5" /> Plan the first cycle
          </button>
        </div>
      )}

      {current.map((c) => (
        <CycleHero
          key={c.id}
          c={c}
          items={items}
          blocked={blocked}
          next={nextCycleFor(cycles, c)}
          projectName={nameFor(c)}
          onOpen={() => onSelect(c.id)}
          onOpenItem={onOpenItem}
        />
      ))}
      {cycles.length > 0 && current.length === 0 && (
        <p className="glass rounded-2xl px-5 py-4 text-[13px] text-ink-dim">
          No cycle is running right now.{" "}
          {upcoming[0] ? (
            <>
              <button type="button" onClick={() => onSelect(upcoming[0].id)} className="text-ink underline decoration-dotted underline-offset-2">
                {upcoming[0].name}
              </button>{" "}
              starts {shortDate(upcoming[0].startsAt)}.
            </>
          ) : (
            "Plan the next one to get a burndown and a pace read."
          )}
        </p>
      )}

      {upcoming.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <h3 className="wk-sec-h">
            Upcoming <span className="tabular-nums">{upcoming.length}</span>
          </h3>
          {grid(upcoming)}
        </section>
      )}
      {completed.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <h3 className="wk-sec-h">
            Completed <span className="tabular-nums">{completed.length}</span>
          </h3>
          {grid(completed)}
        </section>
      )}
    </div>
  );
}
