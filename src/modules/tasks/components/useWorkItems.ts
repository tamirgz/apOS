import { useCallback, useMemo, useRef, useState } from "react";
import type { WorkItem } from "../core";

type Edit = {
  /** Fields as they are on this screen, whatever the last load said. */
  change: Partial<WorkItem>;
  /** The write that set them; an older write finishing late doesn't undo a newer one. */
  write: number;
  /** When the server saved it (ms), or null while the write is on its way. */
  savedAt: number | null;
  /** A new item the last load didn't have yet, and how many loads came without it. */
  created?: { missed: number };
  gone?: true;
};
type Edits = Record<string, Edit>;

/** Lay this screen's own edits over the loaded items. Same array back when there are none. */
export function applyEdits(loaded: WorkItem[], edits: Edits, projectId?: string): WorkItem[] {
  if (!Object.keys(edits).length) return loaded;
  const known = new Set<string>();
  const here = (t: WorkItem) => !projectId || t.projectRef === `projects:${projectId}`;
  const rows: WorkItem[] = [];
  for (const t of loaded) {
    known.add(t.id);
    const e = edits[t.id];
    const row = e ? { ...t, ...e.change } : t;
    if (!e?.gone && (!e || here(row))) rows.push(row);
  }
  for (const [id, e] of Object.entries(edits)) {
    if (e.created && !e.gone && !known.has(id) && here(e.change as WorkItem)) rows.push(e.change as WorkItem);
  }
  return rows;
}

/** After a load: drop every edit it already includes, so the server's word counts again. */
export function pruneEdits(loaded: WorkItem[], edits: Edits): Edits {
  const ids = Object.keys(edits);
  if (!ids.length) return edits;
  const at = new Map(loaded.map((t) => [t.id, +new Date(t.updatedAt)]));
  const kept: Edits = {};
  for (const id of ids) {
    const e = edits[id];
    const seen = at.get(id);
    if (e.savedAt === null) kept[id] = e;
    else if (seen === undefined) {
      if (e.created && !e.gone && e.created.missed < 1) kept[id] = { ...e, created: { missed: e.created.missed + 1 } };
    } else if (seen < e.savedAt) kept[id] = e;
  }
  return kept;
}

/**
 * The surface's items: what the page loaded, with this screen's own writes on
 * top until a load includes them. A write shows at once, and a reload that
 * started before it can't put the old value back.
 */
export function useWorkItems(loaded: WorkItem[], projectId?: string) {
  const [edits, setEdits] = useState<Edits>({});
  const [seed, setSeed] = useState(loaded);
  if (seed !== loaded) {
    setSeed(loaded);
    setEdits(pruneEdits(loaded, edits));
  }
  const items = useMemo(() => applyEdits(loaded, edits, projectId), [loaded, edits, projectId]);
  const writes = useRef(0);

  /** The item as the server saved it (or created it). */
  const put = useCallback((row: WorkItem, write = ++writes.current) => {
    setEdits((p) => {
      const cur = p[row.id];
      if (cur && cur.write > write) return p;
      return { ...p, [row.id]: { change: row, write, savedAt: +new Date(row.updatedAt), created: cur?.created ?? { missed: 0 } } };
    });
  }, []);

  /** Show a change now; then say how its write went. */
  const edit = useCallback(
    (id: string, change: Partial<WorkItem>) => {
      const write = ++writes.current;
      setEdits((p) => ({ ...p, [id]: { ...p[id], change: { ...p[id]?.change, ...change }, write, savedAt: null } }));
      return {
        saved: (row: WorkItem) => put(row, write),
        failed: () =>
          setEdits((p) => {
            if (p[id]?.write !== write) return p;
            const rest = { ...p };
            delete rest[id];
            return rest;
          }),
      };
    },
    [put],
  );

  const remove = useCallback((id: string) => {
    const write = ++writes.current;
    setEdits((p) => ({ ...p, [id]: { change: {}, write, savedAt: Date.now(), gone: true } }));
  }, []);

  return { items, edit, put, remove };
}
