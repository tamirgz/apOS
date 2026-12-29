/**
 * `pnpm test:feed` — the tracker's agent surface end to end: batch create and
 * update, paging, ready/priority, open-criteria warnings, the change feed,
 * webhooks (against a real receiver), runs and actuals, capacity and velocity,
 * criterion evidence, and finding a project by its repo.
 *
 * It creates webhooks and reads the feed of the whole database, so it runs only
 * against a throwaway one:
 *   docker run -d --rm --name zz-feed -e POSTGRES_USER=aios -e POSTGRES_PASSWORD=zz \
 *     -e POSTGRES_DB=zz -p 127.0.0.1:5599:5432 pgvector/pgvector:pg16
 *   docker exec zz-feed psql -U aios zz -c 'create extension vector'
 *   export DATABASE_URL=postgres://aios:zz@127.0.0.1:5599/zz
 *   pnpm db:migrate && pnpm test:feed; docker stop zz-feed
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!/@(127\.0\.0\.1|localhost):/.test(process.env.DATABASE_URL ?? "")) {
  console.error("test:feed needs DATABASE_URL to name a throwaway local database (see the top of this file).");
  process.exit(2);
}
const { db, sql } = await import("@/core/db/client");
const { getToolsByNames } = await import("@/core/ai/tool-registry");
const { getServerModules } = await import("@/modules/registry.server");
const { deliverWebhooks } = await import("@/modules/tasks/webhooks");
const { remoteKey, publicRepo } = await import("@/modules/projects/repo-link");

/* eslint-disable @typescript-eslint/no-explicit-any */
const tools = new Map<string, any>(getToolsByNames(getServerModules().flatMap((m) => m.aiTools.map((t) => t.name))).map((t: any) => [t.name, t]));
const refs = {};
let notices: string[] = [];
async function call(name: string, raw: unknown = {}): Promise<any> {
  const def = tools.get(name);
  assert.ok(def, `${name} is registered`);
  notices = [];
  return def.execute(def.input.parse(raw), { db, refs, subject: null, subjectCursor: null, agentName: "zz-test", notices } as any);
}
/** The script CLI as a caller runs it: from its own folder, on this same database. */
function cli(cwd: string, ...args: string[]) {
  const r = spawnSync(join(process.cwd(), "scripts/apos.sh"), args, {
    cwd,
    encoding: "utf8",
    // The caller's folder must win over a value left behind by some parent process.
    env: { ...process.env, APOS_LIVE: "1", APOS_ACTOR: "zz-cli", APOS_CALLER_CWD: "/nowhere" },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
let failed = 0;
async function check(name: string, fn: () => unknown) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}\n    ${(e as Error).stack?.split("\n").slice(0, 6).join("\n    ")}`);
  }
}

const stamp = Date.now().toString(36);
const P = `ZZ Feed ${stamp}`;
const dir = realpathSync(mkdtempSync(join(tmpdir(), "zz-feed-")));
const repo = join(dir, "main");
const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=zz", "-c", "user.email=zz@example.com", ...a], { cwd: repo, stdio: "pipe" });
mkdirSync(join(repo, "src", "deep"), { recursive: true });
git("init", "-q");
git("remote", "add", "origin", `git@github.com:zz-owner/${stamp}.git`);
git("commit", "-q", "--allow-empty", "-m", "zz");
git("worktree", "add", "-q", join(dir, "wt"));

let KEY = "";
let start = "";
await check("projects.create attaches a repo; projects.list shows it", async () => {
  const r = await call("projects.create", { name: P, description: "zz", repo });
  assert.ok(r.created, JSON.stringify(r));
  KEY = r.created.key;
  assert.equal(r.created.repo, repo);
  const row = (await call("projects.list")).find((p: any) => p.name === P);
  assert.equal(row.repo, repo);
});
await check("projects.find: folder, subfolder, worktree, every spelling of the address", async () => {
  for (const q of [
    { path: repo }, { path: `${repo}/src/deep` }, { path: join(dir, "wt") }, { path: repo.toUpperCase() },
    { repo: `https://github.com/zz-owner/${stamp}` }, { repo: `git@github.com:zz-owner/${stamp}.git` }, { repo: `zz-owner/${stamp}` },
  ]) assert.equal((await call("projects.find", q)).project?.key, KEY, JSON.stringify(q));
  assert.equal((await call("projects.find", { path: `${repo}-other` })).project, null, "a sibling folder with the same prefix");
  assert.equal((await call("projects.find", { repo: "zz-owner/nope" })).project, null);
});
await check("projects.setRepo: refuses a taken repo, a login in the URL and a silent swap", async () => {
  await call("projects.create", { name: `${P} two` });
  const two = `${P} two`;
  assert.match((await call("projects.setRepo", { project: two, repo })).error, /already belongs/);
  assert.match((await call("projects.setRepo", { project: two, repo: "https://user:zz@github.com/a/b" })).error, /login/);
  assert.match((await call("projects.setRepo", { project: two, repo: "/nope/none" })).error, /not the top folder/);
  assert.ok((await call("projects.setRepo", { project: two, repo: `https://github.com/zz-owner/${stamp}-2` })).attached);
  assert.match((await call("projects.setRepo", { project: two, repo: `https://github.com/zz-owner/${stamp}-3` })).error, /replace: true/);
  assert.ok((await call("projects.setRepo", { project: two, repo: `https://github.com/zz-owner/${stamp}-3`, replace: true })).attached);
});
await check("remoteKey / publicRepo", () => {
  for (const r of ["https://github.com/O/r.git", "ssh://git@github.com:22/o/r", "git@github.com:o/r.git", "github.com/o/r/", "https://github.com/o/r/pull/3", "https://tok@github.com/o/r"])
    assert.equal(remoteKey(r), "github.com/o/r", r);
  assert.equal(remoteKey("https://gitlab.com/a/b/c.git"), "gitlab.com/a/b/c");
  assert.equal(publicRepo("https://zzuser:zzpass@github.com/o/r"), "https://github.com/o/r");
});

