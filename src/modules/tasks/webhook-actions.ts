"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/core/db/client";
import { TASK_STATUSES } from "./constants";
import { webhooks } from "./schema";
import { createWebhook, pingWebhook, setWebhookActive } from "./webhooks";

const PAGE = "/m/settings/connections";
/** A failure the UI shows as is — thrown messages are redacted in production builds. */
const fail = (error: string) => ({ ok: false as const, error });
const GONE = fail("That webhook no longer exists");

/** Returns the signing secret: the only time it is ever shown. */
export async function createWebhookAction(input: { name: string; url: string; projectId: string | null; toStatus: string | null }) {
  const name = input.name.trim();
  if (!name) return fail("Give the webhook a name");
  if (input.toStatus && !(TASK_STATUSES as readonly string[]).includes(input.toStatus)) return fail("Unknown status");
  const [taken] = await db.select({ id: webhooks.id }).from(webhooks).where(eq(webhooks.name, name));
  if (taken) return fail(`A webhook named "${name}" already exists`);
  const r = await createWebhook(db, {
    name,
    url: input.url,
    projectId: input.projectId,
    toStatuses: input.toStatus ? [input.toStatus] : undefined,
    by: "user",
    byUser: true,
  });
  if ("error" in r) return fail(r.error);
  revalidatePath(PAGE);
  return { ok: true as const, secret: r.secret };
}

export async function setWebhookActiveAction(id: string, active: boolean) {
  if (!(await setWebhookActive(db, id, active, "switched off by you"))) return GONE;
  revalidatePath(PAGE);
  return { ok: true as const };
}

export async function testWebhookAction(id: string) {
  const [w] = await db.select().from(webhooks).where(eq(webhooks.id, id));
  if (!w) return GONE;
  const r = await pingWebhook(w);
  if (r.error) return fail(r.status ? `It answered ${r.status}` : `No answer (${r.error})`);
  return { ok: true as const, status: r.status };
}

export async function deleteWebhookAction(id: string) {
  const [row] = await db.delete(webhooks).where(eq(webhooks.id, id)).returning({ id: webhooks.id });
  if (!row) return GONE;
  revalidatePath(PAGE);
  return { ok: true as const };
}
