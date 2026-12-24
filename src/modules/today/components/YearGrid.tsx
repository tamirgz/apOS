"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/core/ui/cn";

const pad = (n: number) => String(n).padStart(2, "0");
const DAY_NAMES = ["Sun", "", "Tue", "", "Thu", "", "Sat"];
/** One hue, light to dark: 0, then four steps up to the busiest days. */
const STEPS = [0, 28, 50, 74, 100];
const fill = (level: number) =>
  level === 0 ? "color-mix(in oklab, var(--color-ink) 7%, transparent)" : `color-mix(in oklab, var(--color-plasma) ${STEPS[level]}%, var(--color-panel))`;

interface Cell {
  date: string;
  n: number;
  future: boolean;
}

/** Work items finished on each day of the year. */
export function YearGrid({ year, shipped, today }: { year: number; shipped: Record<string, number>; today: string }) {
  const [at, setAt] = useState<Cell | null>(null);

  const { weeks, months, total, best, cuts } = useMemo(() => {
    const first = new Date(year, 0, 1);
    const weeks: (Cell | null)[][] = [Array.from({ length: first.getDay() }, () => null)];
    const months = Array.from({ length: 12 }, (_, m) => ({
      name: new Date(year, m, 1).toLocaleDateString("en-GB", { month: "short" }),
      week: 0,
      n: 0,
    }));
    for (const d = new Date(first); d.getFullYear() === year; d.setDate(d.getDate() + 1)) {
      if (weeks[weeks.length - 1].length === 7) weeks.push([]);
      const date = `${year}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      const n = shipped[date] ?? 0;
      weeks[weeks.length - 1].push({ date, n, future: date > today });
      if (d.getDate() === 1) months[d.getMonth()].week = weeks.length - 1;
      months[d.getMonth()].n += n;
    }
    const counts = Object.values(shipped).sort((a, b) => a - b);
    // Quartiles of the active days, so one huge day doesn't wash out the rest.
    const cuts = [0.25, 0.5, 0.75].map((q) => counts[Math.floor(q * (counts.length - 1))] ?? 0);
    const best = Object.entries(shipped).sort((a, b) => b[1] - a[1])[0];
    return { weeks, months, total: counts.reduce((a, b) => a + b, 0), best, cuts };
  }, [year, shipped, today]);

  const level = (n: number) => (n === 0 ? 0 : 1 + cuts.filter((c) => n > c).length);
  const say = (date: string) => new Date(`${date}T12:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const activeDays = Object.keys(shipped).length;

  // On a phone the year is wider than the screen: open it at today, not at January.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = scroller.current;
    const cell = box?.querySelector<HTMLElement>(`[data-day="${today}"]`);
    if (box && cell) box.scrollLeft += cell.getBoundingClientRect().right - box.getBoundingClientRect().right + 24;
  }, [year, today]);

  return (
    <section data-testid="year-grid" className="glass rounded-2xl px-5 py-4">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm font-medium text-ink">Finished in {year}</h2>
        <p className="text-[13px] text-ink-dim">
          {total === 0
            ? "Nothing yet. Each work item you finish fills its day."
            : `${total.toLocaleString("en-GB")} work item${total === 1 ? "" : "s"} on ${activeDays} day${activeDays === 1 ? "" : "s"}`}
        </p>
        <p aria-live="polite" data-testid="year-read" className="ml-auto text-[13px] tabular-nums text-ink">
          {at ? `${say(at.date)} · ${at.n} finished` : best ? <span className="text-ink-faint">{`Best day: ${say(best[0])}, ${best[1]}`}</span> : null}
        </p>
      </header>

      <div ref={scroller} className="mt-3 overflow-x-auto pb-1">
        <div className="min-w-[640px]" onMouseLeave={() => setAt(null)}>
          <div aria-hidden className="relative ml-8 h-4">
            {months.map((m) => (
              <span key={m.name} className="absolute text-[11px] text-ink-faint" style={{ left: `${(m.week / weeks.length) * 100}%` }}>
                {m.name}
              </span>
            ))}
          </div>
          <div aria-hidden className="flex">
            <div className="grid w-8 shrink-0 grid-rows-7 text-[10px] leading-none text-ink-faint">
              {DAY_NAMES.map((d, i) => (
                <span key={i} className="flex items-center">
                  {d}
                </span>
              ))}
            </div>
            <div className="grid flex-1" style={{ gridTemplateColumns: `repeat(${weeks.length}, minmax(0, 1fr))` }}>
              {weeks.map((w, i) => (
                <div key={i} className="grid min-w-0 content-start">
                  {w.map((c, j) =>
                    c ? (
                      // The padding belongs to the cell, so there is no dead gap to hover through.
                      <span key={c.date} data-day={c.date} onMouseEnter={() => setAt(c)} className="block aspect-square w-full p-px">
                        <span
                          className={cn("block size-full rounded-[3px]", c.future && "opacity-40", c.date === today && "ring-1 ring-ink", at?.date === c.date && "ring-1 ring-ink-dim")}
                          style={{ background: fill(level(c.n)) }}
                        />
                      </span>
                    ) : (
                      // Before 1 January: holds its row, so the first week starts on its real weekday.
                      <span key={j} className="aspect-square w-full" />
                    ),
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <footer className="mt-2 flex flex-wrap items-start justify-between gap-3 text-[11px] text-ink-faint">
        <details>
          <summary className="cursor-pointer transition hover:text-ink">By month</summary>
          <table className="mt-2 text-[13px] text-ink-dim">
            <caption className="sr-only">Work items finished per month in {year}</caption>
            <tbody>
              {months.map((m) => (
                <tr key={m.name}>
                  <th scope="row" className="pr-6 text-left font-normal">
                    {m.name}
                  </th>
                  <td className="text-right tabular-nums text-ink">{m.n}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
        <span aria-hidden className="flex items-center gap-1">
          Fewer
          {STEPS.map((_, i) => (
            <span key={i} className="size-3 rounded-[3px]" style={{ background: fill(i) }} />
          ))}
          More
        </span>
      </footer>
    </section>
  );
}
