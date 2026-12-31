"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { nearDate } from "@/core/ui/time";
import { addDays, daysBetween, isActive, isLate, weekStart } from "@/modules/tasks/components/pj-kit";
import type { HomeItem } from "../home";
import { projectColor, projectInk } from "../project-color";
import type { HomeProject } from "./ProjectGrid";

/** Days shown, and how many weeks the window is moved from today's place. */
export interface Range {
  days: number;
  shift: number;
}
const RANGES = [
  { days: 14, label: "2 weeks" },
  { days: 42, label: "6 weeks" },
  { days: 91, label: "Quarter" },
];

export function TimelineTools({ range, onRange }: { range: Range; onRange: (r: Range) => void }) {
  const step = range.days / 7 > 6 ? 4 : range.days / 7 > 2 ? 2 : 1;
  return (
    <>
      <div className="wk-tabs" role="tablist" aria-label="Time shown">
        {RANGES.map((r) => (
          <button key={r.days} type="button" role="tab" aria-selected={range.days === r.days} onClick={() => onRange({ ...range, days: r.days })}>
            {r.label}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-1">
        <button type="button" className="wk-btn !px-2" aria-label="Earlier" onClick={() => onRange({ ...range, shift: range.shift - step })}>
          <ChevronLeft className="size-3.5" />
        </button>
        <button type="button" className="wk-btn" onClick={() => onRange({ ...range, shift: 0 })}>
          Today
        </button>
        <button type="button" className="wk-btn !px-2" aria-label="Later" onClick={() => onRange({ ...range, shift: range.shift + step })}>
          <ChevronRight className="size-3.5" />
        </button>
      </div>
      <span className="text-[12px] text-ink-dim">Solid is in progress, pale is to do, red edge is late</span>
    </>
  );
}

/** Where an item sits: its own dates, else its cycle's work days. Null when nothing places it. */
function place(t: HomeItem): { a: Date; b: Date } | null {
  let cycleEnd = t.cycleEnd && new Date(t.cycleEnd);
  if (cycleEnd?.getDay() === 6) cycleEnd = addDays(cycleEnd, -2);
  const a = t.startAt ?? t.cycleStart ?? t.dueAt;
  // An item that starts after its cycle's last work day is drawn on its own start.
  const b = t.dueAt ?? (cycleEnd && a && +cycleEnd >= +new Date(a) ? cycleEnd : a);
  if (!a || !b) return null;
  return +new Date(b) < +new Date(a) ? { a: new Date(b), b: new Date(b) } : { a: new Date(a), b: new Date(b) };
}

const ROWS = 3;
const ROW = 32;
/** The narrowest an item is drawn, so its title can be read. */
const wanted = (title: string) => Math.min(210, title.length * 6.3 + 22);

interface Placed {
  t: HomeItem;
  from: number;
  to: number;
}

/** Items into rows, none over another: in progress first, then late, then by start. */
function pack(items: Placed[], days: number, width: number, now: number) {
  const px = width / days;
  const rows: [number, number][][] = [];
  const out: (Placed & { left: number; w: number; row: number })[] = [];
  let hidden = 0;
  const order = [...items].sort((x, y) => +isActive(y.t) - +isActive(x.t) || +isLate(y.t, now) - +isLate(x.t, now) || x.from - y.from);
  for (const it of order) {
    const s = Math.max(0, it.from);
    const w = Math.min(width - 6, Math.max((Math.min(days, it.to + 1) - s) * px - 4, wanted(it.t.title)));
    const left = Math.min(s * px + 2, width - 4 - w);
    let row = rows.findIndex((r) => r.every(([a, b]) => left >= b || left + w <= a));
    if (row < 0) {
      if (rows.length === ROWS) {
        hidden++;
        continue;
      }
      row = rows.push([]) - 1;
    }
    rows[row].push([left, left + w + 5]);
    out.push({ ...it, left, w, row });
  }
  return { out, hidden, rows: rows.length };
}

export function ProjectsTimeline({ live, range, now }: { live: HomeProject[]; range: Range; now: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(966);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { days } = range;
  const from = addDays(weekStart(now), (range.shift - 1) * 7);
  const pct = (d: number) => (Math.max(0, Math.min(days, d)) / days) * 100;
  const today = daysBetween(from, now) + 0.5;
  const showsToday = today > 0 && today < days;

  const all = live.map((x) => {
    const placed = x.open.flatMap((t) => {
      const at = place(t);
      return at ? [{ t, from: daysBetween(from, at.a), to: daysBetween(from, at.b) }] : [];
    });
    return { x, dated: placed.length, placed: placed.filter((i) => i.to >= 0 && i.from < days) };
  });
  const shown = all.filter((r) => r.placed.length > 0);
  const undated = all.filter((r) => r.dated === 0);
  const elsewhere = all.filter((r) => r.dated > 0 && r.placed.length === 0);

  const labelEvery = days > 42 ? 2 : 1;
  const labelRoom = (days / width) * 58;
  const weeks = Array.from({ length: Math.ceil(days / 7) }, (_, i) => i * 7);

  return (
    <>
      <div className="glass pj-tl">
        <div className="ax">
          <div />
          <div className="pj-axis" ref={box}>
            {weeks
              .filter((d, i) => i % Math.max(labelEvery, Math.ceil(labelRoom / 7)) === 0 && !(showsToday && Math.abs(d + 2.5 - today) < Math.max(days / 11, labelRoom)))
              .map((d) => (
                <span key={d} style={{ left: `${pct(d + 2.5)}%` }}>
                  {nearDate(addDays(from, d))}
                </span>
              ))}
            {showsToday && (
              <span className="today" style={{ left: `${pct(today)}%` }}>
                Today
              </span>
            )}
          </div>
        </div>
        <div className="days">
          {weeks.map((d) => (
            <i key={d} style={{ left: `${pct(d + 5)}%`, width: `${200 / days}%` }} />
          ))}
          {showsToday && <i className="today" style={{ left: `${pct(today)}%` }} />}
        </div>
        {shown.map(({ x, placed }) => (
          <Row key={x.p.id} x={x} placed={placed} days={days} width={width} now={now} />
        ))}
        {shown.length === 0 && <p className="ln !block p-4 text-[12px] text-ink-dim">No dated work in these weeks.</p>}
      </div>
      <Leftover label="Open work, but no dates" list={undated.map((r) => r.x)} action={<Link href="/m/tasks?tab=timeline" className="pj-btn" title="Open the timeline of all work, where undated items can be placed">Plan them</Link>} />
      <Leftover label="Dated outside these weeks" list={elsewhere.map((r) => r.x)} />
    </>
  );
}

function Row({ x, placed, days, width, now }: { x: HomeProject; placed: Placed[]; days: number; width: number; now: number }) {
  const { p } = x;
  const color = projectColor(p);
  const { done, total } = p.taskCounts;
  const a = Math.max(0, Math.min(...placed.map((i) => i.from)));
  const b = Math.min(days, Math.max(...placed.map((i) => i.to)) + 1);
  const { out, hidden, rows } = pack(placed, days, width, now);
  const h = 34 + rows * ROW;
  return (
    <div className="ln">
      <div className="who">
        <Link href={`/m/projects/${p.id}`} title={p.name}>
          <span className="pj-dot" style={{ background: color }} />
          <span className="truncate">{p.name}</span>
        </Link>
        <p>
          {x.open.length} open
          {x.late > 0 && (
            <>
              {" · "}
              <span className="pj-late">{x.late} late</span>
            </>
          )}
        </p>
      </div>
      <div className="lane" style={{ minHeight: h + 4 + (hidden ? 22 : 0) }}>
        <div className="sum" style={{ left: `${(a / days) * 100}%`, width: `${((b - a) / days) * 100}%`, background: `color-mix(in srgb, ${color} 24%, transparent)` }}>
          {done} of {total} done
        </div>
        {b < days && <span className="pj-dia" style={{ top: 11, left: `${(b / days) * 100}%`, background: color }} />}
        {out.map(({ t, left, w, row }) => {
          const late = isLate(t, now);
          const active = isActive(t);
          const at = place(t)!;
          return (
            <Link
              key={t.id}
              href={`/m/tasks/${t.id}`}
              className={cn("it", late && "late")}
              title={`${t.title} · ${nearDate(at.a)} to ${nearDate(at.b)}`}
              style={{
                top: 34 + row * ROW,
                left: `${(left / width) * 100}%`,
                width: `${(w / width) * 100}%`,
                ...(active
                  ? { background: color, color: projectInk(p), borderColor: late ? undefined : color }
                  : { background: `color-mix(in srgb, ${color} 12%, var(--color-raise))`, borderColor: late ? undefined : `color-mix(in srgb, ${color} 55%, transparent)` }),
              }}
            >
              {t.title}
            </Link>
          );
        })}
        {hidden > 0 && (
          <Link href={`/m/projects/${p.id}?tab=timeline`} className="more" style={{ top: h }}>
            {hidden} more
          </Link>
        )}
      </div>
    </div>
  );
}

function Leftover({ label, list, action }: { label: string; list: HomeProject[]; action?: React.ReactNode }) {
  if (list.length === 0) return null;
  return (
    <div className="glass pj-line flex-wrap">
      <b>{label}</b>
      {list.map((x) => (
        <Link key={x.p.id} href={`/m/projects/${x.p.id}?tab=items`} className="inline-flex items-center gap-1.5 hover:text-ink">
          <span className="pj-dot" style={{ background: projectColor(x.p) }} />
          {x.p.name} {x.open.length}
        </Link>
      ))}
      {action && <span className="ml-auto">{action}</span>}
    </div>
  );
}
