import type { ModuleJob } from "@/core/modules/types.server";
import { trimEvents } from "./changes";
import { backfillWork, expireClaims } from "./core";
import { linkCommits } from "./commits";
import { reconcileDoneCycles } from "./cycles";
import { syncFromWorkbench, syncPendingWorkbenchLinks } from "./delegate";

// Changes arrive in bursts (one NOTIFY per statement), so those within
// WEBHOOK_WAIT_MS go out together. The wait also lets a change's own
// transaction finish, which the feed insists on (changes.ts).
const WEBHOOK_WAIT_MS = 1_000;
let waitingToSend: Promise<void> | null = null;
let lastPass: Promise<void> = Promise.resolve();

export const workJobs: ModuleJob[] = [
  {
    // Outgoing webhooks: on every change (work_event), and once a minute for
    // retries. Each webhook's cursor is its ledger, so a pass with nothing due
    // is one small query.
    channel: "work_event",
    schedule: "* * * * *",
    runOnBoot: true,
    handle: async (_payload, ctx) => {
      waitingToSend ??= new Promise<void>((r) => setTimeout(r, WEBHOOK_WAIT_MS)).then(() => {
        waitingToSend = null; // a change from here on needs its own pass
        const pass = async () => {
          const { deliverWebhooks } = await import("./webhooks");
          const n = await deliverWebhooks(ctx.db);
          if (n) console.log(`[work] webhooks: ${n} change(s) delivered`);
        };
        // One pass at a time, or two would send the same changes.
        return (lastPass = lastPass.then(pass, pass));
      });
      return waitingToSend;
    },
  },
  {
    // Short display titles for long titles (local model, originals untouched).
    // Ledgered by title hash, so a pass with nothing new is a cheap no-op.
    channel: "work_short_titles",
    schedule: "7,37 * * * *",
    handle: async (_payload, ctx) => {
      const { fillShortTitles } = await import("./short-titles");
      const r = await fillShortTitles(ctx.db, 30, (m) => console.log(`[work] ${m}`));
      if (r.written) console.log(`[work] short titles: ${r.written} written, ${r.pending} pending`);
    },
  },
  {
    // Identifiers stay complete (every project a key, every item a number) and
    // Workbench outcomes missed while the worker was down get written back,
    // expired claims are cleared, and a done item filed outside the cycle of
    // its done date moves there. Idempotent — a no-op when nothing is missing.
    channel: "work_backfill",
    schedule: "*/15 * * * *",
    runOnBoot: true,
    handle: async (_payload, ctx) => {
      const r = await backfillWork(ctx.db);
      const wb = await syncPendingWorkbenchLinks(ctx.db);
      const claims = await expireClaims(ctx.db);
      const refiled = await reconcileDoneCycles(ctx.db);
      const trimmed = await trimEvents(ctx.db);
      if (trimmed) console.log(`[work] change feed: ${trimmed} old event(s) trimmed`);
      if (r.keys || r.numbers || wb || claims || refiled) {
        console.log(
          `[work] backfill: ${r.keys} key(s), ${r.numbers} number(s), ${wb} workbench write-back(s), ${claims} expired claim(s), ${refiled} done item(s) refiled to their cycle`,
        );
      }
    },
  },
  {
    // Commits mentioning KEY-N → links; "fixes KEY-N" → done. Reads the cache
    // clones project_repos_sync keeps fresh; per-repo ledger, so cheap.
    channel: "work_commit_links",
    schedule: "*/10 * * * *",
    runOnBoot: true,
    handle: async (_payload, ctx) => {
      const r = await linkCommits(ctx.db);
      if (r.linked || r.closed) console.log(`[work] commits: ${r.linked} link(s), ${r.closed} closed across ${r.repos} repo(s)`);
    },
  },
  {
    // A delegated item's Workbench run changed state → write it back.
    channel: "workbench_changed",
    handle: async (payload, ctx) => {
      if (!/^[0-9a-f-]{36}$/.test(payload)) return;
      const n = await syncFromWorkbench(ctx.db, payload);
      if (n) console.log(`[work] workbench ${payload.slice(0, 8)} → ${n} item(s) updated`);
    },
  },
  {
    channel: "plane_import",
    handle: async (payload, ctx) => {
      const { runPlaneJob } = await import("./plane/import");
      const { planeConfig, httpTransport } = await import("./plane/client");
      const cfg = await planeConfig();
      await runPlaneJob(ctx.db, payload, cfg ? httpTransport(cfg, (m) => console.log(`[plane] ${m}`)) : null);
    },
  },
];
