"use client";

import { useNow } from "@/core/ui/useNow";
import type { WorkItem } from "../core";
import type { WorkData } from "../queries";
import { DAY, plural, SplitBar } from "./pj-kit";
import { isClosed } from "./work-ui";

/** The running week in one line above the views: how much is done and what is blocked. The Cycles tab holds the rest. */
export function CycleLine({
  data,
  items,
  blockedOnly,
  onBlocked,
  onOpenCycle,
  onPlanCycle,
}: {
  data: WorkData;
  items: WorkItem[];
  blockedOnly: boolean;
  onBlocked: () => void;
  onOpenCycle: (id: string) => void;
  onPlanCycle: () => void;
}) {
  const now = useNow();
  const cycle = data.cycles.find((c) => c.status === "current");
  const inCycle = cycle ? items.filter((t) => t.cycleId === cycle.id && t.status !== "cancelled") : [];
  const done = inCycle.filter((t) => t.status === "done").length;
  const doing = inCycle.filter((t) => t.status === "doing" || t.status === "review").length;
  const blockedIds = new Set(data.blocked);
  const blocked = items.filter((t) => !isClosed(t.status) && blockedIds.has(t.id)).length;
  const known = new Set(items.map((t) => t.id));
  const waiting = Object.entries(data.delegated).filter(([id, s]) => s === "needs_input" && known.has(id)).length;
  const daysLeft = cycle ? Math.max(0, Math.ceil((+new Date(cycle.endsAt) + DAY - now) / DAY)) : 0;
  const week = cycle && +new Date(cycle.endsAt) - +new Date(cycle.startsAt) < 8 * DAY;
  return (
    <section className="glass pj-line" aria-label="This cycle">
      {cycle ? (
        <>
          <button type="button" onClick={() => onOpenCycle(cycle.id)} title={`${cycle.name} · ${plural(daysLeft, "day")} left`}>
            <b>{week ? "This week" : "This cycle"}</b>
          </button>
          <span>
            {done} of {inCycle.length} done
          </span>
          <SplitBar done={done} doing={doing} todo={inCycle.length - done - doing} className="w-[150px]" />
        </>
      ) : (
        <>
          <b>No cycle running</b>
          <button type="button" className="pj-btn" onClick={onPlanCycle}>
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
