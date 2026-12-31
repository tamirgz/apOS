"use client";

import { useNow } from "@/core/ui/useNow";
import { daysUntil } from "@/core/work-week";
import type { WorkItem } from "../core";
import type { WorkData } from "../queries";
import { DAY, plural, runningCycles, SplitBar } from "./pj-kit";
import { isClosed } from "./work-ui";

/** The running week in one line above the views: how much is done and what is blocked. The Cycles tab holds the rest. */
export function CycleLine({
  data,
  projectId,
  items,
  blockedOnly,
  onBlocked,
  onOpenCycle,
  onCycles,
}: {
  data: WorkData;
  projectId?: string;
  items: WorkItem[];
  blockedOnly: boolean;
  onBlocked: () => void;
  onOpenCycle: (id: string) => void;
  /** To the Cycles tab: to plan one, or to see all that run. */
  onCycles: () => void;
}) {
  const now = useNow();
  const running = runningCycles(data.cycles, projectId);
  const [cycle] = running;
  const ids = new Set(running.map((c) => c.id));
  const inCycle = items.filter((t) => t.cycleId && ids.has(t.cycleId) && t.status !== "cancelled");
  const done = inCycle.filter((t) => t.status === "done").length;
  const doing = inCycle.filter((t) => t.status === "doing" || t.status === "review").length;
  const blockedIds = new Set(data.blocked);
  const blocked = items.filter((t) => !isClosed(t.status) && blockedIds.has(t.id)).length;
  const known = new Set(items.map((t) => t.id));
  const waiting = Object.entries(data.delegated).filter(([id, s]) => s === "needs_input" && known.has(id)).length;
  const daysLeft = cycle ? Math.max(0, daysUntil(cycle.endsAt, now) + 1) : 0;
  const week = running.every((c) => +new Date(c.endsAt) - +new Date(c.startsAt) < 8 * DAY);
  const only = running.length === 1;
  return (
    <section className="glass pj-line" aria-label="This cycle">
      {cycle ? (
        <>
          <button type="button" onClick={() => (only ? onOpenCycle(cycle.id) : onCycles())} title={only ? `${cycle.name} · ${plural(daysLeft, "day")} left` : running.map((c) => c.name).join(" · ")}>
            <b>{week ? "This week" : only ? "This cycle" : "Running cycles"}</b>
          </button>
          <span>
            {done} of {inCycle.length} done
          </span>
          <SplitBar done={done} doing={doing} todo={inCycle.length - done - doing} className="w-[150px]" />
        </>
      ) : (
        <>
          <b>No cycle running</b>
          <button type="button" className="pj-btn" onClick={onCycles}>
            Plan a cycle
          </button>
        </>
      )}
      <span className="flex-1" />
      {waiting > 0 && <span className="pj-late">{plural(waiting, "run")} waiting for you</span>}
      {blocked > 0 && (
        <button type="button" aria-pressed={blockedOnly} onClick={onBlocked} className={blockedOnly ? "pj-late" : "hover:underline"} title={blockedOnly ? "Show every item again" : "Show only the blocked items"}>
          {blocked} blocked
        </button>
      )}
    </section>
  );
}
