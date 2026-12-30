"use client";

import type { ReactNode } from "react";
import { shortDate } from "@/core/ui/time";
import { useLiveEvents } from "@/core/ui/useLiveEvents";
import { useNow } from "@/core/ui/useNow";
import type { WorkItem } from "../core";
import type { MilestoneInfo, MilestoneStats } from "../milestone-scope";
import type { WorkData } from "../queries";
import type { TaskStatus } from "../schema";
import { addDays, BigNumber, byPressing, daysLate, isLate, ItemRow, nextStep, plural, SidePanel, SpanAxis, SpanBar, SpanGrid, spanOf, SplitBar, weekStart, workDaysLeft } from "./pj-kit";
import { isClosed } from "./work-ui";

export type PanelId = "plan" | "advice" | "needs" | "notes" | "files" | "repo";
/** What each of the six buttons opens: a word on what is inside, and the content itself. */
export type OverviewPanels = Record<PanelId, { note?: string | number; node: ReactNode }>;

const DOORS: { id: PanelId; label: string }[] = [
  { id: "plan", label: "Plan" },
  { id: "advice", label: "Advice" },
  { id: "needs", label: "Needs you" },
  { id: "notes", label: "Notes" },
  { id: "files", label: "Files" },
  { id: "repo", label: "Repo" },
];
/** Rows on the first screen; the tabs hold the rest. */
const MODULES = 8;
const NEXT = 7;

/** The stage being worked on: the first active one, else the first still planned. */
export const currentStage = (all: MilestoneInfo[]) => all.find((m) => m.status === "active") ?? all.find((m) => m.status === "planned");

/**
 * A project on one screen: how much is open, how the week and the current stage
 * stand, when the modules end, and what to do next. Everything that is text or a
 * form (plan, advice, notes, files, repo) is one press away in a side panel.
 */
export function Overview({
  data,
  stats,
  panels,
  panel,
  onPanel,
  onOpen,
  onStep,
  onLate,
  onTab,
  onOpenModule,
  onOpenCycle,
  onOpenMilestone,
}: {
  data: WorkData;
  stats: Map<string, MilestoneStats>;
  panels: OverviewPanels;
  panel: PanelId | null;
  onPanel: (id: PanelId | null) => void;
  onOpen: (id: string) => void;
  onStep: (item: WorkItem, to: TaskStatus) => void;
  onLate: () => void;
  onTab: (tab: "items" | "cycles" | "modules" | "milestones") => void;
  onOpenModule: (id: string) => void;
  onOpenCycle: (id: string) => void;
  onOpenMilestone: (id: string) => void;
}) {
  const now = useNow();
  // The worker says here when advice or a repo copy is ready.
  useLiveEvents(["projects_changed"]);
  const items = data.items.filter((t) => t.status !== "cancelled");
  const open = items.filter((t) => !isClosed(t.status));
  const count = (list: WorkItem[]) => ({
    done: list.filter((t) => t.status === "done").length,
    doing: list.filter((t) => t.status === "doing" || t.status === "review").length,
    todo: list.filter((t) => t.status === "todo" || t.status === "backlog").length,
  });
  const all = count(items);
  const late = open.filter((t) => isLate(t, now));

  const cycle = data.cycles.find((c) => c.status === "current");
  const week = cycle ? items.filter((t) => t.cycleId === cycle.id) : [];
  const weekCount = count(week);

  const stage = currentStage(data.milestones.milestones);
  const st = stage && stats.get(stage.id);
  const stageLate = stage?.targetAt && st && st.open > 0 ? daysLate(stage.targetAt, now) : 0;

  // The top of the list, then the late ones, so the oldest promises are on the first screen.
  const sorted = [...open].sort(byPressing(now));
  const top = sorted.slice(0, 3);
  const next = [...top, ...late.filter((t) => !top.includes(t)).sort(byPressing(now)), ...sorted.slice(3).filter((t) => !isLate(t, now))].slice(0, NEXT);

  const doors = DOORS.map((d) => ({ ...d, ...panels[d.id] }));
  const shown = doors.find((d) => d.id === panel);

  return (
    <div className="flex flex-col gap-3.5">
      <div className="pj-three">
        <section className="pj-card pj-fill" aria-label="Open work">
          <div className="pj-t">Open work</div>
          <BigNumber n={open.length.toLocaleString("en")} of={open.length === 1 ? "item" : "items"} />
          <SplitBar {...all} />
          <div className="pj-foot">
            <span>{items.length ? `${Math.round((all.done / items.length) * 100)}% of the project done` : "Nothing here yet"}</span>
            {late.length > 0 ? (
              <button type="button" className="pj-late" onClick={onLate}>
                {late.length} late
              </button>
            ) : (
              open.length > 0 && <span>none late</span>
            )}
          </div>
        </section>

        {cycle ? (
          <button type="button" className="glass pj-card" onClick={() => onOpenCycle(cycle.id)} title={cycle.name}>
            <div className="pj-t">This week</div>
            <BigNumber n={weekCount.done} of={`of ${week.length} done`} />
            <SplitBar {...weekCount} />
            <div className="pj-foot">
              <span>{plural(workDaysLeft(now, cycle.endsAt), "work day")} left</span>
            </div>
          </button>
        ) : (
          <section className="glass pj-card" aria-label="This week">
            <div className="pj-t">This week</div>
            <p className="my-auto text-sm text-ink-dim">No cycle is running.</p>
            <div>
              <button type="button" className="pj-btn" onClick={() => onTab("cycles")}>
                Plan a cycle
              </button>
            </div>
          </section>
        )}

        {stage && st ? (
          <button type="button" className="glass pj-card" onClick={() => onOpenMilestone(stage.id)}>
            <div className="pj-t">{stage.name}</div>
            <BigNumber n={st.open} of={st.open === 1 ? "item left" : "items left"} />
            <SplitBar done={st.done} todo={st.open} />
            <div className="pj-foot">
              <span>{st.pct}% done</span>
              {stage.targetAt && <span className={stageLate > 0 ? "pj-late" : undefined}>{`${stageLate > 0 ? "was due" : "due"} ${shortDate(stage.targetAt)}`}</span>}
            </div>
          </button>
        ) : (
          <section className="glass pj-card" aria-label="Milestones">
            <div className="pj-t">Next stage</div>
            <p className="my-auto text-sm text-ink-dim">{data.milestones.milestones.length ? "Every stage is reached." : "No milestones yet."}</p>
            <div>
              <button type="button" className="pj-btn" onClick={() => onTab("milestones")}>
                {data.milestones.milestones.length ? "All milestones" : "Add the first one"}
              </button>
            </div>
          </section>
        )}
      </div>

      <div className="pj-twoone">
        <Schedule data={data} items={items} now={now} onOpenModule={onOpenModule} onAll={() => onTab("modules")} />
        <section className="glass pj-card" aria-label="Do next">
          <div className="pj-t">Do next</div>
          {next.length ? (
            <ul className="pj-items">
              {next.map((t, i) => {
                const s = nextStep(t.status);
                return <ItemRow key={t.id} item={t} now={now} onOpen={onOpen} keep={i === 0} action={s && { label: s.label, run: () => onStep(t, s.to) }} />;
              })}
            </ul>
          ) : (
            <p className="py-6 text-sm text-ink-dim">Nothing is open.</p>
          )}
          <div className="mt-auto pt-2">
            <button type="button" className="pj-btn" onClick={() => onTab("items")}>
              All {plural(open.length, "item")}
            </button>
          </div>
        </section>
      </div>

      <div className="pj-doors">
        {doors.map((d) => (
          <button key={d.id} type="button" className="glass" aria-expanded={panel === d.id} aria-haspopup="dialog" onClick={() => onPanel(d.id)}>
            <b>{d.label}</b>
            {d.note ? <span>{d.note}</span> : null}
            <i aria-hidden>›</i>
          </button>
        ))}
      </div>
      {shown && (
        <SidePanel key={shown.id} title={shown.label} onClose={() => onPanel(null)}>
          {shown.node}
        </SidePanel>
      )}
    </div>
  );
}

