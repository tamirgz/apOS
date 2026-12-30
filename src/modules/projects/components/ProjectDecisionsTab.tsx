"use client";

import { useEffect, useState } from "react";
import { errorText } from "@/core/ui/feedback";
import type { DecisionView } from "../decisions";
import { ProjectDecisions } from "./ProjectDecisions";

type Entry = { stamp: string; rows: Promise<DecisionView[]>; ready?: DecisionView[] };

/** One list per project, kept for the life of the browser tab and replaced when its stamp moves on. */
const lists = new Map<string, Entry>();

function load(projectId: string, stamp: string): Entry {
  const known = lists.get(projectId);
  if (known?.stamp === stamp) return known;
  const rows = fetch(`/api/projects/decisions/${projectId}`).then((r) => {
    if (!r.ok) throw new Error(`The server answered ${r.status}`);
    return r.json() as Promise<DecisionView[]>;
  });
  const entry: Entry = { stamp, rows };
  lists.set(projectId, entry);
  rows.then(
    (v) => (entry.ready = v),
    // A failed load is not kept: opening the tab again tries again.
    () => lists.get(projectId) === entry && lists.delete(projectId),
  );
  return entry;
}

/** Fetches the decisions once the page is idle, so the tab opens with its list ready. */
export function PrefetchDecisions({ projectId, stamp }: { projectId: string; stamp: string }) {
  useEffect(() => {
    const go = () => void load(projectId, stamp);
    if (typeof requestIdleCallback === "undefined") {
      const t = setTimeout(go, 1500);
      return () => clearTimeout(t);
    }
    const t = requestIdleCallback(go, { timeout: 3000 });
    return () => cancelIdleCallback(t);
  }, [projectId, stamp]);
  return null;
}

/**
 * A project's Decisions tab. The list can be the largest thing on the page
 * (over a thousand records), so it is fetched on its own, not with every load.
 */
export function ProjectDecisionsTab({ projectId, stamp }: { projectId: string; stamp: string }) {
  const [rows, setRows] = useState<DecisionView[] | null>(() => lists.get(projectId)?.ready ?? null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    load(projectId, stamp).rows.then(
      (v) => {
        if (!alive) return;
        setRows(v);
        setError(null);
      },
      (e) => alive && setError(errorText(e)),
    );
    return () => {
      alive = false;
    };
  }, [projectId, stamp]);

  if (rows) return <ProjectDecisions decisions={rows} />;
  if (error)
    return (
      <p role="alert" className="glass rounded-2xl p-8 text-center text-sm text-ink-faint">
        Couldn&apos;t load the decisions ({error}). Open this tab again to retry.
      </p>
    );
  return <div aria-busy="true" className="min-h-40" />;
}
