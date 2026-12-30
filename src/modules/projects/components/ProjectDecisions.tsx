"use client";

import { Fragment, useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDown, Search } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { nearDate } from "@/core/ui/time";
import { useNow } from "@/core/ui/useNow";
import { dayStart } from "@/modules/tasks/components/pj-kit";
import { useWorkSurface } from "@/modules/tasks/components/work-live";
import { shortAnswer } from "../decision-text";
import type { DecisionView } from "../decisions";

const who = (by: string) => by.replace(/^agent:/, "").replace(/#\w+$/, "");
const time = (d: Date) => new Date(d).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
const monthOf = (d: Date) => new Date(d).toLocaleDateString("en-US", { month: "long", year: "numeric" });
/** Rows on the page at first and per "Show more": a project can hold over a thousand. */
const PAGE = 60;

function dayName(d: Date, now: number) {
  const ago = Math.round((+dayStart(now) - +dayStart(d)) / 86_400_000);
  return ago === 0 ? "Today" : ago === 1 ? "Yesterday" : nearDate(d);
}

/**
 * A project's decisions — the user's answers that agents record through the
 * decisions.* tools. Read-only: a line per decision under its day, the short
 * answer in bold; press a line for the whole answer, its notes and its items.
 * Replaced decisions stay hidden unless asked for.
 */
export function ProjectDecisions({ decisions }: { decisions: DecisionView[] }) {
  const now = useNow();
  const surface = useWorkSurface();
  const [q, setQ] = useState("");
  const [moduleId, setModuleId] = useState("");
  const [month, setMonth] = useState("");
  const [superseded, setSuperseded] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);

  // A decision belongs to the modules of the items it names.
  const itemOf = useMemo(() => new Map((surface?.items ?? []).map((t) => [t.identifier, t])), [surface?.items]);
  const modulesOf = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const d of decisions) {
      const refs = d.items.flatMap((i) => itemOf.get(i)?.featureRef?.replace(/^features:/, "") ?? []);
      if (refs.length) m.set(d.ref, new Set(refs));
    }
    return m;
  }, [decisions, itemOf]);
  const modules = useMemo(() => {
    const used = new Set([...modulesOf.values()].flatMap((s) => [...s]));
    return (surface?.features ?? []).filter((f) => used.has(f.id)).sort((a, b) => a.name.localeCompare(b.name));
  }, [modulesOf, surface?.features]);
  const months = useMemo(() => [...new Set(decisions.map((d) => monthOf(d.decidedAt)))], [decisions]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return decisions.filter(
      (d) =>
        (superseded || !d.supersededBy) &&
        (!moduleId || modulesOf.get(d.ref)?.has(moduleId)) &&
        (!month || monthOf(d.decidedAt) === month) &&
        (!needle || [d.ref, d.question, d.answer, d.notes ?? "", ...d.items].some((s) => s.toLowerCase().includes(needle))),
    );
  }, [decisions, q, superseded, moduleId, month, modulesOf]);

  if (!decisions.length) {
    return (
      <section className="glass rounded-2xl p-8 text-center text-sm text-ink-faint">
        No decisions yet. Agents record the user&apos;s decisions here — question, answer, notes, when and the items they
        concern — with the <span className="font-mono text-ink-dim">decisions.record</span> tool.
      </section>
    );
  }

  const hidden = decisions.filter((d) => d.supersededBy).length;
  const filtered = !!(q.trim() || moduleId || month);
  const page = shown.slice(0, limit);

  return (
    <section aria-label="Decisions" className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="wk-filter flex w-full !max-w-none !cursor-text items-center gap-2 !border-solid !px-3.5 !py-2 sm:w-[260px]">
          <Search className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`Search ${(decisions.length - hidden).toLocaleString("en")} decisions`}
            aria-label="Search the decisions by text or item"
            className="w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-dim"
          />
        </label>
        {modules.length > 0 && (
          <select value={moduleId} onChange={(e) => setModuleId(e.target.value)} aria-label="Module" className={cn("wk-filter !border-solid", moduleId ? "set" : "w-[76px]")}>
            <option value="">Module</option>
            {modules.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        )}
        {months.length > 1 && (
          <select value={month} onChange={(e) => setMonth(e.target.value)} aria-label="Month" className={cn("wk-filter !border-solid", month ? "set" : "w-[70px]")}>
            <option value="">Month</option>
            {months.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        )}
        {filtered && <span className="text-[13px] tabular-nums text-ink-dim">{shown.length.toLocaleString("en")} found</span>}
        {hidden > 0 && (
          <button type="button" className="pj-btn ml-auto" aria-pressed={superseded} title="Decisions a later one took the place of" onClick={() => setSuperseded((v) => !v)}>
            {superseded ? "Hide" : "Show"} {hidden} replaced
          </button>
        )}
      </div>

      {shown.length === 0 ? (
        <p className="glass rounded-2xl p-8 text-center text-sm text-ink-dim">No decision matches.</p>
      ) : (
        <div className="glass overflow-hidden rounded-2xl pt-1 pb-2.5">
          {page.map((d, i) => {
            const day = dayName(d.decidedAt, now);
            const isOpen = opened === d.ref;
            return (
              <Fragment key={d.ref}>
                {(i === 0 || dayName(page[i - 1].decidedAt, now) !== day) && (
                  <h3 className="pj-group">
                    <b>{day}</b>
                  </h3>
                )}
                <div className={cn("border-t border-ink/7", isOpen && "bg-ink/4", d.supersededBy && "opacity-60")}>
                  <button type="button" className="pj-dec" aria-expanded={isOpen} onClick={() => setOpened(isOpen ? null : d.ref)}>
                    <span dir="auto">{d.question}</span>
                    <b dir="auto">{shortAnswer(d.answer)}</b>
                    <ChevronDown className={cn("size-3.5 self-center opacity-50 transition", !isOpen && "-rotate-90")} aria-hidden />
                  </button>
                  {isOpen && (
                    <div className="pj-dec-more">
                      <p dir="auto">{d.answer}</p>
                      {d.notes && (
                        <p dir="auto" className="whitespace-pre-wrap !text-ink-dim">
                          {d.notes}
                        </p>
                      )}
                      <p className="flex flex-wrap items-center gap-1.5 !text-[12.5px] !text-ink-faint">
                        {d.ref} · {nearDate(d.decidedAt)} {time(d.decidedAt)} · {who(d.recordedBy)}
                        {d.supersededBy && <span className="text-solar"> · replaced by {d.supersededBy}</span>}
                        {d.items.map((ref) => {
                          const t = itemOf.get(ref);
                          return t ? (
                            <Link key={ref} href={`/m/tasks/${t.id}`} title={t.title} className="wk-chip transition hover:text-ink">
                              {ref}
                            </Link>
                          ) : (
                            <span key={ref} className="wk-chip">
                              {ref}
                            </span>
                          );
                        })}
                      </p>
                    </div>
                  )}
                </div>
              </Fragment>
            );
          })}
          {shown.length > page.length && (
            <div className="flex justify-center border-t border-ink/7 pt-2.5">
              <button type="button" className="pj-btn" onClick={() => setLimit((n) => n + 200)}>
                Show more · {(shown.length - page.length).toLocaleString("en")} left
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
