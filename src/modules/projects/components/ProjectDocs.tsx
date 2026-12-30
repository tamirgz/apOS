"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { ChevronRight, Search, ShieldAlert, ShieldCheck } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { Markdown } from "@/core/ui/Markdown";
import { shortDate, timeAgo } from "@/core/ui/time";
import { useNow } from "@/core/ui/useNow";
import { weekStart } from "@/modules/tasks/components/pj-kit";
import { diffProjectDoc, projectDocHistory, readProjectDoc } from "../docs-actions";

export interface ProjectDocRow {
  key: string;
  title: string;
  /** The title, or the doc's own first heading when the title is only its key. */
  name: string;
  version: number;
  updatedAt: Date;
  updatedBy: string;
}

type Opened = Awaited<ReturnType<typeof readProjectDoc>>;
type History = Awaited<ReturnType<typeof projectDocHistory>>;
type Pane = "read" | "history" | "diff";

const who = (by: string) => by.replace(/^agent:/, "").replace(/#\w+$/, "");
const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

type Group = { id: string; label: string; docs: ProjectDocRow[] };

/** Newest first: this week, the rest of this month, then a group per month. */
function byAge(docs: ProjectDocRow[], now: number): Group[] {
  const week = +weekStart(new Date(now));
  const today = new Date(now);
  const groups = new Map<string, Group>();
  for (const d of [...docs].sort((a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt))) {
    const at = new Date(d.updatedAt);
    const month = at.toLocaleDateString("en-US", at.getFullYear() === today.getFullYear() ? { month: "long" } : { month: "long", year: "numeric" });
    const thisMonth = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth();
    const g = +at >= week ? { id: "week", label: "This week" } : thisMonth ? { id: "month", label: `Earlier in ${month}` } : { id: month, label: month };
    groups.set(g.id, { ...g, docs: [...(groups.get(g.id)?.docs ?? []), d] });
  }
  return [...groups.values()];
}

/**
 * A project's docs — durable state agents keep through the docs.* tools
 * (resume notes, standing decisions). Read-only here: a list by age with older
 * months closed, and the open doc. Its earlier versions, the difference between
 * two of them and the stored text are behind "Older versions".
 */
export function ProjectDocs({ projectId, docs }: { projectId: string; docs: ProjectDocRow[] }) {
  const now = useNow();
  const [q, setQ] = useState("");
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return byAge(needle ? docs.filter((d) => `${d.name} ${d.key}`.toLowerCase().includes(needle)) : docs, now);
  }, [docs, q, now]);
  const [key, setKey] = useState<string | null>(() => docs.reduce<ProjectDocRow | null>((a, d) => (!a || +new Date(d.updatedAt) > +new Date(a.updatedAt) ? d : a), null)?.key ?? null);
  const [version, setVersion] = useState<number | undefined>();
  const [pane, setPane] = useState<Pane>("read");
  const [doc, setDoc] = useState<Opened>(null);
  const [history, setHistory] = useState<History>([]);
  const [range, setRange] = useState<[number, number] | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  // Rendered markdown by default; Source shows the body byte for byte.
  const [source, setSource] = useState(false);
  const [pending, start] = useTransition();

  useEffect(() => {
    if (!key) return;
    start(async () => {
      const [d, h] = await Promise.all([readProjectDoc(projectId, key, version), projectDocHistory(projectId, key)]);
      setDoc(d);
      setHistory(h);
    });
  }, [projectId, key, version]);

  useEffect(() => {
    if (!key || pane !== "diff" || !history.length) return;
    const latest = history[0].version;
    const [from, to] = range ?? [Math.max(1, latest - 1), latest];
    start(async () => setDiff(await diffProjectDoc(projectId, key, from, to)));
  }, [projectId, key, pane, range, history]);

  if (!docs.length) {
    return (
      <section className="glass rounded-2xl p-8 text-center text-sm text-ink-faint">
        No docs yet. Agents keep a project&apos;s durable state here — resume notes, standing decisions, open questions — with the{" "}
        <span className="font-mono text-ink-dim">docs.put</span> tool. Docs aren&apos;t work items: they never count toward lists, cycles or milestones.
      </section>
    );
  }

  const open = (k: string) => {
    setKey(k);
    setVersion(undefined);
    setRange(null);
    setPane("read");
    setSource(false);
  };
  const latest = history[0]?.version ?? doc?.latestVersion ?? 0;
  const [from, to] = range ?? [Math.max(1, latest - 1), latest];
  const versions = history.map((h) => h.version);

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
      <nav aria-label="Docs" className="glass flex max-h-[45vh] flex-col overflow-y-auto rounded-2xl pb-3 lg:h-[740px] lg:max-h-none">
        <label className="wk-filter mx-[18px] mt-[18px] mb-1.5 flex !max-w-none shrink-0 !cursor-text items-center gap-2 !border-solid !px-3 !py-[7px]">
          <Search className="size-3.5 shrink-0 text-ink-faint" aria-hidden />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`Search ${docs.length} docs`}
            aria-label="Search the docs"
            className="w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-dim"
          />
        </label>
        {groups.map((g, i) => {
          const recent = g.id === "week" || g.id === "month" || i === 0;
          const isOpen = !!q.trim() || (toggled[g.id] ?? recent);
          return (
            <div key={g.id} className={cn("flex shrink-0 flex-col", !recent && "mt-2.5 border-t border-ink/8 pt-1")}>
              <button
                type="button"
                className="pj-group w-full"
                aria-expanded={isOpen}
                onClick={() => setToggled((t) => ({ ...t, [g.id]: !isOpen }))}
              >
                <b>{g.label}</b>
                <span className="tabular-nums">{g.docs.length}</span>
                {!recent && <ChevronRight className={cn("ml-auto size-3.5 self-center transition", isOpen && "rotate-90")} aria-hidden />}
              </button>
              {isOpen &&
                g.docs.map((d) => (
                  <button key={d.key} type="button" className="pj-doc" onClick={() => open(d.key)} aria-current={d.key === key} title={`${d.name} · ${d.key} · v${d.version}`}>
                    <span dir="auto">{d.name}</span>
                    <span className="tabular-nums">{shortDate(d.updatedAt)}</span>
                  </button>
                ))}
            </div>
          );
        })}
        {!groups.length && <p className="px-[18px] py-3 text-sm text-ink-dim">No doc matches.</p>}
      </nav>

      <section aria-label="Doc" className={cn("glass flex min-w-0 flex-col gap-3 rounded-2xl p-5", pending && "opacity-70")}>
        {doc && (
          <>
            <header className="flex flex-wrap items-center gap-2">
              <h3 dir="auto" title={doc.key} className="font-display text-lg font-semibold text-ink">
                {docs.find((d) => d.key === doc.key)?.name ?? doc.title}
              </h3>
              <span className="wk-chip font-mono tabular-nums">
                v{doc.version}
                {doc.version !== doc.latestVersion && <span className="text-solar"> · latest v{doc.latestVersion}</span>}
              </span>
              {doc.deleted && <span className="wk-chip text-flare">deleted</span>}
              <div className="ml-auto flex flex-wrap gap-2">
                {pane === "read" ? (
                  <button type="button" className="pj-btn" onClick={() => setPane("history")}>
                    Older versions
                  </button>
                ) : (
                  <>
                    <button type="button" className="pj-btn" onClick={() => setPane(pane === "diff" ? "history" : "diff")}>
                      {pane === "diff" ? "All versions" : "Compare two"}
                    </button>
                    <button
                      type="button"
                      className="pj-btn"
                      title={source ? "Show the rendered markdown" : "Show the stored text exactly as written"}
                      onClick={() => {
                        setSource(!source);
                        setPane("read");
                      }}
                    >
                      {source ? "Formatted text" : "Stored text"}
                    </button>
                    <button type="button" className="pj-btn" onClick={() => setPane("read")}>
                      Back to the doc
                    </button>
                  </>
                )}
              </div>
            </header>

            {pane === "read" &&
              (source ? (
                <pre className="max-h-[630px] overflow-auto whitespace-pre-wrap break-words rounded-xl bg-ink/[0.03] p-4 font-mono text-[12.5px] leading-relaxed text-ink-dim">{doc.body}</pre>
              ) : (
                <article className="max-h-[630px] overflow-auto rounded-xl bg-ink/[0.03] px-5 py-4">
                  <Markdown size="note">{doc.body}</Markdown>
                </article>
              ))}

            {pane === "history" && (
              <ol className="flex flex-col divide-y divide-ion/10">
                {history.map((h) => (
                  <li key={h.version} className="flex items-center gap-3 py-2 text-[12.5px]">
                    <button
                      type="button"
                      onClick={() => {
                        setVersion(h.version === latest ? undefined : h.version);
                        setPane("read");
                      }}
                      className="font-mono tabular-nums text-plasma hover:underline"
                    >
                      v{h.version}
                    </button>
                    <span className="truncate text-ink-dim">
                      {h.change === "delete" ? "deleted" : h.title} · {who(h.updatedBy)}
                    </span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-ink-faint">{kb(h.sizeBytes)}</span>
                    <span
                      className={cn("flex shrink-0 items-center gap-1 text-[11px]", h.guarded ? "text-ink-faint" : "text-solar")}
                      title={h.guarded ? "Guarded write — it named the version it replaced" : "Unguarded write — it didn't check for a newer version"}
                    >
                      {h.guarded ? <ShieldCheck className="size-3.5" /> : <ShieldAlert className="size-3.5" />}
                      {h.guarded ? "guarded" : "unguarded"}
                    </span>
                    <span className="w-14 shrink-0 text-right font-mono text-[11px] text-ink-faint" suppressHydrationWarning>
                      {timeAgo(h.updatedAt, { compact: true })}
                    </span>
                  </li>
                ))}
              </ol>
            )}

            {pane === "diff" && (
              <>
                <div className="flex items-center gap-2 text-[12px] text-ink-dim">
                  from
                  <select value={from} onChange={(e) => setRange([Number(e.target.value), to])} className="wk-inline font-mono">
                    {versions.map((v) => (
                      <option key={v} value={v}>
                        v{v}
                      </option>
                    ))}
                  </select>
                  to
                  <select value={to} onChange={(e) => setRange([from, Number(e.target.value)])} className="wk-inline font-mono">
                    {versions.map((v) => (
                      <option key={v} value={v}>
                        v{v}
                      </option>
                    ))}
                  </select>
                </div>
                <pre className="max-h-[70vh] overflow-auto rounded-xl bg-ink/[0.03] p-4 font-mono text-[12px] leading-relaxed">
                  {diff === null
                    ? "…"
                    : diff === ""
                      ? <span className="text-ink-faint">No differences.</span>
                      : diff.split("\n").map((l, i) => (
                          <div
                            key={i}
                            className={cn(
                              "whitespace-pre-wrap break-words",
                              l.startsWith("+") ? "bg-plasma/10 text-plasma" : l.startsWith("-") ? "bg-flare/10 text-flare" : l === "@@" ? "text-ion/60" : "text-ink-faint",
                            )}
                          >
                            {l || " "}
                          </div>
                        ))}
                </pre>
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
