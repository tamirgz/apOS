"use client";

import { useMemo, useState } from "react";
import { ChevronDown, Link2 } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { useNow } from "@/core/ui/useNow";
import type { WorkItem } from "../core";
import type { WorkData } from "../queries";
import type { TaskStatus } from "../schema";
import { PRIORITY_META, STATUS_META, displayTitle } from "../states";
import { ItemMarks, subCounts, type Flags } from "./Board";
import { byPressing, daysLate, DueWord, isLate, nextStep } from "./pj-kit";
import { ClaimChip, Est, LabelPills, PriorityGlyph, StateGlyph, isClosed, liveClaim } from "./work-ui";

export type GroupBy = "status" | "module" | "priority";

/** Most urgent state first; what is finished comes last and starts folded. */
const ORDER: TaskStatus[] = ["doing", "review", "todo", "backlog", "done", "cancelled"];
const FIRST_ROWS = 8;

/**
 * One line per item: its title, how late it is as a bar, its due date and its
 * next step. "All details" adds the id, priority, labels and the rest.
 */
export function ListView({
  items,
  data,
  flags,
  groupBy = "status",
  detailed = false,
  showProject,
  selectedId,
  onOpen,
  onStep,
}: {
  items: WorkItem[];
  data: WorkData;
  flags: Flags;
  groupBy?: GroupBy;
  detailed?: boolean;
  showProject: boolean;
  selectedId: string | null;
  onOpen: (id: string) => void;
  /** Move an item to its next state (or tick it off). */
  onStep: (item: WorkItem, to: TaskStatus) => void;
}) {
  const now = useNow();
  const [folded, setFolded] = useState<Set<string>>(new Set(["done", "cancelled"]));
  const [limit, setLimit] = useState<Record<string, number>>({});
  const subs = useMemo(() => subCounts(data.items), [data.items]);

  const groups = useMemo(() => {
    const names = new Map(data.features.map((f) => [`features:${f.id}`, f.name]));
    const by = new Map<string, { name: string; rows: WorkItem[]; at: number }>();
    for (const t of items) {
      const closed = isClosed(t.status);
      const [key, name, at] =
        groupBy === "status" || closed
          ? [t.status, STATUS_META[t.status].label, ORDER.indexOf(t.status) + (closed ? 1e6 : 0)]
          : groupBy === "priority"
            ? [t.priority, PRIORITY_META[t.priority].label, PRIORITY_META[t.priority].rank]
            : [t.featureRef ?? "none", (t.featureRef && names.get(t.featureRef)) || "No module", t.featureRef ? 0 : 1];
      const g = by.get(key) ?? { name, rows: [], at };
      g.rows.push(t);
      by.set(key, g);
    }
    const pressing = byPressing(now);
    return [...by.entries()]
      .map(([key, g]) => ({
        key,
        ...g,
        late: g.rows.filter((t) => isLate(t, now)).length,
        rows: g.rows.sort(key === "done" ? (a, b) => +new Date(b.completedAt ?? 0) - +new Date(a.completedAt ?? 0) : pressing),
      }))
      .sort((a, b) => a.at - b.at || b.late - a.late || b.rows.length - a.rows.length || a.name.localeCompare(b.name));
  }, [items, data.features, groupBy, now]);

  if (!items.length) {
    return <p className="glass rounded-2xl px-5 py-10 text-center text-sm text-ink-dim">No items match. Clear a filter, or press C to add one.</p>;
  }

  return (
    <div className="glass overflow-hidden rounded-2xl pb-2">
      <div className="pj-lr head" aria-hidden>
        <span />
        <span>Item</span>
        <span />
        <span>Due</span>
        <span />
      </div>
      {groups.map((g) => {
        const open = !folded.has(g.key);
        const cap = limit[g.key] ?? FIRST_ROWS;
        return (
          <section key={g.key} aria-label={g.name}>
            <button
              type="button"
              aria-expanded={open}
              onClick={() =>
                setFolded((f) => {
                  const n = new Set(f);
                  if (!n.delete(g.key)) n.add(g.key);
                  return n;
                })
              }
              className="group flex w-full items-baseline gap-2.5 px-[18px] pb-1.5 pt-[13px] text-left text-[12.5px] text-ink-dim"
            >
              <b className="text-sm font-semibold text-ink">{g.name}</b>
              <span className="tabular-nums">{g.rows.length}</span>
              {g.late > 0 && <span className="pj-late tabular-nums">{g.late} late</span>}
              <ChevronDown className={cn("size-3.5 self-center opacity-50 transition group-hover:opacity-100", !open && "-rotate-90")} />
            </button>
            {open &&
              g.rows.slice(0, cap).map((t) => {
                const closed = isClosed(t.status);
                const late = closed ? 0 : daysLate(t.dueAt, now);
                const step = nextStep(t.status);
                const title = displayTitle(t);
                const claim = liveClaim(t, now);
                const blocker = flags.blocked.has(t.id) && !closed ? (flags.blockerOf.get(t.id) ?? "an open item") : null;
                return (
                  <div key={t.id} className={cn("pj-lr pj-hover", selectedId === t.id && "sel")}>
                    <button
                      type="button"
                      className={cn("pj-check", t.status === "done" && "on")}
                      aria-label={`${closed ? "Reopen" : "Mark done"}: ${title}`}
                      title={closed ? "Reopen" : "Mark done"}
                      onClick={() => onStep(t, closed ? "todo" : "done")}
                    />
                    <span className="flex min-w-0 items-center gap-2">
                      {detailed && <PriorityGlyph p={t.priority} />}
                      {detailed && groupBy !== "status" && <StateGlyph s={t.status} />}
                      {(detailed || showProject) && <span className="wk-hide-sm shrink-0 text-xs text-ink-dim">{t.identifier}</span>}
                      <button
                        type="button"
                        dir="auto"
                        title={`${t.identifier ? `${t.identifier} · ` : ""}${t.title}`}
                        onClick={() => onOpen(t.id)}
                        className={cn("pj-title", closed && "line-through opacity-60")}
                      >
                        {title}
                      </button>
                      {blocker && <Link2 className="size-3.5 shrink-0 text-ink-faint" role="img" aria-label={`Blocked by ${blocker}`} />}
                      {claim && <ClaimChip claim={claim} />}
                      {detailed && (
                        <span className="wk-hide-md flex shrink-0 items-center gap-1.5">
                          <LabelPills labels={t.labels} max={2} />
                          <Est n={t.estimate} />
                          <ItemMarks item={t} flags={flags} sub={subs.get(t.id)} />
                        </span>
                      )}
                    </span>
                    <span className="pj-lateness" aria-hidden>
                      {late > 0 && <i style={{ width: `${Math.max(3, Math.min(100, (late / 75) * 100))}%` }} />}
                    </span>
                    {closed ? <span /> : t.dueAt ? <DueWord at={t.dueAt} now={now} /> : <span className="opacity-0">no date</span>}
                    {step ? (
                      <button type="button" className="pj-btn pj-step" aria-label={`${step.label}: ${title}`} onClick={() => onStep(t, step.to)}>
                        {step.label}
                      </button>
                    ) : (
                      <span />
                    )}
                  </div>
                );
              })}
            {open && g.rows.length > cap && (
              <button
                type="button"
                onClick={() => setLimit((l) => ({ ...l, [g.key]: cap + 50 }))}
                className="block px-[18px] pb-1 pl-[52px] pt-[7px] text-left text-[12.5px] text-ink-dim hover:text-ink hover:underline"
              >
                {(g.rows.length - cap).toLocaleString("en")} more
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
