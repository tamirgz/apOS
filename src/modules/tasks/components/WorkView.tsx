"use client";

import { act, done as said } from "@/core/ui/feedback";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  Bookmark,
  CalendarDays,
  ChartGantt,
  Columns3,
  Download,
  FileText,
  Flag,
  Gauge,
  Kanban,
  Layers,
  List,
  Plus,
  Repeat,
  Rows3,
  Scale,
  Search,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import { cn } from "@/core/ui/cn";
import { useNow } from "@/core/ui/useNow";
import { deleteWorkView, moveTask, saveWorkView, updateTask } from "../actions";
import { unpackWork, type PackedWorkData } from "../pack";
import type { WorkData } from "../queries";
import type { TaskStatus, WorkView as SavedView, WorkViewFilters } from "../schema";
import type { WorkItem } from "../core";
import { displayTitle } from "../states";
import { CyclesView as AllCycles } from "./all/CyclesView";
import { CycleStrip } from "./all/CycleStrip";
import { Head } from "./all/Head";
import { ListView as AllList } from "./all/ListView";
import { ModulesView as AllModules } from "./all/ModulesView";
import { Board, type Density, type Flags } from "./Board";
import { CalendarView } from "./CalendarView";
import { CycleHeader, nextCycleFor } from "./CyclePanel";
import { CyclesView } from "./CyclesView";
import type { CycleSummary } from "../cycles";
import { CycleLine } from "./CycleLine";
import { ListView, type GroupBy } from "./ListView";
import { ItemMilestones } from "./MilestoneEdit";
import { MilestonePage, MilestonesView, useMilestoneStats } from "./MilestonesView";
import { ModuleHeader, ModulesView } from "./ModulesView";
import { MyWork } from "./MyWork";
import { Overview, type OverviewPanels, type PanelId } from "./Overview";
import { PlaneImport } from "./PlaneImport";
import { QuickCreate } from "./QuickCreate";
import { Timeline } from "./Timeline";
import { WorkItemDetail } from "./WorkItemDetail";
import { isLate } from "./pj-kit";
import { readPref, writePref } from "./prefs";
import { isClosed } from "./work-ui";
import { useWorkItems } from "./useWorkItems";
import { useSharedRefresh, WorkLiveProvider } from "./work-live";

// ── URL state ──────────────────────────────────────────────────────────────

type Tab = "items" | "cycles" | "modules" | "milestones" | "timeline" | "mywork" | "overview" | "docs" | "decisions";
type Layout = "board" | "list" | "calendar";
const LAYOUTS: Layout[] = ["board", "list", "calendar"];

/**
 * Tab + detail selection live in the URL (?tab=modules&module=…) so a module or
 * cycle page is linkable. A project page opens on its Overview (the cockpit);
 * the all-work page opens on Work items. My work (every project) is all-work only.
 */
function useWorkUrl(hasOverview: boolean, hasMyWork: boolean, hasDocs = false, hasDecisions = false) {
  const sp = useSearchParams();
  const raw = sp.get("tab");
  const tabs: Tab[] = [
    "items",
    "cycles",
    "modules",
    "milestones",
    "timeline",
    ...(hasMyWork ? (["mywork"] as Tab[]) : []),
    ...(hasOverview ? (["overview"] as Tab[]) : []),
    ...(hasDocs ? (["docs"] as Tab[]) : []),
    ...(hasDecisions ? (["decisions"] as Tab[]) : []),
  ];
  const fallback: Tab = hasOverview ? "overview" : "items";
  const tab: Tab = raw && (tabs as string[]).includes(raw) ? (raw as Tab) : fallback;
  const go = useCallback(
    (next: { tab?: Tab; module?: string | null; cycle?: string | null; milestone?: string | null }) => {
      const p = new URLSearchParams(sp.toString());
      const t = next.tab ?? tab;
      if (t === fallback) p.delete("tab");
      else p.set("tab", t);
      for (const k of ["module", "cycle", "milestone"] as const) {
        const v = next[k];
        if (v === undefined && next.tab && next.tab !== tab) p.delete(k);
        else if (v === null) p.delete(k);
        else if (v) p.set(k, v);
      }
      const qs = p.toString();
      window.history.pushState(null, "", qs ? `?${qs}` : window.location.pathname);
    },
    [sp, tab, fallback],
  );
  return {
    tab,
    moduleId: tab === "modules" ? sp.get("module") : null,
    cycleId: tab === "cycles" ? sp.get("cycle") : null,
    milestoneId: tab === "milestones" ? sp.get("milestone") : null,
    go,
  };
}

// ── header ─────────────────────────────────────────────────────────────────

/** What the host puts in the Work header (a project page passes its own). */
export interface WorkHead {
  crumb: ReactNode;
  title: ReactNode;
  /** One word on how the project stands ("Paused", "Blocked"), shown with its late count. */
  status?: { word: string; bad: boolean };
  /** Cards waiting for the user. */
  needsYou?: number;
  chips?: ReactNode;
  askLabel: string;
  askQuery: string;
}