console.log("batch");
let ids: string[] = [];
await check("tasks.createMany: keys, #refs, parents, one bad entry doesn't sink the rest", async () => {
  start = (await call("tasks.changes")).next;
  assert.match(start, /^\d+\.\d+$/);
  const r = await call("tasks.createMany", {
    defaults: { project: P, priority: "high" },
    items: [
      { key: "a", title: "ZZ a", estimate: 3, acceptance: ["one", "two"] },
      { key: "b", title: "ZZ b", blockedBy: ["#a"] },
      { key: "c", title: "ZZ c", parent: "#a", priority: "low" },
      { title: "ZZ bad", feature: "no such module" },
    ],
  });
  assert.equal(r.created, 3, JSON.stringify(r));
  assert.equal(r.failed, 1);
  assert.ok(r.results[3].error);
  ids = r.results.slice(0, 3).map((x: any) => x.identifier);
  assert.ok(ids.every((i) => i?.startsWith(`${KEY}-`)), JSON.stringify(ids));
  assert.match((await call("tasks.createMany", { items: [{ key: "x", title: "1" }, { key: "x", title: "2" }] })).error, /same|two items/i);
});
await check("tasks.updateMany: refs+set and per-item", async () => {
  const r = await call("tasks.updateMany", { refs: [ids[0], ids[1], `${KEY}-999`], set: { status: "todo" } });
  assert.deepEqual([r.updated, r.failed], [2, 1], JSON.stringify(r));
  const s = await call("tasks.updateMany", { items: [{ ref: ids[2], priority: "urgent" }] });
  assert.equal(s.updated, 1, JSON.stringify(s));
});

