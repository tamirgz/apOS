import { createHmac, randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, or } from "drizzle-orm";
import type { Db } from "@/core/db/client";
import { notify } from "@/core/notify";
import { projects } from "@/modules/projects/schema";
import { formatCursor, headCursor, publicEvent, readEvents, type EventPage } from "./changes";
import { webhooks, type Webhook, type WorkEventOp } from "./schema";

/**
 * Outgoing webhooks: apOS POSTs the change feed to an address, in order, at
 * least once. The cursor on the row moves only after a 2xx, so a receiver that
 * is down misses nothing; it gets the backlog when it is back.
 */
const BATCH = 100;
const TIMEOUT_MS = 10_000;
/** Give up (and tell the user) after this many failures in a row, about a day. */
const MAX_FAILURES = 30;
/** Batches per webhook per pass, so a long backlog can't hold up the others. */
const MAX_BATCHES = 20;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function checkUrl(raw: string): { url: string; local: boolean } | { error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: "Not a valid URL." };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "The URL must start with http:// or https://." };
  if (u.username || u.password) return { error: "Don't put a login in the URL; check the signature header instead." };
  const local = LOOPBACK.has(u.hostname);
  if (!local && u.protocol !== "https:") return { error: "An address outside this Mac must use https://." };
  return { url: u.toString(), local };
}

export const isLocal = (url: string) => LOOPBACK.has(new URL(url).hostname);

/** A URL without its query, for lists: query strings often hold a token. */
export function displayUrl(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname}${u.search ? "?…" : ""}`;
}

export const WAITING_FOR_USER = "waiting for the user to switch it on in Settings";

export async function createWebhook(
  db: Db,
  input: { name: string; url: string; projectId: string | null; ops?: WorkEventOp[]; toStatuses?: string[]; by: string; byUser?: boolean },
): Promise<{ webhook: Webhook; secret: string } | { error: string }> {
  const target = checkUrl(input.url);
  if ("error" in target) return target;
  const secret = `whsec_${randomBytes(24).toString("hex")}`;
  const head = await headCursor(db);
  // Sending work titles off this Mac is the user's call, not an agent's.
  const held = !target.local && !input.byUser;
  const [webhook] = await db
    .insert(webhooks)
    .values({
      name: input.name.trim(),
      url: target.url,
      secret,
      projectId: input.projectId,
      ops: input.ops?.length ? input.ops : null,
      toStatuses: input.toStatuses?.length ? input.toStatuses : null,
      active: !held,
      pausedReason: held ? WAITING_FOR_USER : null,
      cursorXid: head.xid,
      cursorSeq: head.seq,
      createdBy: input.by,
    })
    .returning();
  return { webhook, secret };
}

/** Switch on or off. One that waited for the user starts from now; a paused one continues where it stopped. */
export async function setWebhookActive(db: Db, id: string, active: boolean, reason = "switched off"): Promise<Webhook | null> {
  const [cur] = await db.select().from(webhooks).where(eq(webhooks.id, id));
  if (!cur) return null;
  const head = active && cur.pausedReason === WAITING_FOR_USER ? await headCursor(db) : null;
  const [row] = await db
    .update(webhooks)
    .set({
      active,
      pausedReason: active ? null : reason,
      failures: 0,
      nextAttemptAt: null,
      ...(head ? { cursorXid: head.xid, cursorSeq: head.seq } : {}),
    })
    .where(eq(webhooks.id, id))
    .returning();
  return row;
}

export const listWebhooks = (db: Db) => db.select().from(webhooks).orderBy(asc(webhooks.createdAt));

export function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

async function post(hook: Webhook, delivery: string, payload: unknown): Promise<{ status: number | null; error: string | null }> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const res = await fetch(hook.url, {
      method: "POST",
      redirect: "manual", // a redirect could lead somewhere nobody agreed to
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "apOS-webhook",
        "X-Apos-Delivery": delivery,
        "X-Apos-Timestamp": timestamp,
        "X-Apos-Signature": sign(hook.secret, timestamp, body),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    return { status: res.status, error: res.ok ? null : `answered ${res.status}` };
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    return { status: null, error: cause ?? (e as Error).message };
  }
}

/** One signed "ping", so a receiver can be checked without changing any item. */
export async function pingWebhook(hook: Webhook) {
  return post(hook, `ping-${Date.now()}`, { type: "ping", webhook: hook.name, events: [] });
}

async function projectNames(db: Db, events: EventPage["events"]): Promise<Map<string, string>> {
  const ids = [...new Set(events.flatMap((e) => (e.projectId ? [e.projectId] : [])))];
  if (!ids.length) return new Map();
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, ids));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function renderEvents(db: Db, events: EventPage["events"]) {
  const names = await projectNames(db, events);
  return events.map((e) => publicEvent(e, e.projectId ? names.get(e.projectId) : null));
}

async function deliverOne(db: Db, start: Webhook): Promise<number> {
  let hook = start;
  let sent = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const page = await readEvents(
      db,
      { xid: hook.cursorXid, seq: hook.cursorSeq },
      { projectId: hook.projectId, ops: hook.ops, toStatuses: hook.toStatuses },
      BATCH,
    );
    if (!page.events.length) return sent;
    const last = page.events.at(-1)!;
    const at = { xid: last.xid, seq: last.seq };
    const r = await post(hook, formatCursor(at), {
      type: "work.changed",
      webhook: hook.name,
      cursor: formatCursor(at),
      more: page.more,
      events: await renderEvents(db, page.events),
    });
    // The cursor in the WHERE keeps a second sender from moving it twice.
    const mine = and(eq(webhooks.id, hook.id), eq(webhooks.cursorXid, hook.cursorXid), eq(webhooks.cursorSeq, hook.cursorSeq));
    if (r.error) {
      const failures = hook.failures + 1;
      const stop = failures >= MAX_FAILURES;
      await db
        .update(webhooks)
        .set({
          failures,
          lastStatus: r.status,
          lastError: r.error,
          nextAttemptAt: new Date(Date.now() + Math.min(60 * 60_000, 15_000 * 2 ** Math.min(failures, 10))),
          ...(stop ? { active: false, pausedReason: `stopped after ${failures} failures in a row (${r.error})` } : {}),
        })
        .where(mine);
      if (stop) {
        await notify({
          title: `Webhook "${hook.name}" was switched off`,
          body: `${displayUrl(hook.url)} failed ${failures} times in a row (${r.error}). Switch it on again in Settings; it continues where it stopped.`,
          level: "warn",
          source: "webhooks",
          href: "/settings",
        });
      }
      return sent;
    }
    const [next] = await db
      .update(webhooks)
      .set({
        cursorXid: at.xid,
        cursorSeq: at.seq,
        failures: 0,
        nextAttemptAt: null,
        lastStatus: r.status,
        lastError: null,
        lastDeliveredAt: new Date(),
        delivered: hook.delivered + page.events.length,
      })
      .where(mine)
      .returning();
    if (!next) return sent;
    hook = next;
    sent += page.events.length;
    if (!page.more || !hook.active) return sent;
  }
  return sent;
}

/** Send what is due to every active webhook. Never throws for a receiver's fault. */
export async function deliverWebhooks(db: Db): Promise<number> {
  const due = await db
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.active, true), or(isNull(webhooks.nextAttemptAt), lte(webhooks.nextAttemptAt, new Date()))));
  const sent = await Promise.all(due.map((h) => deliverOne(db, h)));
  return sent.reduce((a, b) => a + b, 0);
}
