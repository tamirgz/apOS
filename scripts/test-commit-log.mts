/**
 * DB-free checks of the commit sweep: which wordings close an item, and that a
 * merge commit's message is read, so "Closes X-1" in a non-squash merge
 * finishes the item.
 * Run: pnpm exec tsx scripts/test-commit-log.mts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanMessage } from "@/modules/tasks/closing";
import { commitMessage, gitLog, parseLog } from "@/modules/tasks/commits";

// ── Wordings ────────────────────────────────────────────────────────────────
// The rule: a closing word counts only when the closing statement stands on its
// own. Everything else leaves the item open and lists it in `skipped`, so the
// item gets its note.
const ONE = ["ZZ-1"];
const CLOSES: [string, string[]?][] = [
  ["Closes ZZ-1"],
  ["This PR closes ZZ-1."],
  ["Closes: ZZ-1, ZZ-2 and ZZ-3", ["ZZ-1", "ZZ-2", "ZZ-3"]],
  ["- fixes ZZ-1"],
  ["ZZ-9 fix(engine): resolves ZZ-1"],
  ["Merge branch x\n\nCloses ZZ-1"],
  ["Fully closes ZZ-1"],
  ["We finally closed ZZ-1"],
  // ignored before, not even in `skipped`
  ["**Closes** ZZ-1"],
  ["Closes #ZZ-1"],
  ["Closes [ZZ-1](https://x)"],
  // more of the same
  ["**Closes [#ZZ-1](https://x/ZZ-1)**"],
  ["__Closes:__ ZZ-1"],
  ["Closes **ZZ-1**, *ZZ-2*", ["ZZ-1", "ZZ-2"]],
  ["Closes ZZ-1, ZZ-2, and ZZ-3.", ["ZZ-1", "ZZ-2", "ZZ-3"]],
  ["Closes ZZ-1, closes ZZ-2,\ncloses ZZ-3", ["ZZ-1", "ZZ-2", "ZZ-3"]],
  ["Closes ZZ-1 and fixes ZZ-2", ["ZZ-1", "ZZ-2"]],
  ["feat: x (closes ZZ-1)"],
  ["feat: x (Closes ZZ-1) (#12)"],
  ["ZZ-9 part 4 of 4: x is not read twice (closes ZZ-1)"],
  ["feat: x (#12)\nCloses ZZ-1"],
  ["feat: x (#12)\n\nIt does y.\nCloses ZZ-1"],
  ["feat: x\n\nCloses ZZ-1\nCo-Authored-By: A <a@example.com>"],
  ["feat: x\n\nReviewed-by: A <a@example.com>\nCloses ZZ-1"],
  ["feat: x\n\nRefs ZZ-2\nCloses ZZ-1"],
  ["feat: x\n\nCloses ZZ-1. Part of ZZ-2 (G1)."],
  ["feat: x\n\n<!-- link the item -->\nCloses ZZ-1"],
  ["feat: x\r\n\r\nCloses ZZ-1\r\n"],
  ["feat: x\n\n* feat: part one\n* fix: part two (closes ZZ-1)"],
  ["feat: x\n\n- [x] closes ZZ-1"],
  ["feat: x\n\n## Issue\n\nCloses ZZ-1"],
  ["feat: x\n\n```\nsample\n```\nCloses ZZ-1"],
];
const LEAVES_OPEN: [string, string[]?][] = [
  ["This closes ZZ-1 only in part"],
  ["Closes ZZ-1? Not yet"],
  ["It fixes ZZ-1 partly; part 2 follows"],
  ["TODO: close ZZ-1"],
  ["Next: fix ZZ-1"],
  ["This will not, by itself, close ZZ-1"],
  ["Before release, close ZZ-1"],
  ["Once merged, closes ZZ-1 after part 2"],
  ["Reopens the work: closed ZZ-1 by mistake"],
  ["The old commit said:\nCloses ZZ-1"],
  ["    Closes ZZ-1  (sample output)"],
  ["<!-- Closes ZZ-1 -->"],
  ["This PR does part 1.\nIt does not\nclose ZZ-1"],
  // right before, must stay right
  ["Does not close ZZ-1"],
  ["Never write Closes ZZ-1"],
  ["`Closes ZZ-1`"],
  ["'Closes ZZ-1'"],
  ['"Closes ZZ-1"'],
  ["Partially fixes ZZ-1"],
  // words after the id
  ["Closes ZZ-1 (part 1)"],
  ["Closes ZZ-1 once part 2 lands"],
  ["Closes ZZ-1, but not the docs"],
  ["Closes ZZ-1 …"],
  ["Closes ZZ-1. Only in part, though."],
  ["feat: x\n\nCloses ZZ-1\nonly in part"],
  ["feat: x\n\nCloses ZZ-1:\n- part one only"],
  ["Closes ZZ-1 or ZZ-2", ["ZZ-1", "ZZ-2"]],
  ["Closes half of ZZ-1, ZZ-2", ["ZZ-1", "ZZ-2"]],
  ["fix: ZZ-1 first of three fixes"],
  // words before the keyword, on any line
  ["The next PR closes ZZ-1"],
  ["ZZ-9 is next. It closes ZZ-1"],
  ["Hopefully closes ZZ-1"],
  ["Should be merged first — closes ZZ-1"],
  ["feat: x\n\nIt is unclear whether this\ncloses ZZ-1"],
  ["It is unclear whether this\ncloses ZZ-1"],
  ["feat: x\n\nA later change, e.g.\nCloses ZZ-1"],
  ["feat: x\n\nThe template reads:\n\nCloses ZZ-1"],
  ["feat: x\n\nStill to do:\n- closes ZZ-1"],
  ["feat: x\n\n## Follow-ups\n\n- closes ZZ-1"],
  ["feat: x\n\n- later\n  - closes ZZ-1"],
  ["feat: x\n\n- [ ] closes ZZ-1"],
  ["feat: x\n\nAlso\n\nclose ZZ-1"],
  // code, quotes, comments, struck out
  ["feat: x\n\n\tCloses ZZ-1"],
  ["feat: x\n\n    Closes ZZ-1"],
  ["feat: x\n\n```\nCloses ZZ-1\n```"],
  ["feat: x\n\n> Closes ZZ-1"],
  ["feat: x\n\n> He said\nCloses ZZ-1"],
  ["feat: x\n\n<!--\nCloses ZZ-1\n-->"],
  ["feat: x\n\n<pre>\nCloses ZZ-1\n</pre>"],
  ["~~Closes ZZ-1~~"],
  ["Closes `ZZ-1`"],
  // taking work back
  ["revert: feat x\n\nCloses ZZ-1"],
  ['Revert "feat: x (Closes ZZ-1)"\n\nThis reverts commit abc1234.'],
  ["WIP: x (closes ZZ-1)"],
];
let wrong = 0;
for (const [list, kind] of [[CLOSES, "closes"], [LEAVES_OPEN, "skipped"]] as const) {
  const other = kind === "closes" ? "skipped" : "closes";
  for (const [message, ids = ONE] of list) {
    const got = scanMessage(message);
    if (String(got[kind]) === String(ids) && got[other].length === 0) continue;
    wrong++;
    console.error(`FAIL ${JSON.stringify(message)}: expected ${kind}=${ids}, got closes=${got.closes} skipped=${got.skipped}`);
  }
}
assert.equal(wrong, 0, `${wrong} of ${CLOSES.length + LEAVES_OPEN.length} wordings read wrongly`);
// An item that is only mentioned near a closing word gets no note.
for (const m of ["Fixes the crash seen in ZZ-1", "ZZ-1 part 1 of 4 (#540)", "fix(web): the ZZ-1 list", "Resolve the ZZ-1 review notes"])
  assert.deepEqual(scanMessage(m), { mentions: ONE, closes: [], skipped: [] }, m);
console.log(`ok  ${CLOSES.length} wordings close, ${LEAVES_OPEN.length} leave the item open and listed as skipped`);

// Indentation is what marks a code block, so reading the log must not eat it.
{
  const [c] = parseLog(`${"a".repeat(40)}\x1fzz\x1f2026-10-20T14:51:00+00:00\x1ffeat: x\x1f\n    Closes ZZ-1\n\x1e`);
  assert.deepEqual(scanMessage(commitMessage(c)).closes, []);
  console.log("ok  an indented first body line stays code");
}

// ── Reading git ─────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "apos-commit-log-"));
const git = (...a: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], {
    encoding: "utf8",
  }).trim();
try {
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a"), "1");
  git("add", "a");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "feat");
  writeFileSync(join(dir, "b"), "1");
  git("add", "b");
  git("commit", "-qm", "ZZM-2 part one");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "c"), "1");
  git("add", "c");
  git("commit", "-qm", "unrelated on main");
  git("merge", "-q", "--no-ff", "feat", "-m", "Merge feat\n\nCloses ZZM-1 and ZZM-2");
  const head = git("rev-parse", "HEAD");

  const commits = await gitLog(dir, [`${base}..${head}`]);
  const merge = commits.find((c) => c.sha === head);
  assert.ok(merge, "the merge commit is read");
  assert.deepEqual(scanMessage(`${merge.subject}\n${merge.body}`).closes, ["ZZM-1", "ZZM-2"]);
  assert.equal(commits.length, 3, "the branch's commit and main's commit are still read");
  console.log("ok  gitLog reads merge commits and their Closes line");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
