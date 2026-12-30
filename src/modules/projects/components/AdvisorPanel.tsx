"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act } from "@/core/ui/feedback";
import { timeAgo } from "@/core/ui/time";
import {
  advisorToFeature,
  advisorToTask,
  reconsiderProject,
  runProjectAdvisor,
} from "../actions";

/** P1 Project Advisor — grounded read + act-on-it controls. */
export function AdvisorPanel({
  projectId,
  state,
  blocker,
  next,
  updatedAt,
}: {
  projectId: string;
  state: string | null;
  blocker: string | null;
  next: string | null;
  updatedAt: Date | string | null;
}) {
  const router = useRouter();
  const [running, setRunning] = useState(false);
  const [pending, start] = useTransition();
  const [did, setDid] = useState<string | null>(null);
  const [angleOpen, setAngleOpen] = useState(false);
  const [angle, setAngle] = useState("");
  const [full, setFull] = useState(false);

  const reRead = () => {
    setRunning(true);
    void act(runProjectAdvisor, { failed: "Couldn't re-read the projects" }).then((r) => {
      if (!r.ok) return setRunning(false);
      setTimeout(() => {
        setRunning(false);
        router.refresh();
      }, 4000);
    });
  };

  const create = (fn: () => Promise<unknown>, label: string) =>
    start(async () => {
      if (!(await act(fn, { failed: `Couldn't create the ${label}` })).ok) return;
      setDid(`${label} created`);
      setTimeout(() => setDid(null), 2000);
      router.refresh();
    });

  /** Advisor → backlog: a work item, named by its identifier once it exists. */
  const toItem = (text: string, kind: "next" | "blocker") =>
    start(async () => {
      const res = await act(() => advisorToTask(projectId, text, kind), { failed: "Couldn't create the work item" });
      if (!res.ok) return;
      const r = res.value;
      setDid(r.existed ? `already ${r.identifier ?? "on the board"}` : `${r.identifier ?? "item"} created`);
      setTimeout(() => setDid(null), 3500);
      router.refresh();
    });

  const reconsider = () => {
    const a = angle.trim();
    if (!a) return;
    setRunning(true);
    setAngleOpen(false);
    void act(() => reconsiderProject(projectId, a), { failed: "Couldn't reconsider the project" }).then((r) => {
      setAngle("");
      if (!r.ok) return setRunning(false);
      setTimeout(() => {
        setRunning(false);
        router.refresh();
      }, 4000);
    });
  };

  const sections = [
    { id: "next", title: "Next move", text: next, take: 2 },
    { id: "way", title: "In the way", text: blocker, take: 1 },
    { id: "was", title: "What happened", text: state, take: 2 },
  ].filter((x): x is typeof x & { text: string } => !!x.text);
  const cut = sections.some((x) => firstSentences(x.text, x.take) !== x.text);

  return (
    <>
      {sections.length === 0 && <p className="text-sm text-ink-dim">No advice yet. Get new advice reads this project from its items, notes and code.</p>}
      {sections.map((x) => (
        <section key={x.id} className={cn("pj-sec", x.id === "next" && "lead")}>
          <h4>{x.title}</h4>
          <p dir="auto">{full ? x.text : firstSentences(x.text, x.take)}</p>
          {x.id !== "was" && (
            <div className="flex flex-wrap items-center gap-1.5 pt-1.5">
              <button type="button" className="pj-btn" disabled={pending} onClick={() => toItem(x.text, x.id === "next" ? "next" : "blocker")}>
                Make it a work item
              </button>
              {x.id === "next" && (
                <button type="button" className="pj-btn" disabled={pending} onClick={() => create(() => advisorToFeature(projectId, x.text), "module")}>
                  Start a module
                </button>
              )}
            </div>
          )}
        </section>
      ))}
      <div className="flex flex-wrap items-center gap-2 border-t border-ion/10 pt-4">
        {cut && (
          <button type="button" className="pj-btn" aria-expanded={full} onClick={() => setFull((f) => !f)}>
            {full ? "Show the short version" : "Read the full advice"}
          </button>
        )}
        <button type="button" className="pj-btn" onClick={reRead} disabled={running} title="Reads all active projects again">
          {running ? "Reading…" : "Get new advice"}
        </button>
        <button type="button" className="pj-btn" aria-expanded={angleOpen} onClick={() => setAngleOpen((o) => !o)} disabled={running}>
          Change the angle
        </button>
        {did && (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-plasma">
            <Check className="size-3" /> {did}
          </span>
        )}
      </div>
      {angleOpen && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            reconsider();
          }}
          className="flex items-center gap-2"
        >
          <input
            autoFocus
            value={angle}
            onChange={(e) => setAngle(e.target.value)}
            aria-label="The angle to look from"
            placeholder="Be more critical, or: fastest path to a demo?"
            className="h-9 min-w-0 flex-1 rounded-lg bg-ink/5 px-3 text-[13px] text-ink outline-none placeholder:text-ink-faint focus:bg-ink/8"
          />
          <button type="submit" disabled={!angle.trim()} className="wk-btn primary">
            Ask
          </button>
        </form>
      )}
      {updatedAt && <p className="text-xs text-ink-faint">Read {timeAgo(updatedAt)}</p>}
    </>
  );
}

/** The first sentences of a longer text. An abbreviation or a version number does not end one. */
function firstSentences(text: string, n: number) {
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z\u0590-\u05ff])/);
  return parts.length > n ? parts.slice(0, n).join(" ") : text;
}
