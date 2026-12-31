"use client";

import Link from "next/link";
import { useMemo, useState, useTransition, type ReactNode } from "react";
import { useWorkRefresh } from "./work-live";
import { ArrowLeft, Bot, Diamond, Pencil, Sparkles, Trash2 } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act, done, errorText } from "@/core/ui/feedback";
import { nearDate } from "@/core/ui/time";
import { Markdown } from "@/core/ui/Markdown";
import { useNow } from "@/core/ui/useNow";
import { createFeature, deleteFeature, updateFeature } from "@/modules/projects/features-actions";
import type { FeatureStatus } from "@/modules/projects/schema";
import { delegateFeatureAction } from "../actions";
import type { WorkItem } from "../core";
import type { WorkFeature, WorkProject } from "../queries";
import { BOARD_STATUSES, STATUS_META } from "../states";
import { moduleStats, modulePct, moduleUnit, unitNote, type ModuleStats } from "../stats";
import { dateInput } from "./CyclePanel";
import { addDays, daysBetween, daysLate, plural, SidePanel, SpanBar, spanOf, weekStart, type Span } from "./pj-kit";

const DAY = 86_400_000;

export const FEATURE_META: Record<FeatureStatus, { label: string; color: string }> = {
  planned: { label: "Planned", color: "var(--color-ink-faint)" },
  active: { label: "Active", color: "var(--color-solar)" },
  paused: { label: "Paused", color: "var(--color-ink-faint)" },
  shipped: { label: "Shipped", color: "var(--color-plasma)" },
  cancelled: { label: "Cancelled", color: "var(--color-ink-faint)" },
};
const FEATURE_STATUSES = Object.keys(FEATURE_META) as FeatureStatus[];

export { moduleStats, modulePct, type ModuleStats };

/** Done first, so the bar reads left-to-right like every other progress bar. */
const BAR_ORDER = [...BOARD_STATUSES].reverse();

/** One bar, one segment per state — how the module's work is spread, not just % done. */
export function StateBar({ s, className }: { s?: ModuleStats; className?: string }) {
  const total = s ? BOARD_STATUSES.reduce((n, st) => n + s.by[st], 0) : 0;
  return (
    <div
      className={cn("wk-bar", className)}
      role="img"
      aria-label={s ? BOARD_STATUSES.map((st) => `${s.by[st]} ${STATUS_META[st].label}`).join(", ") : "No items"}
    >
      {total > 0 &&
        BAR_ORDER.filter((st) => s!.by[st] > 0).map((st) => (
          <b
            key={st}
            style={{ width: `${(s!.by[st] / total) * 100}%`, background: STATUS_META[st].color, opacity: st === "done" ? 1 : 0.75 }}
            title={`${s!.by[st]} ${STATUS_META[st].label}`}
          />
        ))}
    </div>
  );
}

const isLate = (f: WorkFeature, now: number) =>
  !!f.targetAt && f.status !== "shipped" && f.status !== "cancelled" && +new Date(f.targetAt) + DAY < now;

export function StatusChip({ status }: { status: FeatureStatus }) {
  return (
    <span className="wk-chip !px-2 !py-px !text-[11px]" style={{ color: FEATURE_META[status].color }}>
      <i className="dot" />
      {FEATURE_META[status].label}
    </span>
  );
}

export function ModuleGlyph({ status, size = 14 }: { status: FeatureStatus; size?: number }) {
  return <Diamond className="shrink-0" style={{ width: size, height: size, color: FEATURE_META[status].color }} fill="currentColor" fillOpacity={status === "shipped" ? 0.9 : 0.25} aria-hidden />;
}

type Tab = "open" | "shipped";
const isOver = (f: WorkFeature) => f.status === "shipped" || f.status === "cancelled";
const noon = (v: string) => (v ? new Date(`${v}T12:00:00`) : null);
const byTarget = (a: WorkFeature, b: WorkFeature) =>
  (a.targetAt ? +new Date(a.targetAt) : Infinity) - (b.targetAt ? +new Date(b.targetAt) : Infinity) || a.sortOrder - b.sortOrder;

