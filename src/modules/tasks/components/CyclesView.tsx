"use client";

import { useState, useTransition } from "react";
import { Plus } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { errorText } from "@/core/ui/feedback";
import { nearDate } from "@/core/ui/time";
import { useNow } from "@/core/ui/useNow";
import { daysIntoWeek } from "@/core/work-week";
import { createCycleAction } from "../actions";
import type { WorkItem } from "../core";
import type { CycleSummary } from "../cycles";
import type { WorkProject } from "../queries";
import { displayTitle } from "../states";
import { velocityOf } from "../stats";
import { CycleCard, CycleForm, CycleHero, dateInput, nextCycleFor } from "./CyclePanel";
import { DAY, addDays, BigNumber, byPressing, daysBetween, isActive, ItemRow, plural, SidePanel, SplitBar, workDaysLeft } from "./pj-kit";
import { isClosed } from "./work-ui";
import { useWorkRefresh } from "./work-live";

const byStart = (a: CycleSummary, b: CycleSummary) => +new Date(a.startsAt) - +new Date(b.startsAt);
const lengthOf = (c: CycleSummary) => daysBetween(new Date(c.startsAt), c.endsAt) + 1;
const isWeek = (c: CycleSummary) => lengthOf(c) <= 7;

/** Open items day by day against an even pace to the last work day. */
function OpenAgainstPlan({ c }: { c: CycleSummary }) {
  const pts = c.burndown;
  const start = new Date(c.startsAt);
  // The weekend at the end of a cycle isn't work time.
  const days = Math.max(1, lengthOf(c) - (addDays(start, lengthOf(c) - 1).getDay() === 6 ? 2 : 0));
  if (!pts.length) return <p className="text-[12px] text-ink-dim">The line starts with the cycle&apos;s first day.</p>;
  const first = pts[0].remaining;
  const last = pts[pts.length - 1].remaining;
  const top = Math.max(1, ...pts.map((p) => p.remaining));
  const x = (d: number) => 26 + (Math.min(d, days) / days) * 250;
  const y = (n: number) => 63 - (n / top) * 55;
  const at = Math.min(days, pts.length - 0.5);
  const step = pts.flatMap((p, i) => (i < days ? [`${x(i)},${y(p.remaining)}`, `${x(i === pts.length - 1 ? at : i + 1)},${y(p.remaining)}`] : [])).join(" ");
  const labels = days <= 7 ? Array.from({ length: days }, (_, d) => ({ d: d + 0.5, text: addDays(start, d).toLocaleDateString("en-US", { weekday: "short" }) })) : [0, days / 2, days].map((d) => ({ d, text: nearDate(addDays(start, Math.floor(d))) }));
  const now = Math.min(pts.length, days) - 1;
  return (
    <svg viewBox="0 0 330 82" className="w-full max-w-[400px]" role="img" aria-label={`${last} items open; ${first} at the start`}>
      <line x1="26" y1="63" x2="276" y2="63" stroke="currentColor" opacity=".18" />
      <line x1={x(0)} y1={y(first)} x2={x(days)} y2={63} stroke="currentColor" opacity=".35" strokeDasharray="3 4" />
      <polyline points={step} fill="none" stroke="var(--color-flare)" strokeWidth="2" />
      <circle cx={x(at)} cy={y(last)} r="4" fill="var(--color-flare)" />
      <text x={x(at) + 9} y={y(last) + 4} fontSize="11" fill="currentColor">
        {last} open
      </text>
      {first > 0 && (
        <text x="2" y={y(first) + 4} fontSize="10.5" fill="currentColor" opacity=".65">
          {first}
        </text>
      )}
      <text x="8" y="66" fontSize="10.5" fill="currentColor" opacity=".65">
        0
      </text>
      {labels.map(({ d, text }) => (
        <text key={d} x={x(d)} y="78" fontSize="10.5" textAnchor="middle" fill="currentColor" opacity={days <= 7 && Math.floor(d) === now ? 1 : 0.65}>
          {text}
        </text>
      ))}
    </svg>
  );
}

