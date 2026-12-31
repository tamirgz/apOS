"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { shortDate } from "@/core/ui/time";
import { useNow } from "@/core/ui/useNow";
import type { FeatureStatus } from "@/modules/projects/schema";
import type { WorkItem } from "../../core";
import type { WorkFeature, WorkProject } from "../../queries";
import { BOARD_STATUSES, STATUS_META } from "../../states";
import { modulePct, moduleStats, moduleUnit, unitNote, type ModuleStats } from "../../stats";
import { ModuleGlyph, StateBar, StatusChip } from "../ModulesView";

const DAY = 86_400_000;

const isLate = (f: WorkFeature, now: number) =>
  !!f.targetAt && f.status !== "shipped" && f.status !== "cancelled" && +new Date(f.targetAt) + DAY < now;

function DateSpan({ f }: { f: WorkFeature }) {
  const now = useNow();
  if (!f.startAt && !f.targetAt) return <span className="font-mono text-[11px] text-ink-faint/70">no dates</span>;
  const late = isLate(f, now);
  return (
    <span className={cn("inline-flex items-center gap-1 font-mono text-[11px] tabular-nums", late ? "text-flare" : "text-ink-faint")}>
      {f.startAt ? shortDate(f.startAt) : "—"}
      <ArrowRight className="size-2.5" />
      {f.targetAt ? shortDate(f.targetAt) : "—"}
      {late && ` · ${Math.max(1, Math.floor((now - +new Date(f.targetAt!)) / DAY))}d late`}
    </span>
  );
}

type Filter = "build" | "shipped" | "all";
const FILTERS: { id: Filter; label: string }[] = [
  { id: "build", label: "In build" },
  { id: "shipped", label: "Shipped" },
  { id: "all", label: "All" },
];
const inFilter = (f: WorkFeature, filter: Filter) =>
  filter === "all" ? true : filter === "shipped" ? f.status === "shipped" : f.status === "planned" || f.status === "active" || f.status === "paused";
/** Live modules first, then shipped, then cancelled — within each, nearest target first. */
const BUCKET: Record<FeatureStatus, number> = { active: 0, planned: 0, paused: 0, shipped: 1, cancelled: 2 };

function ModuleCard({ f, s, onOpen }: { f: WorkFeature; s?: ModuleStats; onOpen: () => void }) {
  const now = useNow();
  const late = isLate(f, now);
  const pct = modulePct(s);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn("wk-card group !gap-2.5 !p-3.5 text-left", late && "!border-flare/35")}
      title={late ? "Past its target date" : undefined}
    >
      <span className="flex items-start gap-2">
        <span className="mt-[3px]">
          <ModuleGlyph status={f.status} />
        </span>
        <span dir="auto" className="line-clamp-2 min-w-0 flex-1 font-display text-[15px] leading-snug text-ink transition group-hover:text-plasma">
          {f.name}
        </span>
        <StatusChip status={f.status} />
      </span>
      <DateSpan f={f} />
      <StateBar s={s} />
      <span className="flex items-center gap-2 text-xs tabular-nums text-ink-dim">
        <span className="text-ink">{s?.total ? `${pct}%` : "—"}</span>
        {s && moduleUnit(s) === "pts" ? (
          <span title={unitNote("pts", s.total, 0)}>
            {s.pointsDone}/{s.points} pts
          </span>
        ) : (
          <span title={s ? unitNote("items", s.total, s.total - s.estimated) : undefined}>
            {s?.closed ?? 0}/{s?.total ?? 0} items
            {s && s.estimated > 0 && s.estimated < s.total && ` · ${s.total - s.estimated} unestimated`}
          </span>
        )}
        <span className={cn("ml-auto", (s?.open ?? 0) > 0 ? "text-ink-dim" : "text-ink-faint")}>
          {s?.open ? `${s.open} open` : s?.total ? "all closed" : "no items"}
        </span>
      </span>
    </button>
  );
}

/**
 * Modules (features) of every project: the chunks that ship together, as cards —
 * span (late ones in flare), how the items are spread across states, and
 * progress by points (or items when nothing is estimated). Click one for its page.
 */
export function ModulesView({
  features: every,
  items,
  projects,
  onOpen,
}: {
  features: WorkFeature[];
  items: WorkItem[];
  projects: WorkProject[];
  onOpen: (id: string) => void;
}) {
  const now = useNow();
  const [filter, setFilter] = useState<Filter>("build");
  const stats = useMemo(() => moduleStats(items), [items]);
  const byProject = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  // An archived project keeps its modules on its own page only.
  const features = every.filter((f) => byProject.has(f.projectId));

  const shown = features
    .filter((f) => inFilter(f, filter))
    .sort(
      (a, b) =>
        BUCKET[a.status] - BUCKET[b.status] ||
        (a.targetAt ? +new Date(a.targetAt) : Infinity) - (b.targetAt ? +new Date(b.targetAt) : Infinity) ||
        (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) ||
        a.sortOrder - b.sortOrder,
    );
  const groups = new Map<string, WorkFeature[]>();
  for (const f of shown) groups.set(f.projectId, [...(groups.get(f.projectId) ?? []), f]);
  const count = (fl: Filter) => features.filter((f) => inFilter(f, fl)).length;
  const late = features.filter((f) => isLate(f, now)).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="wk-tabs" role="tablist" aria-label="Which modules">
          {FILTERS.map((x) => (
            <button key={x.id} type="button" role="tab" aria-selected={filter === x.id} onClick={() => setFilter(x.id)}>
              {x.label} <span className="font-mono text-[11px] tabular-nums text-ink-faint">{count(x.id)}</span>
            </button>
          ))}
        </div>
        {late > 0 && (
          <span className="wk-chip" style={{ color: "var(--color-flare)" }}>
            <i className="dot" />
            {late} past target
          </span>
        )}
      </div>

      {shown.length === 0 && (
        <p className="glass rounded-2xl px-5 py-8 text-center text-sm text-ink-faint">
          {features.length === 0
            ? "No modules yet. A module groups the items that ship together — add one, then file items into it."
            : "Nothing here with this filter."}
        </p>
      )}

      {[...groups.entries()].map(([pid, fs]) => (
        <section key={pid} className="flex flex-col gap-2.5">
          <Link href={`/m/projects/${pid}?tab=modules`} className="wk-sec-h w-fit transition hover:text-ink">
            {byProject.get(pid)?.key && byProject.get(pid)?.key !== byProject.get(pid)?.name && (
              <span className="text-ink-dim">{byProject.get(pid)?.key}</span>
            )}
            {byProject.get(pid)?.name}
            <span className="tabular-nums">{fs.length}</span>
          </Link>
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
            {fs.map((f) => (
              <ModuleCard key={f.id} f={f} s={stats.get(f.id)} onOpen={() => onOpen(f.id)} />
            ))}
          </div>
        </section>
      ))}

      {shown.length > 0 && (
        <p className="flex flex-wrap items-center gap-3 px-1 text-[11.5px] text-ink-faint">
          {BOARD_STATUSES.map((st) => (
            <span key={st} className="inline-flex items-center gap-1.5">
              <i className="inline-block size-2 rounded-[2px]" style={{ background: STATUS_META[st].color }} />
              {STATUS_META[st].label}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}