/** The weeks the open modules cover: up to twelve back, as far ahead as they go, in steps of four. */
function moduleSpan(list: WorkFeature[], now: number) {
  const starts = list.flatMap((f) => (f.startAt ? [+new Date(f.startAt)] : f.targetAt ? [+new Date(f.targetAt) - 7 * DAY] : []));
  const ends = list.flatMap((f) => (f.targetAt ? [+new Date(f.targetAt)] : []));
  const from = weekStart(Math.max(now - 84 * DAY, Math.min(now - 14 * DAY, ...starts)));
  // About five weeks ahead: a module that ends later runs to the edge, and its date is beside it.
  const to = Math.min(now + 35 * DAY, Math.max(now + 28 * DAY, ...ends));
  return spanOf(from, Math.ceil(daysBetween(from, new Date(to)) / 7) * 7, now);
}

/** One module on one line: open items, its dates against today, and the button for its next step. */
function ModuleRow({ f, s, span, now, onOpen, onDate }: { f: WorkFeature; s?: ModuleStats; span: Span; now: number; onOpen: () => void; onDate: (at: Date) => void }) {
  const [dating, setDating] = useState(false);
  const late = isLate(f, now);
  const day = (d: Date | null) => (d ? nearDate(d) : "");
  const ask = !isOver(f) && (late || !f.targetAt);
  return (
    <div className="pj-mod pj-hover">
      <button type="button" className="pj-title" dir="auto" onClick={onOpen} title={`${f.name} · ${FEATURE_META[f.status].label} · ${s?.closed ?? 0} of ${s?.total ?? 0} items closed`}>
        {f.name}
        {f.status === "paused" && <span className="text-ink-faint"> · paused</span>}
      </button>
      <span className="open tabular-nums">{s?.open ?? 0}</span>
      <div className="pj-track">
        {f.targetAt && <SpanBar span={span} startAt={f.startAt} endAt={f.targetAt} done={s?.closed ?? 0} total={s?.total ?? 0} now={isOver(f) ? 0 : now} />}
        <u style={{ left: `${span.today}%` }} aria-hidden />
      </div>
      {dating ? (
        <input
          type="date"
          autoFocus
          aria-label={`New date for ${f.name}`}
          className="pj-date"
          defaultValue={dateInput(new Date(Math.max(now, f.targetAt ? +new Date(f.targetAt) : 0)))}
          onKeyDown={(e) => {
            const el = e.currentTarget;
            if (e.key === "Escape") el.value = el.defaultValue;
            if (e.key === "Enter") el.dataset.save = "1";
            if (e.key === "Escape" || e.key === "Enter") el.blur();
          }}
          onBlur={(e) => {
            // The field opens on a suggested date: leaving it as it was saves nothing, Enter takes it.
            const el = e.currentTarget;
            const at = el.dataset.save || el.value !== el.defaultValue ? noon(el.value) : null;
            setDating(false);
            if (at && (!f.targetAt || dateInput(at) !== dateInput(f.targetAt))) onDate(at);
          }}
        />
      ) : (
        <span className={cn("whitespace-nowrap tabular-nums", late && "pj-late")}>
          {f.status === "shipped" ? day(f.shippedAt ?? f.targetAt) : late ? `${plural(daysLate(f.targetAt!, now), "day")} late` : day(f.targetAt) || "no date"}
        </span>
      )}
      <button type="button" className="pj-btn pj-step" onClick={() => (ask ? setDating(true) : onOpen())} aria-label={`${ask ? "Set the date of" : "Open"} ${f.name}`}>
        {ask ? (late ? "New date" : "Set date") : "Open"}
      </button>
    </div>
  );
}