function Header({ head, late, onLate, onNeedsYou }: { head: WorkHead; late: number; onLate: () => void; onNeedsYou: () => void }) {
  const words = [head.status?.word, late > 0 ? `${late} late` : ""].filter(Boolean).join(" · ");
  return (
    <header className="pj-head">
      <h1>{head.title}</h1>
      <p className="pj-crumb">{head.crumb}</p>
      {words &&
        (late > 0 ? (
          <button type="button" onClick={onLate} className={cn("pj-pill", (!head.status || head.status.bad) && "late")} title="Show the late items">
            {words}
          </button>
        ) : (
          <span className={cn("pj-pill", head.status?.bad && "late")}>{words}</span>
        ))}
      {!!head.needsYou && (
        <button type="button" onClick={onNeedsYou} className="pj-pill" title="Show what is waiting for you">
          {head.needsYou} need{head.needsYou === 1 ? "s" : ""} you
        </button>
      )}
      {head.chips}
    </header>
  );
}

// ── the view ───────────────────────────────────────────────────────────────

type ViewId = Layout | "timeline" | "mywork";
/** What the view does: beside the filters on the all-work page, on hover in a project. */
const HINT: Record<ViewId, string> = {
  board: "Drag cards between columns",
  list: "One line per item, late ones first",
  calendar: "Items on their due dates, dashed while in progress",
  timeline: "Drag a bar to move its dates",
  mywork: "Everything open, across all projects",
};
const HINT_ALL: Record<ViewId, string> = { ...HINT, list: "Grouped by state · sorted by priority", calendar: "Items on their due dates · dashed while in progress", timeline: "Drag a bar to reschedule" };
const GROUPS: { id: GroupBy; label: string }[] = [
  { id: "status", label: "Status" },
  { id: "module", label: "Module" },
  { id: "priority", label: "Priority" },
];
/** Card sizes on the board; the first two keep the values saved before there were three. */
const DENSITIES: { id: Density; saved: string; label: string }[] = [
  { id: "short", saved: "comfortable", label: "short" },
  { id: "line", saved: "compact", label: "one line" },
  { id: "full", saved: "full", label: "all details" },
];

/**
 * The Work surface: one component, two layouts over the same data and writes.
 * A project page is the short one: a title line with what needs attention, the
 * tabs (Overview first), the running week in one line, and a view bar with most
 * filters under "More filters". The all-work page (/m/tasks, parts in ./all) is
 * the detailed one: the week's summary card, every filter in sight, cards and
 * rows with all their details. The item drawer docks on the right in both.
 */
type WorkViewProps = {
  data: PackedWorkData;
  projectId?: string;
  /** What the Overview's six buttons open; without it there is no Overview tab. */
  overview?: OverviewPanels;
  /** A project's Docs tab (durable state that isn't work) and how many it holds. */
  docs?: { count: number; node: ReactNode };
  /** A project's Decisions tab (the user's typed decision records) and how many are current. */
  decisions?: { count: number; node: ReactNode };
  head?: WorkHead;
};

/** Unpacks what the page sent; unchanged data keeps its identity, so a reload that changes nothing redraws nothing. */
export function WorkView({ data: sent, ...rest }: WorkViewProps) {
  const unpacked = useMemo(() => unpackWork(sent.packed), [sent.packed]);
  const data = useMemo<WorkData>(() => ({ ...sent, ...unpacked }), [sent, unpacked]);
  return <WorkSurface data={data} {...rest} />;
}