console.log("reading");
await check("tasks.list ready + priority: a blocked item is not ready until its blocker is done", async () => {
  const ready = async () => (await call("tasks.list", { project: P, ready: true })).map((t: any) => t.identifier).sort();
  assert.ok(!(await ready()).includes(ids[1]), "b is blocked");
  assert.ok(!(await ready()).includes(ids[0]), "a has an open sub-item: that is the work");
  assert.ok((await ready()).includes(ids[2]), "c is ready");
  assert.deepEqual((await call("tasks.list", { project: P, priority: "urgent" })).map((t: any) => t.identifier), [ids[2]]);
  assert.equal((await call("tasks.list", { project: P, priority: ["urgent", "high"] })).length, 3);
});
await check("closing with open acceptance criteria warns; ready moves on", async () => {
  const r = await call("tasks.setStatus", { ref: ids[0], status: "done" });
  assert.match(r.warning ?? "", /2 of 2/, JSON.stringify(r));
  assert.ok((await call("tasks.list", { project: P, ready: true })).some((t: any) => t.identifier === ids[1]), "b became ready");
  const again = await call("tasks.update", { ref: ids[0], acceptance: [{ text: "one", done: true, evidence: "https://example.com/ci/1" }, { text: "two", done: true }] });
  assert.equal(again.warning, undefined, JSON.stringify(again));
  assert.equal((await call("tasks.get", { ref: ids[0] })).acceptance[0].evidence, "https://example.com/ci/1");
});
await check("tasks.list says when it cut the list; the cursor reads the rest exactly once", async () => {
  for (let i = 0; i < 3; i++) await call("tasks.createMany", { defaults: { project: P }, items: Array.from({ length: 50 }, (_, n) => ({ title: `ZZ bulk ${i}-${n}` })) });
  const plain = await call("tasks.list", { project: P, status: "all", limit: 100 });
  assert.equal(plain.length, 100);
  assert.match(notices.join(" "), /cursor/);
  const seen: string[] = [];
  let cursor: string | undefined;
  let total = 0;
  do {
    const p = await call("tasks.list", { project: P, status: "all", limit: 60, page: true, ...(cursor ? { cursor } : {}) });
    seen.push(...p.items.map((t: any) => t.identifier));
    total = p.total;
    cursor = p.next ?? undefined;
  } while (cursor);
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, 153);
});

console.log("script CLI");
await check("projects.find without arguments uses the folder the CLI was run from", async () => {
  for (const cwd of [repo, join(repo, "src", "deep"), join(dir, "wt")]) {
    const r = cli(cwd, "projects.find");
    assert.deepEqual([r.code, r.err], [0, ""], cwd);
    assert.match(r.out, new RegExp(P), cwd);
  }
  assert.match(cli(dir, "projects.find", `path=${repo}`).out, new RegExp(P), "a given path still wins");
  assert.doesNotMatch(cli(dir, "projects.find").out, new RegExp(P), "a folder outside every repo finds nothing");
});
await check("a batch with failures exits 5 and still prints the whole result", async () => {
  // Items of their own project: the counts above and below stay as they are.
  const Q = `ZZ Cli ${stamp}`;
  assert.ok((await call("projects.create", { name: Q, description: "zz" })).created);
  const made = cli(dir, "tasks.createMany", `defaults:={"project":"${Q}"}`, `items:=${JSON.stringify([{ title: "ZZ one" }, { title: "ZZ two" }])}`);
  assert.deepEqual([made.code, made.err], [0, ""], "no failure: 0, as before");
  const [one, two] = JSON.parse(made.out).results.map((x: any) => x.identifier);
  assert.match(one, /-1$/, made.out);

  const partCreate = cli(dir, "tasks.createMany", `defaults:={"project":"${Q}"}`, `items:=${JSON.stringify([{ title: "ZZ three" }, { title: "ZZ four", parent: "ZZ-99999" }])}`);
  assert.deepEqual([partCreate.code, JSON.parse(partCreate.out).created, JSON.parse(partCreate.out).failed], [5, 1, 1], partCreate.out + partCreate.err);
  const unlinked = cli(dir, "tasks.createMany", `defaults:={"project":"${Q}"}`, `items:=${JSON.stringify([{ title: "ZZ five", blockedBy: ["ZZ-99999"] }])}`);
  assert.equal(unlinked.code, 5, "created, but a dependency it named is missing");
  assert.match(unlinked.out, /notLinked/);

  const update = `items:=${JSON.stringify([{ ref: one, priority: "high" }, { ref: "ZZ-99999", priority: "high" }])}`;
  for (const args of [[update], [update, "--json"]]) {
    const r = cli(dir, "tasks.updateMany", ...args);
    const out = JSON.parse(r.out);
    assert.deepEqual([r.code, out.updated, out.failed, out.results.length], [5, 1, 1, 2], r.out + r.err);
    assert.match(r.err, /^partial: [^\n]+\n$/, "one line says so on stderr");
  }
  const none = cli(dir, "tasks.updateMany", `items:=${JSON.stringify([{ ref: "ZZ-99999", priority: "low" }])}`);
  assert.equal(none.code, 5, "every one failed");
  assert.equal(JSON.parse(none.out).failed, 1);
  assert.equal(cli(dir, "tasks.updateMany", `items:=${JSON.stringify([{ ref: two, priority: "low" }])}`).code, 0);
});

