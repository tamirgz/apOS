"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { Reorder, useDragControls } from "motion/react";
import { ChevronDown, GripVertical, Plus } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act } from "@/core/ui/feedback";
import { lastActiveLabel } from "@/core/ui/time";
import { useLiveEvents } from "@/core/ui/useLiveEvents";
import { useNow } from "@/core/ui/useNow";
import { byPressing, dayStart, daysBetween, isLate, weekStart } from "@/modules/tasks/components/pj-kit";
import { createProject, setProjectCategoryOrder } from "../actions";
import type { HomeItem, ProjectsHome } from "../home";
import { hasProjectColor, projectColor } from "../project-color";
import type { ProjectCockpit } from "../queries";
import { categoryColor } from "./categoryColor";
import { ProjectsTimeline, TimelineTools, type Range } from "./ProjectsTimeline";
import { STATUS_CHIP } from "./statusStyle";

/** A project with its open items, counted once for every part of the page. */
export interface HomeProject {
  p: ProjectCockpit;
  open: HomeItem[];
  late: number;
}

function NewProject({ onCreated }: { onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = () => {
    const name = inputRef.current?.value.trim();
    if (!name) return;
    startTransition(async () => {
      if (!(await act(() => createProject({ name }), { failed: "Couldn't create the project" })).ok) return;
      setOpen(false);
      onCreated();
    });
  };

  if (!open)
    return (
      <button type="button" className="wk-btn primary" onClick={() => setOpen(true)}>
        <Plus className="size-3.5" /> New project
      </button>
    );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && !inputRef.current?.value && setOpen(false)}
      className="flex min-w-64 items-center gap-2 rounded-[10px] border border-ion/20 bg-raise/60 py-1 pl-3 pr-1 transition focus-within:border-plasma/50"
    >
      <input
        ref={inputRef}
        placeholder="Name the project"
        aria-label="New project name"
        autoFocus
        className="h-7 min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-faint"
        disabled={pending}
      />
      <button type="submit" disabled={pending} className="wk-btn primary !py-1 text-xs disabled:opacity-40">
        {pending ? "…" : "Create"}
      </button>
    </form>
  );
}

// ── the top cards ──────────────────────────────────────────────────────────