/** The modules that end soonest (or already should have), on one line of weeks. */
function Schedule({ data, items, now, onOpenModule, onAll }: { data: WorkData; items: WorkItem[]; now: number; onOpenModule: (id: string) => void; onAll: () => void }) {
  const span = spanOf(addDays(weekStart(now), -35), 77, now);
  const live = data.features.filter((f) => f.status === "planned" || f.status === "active" || f.status === "paused");
  const rows = live
    .map((f) => {
      const mine = items.filter((t) => t.featureRef === `features:${f.id}`);
      return { f, total: mine.length, done: mine.filter((t) => t.status === "done").length };
    })
    .filter((r) => r.f.targetAt && r.total > r.done)
    .sort((a, b) => +new Date(a.f.targetAt!) - +new Date(b.f.targetAt!))
    .slice(0, MODULES);
  return (
    <section className="glass pj-card" aria-label="Schedule">
      <div className="pj-row">
        <div className="pj-t">Schedule</div>
        <button type="button" className="pj-btn" onClick={onAll}>
          {live.length ? `All ${plural(live.length, "module")}` : "Modules"}
        </button>
      </div>
      {rows.length ? (
        <div className="pj-plan">
          <div className="pj-pg">
            <span />
            <SpanAxis span={span} />
          </div>
          <div className="relative">
            <SpanGrid span={span} />
            {rows.map(({ f, done, total }) => (
              <div key={f.id} className="pj-pg">
                <button type="button" className="pj-pn" onClick={() => onOpenModule(f.id)} title={f.name}>
                  {f.name}
                </button>
                <div className="pj-track">
                  <SpanBar span={span} startAt={f.startAt} endAt={f.targetAt} done={done} total={total} now={now} lateLabel />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="py-6 text-sm text-ink-dim">{live.length ? "No module has an end date yet. Set one and it shows here." : "No modules yet. Group the work into modules to see it on a line of weeks."}</p>
      )}
    </section>
  );
}