function WorkSurface({
  data,
  projectId,
  overview,
  docs,
  decisions,
  head,
}: Omit<WorkViewProps, "data"> & { data: WorkData }) {
  const all = !projectId;
  // Any write to the tracker (UI, MCP, agents, jobs) refreshes progress live.
  const refresh = useSharedRefresh(projectId);
  // The loaded items with this screen's own writes on top, so an edit shows at once.
  const { items, edit, put, remove } = useWorkItems(data.items, projectId);
  const live = useMemo<WorkData>(() => ({ ...data, items }), [data, items]);
  const now = useNow();
  const [, startMove] = useTransition();
  const { tab, moduleId, cycleId, milestoneId, go } = useWorkUrl(!!overview, !projectId, !!docs, !!decisions);

  const prefKey = projectId ? "work.layout.project" : "work.layout.all";
  const [layout, setLayout] = useState<Layout>("board");
  // eslint-disable-next-line react-hooks/set-state-in-effect -- restore the remembered layout after hydration (localStorage is client-only)
  useEffect(() => setLayout(readPref<Layout>(prefKey, "board", LAYOUTS)), [prefKey]);
  const pickLayout = (v: Layout) => {
    setLayout(v);
    writePref(prefKey, v);
  };

  const [density, setDensity] = useState<Density>("short");
  const [groupBy, setGroupBy] = useState<GroupBy>("status");
  useEffect(() => {
    // Until a project's own choice is saved, its cards follow the board's shared one.
    const sizes = DENSITIES.map((d) => d.saved);
    const shared = readPref("work.board.density", "comfortable", sizes);
    const saved = projectId ? readPref("work.board.density.project", shared, sizes) : shared;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- restore the remembered card size and grouping after hydration (localStorage is client-only)
    setDensity(DENSITIES.find((d) => d.saved === saved)?.id ?? "short");
    setGroupBy(readPref<GroupBy>("work.list.group", "status", GROUPS.map((g) => g.id)));
  }, [projectId]);
  const pickDensity = (d: Density) => {
    setDensity(d);
    writePref(projectId ? "work.board.density.project" : "work.board.density", DENSITIES.find((x) => x.id === d)!.saved);
  };
  const compact = density === "line";
  const pickGroup = (g: GroupBy) => {
    setGroupBy(g);
    writePref("work.list.group", g);
  };

  const [q, setQ] = useState("");
  const [label, setLabel] = useState("");
  const [project, setProject] = useState("");
  const [feature, setFeature] = useState("");
  const [cycle, setCycle] = useState("");
  const [milestone, setMilestone] = useState("");
  /** Late only, or blocked only. */
  const [only, setOnly] = useState<"" | "late" | "blocked">("");
  const [moreFilters, setMoreFilters] = useState(false);
  const [panel, setPanel] = useState<PanelId | null>(null);
  const [planeOpen, setPlaneOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const identifierOf = useMemo(() => new Map(data.items.map((t) => [t.id, t.identifier ?? "blocked"])), [data.items]);
  const flags: Flags = useMemo(() => {
    const blockerOf = new Map<string, string>();
    for (const d of data.deps) if (!blockerOf.has(d.to)) blockerOf.set(d.to, identifierOf.get(d.from) ?? "blocked");
    return { blocked: new Set(data.blocked), blockerOf, delegated: data.delegated, commits: data.commits };
  }, [data.blocked, data.deps, data.delegated, data.commits, identifierOf]);
  const currentCycles = useMemo(() => new Set(data.cycles.filter((c) => c.status === "current").map((c) => c.id)), [data.cycles]);
  const { resolve: resolveMilestone, stats: milestoneStats } = useMilestoneStats(data.milestones, items);
  const inMilestone = useMemo(
    () => (milestone ? new Set(resolveMilestone(milestone).items.map((x) => x.item.id)) : null),
    [milestone, resolveMilestone],
  );
  // The all-work page leaves out what belongs to archived projects.
  const known = new Set(data.projects.map((p) => p.id));
  const here = (x: { projectId: string }) => Boolean(projectId) || known.has(x.projectId);
  const milestones = data.milestones.milestones.filter(here);
  // Timeline markers: the dated, unfinished milestones on this surface.
  const milestoneMarks = milestones
    .filter((m) => m.targetAt && m.status !== "cancelled")
    .map((m) => ({ id: m.id, name: m.name, at: +m.targetAt!, outlook: milestoneStats.get(m.id)?.outlook ?? "unscheduled" }));

  const openModule = moduleId ? data.features.find((f) => f.id === moduleId) : undefined;
  const openCycle = cycleId ? data.cycles.find((c) => c.id === cycleId) : undefined;
  const openMilestone = milestoneId ? data.milestones.milestones.find((m) => m.id === milestoneId) : undefined;
  // The item surface shows on Work items and on a module / cycle page.
  const itemSurface = tab === "items" || !!openModule || !!openCycle;
  const workSurface = itemSurface || tab === "timeline" || tab === "mywork";
  const scopeFeature = openModule?.id ?? feature;
  const scopeCycle = openCycle?.id ?? cycle;
  const view: ViewId = tab === "timeline" ? "timeline" : tab === "mywork" ? "mywork" : layout;

  // On a narrow window the tab row scrolls: the open tab stays in sight.
  const tabsRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = tabsRef.current;
    const on = nav?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (nav && on && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = on.offsetLeft - nav.offsetLeft - 24;
  }, [tab]);

  // "C" opens New item; Esc closes the drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
      // A side panel or another dialog has the keyboard.
      if (creating || document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" && openId && !typing) setOpenId(null);
      else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "c") {
        e.preventDefault();
        setCreating(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, creating]);

  const allLabels = useMemo(() => [...new Set(items.flatMap((t) => t.labels))].sort(), [items]);
  // Not memoized by hand: the React Compiler handles it (scope comes from a derived lookup).
  const needle = q.trim().toLowerCase();
  const filtered = items.filter(
    (t) =>
      (!needle || t.title.toLowerCase().includes(needle) || t.identifier?.toLowerCase() === needle) &&
      (!label || t.labels.includes(label)) &&
      (!project || (project === "none" ? !t.projectRef : t.projectRef === `projects:${project}`)) &&
      (!scopeFeature || (scopeFeature === "none" ? !t.featureRef : t.featureRef === `features:${scopeFeature}`)) &&
      (!scopeCycle ||
        (scopeCycle === "current"
          ? !!t.cycleId && currentCycles.has(t.cycleId)
          : scopeCycle === "none"
            ? !t.cycleId
            : t.cycleId === scopeCycle)) &&
      (!inMilestone || inMilestone.has(t.id)),
  );
  const lateShown = filtered.filter((t) => isLate(t, now)).length;
  const shown = only === "late" ? filtered.filter((t) => isLate(t, now)) : only === "blocked" ? filtered.filter((t) => !isClosed(t.status) && flags.blocked.has(t.id)) : filtered;


  // Saved views capture the Work-items filters + layout (not a module / cycle page's scope).
  const currentFilters: WorkViewFilters = { q, label, project, feature, cycle, milestone, only, layout };
  const applyView = (f: WorkViewFilters) => {
    setQ(f.q ?? "");
    setLabel(f.label ?? "");
    setProject(f.project ?? "");
    setFeature(f.feature ?? "");
    setCycle(f.cycle ?? "");
    setMilestone(f.milestone && data.milestones.milestones.some((m) => m.id === f.milestone) ? f.milestone : "");
    setOnly(f.only === "late" || f.only === "blocked" ? f.only : "");
    if (f.layout && LAYOUTS.includes(f.layout)) pickLayout(f.layout);
  };

  const onMove = (id: string, status: TaskStatus, sortOrder: number) => {
    // Optimistic: the card lands immediately; the server write + refresh reconcile.
    const was = items.find((t) => t.id === id);
    const moving = edit(id, { status, sortOrder, completedAt: isClosed(status) ? (was?.completedAt ?? new Date(now)) : null });
    startMove(async () => {
      const r = await act(() => moveTask(id, status, sortOrder, { quiet: true }), { failed: "Couldn't move the item" });
      if (r.ok && r.value) moving.saved(r.value);
      else moving.failed();
      refresh();
    });
  };

  /** The one-press move on a card or a row: the item's next state, or done from its check circle. */
  const onStep = (item: WorkItem, to: TaskStatus) => {
    onMove(item.id, to, item.sortOrder);
    if (to === "done") said("Done", { body: displayTitle(item) });
  };

  /** Items into another cycle: shown at once, each one put back if its save fails. */
  const onMoveTo = (ids: string[], cycle: CycleSummary) => {
    const moving = ids.map((id) => ({ id, was: edit(id, { cycleId: cycle.id }) }));
    startMove(async () => {
      const saved = await Promise.all(
        moving.map(async ({ id, was }) => {
          const r = await act(() => updateTask(id, { cycleId: cycle.id }, { quiet: true }), { failed: "Couldn't move the item" });
          if (r.ok && r.value) was.saved(r.value);
          else was.failed();
          return r.ok;
        }),
      );
      const n = saved.filter(Boolean).length;
      if (n) said(`Moved ${n} to ${cycle.name}`);
      refresh();
    });
  };

  /** New dates from the calendar or the timeline: shown at once, put back if the save fails. */
  const onSchedule = async (id: string, dates: { startAt?: Date; dueAt?: Date }) => {
    const moving = edit(id, dates);
    try {
      const row = await updateTask(id, dates, { quiet: true });
      if (row) moving.saved(row);
      else moving.failed();
    } catch (e) {
      moving.failed();
      throw e;
    } finally {
      refresh();
    }
  };

  const pickView = (v: ViewId) => {
    if (v === "timeline") return go({ tab: "timeline", module: null, cycle: null });
    if (v === "mywork") return go({ tab: "mywork", module: null, cycle: null });
    pickLayout(v);
    if (tab !== "items" && !openModule && !openCycle) go({ tab: "items" });
  };

  const liveFeatures = data.features.filter((f) => here(f) && (f.status === "planned" || f.status === "active" || f.status === "paused"));
  const openItems = items.filter((t) => !isClosed(t.status));
  const sections: { id: Tab; label: string; icon: typeof List; count?: number; active: boolean }[] = [
    ...(overview ? [{ id: "overview" as Tab, label: "Overview", icon: Gauge, active: tab === "overview" }] : []),
    { id: "items", label: "Work items", icon: Kanban, count: openItems.length, active: workSurface && !openModule && !openCycle },
    { id: "cycles", label: "Cycles", icon: Repeat, count: data.cycles.filter((c) => c.status !== "completed").length, active: tab === "cycles" },
    { id: "modules", label: "Modules", icon: Layers, count: liveFeatures.length, active: tab === "modules" },
    {
      id: "milestones",
      label: "Milestones",
      icon: Flag,
      count: milestones.filter((m) => m.status === "planned" || m.status === "active").length,
      active: tab === "milestones",
    },
    ...(docs ? [{ id: "docs" as Tab, label: "Docs", icon: FileText, count: docs.count, active: tab === "docs" }] : []),
    ...(decisions ? [{ id: "decisions" as Tab, label: "Decisions", icon: Scale, count: decisions.count, active: tab === "decisions" }] : []),
  ];

  const showLate = () => {
    // The count is of every late item, so no other filter may hide some of them.
    applyView({ only: "late" });
    if (tab !== "items" || openModule || openCycle) go({ tab: "items", module: null, cycle: null, milestone: null });
  };
  // The all-work page's own header; a project page passes its own.
  const late = openItems.filter((t) => isLate(t, now)).length;
  const inReview = openItems.filter((t) => t.status === "review").length;
  const header: WorkHead = head ?? {
    crumb: "Work / All projects",
    title: "All work",
    chips: (
      <>
        <span className="wk-chip">
          <span className="font-mono tabular-nums text-ink">{openItems.length.toLocaleString("en")}</span> open
        </span>
        {late > 0 && (
          <button type="button" onClick={showLate} className="wk-chip" style={{ color: "var(--color-flare)" }} title="Show the overdue items">
            <span className="dot" style={{ background: "var(--color-flare)" }} />
            {late} overdue
          </button>
        )}
        {inReview > 0 && (
          <span className="wk-chip" style={{ color: "var(--color-violet)" }}>
            {inReview} in review
          </span>
        )}
        <button type="button" onClick={() => setPlaneOpen(true)} className="wk-chip transition hover:text-ink" title="One-time import from a Plane workspace">
          <Download className="size-3" /> Plane · import
        </button>
      </>
    ),
    askLabel: "Ask about my work",
    askQuery: "Across all my projects: what is overdue, blocked or waiting on review, and what should I do next?",
  };
  const openPanel = (id: PanelId | null) => {
    if (id && tab !== "overview") go({ tab: "overview", module: null, cycle: null, milestone: null });
    setPanel(id);
  };

  const viewTabs: { id: ViewId; label: string; icon: typeof List }[] = [
    { id: "board", label: "Board", icon: Columns3 },
    { id: "list", label: "List", icon: List },
    { id: "calendar", label: "Calendar", icon: CalendarDays },
    { id: "timeline", label: "Timeline", icon: ChartGantt },
    ...(projectId || openModule || openCycle ? [] : [{ id: "mywork" as ViewId, label: "My work · all projects", icon: UserRound }]),
  ];
  const showFilters = view !== "mywork";
  const setFilters = [label, project, feature, cycle, milestone].filter(Boolean).length;
  const moduleNames = new Map(data.features.map((f) => [`features:${f.id}`, f.name]));
  const featureForNew = openModule?.id ?? (feature && feature !== "none" ? feature : null);

  const drawer = openId && (
    <>
      <div className="fixed inset-0 z-40 bg-void/60 backdrop-blur-sm lg:hidden" onClick={() => setOpenId(null)} aria-hidden />
      <aside
        aria-label="Work item"
        className="wk-drawer fixed inset-y-0 right-0 z-50 flex w-full max-w-[430px] flex-col overflow-y-auto lg:sticky lg:top-3 lg:z-auto lg:max-h-[calc(100dvh-1.5rem)] lg:w-[430px] lg:shrink-0 lg:rounded-2xl"
      >
        <WorkItemDetail
          key={openId}
          id={openId}
          projects={data.projects}
          onSaved={put}
          onChanged={refresh}
          onOpenItem={setOpenId}
          onDeleted={() => {
            remove(openId);
            setOpenId(null);
          }}
          onClose={() => setOpenId(null)}
          milestones={
            <ItemMilestones
              itemId={openId}
              bundle={data.milestones}
              items={items}
              onOpen={(id) => {
                go({ tab: "milestones", milestone: id });
              }}
            />
          }
        />
      </aside>
    </>
  );

  const nav = (
    <nav ref={tabsRef} role="tablist" aria-label="Sections" className={cn(all && "-mx-1 flex items-center gap-1 overflow-x-auto overflow-y-hidden px-1 shadow-[inset_0_-1px_0_color-mix(in_oklab,var(--color-ion)_12%,transparent)]")}>
      {sections.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={t.active}
          onClick={() => go({ tab: t.id, module: null, cycle: null, milestone: null })}
          className={cn(
            "flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] transition",
            t.active ? "border-plasma text-ink" : "border-transparent text-ink-faint hover:text-ink-dim",
          )}
        >
          <t.icon className={cn("size-3.5", t.active && "text-plasma")} />
          {t.label}
          {t.count != null && t.count > 0 && <span className="font-mono text-[11px] tabular-nums text-ink-faint">{t.count}</span>}
        </button>
      ))}
    </nav>
  );

  const filterSelects = (
    <>
      {!openCycle && data.cycles.length > 0 && (
        <select value={cycle} onChange={(e) => setCycle(e.target.value)} aria-label="Cycle" className={cn("wk-filter", cycle && "set")}>
          <option value="">Cycle: any</option>
          {currentCycles.size > 0 && <option value="current">Cycle: current</option>}
          <option value="none">Cycle: none</option>
          {data.cycles.map((c) => (
            <option key={c.id} value={c.id}>
              Cycle: {c.name}
            </option>
          ))}
        </select>
      )}
      {allLabels.length > 0 && (
        <select value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Label" className={cn("wk-filter", label && "set")}>
          <option value="">Labels: any</option>
          {allLabels.map((l) => (
            <option key={l} value={l}>
              Label: {l}
            </option>
          ))}
        </select>
      )}
      {!projectId && (
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project" className={cn("wk-filter", project && "set")}>
          <option value="">Project: all</option>
          <option value="none">Project: none</option>
          {data.projects.map((p) => (
            <option key={p.id} value={p.id}>
              Project: {p.key && p.key !== p.name ? `${p.key} · ` : ""}
              {p.name}
            </option>
          ))}
        </select>
      )}
      {milestones.length > 0 && (
        <select
          value={milestone}
          onChange={(e) => setMilestone(e.target.value)}
          aria-label="Milestone"
          className={cn("wk-filter", milestone && "set")}
          title="Items in a milestone's scope: its modules, single items and nested milestones"
        >
          <option value="">Milestone: any</option>
          {milestones
            .filter((m) => m.status !== "cancelled" && (m.status !== "done" || m.id === milestone))
            .map((m) => (
              <option key={m.id} value={m.id}>
                Milestone: {m.name}
              </option>
            ))}
        </select>
      )}
      {!openModule && data.features.length > 0 && (
        <select value={feature} onChange={(e) => setFeature(e.target.value)} aria-label="Module" className={cn("wk-filter", feature && "set")}>
          <option value="">Module: any</option>
          <option value="none">Module: none</option>
          {liveFeatures.map((f) => (
            <option key={f.id} value={f.id}>
              Module: {f.name}
            </option>
          ))}
        </select>
      )}
    </>
  );

  const lateOnly = (cls: string) =>
    (lateShown > 0 || only === "late") && (
      <button type="button" className={cn(cls, only === "late" && "on set")} aria-pressed={only === "late"} onClick={() => setOnly(only === "late" ? "" : "late")}>
        Late only · {lateShown}
      </button>
    );

  return (
    <WorkLiveProvider refresh={refresh} bundle={data.milestones} items={items} features={data.features}>
      <div className="flex flex-col gap-4">
        {all ? <Head head={header} onNew={() => setCreating(true)} /> : <Header head={header} late={late} onLate={showLate} onNeedsYou={() => openPanel("needs")} />}

        {all ? (
          nav
        ) : (
          <div className="pj-tabs">
            {nav}
            <Link href={`/m/ask?q=${encodeURIComponent(header.askQuery)}`} className="wk-btn" title={`${header.askLabel}: a cited answer over everything linked here`}>
              <Sparkles className="size-3.5 text-ion" />
              Ask
            </Link>
            <button type="button" onClick={() => setCreating(true)} className="wk-btn primary">
              <Plus className="size-3.5 text-plasma" />
              New item <kbd className="wk-kbd">C</kbd>
            </button>
          </div>
        )}

        {tab === "overview" && overview && (
          <Beside drawer={drawer}>
            <Overview
              data={live}
              projectId={projectId}
              stats={milestoneStats}
              panels={overview}
              panel={panel}
              onPanel={openPanel}
              onOpen={setOpenId}
              onStep={onStep}
              onLate={showLate}
              onTab={(to) => go({ tab: to, module: null, cycle: null, milestone: null })}
              onOpenModule={(id) => go({ tab: "modules", module: id })}
              onOpenCycle={(id) => go({ tab: "cycles", cycle: id })}
              onOpenMilestone={(id) => go({ tab: "milestones", milestone: id })}
            />
          </Beside>
        )}
        {tab === "docs" && docs?.node}
        {tab === "decisions" && decisions?.node}

        {tab === "modules" &&
          !openModule &&
          (all ? (
            <AllModules features={data.features} items={items} projects={data.projects} onOpen={(id) => go({ module: id })} />
          ) : (
            <ModulesView features={data.features} items={items} projects={data.projects} projectId={projectId} onOpen={(id) => go({ module: id })} />
          ))}
        {openModule && (
          <ModuleHeader
            f={openModule}
            items={items}
            project={data.projects.find((p) => p.id === openModule.projectId)}
            onBack={() => go({ module: null })}
            onDeleted={() => go({ module: null })}
          />
        )}

        {tab === "milestones" && !openMilestone && (
          <MilestonesView bundle={data.milestones} items={items} projects={data.projects} projectId={projectId} onOpen={(id) => go({ milestone: id })} />
        )}
        {openMilestone && (
          <Beside drawer={drawer}>
              <MilestonePage
                key={openMilestone.id}
                m={openMilestone}
                bundle={data.milestones}
                items={items}
                features={data.features}
                onBack={() => go({ milestone: null })}
                onOpenItem={setOpenId}
                onOpenModule={(id) => go({ tab: "modules", module: id })}
                onOpenMilestone={(id) => go({ milestone: id })}
              />
          </Beside>
        )}

        {tab === "cycles" && !openCycle && (
          <Beside drawer={drawer}>
            {all ? (
              <AllCycles cycles={data.cycles} items={items} blocked={data.blocked} projects={data.projects} onSelect={(id) => go({ cycle: id })} onOpenItem={setOpenId} />
            ) : (
              <CyclesView
                cycles={data.cycles}
                items={items}
                blocked={data.blocked}
                projectId={projectId}
                projects={data.projects}
                onSelect={(id) => go({ cycle: id })}
                onOpenItem={setOpenId}
                onMoveTo={onMoveTo}
              />
            )}
          </Beside>
        )}
        {openCycle && (
          <CycleHeader
            c={openCycle}
            items={items}
            blocked={data.blocked}
            next={nextCycleFor(data.cycles, openCycle)}
            onBack={() => go({ cycle: null })}
            onOpenItem={setOpenId}
          />
        )}

        {all && workSurface && !openModule && !openCycle && (
          <CycleStrip
            data={live}
            items={items}
            onOpenCycle={(id) => go({ tab: "cycles", cycle: id })}
            onOpenModule={(id) => go({ tab: "modules", module: id })}
            onOpenItem={setOpenId}
            onPlanCycle={() => go({ tab: "cycles" })}
          />
        )}
        {!all && workSurface && !openModule && !openCycle && (
          <CycleLine
            data={data}
            projectId={projectId}
            items={items}
            blockedOnly={only === "blocked"}
            onBlocked={() => {
              setOnly(only === "blocked" ? "" : "blocked");
              if (tab !== "items") go({ tab: "items" });
            }}
            onOpenCycle={(id) => go({ tab: "cycles", cycle: id })}
            onCycles={() => go({ tab: "cycles" })}
          />
        )}

        {workSurface && (
          <>
            {tab === "items" && (
              <SavedViews views={data.views} current={currentFilters} projectId={projectId ?? null} onApply={applyView} onChanged={refresh} />
            )}

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="wk-tabs overflow-x-auto" role="tablist" aria-label="Views">
                {viewTabs.map((v) => (
                  <button key={v.id} type="button" role="tab" aria-selected={view === v.id} onClick={() => pickView(v.id)} title={HINT[v.id]}>
                    <v.icon className="size-3.5" />
                    {v.label}
                  </button>
                ))}
              </div>
              {showFilters && (
                <>
                  <label className={cn("wk-filter flex items-center gap-1.5 !cursor-text", q && "set")}>
                    <Search className="size-3.5 text-ink-faint" />
                    <input
                      value={q}
                      onChange={(e) => setQ(e.target.value)}
                      placeholder="Filter…"
                      aria-label="Filter items"
                      className="w-24 bg-transparent text-xs text-ink outline-none placeholder:text-ink-faint focus:w-36"
                    />
                    {q && (
                      <button type="button" onClick={() => setQ("")} aria-label="Clear filter">
                        <X className="size-3 text-ink-faint" />
                      </button>
                    )}
                  </label>
                  {all ? (
                    <>
                      {filterSelects}
                      {lateOnly("wk-filter")}
                      {view === "board" && (
                        <button
                          type="button"
                          onClick={() => pickDensity(compact ? "short" : "line")}
                          aria-pressed={compact}
                          title={compact ? "Comfortable cards" : "Compact cards — one row per item"}
                          className={cn("wk-filter inline-flex items-center gap-1.5", compact && "set")}
                        >
                          <Rows3 className="size-3.5" /> Compact
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button type="button" className={cn("pj-pill pj-more", setFilters > 0 && "set")} aria-expanded={moreFilters} onClick={() => setMoreFilters(!moreFilters)}>
                        <SlidersHorizontal className="size-3" /> More filters{setFilters > 0 && ` · ${setFilters}`}
                      </button>
                      {view === "list" && (
                        <select value={groupBy} onChange={(e) => pickGroup(e.target.value as GroupBy)} aria-label="Group" className="pj-pill pj-more">
                          {GROUPS.map((g) => (
                            <option key={g.id} value={g.id}>
                              Group: {g.label}
                            </option>
                          ))}
                        </select>
                      )}
                      {lateOnly("pj-pill late pj-more")}
                    </>
                  )}
                  {only === "blocked" && (
                    <button type="button" className="pj-pill late pj-more on" aria-pressed onClick={() => setOnly("")} title="Show every item again">
                      Blocked only · {shown.length}
                    </button>
                  )}
                </>
              )}
              {all && (
                <span className="ml-auto font-mono text-[11px] uppercase tracking-[0.14em] text-ink-faint">
                  {HINT_ALL[view]} · <span className="tabular-nums">{shown.filter((t) => !isClosed(t.status)).length}</span> open
                </span>
              )}
            </div>

            {!all && showFilters && moreFilters && (
              <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="More filters">
                <>
                  {filterSelects}
                  <select value={density} onChange={(e) => pickDensity(e.target.value as Density)} aria-label="Cards" className={cn("wk-filter", density !== "short" && "set")}>
                    {DENSITIES.map((d) => (
                      <option key={d.id} value={d.id}>
                        Cards: {d.label}
                      </option>
                    ))}
                  </select>
                  {setFilters > 0 && (
                    <button type="button" className="pj-btn" onClick={() => applyView({ q, only })}>
                      Clear filters
                    </button>
                  )}
                </>
              </div>
            )}

            <Beside drawer={drawer}>
                {view === "board" && (
                  <Board items={shown} all={items} flags={flags} selectedId={openId} onOpen={setOpenId} onMove={onMove} {...(all ? { compact } : { onStep, density, moduleNames })} />
                )}
                {view === "list" && all && <AllList items={shown} data={live} flags={flags} showProject selectedId={openId} onOpen={setOpenId} />}
                {view === "list" && !all && (
                  <ListView
                    items={shown}
                    data={live}
                    flags={flags}
                    groupBy={groupBy}
                    detailed={density === "full"}
                    showProject={false}
                    selectedId={openId}
                    onOpen={setOpenId}
                    onStep={onStep}
                  />
                )}
                {view === "calendar" && <CalendarView items={shown} onOpen={setOpenId} onSchedule={onSchedule} />}
                {view === "timeline" && (
                  <Timeline
                    items={shown}
                    features={projectId ? data.features : data.features.filter((f) => f.status !== "shipped")}
                    projects={data.projects}
                    deps={data.deps}
                    byFeature={!!projectId}
                    selectedId={openId}
                    onOpen={setOpenId}
                    onSchedule={onSchedule}
                    onOpenModule={(id) => go({ tab: "modules", module: id })}
                    milestones={milestoneMarks}
                    onOpenMilestone={(id) => go({ tab: "milestones", milestone: id })}
                  />
                )}
                {view === "mywork" && <MyWork data={live} flags={flags} selectedId={openId} onOpen={setOpenId} />}
            </Beside>
          </>
        )}

        <QuickCreate
          open={creating}
          onClose={() => setCreating(false)}
          onCreated={(row) => {
            put(row);
            setOpenId(row.id);
          }}
          data={live}
          projectId={projectId}
          featureId={featureForNew}
          cycleId={openCycle?.id ?? null}
        />

        {planeOpen && <PlaneImport onClose={() => setPlaneOpen(false)} />}
      </div>
    </WorkLiveProvider>
  );
}

/** A screen with the item drawer docked on its right. */
function Beside({ drawer, children }: { drawer: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-start gap-4">
      <div className="min-w-0 flex-1">{children}</div>
      {drawer}
    </div>
  );
}

// ── saved views ────────────────────────────────────────────────────────────

const FILTER_KEYS = ["q", "label", "project", "feature", "cycle", "milestone", "only"] as const;
const sameFilters = (a: WorkViewFilters, b: WorkViewFilters) =>
  FILTER_KEYS.every((k) => (a[k] ?? "") === (b[k] ?? "")) && (!b.layout || a.layout === b.layout);

/** Named filter sets: a chip per view restores its filters and layout; "save view" names the current ones. */
function SavedViews({
  views,
  current,
  projectId,
  onApply,
  onChanged,
}: {
  views: SavedView[];
  current: WorkViewFilters;
  projectId: string | null;
  onApply: (f: WorkViewFilters) => void;
  onChanged: () => void;
}) {
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [pending, start] = useTransition();
  const filtered = FILTER_KEYS.some((k) => current[k]);
  const active = views.find((v) => sameFilters(current, v.filters));
  if (!views.length && !filtered) return null;

  const save = () =>
    start(async () => {
      if (!name.trim()) return;
      const r = await act(() => saveWorkView(projectId, name, current), { failed: "Couldn't save the view" });
      if (!r.ok) return;
      setName("");
      setNaming(false);
      onChanged();
    });

  const on = { color: "var(--color-plasma)", borderColor: "color-mix(in oklab, var(--color-plasma) 45%, transparent)" };
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Saved views">
      <Bookmark className="size-3.5 text-ink-faint" />
      <button type="button" onClick={() => onApply({ layout: current.layout })} className="wk-chip transition hover:text-ink" style={!filtered ? on : undefined}>
        Everything
      </button>
      {views.map((v) => (
        <span key={v.id} className="wk-chip group !pr-1" style={active?.id === v.id ? on : undefined}>
          <button type="button" onClick={() => onApply(v.filters)} className="transition hover:text-ink">
            {v.name}
          </button>
          <button
            type="button"
            aria-label={`Delete view ${v.name}`}
            title="Delete this view"
            onClick={() =>
              start(async () => {
                const r = await act(() => deleteWorkView(v.id), { failed: "Couldn't delete the view" });
                if (!r.ok) return;
                onChanged();
              })
            }
            className="rounded-full p-0.5 text-ink-faint opacity-0 transition group-hover:opacity-100 hover:text-flare focus-visible:opacity-100"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
      {filtered && !active && !naming && (
        <button type="button" onClick={() => setNaming(true)} className="wk-chip border-dashed transition hover:text-ink">
          <Plus className="size-3" /> Save view
        </button>
      )}
      {naming && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          className="flex items-center gap-1"
        >
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setNaming(false)}
            placeholder="View name…"
            aria-label="View name"
            maxLength={60}
            className="wk-chip w-36 bg-transparent text-ink outline-none placeholder:text-ink-faint focus:border-plasma/50"
          />
          <button type="submit" disabled={pending || !name.trim()} className="wk-chip disabled:opacity-40" style={on}>
            Save
          </button>
        </form>
      )}
    </div>
  );
}