/** How full each coming cycle is; the part over a usual one is red. */
function Weeks({ list, open, usual, onSelect }: { list: CycleSummary[]; open: Map<string, WorkItem[]>; usual: number; onSelect: (id: string) => void }) {
  const H = 205;
  const max = Math.max(1, usual, ...list.map((c) => open.get(c.id)?.length ?? 0));
  return (
    <div className="pj-weeks" style={{ gridTemplateColumns: `repeat(${list.length}, minmax(0, 1fr))` }}>
      {usual > 0 && <u style={{ bottom: 28 + (usual / max) * H }} />}
      {list.map((c) => {
        const n = open.get(c.id)?.length ?? 0;
        const calm = usual > 0 ? Math.min(100, (usual / Math.max(1, n)) * 100) : 100;
        return (
          <button key={c.id} type="button" className={cn(c.status === "current" && "on")} onClick={() => onSelect(c.id)} title={`${c.name}: ${n} open`}>
            <b>{n}</b>
            <i style={{ height: Math.max(3, (n / max) * H), background: `linear-gradient(to top, color-mix(in srgb, var(--color-ink) 30%, var(--color-panel)) ${calm}%, var(--color-flare) 0)` }} />
            <span>{c.status === "current" && isWeek(c) ? "This week" : nearDate(c.startsAt)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Pick which open items leave for the next cycle; the least pressing ones come ticked. */
function ChooseMoves({ items, first, to, onMove, onClose }: { items: WorkItem[]; first: string[]; to: string; onMove: (ids: string[]) => void; onClose: () => void }) {
  const [picked, setPicked] = useState(() => new Set(first));
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (!n.delete(id)) n.add(id);
      return n;
    });
  return (
    <SidePanel title={`Move to ${to}`} onClose={onClose}>
      <ul className="flex flex-col">
        {items.map((t) => (
          <li key={t.id}>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg px-2 py-2 text-[14px] text-ink hover:bg-ink/4">
              <input type="checkbox" className="mt-1 accent-[var(--color-plasma)]" checked={picked.has(t.id)} onChange={() => toggle(t.id)} />
              {displayTitle(t)}
            </label>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="wk-btn primary sticky bottom-0 self-start !bg-panel"
        disabled={picked.size === 0}
        onClick={() => {
          onMove([...picked]);
          onClose();
        }}
      >
        Move {picked.size}
      </button>
    </SidePanel>
  );
}

const ROWS = 7;

/** The running cycle: how far it is, what is too much in it, and the weeks after it. */
function RunningCycle({
  c,
  cycles,
  items,
  blocked,
  projectId,
  now,
  onSelect,
  onOpenItem,
  onMoveTo,
}: {
  c: CycleSummary;
  cycles: CycleSummary[];
  items: WorkItem[];
  blocked: string[];
  projectId: string;
  now: number;
  onSelect: (id: string) => void;
  onOpenItem: (id: string) => void;
  onMoveTo: (ids: string[], cycle: CycleSummary) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const [sure, setSure] = useState(false);
  const own = cycles.filter((o) => (o.projectId ?? null) === (c.projectId ?? null));
  const coming = [c, ...own.filter((o) => o.status === "upcoming").sort(byStart)].slice(0, 6);
  const next = nextCycleFor(cycles.filter((o) => +new Date(o.startsAt) > +new Date(c.startsAt)), c);
  const open = new Map<string, WorkItem[]>();
  for (const t of items) if (t.cycleId && !isClosed(t.status)) (open.get(t.cycleId) ?? open.set(t.cycleId, []).get(t.cycleId)!).push(t);
  const mine = [...(open.get(c.id) ?? [])].sort(byPressing(now));
  const inIt = items.filter((t) => t.cycleId === c.id && t.status !== "cancelled");
  const finished = inIt.filter((t) => t.status === "done").length;
  const doing = mine.filter(isActive).length;
  const stuck = mine.filter((t) => blocked.includes(t.id)).length;
  const usual = Math.round(velocityOf(cycles, projectId)?.items ?? 0);
  const week = isWeek(c);
  const nextWord = next && isWeek(next) ? "next week" : (next?.name ?? "");
  // Work already in progress stays; the least pressing goes first.
  const extra = usual > 0 ? mine.filter((t) => !isActive(t)).slice(-Math.max(0, mine.length - usual) || mine.length) : [];
  const left = workDaysLeft(now, c.endsAt);

  return (
    <>
      <div className="grid gap-3.5 lg:grid-cols-[1fr_1.3fr]">
        <section className="pj-card pj-fill hero-card">
          <div className="pj-row">
            <h3 className="pj-t">{week ? "This week" : c.name}</h3>
            <span className={cn("pj-pill", mine.length > 0 && left <= 2 && "late")}>{left === 0 ? "Last day" : `${plural(left, "day")} left`}</span>
          </div>
          <BigNumber n={finished} of={`of ${inIt.length} done`} size={72} />
          <SplitBar done={finished} doing={doing} todo={mine.length - doing} />
          {stuck > 0 && (
            <div className="pj-foot">
              <span>{stuck} blocked</span>
            </div>
          )}
        </section>
        <section className="glass pj-card">
          <h3 className="pj-t">Open items against plan</h3>
          <div className="grid items-center gap-[18px] sm:grid-cols-[minmax(0,1fr)_auto]">
            <OpenAgainstPlan c={c} />
            {next && mine.length > 0 && (
              <div className="flex flex-wrap gap-2 sm:grid">
                {extra.length > 0 && (
                  <button
                    type="button"
                    className="wk-btn primary"
                    title={`The ${extra.length} least pressing, down to the usual ${usual}`}
                    onBlur={() => setSure(false)}
                    onClick={() => {
                      if (!sure) return setSure(true);
                      setSure(false);
                      onMoveTo(extra.map((t) => t.id), next);
                    }}
                  >
                    {sure ? `Yes, move ${extra.length}` : `Move ${extra.length} to ${nextWord}`}
                  </button>
                )}
                <button type="button" className="wk-btn" onClick={() => setChoosing(true)}>
                  Choose which
                </button>
              </div>
            )}
          </div>
        </section>
      </div>

      <div className="grid gap-3.5 lg:grid-cols-[1.3fr_1fr]">
        <section className="glass pj-card">
          <div className="pj-row !items-center">
            <h3 className="pj-t">{coming.length === 1 ? "Weeks ahead" : coming.every(isWeek) ? `Next ${["", "", "two", "three", "four", "five", "six"][coming.length]} weeks` : `Next ${coming.length} cycles`}</h3>
            {usual > 0 && (
              <span className="pj-legend">
                <u />
                {plural(usual, "item")}, a usual {week ? "week" : "cycle"} <i />
                too many
              </span>
            )}
          </div>
          <Weeks list={coming} open={open} usual={usual} onSelect={onSelect} />
        </section>
        <section className="glass pj-card">
          <h3 className="pj-t">In this {week ? "week" : "cycle"}</h3>
          {mine.length > 0 ? (
            <ul className="pj-items">
              {mine.slice(0, ROWS).map((t, i) => (
                <ItemRow key={t.id} item={t} now={now} onOpen={onOpenItem} keep={i === 0} action={next && { label: week ? "Next week" : "Next cycle", run: () => onMoveTo([t.id], next) }} />
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-ink-dim">Nothing is open in it.</p>
          )}
          <button type="button" className="pj-btn mt-auto self-start" onClick={() => onSelect(c.id)} title="Its page: every item, its goal and capacity, edit and delete">
            All {inIt.length}
          </button>
        </section>
      </div>
      {choosing && next && <ChooseMoves items={mine} first={extra.map((t) => t.id)} to={nextWord} onMove={(ids) => onMoveTo(ids, next)} onClose={() => setChoosing(false)} />}
    </>
  );
}

/**
 * A project's cycles: the running one with its plan, the weeks ahead, and the
 * rest behind Show. Across projects (All work) every running cycle gets its hero.
 */
export function CyclesView({
  cycles,
  items,
  blocked,
  projectId,
  projects,
  onSelect,
  onOpenItem,
  onMoveTo,
}: {
  cycles: CycleSummary[];
  items: WorkItem[];
  blocked: string[];
  projectId?: string;
  projects: WorkProject[];
  onSelect: (cycleId: string) => void;
  onOpenItem: (id: string) => void;
  /** Items move to another cycle at once, and go back if the save fails. */
  onMoveTo: (ids: string[], cycle: CycleSummary) => void;
}) {
  const refresh = useWorkRefresh();
  const now = useNow();
  const [pending, start] = useTransition();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectName = new Map(projects.map((p) => [p.id, p.key ?? p.name]));
  const nameFor = (c: CycleSummary) => (!projectId && c.projectId ? (projectName.get(c.projectId) ?? null) : null);

  const current = cycles.filter((c) => c.status === "current").sort(byStart);
  const upcoming = cycles.filter((c) => c.status === "upcoming").sort(byStart);
  const completed = cycles.filter((c) => c.status === "completed").sort((a, b) => byStart(b, a));

  // Default a new cycle to the first week start (Sunday) after the latest one
  // ends (or from today), two weeks long — Sunday → Saturday.
  const latestEnd = Math.max(0, ...cycles.map((c) => +new Date(c.endsAt)));
  const after = latestEnd > now ? latestEnd + DAY : now;
  const startDefault = after + ((7 - daysIntoWeek(new Date(after))) % 7) * DAY;
  const n = cycles.length + 1;
  const main = projectId ? (current.find((c) => c.projectId === projectId) ?? current[0]) : undefined;
  const [more, setMore] = useState(false);
  const rest = upcoming.length + completed.length;

  const grid = (list: CycleSummary[]) => (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
      {list.map((c) => (
        <CycleCard key={c.id} c={c} items={items} next={nextCycleFor(cycles, c)} projectName={nameFor(c)} onSelect={() => onSelect(c.id)} />
      ))}
    </div>
  );

  return (
    <div className="flex flex-col gap-3.5">
      {!projectId && (
        <div className="flex justify-end">
          <NewCycle onClick={() => setAdding((v) => !v)} />
        </div>
      )}
      {adding && (
        <CycleForm
          initial={{ name: `Cycle ${n}`, startsAt: dateInput(startDefault), endsAt: dateInput(startDefault + 13 * DAY), goal: "", capacity: null }}
          pending={pending}
          onCancel={() => setAdding(false)}
          onSubmit={(v) =>
            start(async () => {
              setError(null);
              try {
                await createCycleAction({ ...v, projectId: projectId ?? null });
                setAdding(false);
                refresh();
              } catch (e) {
                setError(errorText(e));
              }
            })
          }
        />
      )}
      {error && <p className="text-xs text-flare">{error}</p>}

      {cycles.length === 0 && !adding && (
        <div className="glass flex flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center">
          <p className="max-w-md text-sm text-ink-dim">
            No cycles yet. A cycle is a time-box — usually one or two weeks — you plan items into, so you can see whether you&apos;ll finish
            them.
          </p>
          <button type="button" onClick={() => setAdding(true)} className="wk-btn primary text-xs">
            <Plus className="size-3.5" /> Plan the first cycle
          </button>
        </div>
      )}

      {main && projectId && (
        <RunningCycle key={main.id} c={main} cycles={cycles} items={items} blocked={blocked} projectId={projectId} now={now} onSelect={onSelect} onOpenItem={onOpenItem} onMoveTo={onMoveTo} />
      )}
      {current.filter((c) => c !== main).map((c) => (
        <CycleHero
          key={c.id}
          c={c}
          items={items}
          blocked={blocked}
          next={nextCycleFor(cycles, c)}
          projectName={nameFor(c)}
          onOpen={() => onSelect(c.id)}
          onOpenItem={onOpenItem}
        />
      ))}
      {cycles.length > 0 && current.length === 0 && (
        <p className="glass rounded-2xl px-5 py-4 text-[12px] text-ink-dim">
          No cycle is running right now.{" "}
          {upcoming[0] ? (
            <>
              <button type="button" onClick={() => onSelect(upcoming[0].id)} className="text-ink underline decoration-dotted underline-offset-2">
                {upcoming[0].name}
              </button>{" "}
              starts {nearDate(upcoming[0].startsAt)}.
            </>
          ) : (
            "Plan the next one to get a burndown and a pace read."
          )}
        </p>
      )}

      {projectId && cycles.length > 0 && (
        <div className="glass pj-line">
          <b>{main ? "Past and later cycles" : "All cycles"}</b> {rest}
          <span className="flex-1" />
          <NewCycle onClick={() => setAdding((v) => !v)} />
          {rest > 0 && (
            <button type="button" className="wk-btn" aria-expanded={more} onClick={() => setMore((v) => !v)}>
              {more ? "Hide" : "Show"}
            </button>
          )}
        </div>
      )}
      {(!projectId || more || !main) &&
        [
          { label: "Upcoming", list: upcoming },
          { label: "Completed", list: completed },
        ].map(
          ({ label, list }) =>
            list.length > 0 && (
              <section key={label} className="flex flex-col gap-2.5">
                <h3 className="wk-sec-h">
                  {label} <span className="tabular-nums">{list.length}</span>
                </h3>
                {grid(list)}
              </section>
            ),
        )}
    </div>
  );
}

const NewCycle = ({ onClick }: { onClick: () => void }) => (
  <button type="button" onClick={onClick} className="wk-btn">
    <Plus className="size-3.5" /> New cycle
  </button>
);