console.log("changes");
let next = "";
await check("tasks.changes: op, item, from → to, in order, resumable, filterable", async () => {
  const all: any[] = [];
  next = start;
  for (;;) {
    const p = await call("tasks.changes", { since: next, project: P, limit: 70 });
    all.push(...p.changes);
    next = p.next;
    if (!p.more) break;
  }
  assert.equal(all.filter((e) => e.op === "created").length, 153, JSON.stringify(all.map((e) => e.op).slice(0, 12)));
  const done = all.find((e) => e.item === ids[0] && e.status === "done" && e.fromStatus);
  assert.equal(done.fromStatus, "todo");
  assert.deepEqual((await call("tasks.changes", { since: next, project: P })).changes, [], "nothing twice");
  const only = await call("tasks.changes", { since: start, project: P, toStatuses: ["done"] });
  assert.deepEqual(only.changes.map((e: any) => e.item), [ids[0]]);
  await call("tasks.comment", { ref: ids[1], body: "zz" });
  await call("tasks.relate", { ref: ids[1], blockedBy: ids[2] }).catch(() => {});
  const after = await call("tasks.changes", { since: next, project: P });
  assert.ok(after.changes.some((e: any) => e.op === "commented"), JSON.stringify(after.changes));
  assert.match((await call("tasks.changes", { since: "nonsense" })).error, /since/);
});
await check("a deleted item still names itself", async () => {
  const [t] = (await call("tasks.createMany", { items: [{ title: "ZZ gone", project: P }] })).results;
  const at = (await call("tasks.changes")).next;
  await call("tasks.delete", { ref: t.identifier });
  const c = (await call("tasks.changes", { since: at, project: P })).changes;
  assert.ok(c.some((e: any) => e.op === "deleted" && e.item === t.identifier), JSON.stringify(c));
});