/** Every late module with its date, and one field that sets them all. */
function MoveLate({ late, now, onSave, onClose }: { late: WorkFeature[]; now: number; onSave: (dates: { f: WorkFeature; at: Date }[]) => void; onClose: () => void }) {
  const [dates, setDates] = useState<Record<string, string>>({});
  const set = late.flatMap((f) => {
    const at = noon(dates[f.id] ?? "");
    return at ? [{ f, at }] : [];
  });
  return (
    <SidePanel title="Move late dates" onClose={onClose}>
      <label className="flex items-center gap-3 text-[14px] text-ink">
        <span className="flex-1">Same date for all {late.length}</span>
        <input type="date" className="pj-date" min={dateInput(new Date(now))} onChange={(e) => setDates(Object.fromEntries(late.map((f) => [f.id, e.target.value])))} />
      </label>
      <ul className="flex flex-col">
        {late.map((f) => (
          <li key={f.id} className="flex items-center gap-3 border-t border-ink/8 py-2 text-[14px] text-ink">
            <span className="min-w-0 flex-1 truncate" dir="auto" title={f.name}>
              {f.name}
            </span>
            <input type="date" aria-label={`New date for ${f.name}`} className="pj-date" value={dates[f.id] ?? dateInput(f.targetAt!)} onChange={(e) => setDates((d) => ({ ...d, [f.id]: e.target.value }))} />
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="wk-btn primary self-start"
        disabled={set.length === 0}
        onClick={() => {
          onSave(set);
          onClose();
        }}
      >
        {set.length ? `Move ${set.length}` : "Pick a date"}
      </button>
    </SidePanel>
  );
}

/**
 * Modules (features): the chunks of a project that ship together, one line
 * each — late ones first, their dates against today. Click one for its page.
 * Across projects (All work) the groups are the projects.
 */
export function ModulesView({
  features,
  items,
  projects,
  projectId,
  onOpen,
}: {
  features: WorkFeature[];
  items: WorkItem[];
  projects: WorkProject[];
  projectId?: string;
  onOpen: (id: string) => void;
}) {
  const refresh = useWorkRefresh();
  const now = useNow();
  const [pending, start] = useTransition();
  const [tab, setTab] = useState<Tab>("open");
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const [name, setName] = useState("");
  // A new date shows at once, until the reload brings the saved one.
  const [dated, setDated] = useState<Record<string, { at: Date; was: number }>>({});
  const stats = useMemo(() => moduleStats(items), [items]);

  const all = features.map((f) => (dated[f.id]?.was === +new Date(f.targetAt ?? 0) ? { ...f, targetAt: dated[f.id].at } : f)).sort(byTarget);
  const building = all.filter((f) => !isOver(f));
  const over = all.filter(isOver).sort((a, b) => +new Date(b.shippedAt ?? 0) - +new Date(a.shippedAt ?? 0) || byTarget(a, b));
  const openIn = (f: WorkFeature) => stats.get(f.id)?.open ?? 0;
  const live = building.filter((f) => openIn(f) > 0);
  const empty = building.filter((f) => openIn(f) === 0);
  const late = live.filter((f) => isLate(f, now));
  const span = moduleSpan(tab === "open" ? building : over, now);

  const setDatesOf = (list: { f: WorkFeature; at: Date }[]) => {
    const was = new Map(features.map((f) => [f.id, +new Date(f.targetAt ?? 0)]));
    setDated((d) => ({ ...d, ...Object.fromEntries(list.map(({ f, at }) => [f.id, { at, was: was.get(f.id) ?? 0 }])) }));
    start(async () => {
      const saved = await Promise.all(list.map(({ f, at }) => act(() => updateFeature(f.id, f.projectId, { targetAt: at }), { failed: `Couldn't move ${f.name}` })));
      const n = saved.filter((r) => r.ok).length;
      if (n) done(list.length === 1 ? `${list[0].f.name} moved to ${nearDate(list[0].at)}` : `Moved ${plural(n, "date")}`);
      if (n < list.length) setDated((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !list.some(({ f }, i) => f.id === id && !saved[i].ok))));
      refresh();
    });
  };

  type Group = { key: string; title: ReactNode; bad?: boolean; list: WorkFeature[] };
  const groups: Group[] = !projectId
    ? projects.map((p) => ({
        key: p.id,
        title: (
          <Link href={`/m/projects/${p.id}?tab=modules`} className="hover:text-plasma">
            {p.name}
          </Link>
        ),
        list: (tab === "open" ? live : over).filter((f) => f.projectId === p.id),
      }))
    : tab === "open"
      ? [
          { key: "late", title: "Late", bad: true, list: late },
          { key: "next", title: "Next", list: live.filter((f) => f.targetAt && !isLate(f, now)) },
          { key: "none", title: "No date", list: live.filter((f) => !f.targetAt) },
        ]
      : [
          { key: "shipped", title: "Shipped", list: over.filter((f) => f.status === "shipped") },
          { key: "cancelled", title: "Cancelled", list: over.filter((f) => f.status === "cancelled") },
        ];
  const shown = groups.filter((g) => g.list.length > 0);
  const row = (f: WorkFeature) => <ModuleRow key={f.id} f={f} s={stats.get(f.id)} span={span} now={now} onOpen={() => onOpen(f.id)} onDate={(at) => setDatesOf([{ f, at }])} />;

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="wk-tabs" role="tablist" aria-label="Which modules">
          <button type="button" role="tab" aria-selected={tab === "open"} onClick={() => setTab("open")}>
            Open {live.length}
          </button>
          <button type="button" role="tab" aria-selected={tab === "shipped"} onClick={() => setTab("shipped")}>
            Shipped
          </button>
        </div>
        <span className="flex-1" />
        {projectId && late.length > 0 && (
          <button type="button" className="wk-btn" onClick={() => setMoving(true)}>
            Move all late dates
          </button>
        )}
        {projectId && (
          <button type="button" onClick={() => setAdding((v) => !v)} className="wk-btn primary">
            New module
          </button>
        )}
      </div>

      {adding && projectId && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim()) return;
            start(async () => {
              const r = await act(() => createFeature(projectId, name), { failed: "Couldn't create the module" });
              if (!r.ok) return;
              const row = r.value;
              setName("");
              setAdding(false);
              refresh();
              if (row) onOpen(row.id);
            });
          }}
          className="glass flex items-center gap-2 rounded-2xl p-2.5 pl-3.5"
        >
          <ModuleGlyph status="planned" size={15} />
          <input
            autoFocus
            dir="auto"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setAdding(false)}
            placeholder="Module name — e.g. Offline sync"
            aria-label="Module name"
            disabled={pending}
            className="h-8 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint"
          />
          <button type="submit" disabled={pending || !name.trim()} className="wk-btn primary !py-1.5 text-xs">
            Add
          </button>
          <button type="button" onClick={() => setAdding(false)} className="wk-btn !py-1.5 text-xs">
            Cancel
          </button>
        </form>
      )}

      {shown.length === 0 ? (
        <p className="glass rounded-2xl px-5 py-8 text-center text-sm text-ink-faint">
          {features.length === 0
            ? "No modules yet. A module groups the items that ship together — add one, then file items into it."
            : tab === "open"
              ? "No module has open items."
              : "Nothing shipped yet."}
        </p>
      ) : (
        <section className="glass overflow-hidden rounded-2xl pt-1.5 pb-2" aria-label="Modules">
          <div className="pj-mod head">
            <span>Module</span>
            <span>Open</span>
            <span className="relative h-[18px]">
              {Array.from({ length: span.days / 28 }, (_, i) => (
                <span key={i} className="absolute whitespace-nowrap" style={{ left: `${((i * 28) / span.days) * 100}%` }}>
                  {nearDate(addDays(span.from, i * 28))}
                </span>
              ))}
            </span>
            <span>{tab === "open" ? "Ships" : "Shipped"}</span>
            <span />
          </div>
          {shown.map((g) => (
            <div key={g.key}>
              <h3 className="pj-group">
                <b className={cn(g.bad && "pj-late")}>{g.title}</b>
                <span>{g.list.length}</span>
              </h3>
              {g.list.map(row)}
            </div>
          ))}
        </section>
      )}

      {tab === "open" && empty.length > 0 && (
        <>
          <div className="glass pj-line">
            <b>{empty.length === 1 ? "1 module has nothing open" : `${empty.length} modules have nothing open`}</b>
            <span className="flex-1" />
            <button type="button" className="wk-btn" aria-expanded={showEmpty} onClick={() => setShowEmpty((v) => !v)}>
              {showEmpty ? "Hide" : "Show"}
            </button>
          </div>
          {showEmpty && <section className="glass overflow-hidden rounded-2xl py-1.5">{empty.map(row)}</section>}
        </>
      )}
      {moving && <MoveLate late={late} now={now} onSave={setDatesOf} onClose={() => setMoving(false)} />}
    </div>
  );
}