/** How much is open, and whose it is: one block per project with a colour, the rest together. */
function OpenWork({ live, total }: { live: HomeProject[]; total: number }) {
  const big = [...live].filter((x) => x.open.length > 0).sort((a, b) => b.open.length - a.open.length);
  const named = big.filter((x) => hasProjectColor(x.p));
  const others = big.filter((x) => !hasProjectColor(x.p));
  const rest = others.reduce((n, x) => n + x.open.length, 0);
  return (
    <section className="pj-card pj-fill hero-card">
      <h3 className="pj-t">Open work</h3>
      <div className="grid items-center gap-x-[30px] gap-y-3 sm:grid-cols-[auto_minmax(0,1fr)]">
        <div className="pj-big !text-[72px]">{total}</div>
        <div className="pj-segs">
          {named.map((x) => (
            <Link key={x.p.id} href={`/m/projects/${x.p.id}`} style={{ flex: `${x.open.length} 0 0` }} title={`${x.p.name}: ${x.open.length} open`}>
              <i style={{ background: projectColor(x.p) }} />
              <b>{x.open.length}</b>
              <span>{x.p.name}</span>
            </Link>
          ))}
          {rest > 0 && (
            <div style={{ flex: `${rest} 0 0` }} title={others.map((x) => `${x.p.name} ${x.open.length}`).join(", ")}>
              <i style={{ background: "color-mix(in srgb, var(--on) 40%, transparent)" }} />
              <b>{rest}</b>
              <span>Others</span>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function FinishedThisWeek({ finished, now }: { finished: Date[]; now: number }) {
  const sunday = weekStart(now);
  const per = DAY_NAMES.map((_, d) => finished.filter((f) => daysBetween(sunday, f) === d).length);
  const max = Math.max(1, ...per);
  const today = dayStart(now).getDay();
  return (
    <section className="glass pj-card">
      <div className="flex items-baseline gap-2.5">
        <h3 className="pj-t">Finished this week</h3>
        <b className="font-display text-[20px]">{per.reduce((a, b) => a + b, 0)}</b>
      </div>
      <div className="pj-days">
        {per.map((n, d) => (
          <div key={d} className={cn(d > today && "future")} title={d > today ? DAY_NAMES[d] : `${DAY_NAMES[d]}: ${n} finished`}>
            <b>{d > today || !n ? "" : n}</b>
            <i style={{ height: d > today ? 3 : Math.max(3, (n / max) * 44) }} />
            {DAY_NAMES[d][0]}
          </div>
        ))}
      </div>
    </section>
  );
}

// ── one project ────────────────────────────────────────────────────────────

function ProjectCard({ x, now }: { x: HomeProject; now: number }) {
  const { p, open, late } = x;
  const { total, done } = p.taskCounts;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const count = p.status === "active" ? open.length : p.taskCounts.open;
  // Your own next action wins; else the item that presses most.
  const next = p.nextActionSource === "user" ? p.nextAction : ([...open].sort(byPressing(now))[0]?.title ?? p.nextAction);
  return (
    <Link href={`/m/projects/${p.id}`} className={cn("glass pj-card transition hover:bg-ink/4", p.status !== "active" && "opacity-75 hover:opacity-100")} title={`${p.resolvedHealth.reason} ${lastActiveLabel(p.lastActivityAt)}`.trim()}>
      <div className="pj-row !items-center">
        <h3 dir="auto" className="min-w-0 truncate font-display text-[16px] font-bold leading-tight text-ink">
          {p.name}
        </h3>
        {p.status !== "active" ? (
          <span className={cn("shrink-0 rounded-full border px-2 py-px text-[12px] capitalize", STATUS_CHIP[p.status])}>{p.status}</span>
        ) : (
          late > 0 && <span className="pj-pill late">{late} late</span>
        )}
      </div>
      {total > 0 && (
        <div className="pj-prog">
          <div>
            <i style={{ width: `${pct}%`, background: projectColor(p) }} />
          </div>
          <b>{pct}%</b>
        </div>
      )}
      <div className="text-ink-dim">{total === 0 ? "No items yet" : count === 0 ? "Nothing open" : `${count} open`}</div>
      {next && p.status === "active" && (
        <div className="pj-next mt-auto">
          <span>Next</span>
          <b>{next}</b>
        </div>
      )}
    </Link>
  );
}

const Cards = ({ list, now }: { list: HomeProject[]; now: number }) => (
  <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
    {list.map((x) => (
      <ProjectCard key={x.p.id} x={x} now={now} />
    ))}
  </div>
);

/** A titled group of cards. */
function Group({ label, count, color, handle, children }: { label: string; count: number; color?: string; handle?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <h3 className="group/cat mb-2.5 flex items-center gap-2 section-title">
        {color && <span className="pj-dot" style={{ background: color }} />}
        {label}
        <span className="font-normal text-ink-dim">{count}</span>
        {handle}
      </h3>
      {children}
    </section>
  );
}

/** Paused, done and archived projects aren't day-to-day: closed until asked for. */
function Inactive({ list, now }: { list: HomeProject[]; now: number }) {
  const [open, setOpen] = useState(false);
  if (list.length === 0) return null;
  return (
    <div>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="mb-2.5 flex w-full items-center gap-2 text-left section-title">
        Paused, done and archived <span className="font-normal text-ink-dim">{list.length}</span>
        <ChevronDown className={cn("size-3.5 text-ink-faint transition-transform", open && "rotate-180")} />
      </button>
      {open && <Cards list={list} now={now} />}
    </div>
  );
}

/** A category group; the handle in its header drags it to another place. */
function CategoryGroup({ name, list, now }: { name: string; list: HomeProject[]; now: number }) {
  const controls = useDragControls();
  return (
    <Reorder.Item value={name} dragListener={false} dragControls={controls}>
      <Group
        label={name}
        count={list.length}
        color={categoryColor(name)}
        handle={
          <button type="button" onPointerDown={(e) => controls.start(e)} title="Drag to reorder" aria-label={`Drag ${name} to reorder`} className="cursor-grab touch-none text-ink-faint hover:text-ink-dim active:cursor-grabbing">
            <GripVertical className="size-3.5" />
          </button>
        }
      >
        <Cards list={list} now={now} />
      </Group>
    </Reorder.Item>
  );
}

/** Saved order wins (filtered to what exists); new categories append after. */
function reconcileOrder(live: string[], saved: string[]): string[] {
  const liveSet = new Set(live);
  return [...saved.filter((n) => liveSet.has(n)), ...live.filter((n) => !saved.includes(n))];
}

/** Every project: active ones by category, then the standing areas, then the rest. */
function Everything({ list, categoryOrder, now }: { list: HomeProject[]; categoryOrder: string[]; now: number }) {
  const { byCat, liveNames, inactive, areas } = useMemo(() => {
    const byCat = new Map<string, HomeProject[]>();
    for (const x of list) {
      if (x.p.kind === "area" || x.p.status !== "active") continue;
      const key = x.p.category?.trim() || "";
      (byCat.get(key) ?? byCat.set(key, []).get(key)!).push(x);
    }
    return {
      byCat,
      liveNames: [...byCat.keys()].filter(Boolean).sort((a, b) => byCat.get(b)!.length - byCat.get(a)!.length || a.localeCompare(b)),
      areas: list.filter((x) => x.p.kind === "area" && x.p.status !== "archived").sort((a, b) => a.p.name.localeCompare(b.p.name)),
      inactive: list.filter((x) => (x.p.kind === "area" ? x.p.status === "archived" : x.p.status !== "active")),
    };
  }, [list]);
  const [order, setOrder] = useState<string[]>(() => reconcileOrder(liveNames, categoryOrder));
  const [, startSave] = useTransition();
  const display = reconcileOrder(liveNames, order);
  const reorder = (next: string[]) => {
    const prev = order;
    setOrder(next);
    startSave(async () => {
      if (!(await act(() => setProjectCategoryOrder(next), { failed: "Couldn't save the category order" })).ok) setOrder(prev);
    });
  };
  const loose = byCat.get("") ?? [];
  return (
    <div className="flex flex-col gap-6">
      <Reorder.Group axis="y" values={display} onReorder={reorder} className="flex flex-col gap-6">
        {display.map((name) => (
          <CategoryGroup key={name} name={name} list={byCat.get(name) ?? []} now={now} />
        ))}
      </Reorder.Group>
      {loose.length > 0 && (
        <Group label={liveNames.length > 0 ? "No category" : "Active"} count={loose.length}>
          <Cards list={loose} now={now} />
        </Group>
      )}
      {areas.length > 0 && (
        <Group label="Areas of development" count={areas.length}>
          <Cards list={areas} now={now} />
        </Group>
      )}
      <Inactive list={inactive} now={now} />
    </div>
  );
}

// ── the page ───────────────────────────────────────────────────────────────

type Show = "open" | "late" | "all";

export function ProjectGrid({ projects, categoryOrder, home }: { projects: ProjectCockpit[]; categoryOrder: string[]; home: ProjectsHome }) {
  // Progress and counts follow tracker writes live.
  useLiveEvents(["work_changed", "projects_changed"], undefined, { delayMs: 1000 });
  const now = useNow(60_000);
  const sp = useSearchParams();
  const view = sp.get("view") === "timeline" ? "timeline" : "cards";
  const show: Show = (["late", "all"] as const).find((s) => s === sp.get("show")) ?? "open";
  const [range, setRange] = useState<Range>({ days: 42, shift: 0 });
  const go = (key: "view" | "show", value: string, fallback: string) => {
    const p = new URLSearchParams(sp.toString());
    if (value === fallback) p.delete(key);
    else p.set(key, value);
    window.history.pushState(null, "", p.size ? `?${p}` : window.location.pathname);
  };

  /** The cards, on one of their chips: the timeline has no such choice. */
  const goCards = (which: string) => {
    const p = new URLSearchParams(sp.toString());
    p.delete("view");
    if (which === "open") p.delete("show");
    else p.set("show", which);
    window.history.pushState(null, "", p.size ? `?${p}` : window.location.pathname);
  };

  const list = useMemo<HomeProject[]>(() => {
    const of = new Map<string, HomeItem[]>();
    for (const t of home.open) (of.get(t.projectId) ?? of.set(t.projectId, []).get(t.projectId)!).push(t);
    return projects.map((p) => {
      const open = of.get(p.id) ?? [];
      return { p, open, late: open.filter((t) => isLate(t, now)).length };
    });
  }, [projects, home.open, now]);
  const live = list.filter((x) => x.open.length > 0).sort((a, b) => b.late - a.late || b.open.length - a.open.length);
  const late = live.filter((x) => x.late > 0);
  const lateItems = live.reduce((n, x) => n + x.late, 0);
  const chips: [Show, string, number][] = [
    ["open", "Open work", live.length],
    ["late", "Late", late.length],
    ["all", "All", projects.length],
  ];

  return (
    <div className="flex flex-col gap-3.5">
      <header className="pj-head">
        <h1>Projects</h1>
        <p className="pj-crumb">
          <span>apOS</span> / <b>projects</b>
        </p>
        <span className="pj-pill">{projects.filter((p) => p.status === "active" && p.kind !== "area").length} active</span>
        {lateItems > 0 && (
          <button type="button" className="pj-pill late" onClick={() => goCards("late")} title="Show the projects with late items">
            {lateItems} late
          </button>
        )}
      </header>

      {view === "cards" && (
        <div className="grid gap-3.5 lg:grid-cols-[2.2fr_1fr]">
          <OpenWork live={live} total={home.open.length} />
          <FinishedThisWeek finished={home.finished} now={now} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="wk-tabs" role="tablist" aria-label="View">
          {(["cards", "timeline"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => go("view", v, "cards")} className="capitalize">
              {v}
            </button>
          ))}
        </div>
        {view === "cards" ? (
          <div className="pj-chips" role="group" aria-label="Which projects">
            {chips.map(([id, label, n]) => (
              <button key={id} type="button" aria-pressed={show === id} onClick={() => go("show", id, "open")}>
                {label} <span>{n}</span>
              </button>
            ))}
          </div>
        ) : (
          <TimelineTools range={range} onRange={setRange} />
        )}
        <div className="flex-1" />
        <Link href="/m/tasks" className="wk-btn">
          All work
        </Link>
        {/* A new project has no open work yet, so only "All" shows it. */}
        <NewProject onCreated={() => goCards("all")} />
      </div>

      {projects.length === 0 ? (
        <p className="glass pj-card text-center text-ink-dim">No projects yet. Start one with New project.</p>
      ) : view === "timeline" ? (
        <ProjectsTimeline live={live} range={range} now={now} />
      ) : show === "all" ? (
        <Everything list={list} categoryOrder={categoryOrder} now={now} />
      ) : (show === "late" ? late : live).length === 0 ? (
        <p className="glass pj-card text-center text-ink-dim">{show === "late" ? "Nothing is late." : "No open work in the active projects."}</p>
      ) : (
        <Cards list={show === "late" ? late : live} now={now} />
      )}
    </div>
  );
}