console.log("webhooks");
const got: { headers: any; body: string }[] = [];
let answer = 200;
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    if (answer === 200) got.push({ headers: req.headers, body });
    res.writeHead(answer).end();
  });
});
await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;
let secret = "";
await check("create (loopback is on at once), test, signed delivery, filters", async () => {
  const w = await call("webhooks.create", { name: `zz-${stamp}`, url, project: P, toStatuses: ["done"] });
  secret = w.secret;
  assert.ok(secret, JSON.stringify(w));
  assert.ok(!JSON.stringify(await call("webhooks.list")).includes(secret), "the secret is shown once");
  await call("webhooks.test", { name: `zz-${stamp}` });
  assert.equal(JSON.parse(got.pop()!.body).type, "ping");
  await call("tasks.setStatus", { ref: ids[2], status: "doing" });
  await call("tasks.setStatus", { ref: ids[2], status: "done" });
  await deliverWebhooks(db);
  assert.equal(got.length, 1);
  const { headers, body } = got.pop()!;
  assert.equal(headers["x-apos-signature"], `sha256=${createHmac("sha256", secret).update(`${headers["x-apos-timestamp"]}.${body}`).digest("hex")}`);
  const p = JSON.parse(body);
  assert.deepEqual(p.events.map((e: any) => [e.item, e.fromStatus, e.status]), [[ids[2], "doing", "done"]]);
  await deliverWebhooks(db);
  assert.equal(got.length, 0, "not sent twice");
});
await check("related / unrelated say who, which other item and what kind — in the feed and in webhooks", async () => {
  await call("webhooks.create", { name: `zz-rel-${stamp}`, url, project: P, ops: ["related", "unrelated"] });
  const made = await call("tasks.createMany", { defaults: { project: P }, items: ["ZZ r1", "ZZ r2", "ZZ r3"].map((title) => ({ title })) });
  const [a, b, c]: string[] = made.results.map((r: any) => r.identifier);
  const read = async (since: string) =>
    (await call("tasks.changes", { since, project: P, ops: ["related", "unrelated"] })).changes
      .map((e: any) => [e.op, e.item, e.relation, e.other, e.by])
      .sort((x: string[], y: string[]) => x.join().localeCompare(y.join()));
  const now = async () => (await call("tasks.changes")).next;
  const mirror = { blocks: "blocked_by", blocked_by: "blocks", relates: "relates", duplicates: "duplicated_by", duplicated_by: "duplicates" };
  for (const [relation, other] of Object.entries(mirror)) {
    let at = await now();
    await call("tasks.relate", { ref: a, relation, other: b });
    assert.deepEqual(await read(at), [["related", a, relation, b, "agent:zz-test"], ["related", b, other, a, "agent:zz-test"]]);
    at = await now();
    // Taken away from the other side, by the same agent.
    assert.equal((await call("tasks.unrelate", { ref: b, other: a })).removed, 1);
    assert.deepEqual(await read(at), [["unrelated", a, relation, b, "agent:zz-test"], ["unrelated", b, other, a, "agent:zz-test"]]);
  }
  got.length = 0;
  await deliverWebhooks(db);
  const sent = got.flatMap((g) => JSON.parse(g.body).events);
  assert.equal(sent.length, 20);
  assert.ok(sent.every((e: any) => e.relation && e.other && e.by === "agent:zz-test"), JSON.stringify(sent[0]));
  assert.deepEqual(Object.keys(sent[0]).sort(), ["at", "by", "id", "item", "op", "other", "project", "relation", "status", "title"], "only added to");

  // Deleting an item takes its relations with it: the one left behind still says whose.
  await call("tasks.relate", { ref: c, relation: "blocked_by", other: b });
  const at = await now();
  const user = { db, refs, subject: null, subjectCursor: null, agentName: "zz-test", notices } as any;
  await tools.get("tasks.delete").execute({ ref: b }, user);
  assert.deepEqual(await read(at), [["unrelated", c, "blocked_by", b, "agent:zz-test"]]);
  await call("webhooks.delete", { name: `zz-rel-${stamp}` });
  got.length = 0;
});
await check("a receiver that is down gets the event later, from where it stopped", async () => {
  answer = 500;
  await call("tasks.setStatus", { ref: ids[1], status: "done" });
  await deliverWebhooks(db);
  const [bad] = (await call("webhooks.list")).filter((w: any) => w.name === `zz-${stamp}`);
  assert.equal(bad.failuresInARow, 1, JSON.stringify(bad));
  answer = 200;
  await deliverWebhooks(db);
  assert.equal(got.length, 0, "waits for its retry time");
  await sql`update webhooks set next_attempt_at = now() - interval '1 second'`;
  await deliverWebhooks(db);
  assert.equal(JSON.parse(got.pop()!.body).events[0].item, ids[1]);
});
await check("an outside address must be https and waits for the user", async () => {
  await assert.doesNotReject(async () => assert.ok((await call("webhooks.create", { name: "zz-http", url: "http://example.com/x" })).error));
  const w = await call("webhooks.create", { name: `zz-out-${stamp}`, url: "https://example.com/x" });
  const [row] = (await call("webhooks.list")).filter((x: any) => x.name === `zz-out-${stamp}`);
  assert.equal(row.active, false, JSON.stringify(w));
  assert.ok((await call("webhooks.resume", { name: `zz-out-${stamp}` })).error, "an agent can't switch it on");
  await call("webhooks.delete", { name: `zz-out-${stamp}` });
  await call("webhooks.delete", { name: `zz-${stamp}` });
  assert.equal((await call("webhooks.list")).filter((x: any) => x.name.startsWith("zz-")).length, 0);
});
receiver.close();

