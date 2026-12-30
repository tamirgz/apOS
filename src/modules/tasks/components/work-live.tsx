"use client";

import { createContext, startTransition, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useLiveEvents } from "@/core/ui/useLiveEvents";
import type { WorkItem } from "../core";
import type { MilestoneBundle } from "../milestone-scope";
import type { WorkFeature } from "../queries";

type Kind = "own" | "live" | "elsewhere";
const WAIT: Record<Kind, number> = {
  /** After your own write: long enough for the database's "changed" event to join in. */
  own: 250,
  /** After anyone else's write to this project (agents write in bursts). */
  live: 1000,
  /** Another project's writes hardly ever show here; catch up at most once a minute. */
  elsewhere: 60_000,
};
/** A burst that doesn't end still shows this often. */
const BURST_MS = 5000;

const RefreshContext = createContext<(() => void) | null>(null);
const DataContext = createContext<{ bundle: MilestoneBundle; items: WorkItem[]; features: WorkFeature[] } | null>(null);

/**
 * Reload the page's data after a write. On the Work surface every write and
 * every live event shares one timer, so an edit costs one reload and not three.
 */
export function useWorkRefresh() {
  const shared = useContext(RefreshContext);
  const router = useRouter();
  return shared ?? (() => startTransition(() => router.refresh()));
}

/** True when a live event says it was about this project, or doesn't say. Payload: `<table>:<project id>`. */
export function concernsProject(payload: string, projectId: string | undefined) {
  const at = payload.indexOf(":");
  return !projectId || at < 0 || payload.slice(at + 1) === projectId;
}

/**
 * The shared reload timer, also fed by live events (UI, MCP, agents, jobs).
 * Your own write reloads soon; other people's writes wait for the burst to
 * end, but never longer than BURST_MS, and never push your own reload back.
 */
export function useSharedRefresh(projectId: string | undefined) {
  const router = useRouter();
  const timer = useRef<{ id: ReturnType<typeof setTimeout>; first: number; kind: Kind } | null>(null);

  const schedule = useMemo(() => {
    const run = () => {
      timer.current = null;
      // In a transition, so the page stays on screen until the new data is in.
      startTransition(() => router.refresh());
    };
    return (kind: Kind) => {
      const now = Date.now();
      const t = timer.current;
      let due = now + WAIT[kind];
      if (t && kind !== "own") {
        if (t.kind === "own" || kind === "elsewhere") return;
        if (t.kind === "live") due = Math.min(due, t.first + BURST_MS);
      }
      if (t) clearTimeout(t.id);
      timer.current = { id: setTimeout(run, due - now), first: t?.kind === kind ? t.first : now, kind };
    };
  }, [router]);

  useEffect(
    () => () => {
      const t = timer.current;
      timer.current = null;
      if (!t) return;
      clearTimeout(t.id);
      // Leaving right after a write: the next page must not come from a copy kept before it.
      if (t.kind === "own") startTransition(() => router.refresh());
    },
    [router],
  );

  useLiveEvents(["work_changed"], (_channel, payload) => schedule(concernsProject(payload, projectId) ? "live" : "elsewhere"), {
    refresh: false,
  });
  return useMemo(() => () => schedule("own"), [schedule]);
}

export function WorkLiveProvider({
  refresh,
  bundle,
  items,
  features,
  children,
}: {
  refresh: () => void;
  bundle: MilestoneBundle;
  items: WorkItem[];
  features: WorkFeature[];
  children: ReactNode;
}) {
  const data = useMemo(() => ({ bundle, items, features }), [bundle, items, features]);
  return (
    <RefreshContext value={refresh}>
      <DataContext value={data}>{children}</DataContext>
    </RefreshContext>
  );
}

/** The surface's milestones, items and modules, for parts of the page rendered by the server. */
export const useWorkSurface = () => useContext(DataContext);
