/**
 * The Work surface's client-side data rules, without a browser or a database:
 * packing round-trips, an edit survives a reload that started before it, and a
 * live event only concerns its own project.
 */
import assert from "node:assert/strict";
import { applyEdits, pruneEdits } from "../src/modules/tasks/components/useWorkItems";
import { concernsProject } from "../src/modules/tasks/components/work-live";
import { packRows, packWork, unpackRows, unpackWork } from "../src/modules/tasks/pack";
import { displayTitle, titleHash } from "../src/modules/tasks/states";

let n = 0;
const test = (name: string, fn: () => void) => {
  fn();
  n++;
  console.log(`  ok  ${name}`);
};
type Item = Parameters<typeof applyEdits>[0][number];
const T0 = 1_700_000_000_000;
const item = (id: string, at: number, more: Partial<Item> = {}) =>
  ({ id, identifier: `ZZ-${id}`, title: id, status: "todo", projectRef: "projects:p", updatedAt: new Date(at), ...more }) as Item;
const saved = (row: Item, more = {}) => ({ change: row, write: 1, savedAt: +row.updatedAt, created: { missed: 0 }, ...more });

test("packing gives back the same rows", () => {
  const rows = [
    { id: "a", status: "todo", n: 1, at: new Date(T0), tags: ["x"], none: null },
    { id: "b", status: "todo", n: 2.5, at: null, tags: [], none: null },
    { id: "c", status: "done", n: 0, at: new Date(T0 + 1), tags: ["x"], none: null },
  ];
  assert.deepEqual(unpackRows(JSON.parse(JSON.stringify(packRows(rows, [])))), rows);
  assert.deepEqual(unpackRows(packRows([], [])), []);
});

test("a list row reads the same after packing: its short title too", () => {
  const title = "A very long title nobody wants to read in a list";
  const rows = [
    item("a", T0, { title, shortTitle: "Short one", shortTitleOf: titleHash(title) }),
    item("b", T0, { title, shortTitle: "Outdated one", shortTitleOf: "00000000" }),
    item("c", T0),
  ];
  const work = { items: rows, milestones: { milestones: [], capabilities: [], content: [] } };
  const back = unpackWork(packWork(work as unknown as Parameters<typeof packWork>[0]).packed).items;
  assert.deepEqual(back.map(displayTitle), ["Short one", title, "c"]);
});

test("no edits: the loaded list itself", () => {
  const loaded = [item("a", T0)];
  assert.equal(applyEdits(loaded, {}), loaded);
});

test("a move survives a reload from before it, and yields to one after it", () => {
  const moved = item("a", T0 + 100, { status: "done" });
  const edits = { a: saved(moved) };
  const stale = [item("a", T0)];
  assert.equal(applyEdits(stale, pruneEdits(stale, edits))[0].status, "done");
  const later = [item("a", T0 + 200, { status: "review" })];
  assert.deepEqual(pruneEdits(later, edits), {});
  assert.deepEqual(pruneEdits([moved], edits), {});
});

test("a write still on its way stays on screen whatever is loaded", () => {
  const edits = { a: { change: { status: "doing" as const }, write: 1, savedAt: null } };
  const loaded = [item("a", T0 + 999)];
  assert.equal(applyEdits(loaded, pruneEdits(loaded, edits))[0].status, "doing");
});

test("a new item shows at once, once, and only in its own project", () => {
  const edits = { b: saved(item("b", T0)) };
  const loaded = [item("a", T0)];
  assert.deepEqual(applyEdits(loaded, edits, "p").map((t) => t.id), ["a", "b"]);
  assert.deepEqual(applyEdits([...loaded, item("b", T0)], edits, "p").map((t) => t.id), ["a", "b"]);
  assert.deepEqual(applyEdits(loaded, edits, "other").map((t) => t.id), ["a"]);
  const once = pruneEdits(loaded, edits);
  assert.ok("b" in once, "kept over the load that was already running");
  assert.deepEqual(pruneEdits(loaded, once), {}, "gone when a second load still lacks it (deleted elsewhere)");
});

test("an item moved to another project leaves this page", () => {
  const edits = { a: saved(item("a", T0 + 1, { projectRef: "projects:q" })) };
  assert.deepEqual(applyEdits([item("a", T0)], edits, "p"), []);
  assert.equal(applyEdits([item("a", T0)], edits).length, 1);
});

test("a deleted item stays away until a load agrees", () => {
  const edits = { a: { change: {}, write: 1, savedAt: T0 + 5, gone: true as const } };
  const loaded = [item("a", T0)];
  assert.deepEqual(applyEdits(loaded, pruneEdits(loaded, edits)), []);
  assert.deepEqual(pruneEdits([], edits), {});
});

test("live events: own project, no project named, all work", () => {
  assert.equal(concernsProject("tasks:p", "p"), true);
  assert.equal(concernsProject("tasks:q", "p"), false);
  assert.equal(concernsProject("tasks:", "p"), false);
  assert.equal(concernsProject("cycles", "p"), true);
  assert.equal(concernsProject("", "p"), true);
  assert.equal(concernsProject("tasks:q", undefined), true);
});

console.log(`${n} passed`);
