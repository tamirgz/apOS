/**
 * DB-free check of the commit sweep's git reading: a merge commit's message is
 * read, so "Closes X-1" in a non-squash merge finishes the item.
 * Run: pnpm exec tsx scripts/test-commit-log.mts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitLog, scanMessage } from "@/modules/tasks/commits";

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
