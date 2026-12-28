import { asc } from "drizzle-orm";
import { getSetting } from "@/core/app-settings";
import { db } from "@/core/db/client";
import { DEFAULT_HEALTHCHECK_INTERVAL_MIN } from "@/core/health";
import { INTEGRATIONS } from "@/core/integrations/registry";
import { timeAgo } from "@/core/ui/time";
import { projects } from "@/modules/projects/schema";
import { WAITING_FOR_USER, displayUrl, listWebhooks } from "@/modules/tasks/webhooks";
import { AuthPanel } from "../components/AuthPanel";
import { GoogleConnectBanner } from "../components/GoogleConnectBanner";
import { HealthCheckCard } from "../components/HealthCheckCard";
import { IntegrationsEditor } from "../components/IntegrationsEditor";
import { SettingsNav } from "../components/SettingsNav";
import { WebhooksCard } from "../components/WebhooksCard";

const SERVER_LABELS: Record<string, string> = {
  ollama: "Ollama",
  mlx: "LM Studio (MLX)",
};

/** Settings · Connections — subscription auth + external integrations. */
export async function ConnectionsPage() {
  // Load every registry field's current value in one pass, so the editor renders
  // entirely from the registry (no per-key prop plumbing).
  const keys = [...new Set(INTEGRATIONS.flatMap((i) => i.fields.map((f) => f.key)))];
  const entries = await Promise.all(
    keys.map(async (k) => [k, (await getSetting(k)) ?? ""] as const),
  );
  const values = Object.fromEntries(entries);
  const googleConnected = !!(await getSetting("google_refresh_token"));

  // Health-check config + last-known server status (no live ping on page load —
  // that would stall render up to the probe timeout if a server is down).
  const rawInterval = await getSetting("healthcheck_interval_min");
  const healthInterval =
    rawInterval == null ? DEFAULT_HEALTHCHECK_INTERVAL_MIN : parseInt(rawInterval, 10);
  let lastState: Record<string, boolean> = {};
  try {
    lastState = JSON.parse((await getSetting("healthcheck_state")) || "{}");
  } catch {
    lastState = {};
  }
  const initialStatuses = Object.entries(lastState).map(([id, ok]) => ({
    id,
    label: SERVER_LABELS[id] ?? id,
    url: "",
    ok: !!ok,
  }));

  const [hooks, projectRows] = await Promise.all([
    listWebhooks(db),
    db.select({ id: projects.id, name: projects.name }).from(projects).orderBy(asc(projects.name)),
  ]);
  const webhookRows = hooks.map((h) => ({
    id: h.id,
    name: h.name,
    url: displayUrl(h.url),
    scope: [
      h.projectId ? (projectRows.find((p) => p.id === h.projectId)?.name ?? "a deleted project") : "every project",
      ...(h.ops ? [h.ops.join(", ")] : []),
      ...(h.toStatuses ? [`moved to ${h.toStatuses.join(" or ")}`] : []),
    ].join(" · "),
    active: h.active,
    pausedReason: h.pausedReason,
    waiting: !h.active && h.pausedReason === WAITING_FOR_USER,
    createdBy: h.createdBy,
    delivered: h.delivered,
    lastDelivered: h.lastDeliveredAt ? timeAgo(h.lastDeliveredAt) : null,
    lastError: h.lastError,
  }));

  return (
    <div className="max-w-3xl">
      <SettingsNav />
      <div className="flex flex-col gap-5">
        <GoogleConnectBanner />
        <AuthPanel />
        <HealthCheckCard interval={healthInterval} initialStatuses={initialStatuses} />
        <IntegrationsEditor values={values} googleConnected={googleConnected} />
        <WebhooksCard hooks={webhookRows} projects={projectRows} />
      </div>
    </div>
  );
}