/**
 * Items done over time against total scope — scope stepping up mid-way is
 * visible as the top line rising, the way Plane's module chart reads.
 */
function BurnUp({ items, from, to, height = 150 }: { items: WorkItem[]; from: number; to: number; height?: number }) {
  const scope = items.filter((t) => t.status !== "cancelled");
  const days = Math.max(1, Math.round((to - from) / DAY));
  const step = Math.max(1, Math.ceil(days / 60));
  const pts: { total: number; done: number }[] = [];
  for (let d = 0; d <= days; d += step) {
    const end = from + (d + 1) * DAY;
    pts.push({
      total: scope.filter((t) => +new Date(t.createdAt) < end).length,
      done: scope.filter((t) => t.status === "done" && t.completedAt && +new Date(t.completedAt) < end).length,
    });
  }
  if (pts.length < 2)
    return (
      <div style={{ height }} className="grid place-items-center rounded-lg border border-dashed border-ion/15 text-xs text-ink-faint">
        The chart fills in as days pass.
      </div>
    );
  const W = 300;
  const H = height;
  const top = Math.max(1, ...pts.map((p) => p.total));
  const x = (i: number) => (i / (pts.length - 1)) * W;
  const y = (v: number) => 4 + (1 - v / top) * (H - 8);
  const line = (k: "total" | "done") => pts.map((p, i) => `${x(i).toFixed(1)},${y(p[k]).toFixed(1)}`).join(" ");
  const last = pts[pts.length - 1];
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      style={{ height }}
      className="block w-full overflow-visible"
      role="img"
      aria-label={`${last.done} of ${last.total} done`}
    >
      {[0.25, 0.5, 0.75].map((f) => (
        <line
          key={f}
          x1="0"
          x2={W}
          y1={4 + f * (H - 8)}
          y2={4 + f * (H - 8)}
          stroke="color-mix(in oklab, var(--color-ion) 10%, transparent)"
          strokeWidth="1"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      <polyline
        points={line("total")}
        fill="none"
        stroke="color-mix(in oklab, var(--color-ink) 30%, transparent)"
        strokeWidth="1.3"
        strokeDasharray="3 3"
        vectorEffect="non-scaling-stroke"
      />
      <polygon points={`0,${H} ${line("done")} ${W},${H}`} fill="color-mix(in oklab, var(--color-plasma) 14%, transparent)" />
      <polyline points={line("done")} fill="none" stroke="var(--color-plasma)" strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <circle cx={W} cy={y(last.done)} r="3" fill="var(--color-plasma)" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/**
 * A module's page header: editable name, inline properties (state, start,
 * target), a markdown description, progress with a burn-up, and hand-off to
 * the Workbench. Its items render below.
 */
export function ModuleHeader({
  f,
  items,
  project,
  onBack,
  onDeleted,
}: {
  f: WorkFeature;
  items: WorkItem[];
  project?: WorkProject;
  onBack: () => void;
  onDeleted: () => void;
}) {
  const refresh = useWorkRefresh();
  const now = useNow();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [armed, setArmed] = useState<"delete" | "run" | null>(null);
  const [editingDesc, setEditingDesc] = useState(false);
  const [name, setName] = useState(f.name);
  const [desc, setDesc] = useState(f.description ?? "");
  const [seed, setSeed] = useState(f);
  if (seed !== f) {
    setSeed(f);
    setName(f.name);
    setDesc(f.description ?? "");
  }
  const mine = useMemo(() => items.filter((t) => t.featureRef === `features:${f.id}`), [items, f.id]);
  const s = moduleStats(mine).get(f.id);
  const pct = modulePct(s);
  const late = isLate(f, now);
  const from = f.startAt ? +new Date(f.startAt) : Math.min(now, ...mine.map((t) => +new Date(t.createdAt)));
  const to = Math.min(now, f.targetAt ? Math.max(+new Date(f.targetAt), from + DAY) : now);
  const askQuery = `The "${f.name}" module${project ? ` of ${project.name}` : ""} — what's left, what's at risk, and what should happen next?`;

  const run = <T,>(fn: () => Promise<T>, after?: (r: T) => void) =>
    start(async () => {
      setError(null);
      try {
        // Not `after?.(await fn())`: an optional call skips its arguments when
        // `after` is absent, so the action itself would never run.
        const r = await fn();
        after?.(r);
        refresh();
      } catch (e) {
        setError(errorText(e));
      }
    });
  const arm = (k: "delete" | "run") => {
    setArmed(k);
    setTimeout(() => setArmed((a) => (a === k ? null : a)), 4000);
  };
  const save = (patch: Parameters<typeof updateFeature>[2], saved?: string) =>
    run(() => updateFeature(f.id, f.projectId, patch), saved ? () => done(saved) : undefined);
  const day = (v: string) => (v ? new Date(`${v}T12:00:00`) : null);

  return (
    <section aria-label={f.name} className={cn("glass flex flex-col gap-4 rounded-2xl p-5", pending && "opacity-70")}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <button type="button" onClick={onBack} className="wk-btn !px-2 !py-1 text-xs" aria-label="Back to modules">
          <ArrowLeft className="size-3.5" /> Modules
        </button>
        <ModuleGlyph status={f.status} size={16} />
        <input
          dir="auto"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() && name.trim() !== f.name && save({ name }, "Module renamed")}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          aria-label="Module name"
          size={Math.max(8, Math.min(48, name.length + 1))}
          className="min-w-0 max-w-full rounded-lg bg-transparent px-1 font-display text-[22px] leading-tight text-ink outline-none transition hover:bg-ink/4 focus:bg-ink/6"
        />
        <StatusChip status={f.status} />
        {late && (
          <span className="wk-chip" style={{ color: "var(--color-flare)" }}>
            <i className="dot" />
            past target
          </span>
        )}
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          <Link href={`/m/ask?q=${encodeURIComponent(askQuery)}`} className="wk-btn !py-1 text-xs">
            <Sparkles className="size-3.5 text-ion" /> Ask about this module
          </Link>
          {(s?.open ?? 0) > 0 && (
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                armed === "run"
                  ? run(
                      () => delegateFeatureAction(f.id),
                      (wb) => {
                        setArmed(null);
                        done("Handed to Workbench", { href: `/m/workbench/${wb.id}` });
                      },
                    )
                  : arm("run")
              }
              className="wk-btn violet !py-1 text-xs"
              title="One run takes all the module's open items; they move to In review when it finishes"
            >
              <Bot className="size-3.5" />
              {armed === "run" ? `Click again to hand ${s!.open} over` : "Delegate"}
            </button>
          )}
          <button
            type="button"
            disabled={pending}
            onClick={() => (armed === "delete" ? run(() => deleteFeature(f.id, f.projectId), onDeleted) : arm("delete"))}
            className={cn("wk-btn !py-1 text-xs", armed === "delete" ? "!border-flare/50 text-flare" : "!px-2 text-ink-faint hover:text-flare")}
            title="Delete module (its items stay in the project)"
            aria-label={`Delete ${f.name}`}
          >
            <Trash2 className="size-3.5" />
            {armed === "delete" && "Click again to delete"}
          </button>
        </span>
      </header>

      <div className="grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(260px,0.9fr)_minmax(0,1.5fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <dl className="wk-props">
            <dt>State</dt>
            <dd>
              <select value={f.status} onChange={(e) => save({ status: e.target.value as FeatureStatus })} aria-label="Module state" className="wk-inline">
                {FEATURE_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {FEATURE_META[st].label}
                  </option>
                ))}
              </select>
            </dd>
            <dt>Start</dt>
            <dd>
              <input
                type="date"
                value={f.startAt ? dateInput(f.startAt) : ""}
                onChange={(e) => save({ startAt: day(e.target.value) })}
                aria-label="Start date"
                className="wk-inline"
              />
            </dd>
            <dt>Target</dt>
            <dd>
              <input
                type="date"
                value={f.targetAt ? dateInput(f.targetAt) : ""}
                onChange={(e) => save({ targetAt: day(e.target.value) })}
                aria-label="Target date"
                className={cn("wk-inline", late && "!text-flare")}
              />
            </dd>
            {project && (
              <>
                <dt>Project</dt>
                <dd>
                  <Link href={`/m/projects/${project.id}?tab=modules`} className="truncate text-ink-dim transition hover:text-ink">
                    {project.name}
                  </Link>
                </dd>
              </>
            )}
            <dt>Items</dt>
            <dd className="tabular-nums text-ink-dim">
              {s?.open ?? 0} open · {s?.closed ?? 0} done{s && moduleUnit(s) === "pts" ? ` · ${s.pointsDone}/${s.points} pts` : ""}
            </dd>
          </dl>

          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <h3 className="wk-sec-h">Description</h3>
              {!editingDesc && desc && (
                <button
                  type="button"
                  onClick={() => setEditingDesc(true)}
                  className="ml-auto inline-flex items-center gap-1 text-xs text-ink-faint transition hover:text-ink"
                >
                  <Pencil className="size-3" /> Edit
                </button>
              )}
            </div>
            {editingDesc ? (
              <textarea
                autoFocus
                dir="auto"
                value={desc}
                onChange={(e) => setDesc(e.target.value)}
                onBlur={() => {
                  setEditingDesc(false);
                  if (desc.trim() !== (f.description ?? "").trim()) save({ description: desc }, "Description saved");
                }}
                onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
                placeholder="What ships in this module, and when it counts as done… (markdown)"
                aria-label="Description"
                className="max-h-[50vh] min-h-28 w-full resize-y rounded-lg bg-ink/4 px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink-dim outline-none placeholder:text-ink-faint focus:bg-ink/6"
              />
            ) : desc ? (
              <div className="max-h-[36vh] cursor-text overflow-y-auto [&_p]:!text-[13px]" onDoubleClick={() => setEditingDesc(true)} title="Double-click to edit">
                <Markdown>{desc}</Markdown>
              </div>
            ) : (
              <button type="button" onClick={() => setEditingDesc(true)} className="text-[13px] text-ink-faint transition hover:text-ink-dim">
                Add a description — what ships, and when it counts as done…
              </button>
            )}
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <div>
            <div className="mb-2 flex items-baseline gap-2.5">
              <span className="font-display text-[44px] leading-none tabular-nums text-ink">{s?.total ? `${pct}%` : "—"}</span>
              <span className="text-[13px] tabular-nums text-ink-dim">
                {moduleUnit(s) === "pts" ? `of ${s!.points} pts done` : `of ${s?.total ?? 0} items done`}
              </span>
            </div>
            {s?.total ? <p className="-mt-1 mb-2 text-xs text-ink-faint">{unitNote(moduleUnit(s), s.total, s.total - s.estimated)}</p> : null}
            <StateBar s={s} className="!h-2.5" />
            <div className="mt-[7px] flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-ink-dim">
              {BAR_ORDER.filter((st) => (s?.by[st] ?? 0) > 0).map((st) => (
                <span key={st} className="inline-flex items-center gap-[5px]">
                  <i className="inline-block size-2 rounded-[2px]" style={{ background: STATUS_META[st].color }} />
                  {s!.by[st]} {STATUS_META[st].label.toLowerCase()}
                </span>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 flex items-center gap-3 text-xs text-ink-faint">
              <span className="wk-sec-h">Burn-up</span>
              <span className="ml-auto inline-flex items-center gap-1.5">
                <i className="inline-block h-0.5 w-3.5 rounded bg-plasma" /> done
              </span>
              <span className="inline-flex items-center gap-1.5">
                <i className="inline-block w-3.5 border-t border-dashed border-ink/35" /> scope
              </span>
            </div>
            <BurnUp items={mine} from={from} to={to} />
            <div className="mt-1.5 flex justify-between font-mono text-[11px] tabular-nums text-ink-faint">
              <span>{nearDate(new Date(from))}</span>
              <span>{to >= now - DAY ? "today" : nearDate(new Date(to))}</span>
            </div>
          </div>
        </div>
      </div>
      {error && <p className="text-xs text-flare">{error}</p>}
    </section>
  );
}
