"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/core/ui/cn";
import { ToastStack } from "@/core/ui/Toasts";
import { nearDate } from "@/core/ui/time";
import { isClosed } from "../constants";
import type { WorkItem } from "../core";
import type { TaskStatus } from "../schema";
import { displayTitle, PRIORITY_META } from "../states";

/** The shared parts of the project screens (screens.css): bars, rows, schedule math, the side panel. */

export const DAY = 86_400_000;

type Dated = Date | string | number;
/** Local midnight of a day. */
export const dayStart = (d: Dated) => {
  const x = new Date(d);
  return new Date(x.getFullYear(), x.getMonth(), x.getDate());
};
/** Whole calendar days from a to b (safe over a clock change). */
export const daysBetween = (a: Dated, b: Dated) => Math.round((+dayStart(b) - +dayStart(a)) / DAY);
export const addDays = (d: Dated, n: number) => {
  const x = dayStart(d);
  return new Date(x.getFullYear(), x.getMonth(), x.getDate() + n);
};
/** The Sunday of a day's week. */
export const weekStart = (d: Dated) => addDays(d, -new Date(d).getDay());

/** Days past a date; 0 when it is today or ahead. */
export const daysLate = (d: Dated | null | undefined, now: number) => (d ? Math.max(0, daysBetween(d, now)) : 0);
/** Open and past its due day. */
export const isLate = (t: Pick<WorkItem, "status" | "dueAt">, now: number) => !isClosed(t.status) && daysLate(t.dueAt, now) > 0;
export const isActive = (t: Pick<WorkItem, "status">) => t.status === "doing" || t.status === "review";

/** Work days from today to an end date, both counted. The work week is Sunday to Thursday. */
export function workDaysLeft(now: number, end: Dated) {
  let n = 0;
  for (let i = 0, left = daysBetween(new Date(now), end); i <= left; i++) if (addDays(new Date(now), i).getDay() < 5) n++;
  return n;
}
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

/** "2d late", "today", "Jan 3", or "no date". */
export function DueWord({ at, now }: { at: Date | null; now: number }) {
  if (!at) return <span className="opacity-70">no date</span>;
  const k = daysBetween(now, at);
  if (k < 0) return <span className="pj-late">{-k}d late</span>;
  return <span>{k === 0 ? "today" : k === 1 ? "tomorrow" : nearDate(at)}</span>;
}

/** The one next step of an item, as a button label and the state it leads to. */
export function nextStep(s: TaskStatus): { label: string; to: TaskStatus } | null {
  if (s === "backlog") return { label: "Plan", to: "todo" };
  if (s === "todo") return { label: "Start", to: "doing" };
  if (s === "doing") return { label: "To review", to: "review" };
  if (s === "review") return { label: "Done", to: "done" };
  return null;
}

type Pressing = Pick<WorkItem, "status" | "priority" | "dueAt" | "sortOrder">;
/** Most pressing first: in progress, then late, then priority, then the earlier date. */
export const byPressing = (now: number) => (a: Pressing, b: Pressing) =>
  +isActive(b) - +isActive(a) ||
  +isLate(b, now) - +isLate(a, now) ||
  PRIORITY_META[a.priority].rank - PRIORITY_META[b.priority].rank ||
  (a.dueAt ? +new Date(a.dueAt) : Infinity) - (b.dueAt ? +new Date(b.dueAt) : Infinity) ||
  a.sortOrder - b.sortOrder;

/** Done, in progress, to do — as shares of one bar. */
export function SplitBar({ done, doing = 0, todo, className }: { done: number; doing?: number; todo: number; className?: string }) {
  const parts = [
    ["done", done, "done"],
    ["doing", doing, "in progress"],
    ["todo", todo, "to do"],
  ] as const;
  const label = parts.filter(([, n]) => n > 0).map(([, n, w]) => `${n} ${w}`).join(", ") || "nothing yet";
  return (
    <div className={cn("pj-bar", className)} role="img" aria-label={label} title={label}>
      {done + doing + todo === 0 && <i className="todo" style={{ flex: 1 }} />}
      {parts.map(([k, n]) => n > 0 && <i key={k} className={k} style={{ flex: n }} />)}
    </div>
  );
}

/** A card's three lines: a name, one big number with its unit, and a foot. */
export function BigNumber({ n, of, size }: { n: ReactNode; of: ReactNode; size?: number }) {
  return (
    <div className="pj-big" style={size ? { fontSize: size } : undefined}>
      {n} <span>{of}</span>
    </div>
  );
}

