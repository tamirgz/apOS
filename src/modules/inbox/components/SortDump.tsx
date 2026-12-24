"use client";

import { useEffect, useState, useTransition } from "react";
import { cn } from "@/core/ui/cn";
import { act } from "@/core/ui/feedback";
import { toHHMM } from "@/modules/today/when";
import { createSorted } from "../actions";
import { dumpLines, MAX_ROWS, ROW_KINDS, splitDump, type DumpProject, type DumpRow, type RowKind, type Suggestion } from "../split";

const KIND: Record<RowKind, { label: string; color: string }> = {
  task: { label: "Task", color: "var(--color-ion)" },
  idea: { label: "Idea", color: "var(--color-gold)" },
  note: { label: "Note", color: "var(--color-violet)" },
};

type Row = DumpRow & { /** The line as pasted. */ line: string; on: boolean; /** What the user set, so a late suggestion leaves it alone. */ set: { kind?: boolean; projectId?: boolean } };

const field = "rounded-md border border-white/8 bg-white/4 px-2 py-1 text-xs text-ink focus:border-solar/40 focus:outline-none disabled:opacity-35";

/**
 * A brain dump, one row per line, for the user to check before anything is
 * created. Rows show at once from the plain reading of each line; the model then
 * fills in kind and project where the line didn't say and the user hasn't chosen.
 */
export function SortDump({
  text,
  projects,
  onCancel,
  onDone,
}: {
  text: string;
  projects: DumpProject[];
  onCancel: () => void;
  /** `rest`: the lines that made no item (unticked, or past the row limit), to stay in the box. */
  onDone: (rest: string) => void;
}) {
  const [lines] = useState(() => dumpLines(text));
  const [rows, setRows] = useState<Row[]>(() =>
    splitDump(text, projects, new Date())
      .slice(0, MAX_ROWS)
      .map((r, i) => ({ ...r, line: lines[i], on: true, set: { kind: r.kind !== "task", projectId: r.projectId != null } })),
  );
  const [asking, setAsking] = useState(true);
  const [saving, startSave] = useTransition();
  const chosen = rows.filter((r) => r.on && r.title.trim());
  const edit = (i: number, patch: Partial<Row>) => setRows((all) => all.map((r, n) => (n === i ? { ...r, ...patch } : r)));

  const [titles] = useState(() => rows.map((r) => r.title));
  useEffect(() => {
    const stop = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/inbox/suggest", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ titles }),
          signal: stop.signal,
        });
        const { rows: found } = (await res.json()) as { rows: Record<number, Suggestion> };
        setRows((all) =>
          all.map((r, i) => {
            const s = found[i];
            if (!s) return r;
            return {
              ...r,
              kind: s.kind && !r.set.kind ? s.kind : r.kind,
              projectId: s.projectId && !r.set.projectId ? s.projectId : r.projectId,
            };
          }),
        );
      } catch {
        // The rows are complete without it.
      }
      if (!stop.signal.aborted) setAsking(false);
    })();
    return () => stop.abort();
  }, [titles]);

  const create = () =>
    startSave(async () => {
      const r = await act(() => createSorted(chosen.map(({ title, kind, projectId, day, time, priority, labels, estimate }) => ({ title, kind, projectId, day, time, priority, labels, estimate }))), {
        failed: "Couldn't create the items",
        done: (x) => `Created ${x.created} item${x.created === 1 ? "" : "s"}`,
      });
      if (!r.ok) return;
      const left = "left" in r.value ? (r.value.left ?? []) : [];
      if (!left.length) return onDone([...rows.filter((x) => !chosen.includes(x)).map((x) => x.line), ...lines.slice(MAX_ROWS)].join("\n"));
      // Keep only what didn't make it, so trying again can't create doubles.
      setRows((all) => all.filter((x) => !chosen.includes(x) || left.includes(x.title)));
      void act(async () => ({ error: `${left.length} of the lines didn't save. They're still in the list` }), { failed: "Some items weren't created" });
    });

  return (
    <section aria-label="Sort the dump" data-testid="sort-dump" className="glass mt-2 overflow-hidden rounded-2xl">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-white/6 px-4 py-2.5">
        <h2 className="text-sm font-medium text-ink">Check, then create</h2>
        <span aria-live="polite" className="font-mono text-[10px] text-ink-faint">
          {asking ? "suggesting kind and project…" : `${chosen.length} of ${rows.length} selected`}
          {lines.length > MAX_ROWS && ` · first ${MAX_ROWS} of ${lines.length} lines, the rest stay in the box`}
        </span>
      </header>
      <ul className="max-h-[56vh] divide-y divide-white/5 overflow-y-auto">
        {rows.map((r, i) => (
          <li key={i} className={cn("flex flex-wrap items-center gap-2 px-4 py-2 transition", !r.on && "opacity-45")}>
            <input
              type="checkbox"
              checked={r.on}
              onChange={(e) => edit(i, { on: e.target.checked })}
              aria-label={`Include ${r.title}`}
              className="size-3.5 accent-solar"
            />
            <input
              value={r.title}
              onChange={(e) => edit(i, { title: e.target.value })}
              aria-label={`Title of line ${i + 1}`}
              dir="auto"
              className="min-w-56 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm text-ink hover:border-white/8 focus:border-solar/40 focus:outline-none"
            />
            <div role="radiogroup" aria-label={`Kind of line ${i + 1}`} className="flex rounded-md border border-white/8">
              {ROW_KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={r.kind === k}
                  onClick={() => edit(i, { kind: k, set: { ...r.set, kind: true } })}
                  className={cn("px-2 py-1 font-mono text-[10px] transition", r.kind === k ? "bg-white/8" : "text-ink-faint hover:text-ink")}
                  style={r.kind === k ? { color: KIND[k].color } : undefined}
                >
                  {KIND[k].label}
                </button>
              ))}
            </div>
            <select
              value={r.kind === "idea" ? "" : (r.projectId ?? "")}
              onChange={(e) => edit(i, { projectId: e.target.value || null, set: { ...r.set, projectId: true } })}
              disabled={r.kind === "idea"}
              title={r.kind === "idea" ? "Ideas don't belong to a project" : undefined}
              aria-label={`Project of line ${i + 1}`}
              className={cn(field, "w-36")}
            >
              <option value="">No project</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input
              type="date"
              value={r.day ?? ""}
              onChange={(e) => edit(i, { day: e.target.value || null })}
              disabled={r.kind !== "task"}
              aria-label={`Due day of line ${i + 1}`}
              className={cn(field, "w-32")}
            />
            <span className="w-9 font-mono text-[10px] tabular-nums text-ink-dim">{r.kind === "task" && r.day && r.time != null ? toHHMM(r.time) : ""}</span>
          </li>
        ))}
      </ul>
      <footer className="flex items-center justify-end gap-2 border-t border-white/6 px-4 py-2.5">
        <button type="button" onClick={onCancel} disabled={saving} className="rounded-lg px-3 py-1.5 text-[13px] text-ink-faint transition hover:text-ink">
          Back to the text
        </button>
        <button
          type="button"
          onClick={create}
          disabled={saving || chosen.length === 0}
          className="btn-primary rounded-lg border border-plasma bg-plasma px-3 py-1.5 text-[13px] font-medium text-void transition hover:bg-plasma/85 disabled:opacity-35"
        >
          {saving ? "Creating…" : `Create ${chosen.length} item${chosen.length === 1 ? "" : "s"}`}
        </button>
      </footer>
    </section>
  );
}