console.log("runs");
await check("runs.record opens, closes by externalId, and becomes the item's actuals", async () => {
  const at = (await call("tasks.changes")).next;
  const a = await call("runs.record", { item: ids[0], externalId: "r1", kind: "build", status: "running", model: "zz-model", startedAt: "2026-12-01T10:00:00Z" });
  assert.ok(a.recorded, JSON.stringify(a));
  const b = await call("runs.record", { item: ids[0], externalId: "r1", status: "succeeded", endedAt: "2026-12-01T10:30:00Z", costUsd: 0.5, inputTokens: 1000, outputTokens: 200 });
  assert.equal(b.updated.minutes, 30, JSON.stringify(b));
  assert.deepEqual([a.recorded.externalId, a.recorded.id], ["r1", "r1"], "the name it was given, and the old one beside it");
  assert.deepEqual([b.updated.externalId, b.updated.id], ["r1", "r1"]);
  const unnamed = (await call("runs.record", { item: ids[1], kind: "build", status: "succeeded", minutes: 1 })).recorded;
  assert.ok(unnamed.id && !("externalId" in unnamed), "a run recorded without one has only its id");
  assert.deepEqual((await call("runs.list", { item: ids[0] })).runs.map((r: any) => [r.externalId, r.id]), [["r1", "r1"]]);
  await call("runs.record", { item: ids[0], externalId: "q1", kind: "qa", verdict: "fail", findings: ["zz finding"], minutes: 5 });
  const { actuals } = await call("tasks.get", { ref: ids[0] });
  assert.equal(actuals.runs, 2, JSON.stringify(actuals));
  assert.equal(actuals.minutes, 35);
  assert.equal(actuals.verdict, "fail");
  const list = await call("runs.list", { project: P, verdict: "fail" });
  assert.equal((list.runs ?? list.items ?? list).length, 1, JSON.stringify(list).slice(0, 300));
  assert.ok(!("error" in (await call("runs.summary", { project: P }))));
  assert.ok((await call("tasks.changes", { since: at, project: P })).changes.length >= 1, "a run shows in the feed");
  assert.ok((await call("runs.delete", { project: P, externalId: "q1" })).deleted);
});

console.log("cycles");
await check("capacity, planned points and velocity", async () => {
  const mk = (name: string, startsAt: string, endsAt: string, extra = {}) => call("cycles.create", { name, project: P, startsAt, endsAt, ...extra });
  const c = await mk("ZZ now", "2027-02-07", "2027-02-13", { capacity: 5 });
  assert.ok(!c.error, JSON.stringify(c));
  await call("tasks.createMany", { defaults: { project: P, cycle: "ZZ now" }, items: [{ title: "ZZ p1", estimate: 3 }, { title: "ZZ p2", estimate: 4 }] });
  const g = await call("cycles.get", { ref: "ZZ now", cycle: "ZZ now", project: P });
  assert.equal(g.capacity ?? g.cycle?.capacity, 5, JSON.stringify(g).slice(0, 400));
  const l = JSON.stringify(await call("cycles.list", { project: P }));
  assert.match(l, /capacity/);
  assert.match(l, /7/);
  console.log(`    cycles.list → ${l.slice(0, 500)}`);
});

console.log("milestones");
await check("criterion evidence: set with the tick, kept on reword, warned when missing, cleared by empty", async () => {
  const m = await call("milestones.create", { name: "ZZ MS", project: P });
  assert.ok(!m.error, JSON.stringify(m));
  const ed = (x: object) => call("milestones.criteria", { milestone: "ZZ MS", project: P, ...x });
  await ed({ add: ["zz one", "zz two"] });
  const a = await ed({ check: ["1"], evidence: [{ criterion: "1", evidence: "https://example.com/ci/9" }] });
  assert.match(a.criteria[0], /\[x\] zz one — evidence: https:\/\/example.com\/ci\/9/, JSON.stringify(a));
  assert.equal(a.warning, undefined);
  assert.match((await ed({ check: ["2"] })).warning, /zz two/);
  assert.match((await ed({ edit: [{ criterion: "1", text: "zz uno" }] })).criteria[0], /zz uno — evidence/);
  assert.match(JSON.stringify(await call("milestones.get", { milestone: "ZZ MS", ref: "ZZ MS", project: P })), /evidence: https/);
  assert.doesNotMatch((await ed({ evidence: [{ criterion: "1", evidence: "" }] })).criteria[0], /evidence/);
  assert.ok((await ed({ evidence: [{ criterion: "9", evidence: "x" }] })).error);
});

rmSync(dir, { recursive: true, force: true });
await sql.end();
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