/** One item on one line: its title opens it, its button moves it on. */
export function ItemRow({
  item,
  now,
  action,
  onOpen,
  keep,
}: {
  item: WorkItem;
  now: number;
  action?: { label: string; run: () => void } | null;
  onOpen: (id: string) => void;
  /** Show the button without a hover (the first row, as the hint that rows have one). */
  keep?: boolean;
}) {
  const title = displayTitle(item);
  return (
    <li className="pj-hover">
      <button type="button" className="pj-title" title={item.title} onClick={() => onOpen(item.id)}>
        {title}
      </button>
      <DueWord at={item.dueAt} now={now} />
      {action ? (
        <button type="button" className={cn("pj-btn pj-step", keep && "keep")} aria-label={`${action.label}: ${title}`} onClick={action.run}>
          {action.label}
        </button>
      ) : (
        <span />
      )}
    </li>
  );
}

// ── schedule ───────────────────────────────────────────────────────────────

/** A stretch of days and where a date falls on it, in percent. */
export interface Span {
  from: Date;
  days: number;
  pct: (d: Dated) => number;
  today: number;
}
export function spanOf(from: Date, days: number, now: number): Span {
  const pct = (d: Dated) => (daysBetween(from, d) / days) * 100;
  return { from: dayStart(from), days, pct, today: pct(now) + 50 / days };
}

/** The weekly lines and Today, behind the rows. */
export function SpanGrid({ span }: { span: Span }) {
  return (
    <div className="pj-grid" aria-hidden>
      {Array.from({ length: Math.floor(span.days / 7) }, (_, i) => i > 0 && <i key={i} style={{ left: `${((i * 7) / span.days) * 100}%` }} />)}
      <i className="today" style={{ left: `${span.today}%` }} />
    </div>
  );
}

/** Dates over the rows; the ones that would run into "Today" are left out, and `alt` ones on a phone. */
export function SpanAxis({ span, every = 14 }: { span: Span; every?: number }) {
  return (
    <div className="pj-axis">
      {Array.from({ length: Math.ceil(span.days / every) }, (_, i) => {
        const left = ((i * every) / span.days) * 100;
        return (
          Math.abs(left - span.today) > 9 &&
          left < 94 && (
            <span key={i} className={i % 2 || Math.abs(left - span.today) < 22 ? "alt" : undefined} style={{ left: `${left}%` }}>
              {nearDate(addDays(span.from, i * every))}
            </span>
          )
        );
      })}
      <span className="today" style={{ left: `${span.today}%` }}>
        Today
      </span>
    </div>
  );
}

/** One module's bar: its dates, how much is done, and a line from its end to today when it is late. */
export function SpanBar({ span, startAt, endAt, done, total, now, lateLabel }: { span: Span; startAt: Date | null; endAt: Date | null; done: number; total: number; now: number; lateLabel?: boolean }) {
  if (!endAt) return <em>No dates yet</em>;
  const clamp = (v: number) => Math.min(100, Math.max(0, v));
  const start = startAt ?? addDays(endAt, -7);
  const a = Math.min(98.5, clamp(span.pct(start)));
  const b = clamp(span.pct(addDays(endAt, 1)));
  const late = total > done || total === 0 ? daysLate(endAt, now) : 0;
  return (
    <>
      <div
        className="pj-span"
        style={{ left: `${a}%`, width: `${Math.max(1.5, b - a)}%` }}
        title={`${startAt ? `${nearDate(startAt)} to ` : "Until "}${nearDate(endAt)} · ${done} of ${total} done`}
      >
        {total > 0 && <i style={{ width: `${(done / total) * 100}%` }} />}
      </div>
      {late > 0 && <div className="pj-over" style={{ left: `${b}%`, width: `${Math.max(0, span.today - b)}%` }} />}
      {late > 0 && lateLabel && (
        <span className="pj-over-n" style={{ left: `calc(${span.today}% + 10px)` }}>
          {plural(late, "day")} late
        </span>
      )}
    </>
  );
}

/**
 * The cycles running now. In a project: its own, else a shared one. On all work: every one,
 * since each project runs its own.
 */
export function runningCycles<C extends { status: string; projectId: string | null }>(cycles: C[], projectId?: string): C[] {
  const running = cycles.filter((c) => c.status === "current");
  if (!projectId) return running;
  const own = running.find((c) => c.projectId === projectId) ?? running[0];
  return own ? [own] : [];
}

// ── side panel ─────────────────────────────────────────────────────────────

/** Long text and forms, one click away: a modal at the right edge. Esc, Close or the backdrop closes it. */
export function SidePanel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="pj-side"
      aria-label={title}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && ref.current?.close()}
    >
      <div className="flex min-h-full flex-col gap-3.5">
        <div className="pj-row">
          <h3 className="font-display text-2xl font-bold">{title}</h3>
          <button type="button" className="pj-btn" onClick={() => ref.current?.close()}>
            Close
          </button>
        </div>
        {children}
      </div>
      {/* The page's own toasts are under this dialog and can't be clicked through it. */}
      <ToastStack popover />
    </dialog>
  );
}
