"use client";

import { useState, useTransition } from "react";
import { Copy, Plus, Trash2, Webhook } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act, failed } from "@/core/ui/feedback";
import {
  createWebhookAction,
  deleteWebhookAction,
  setWebhookActiveAction,
  testWebhookAction,
} from "@/modules/tasks/webhook-actions";
import { TASK_STATUSES } from "@/modules/tasks/constants";

export interface WebhookRow {
  id: string;
  name: string;
  /** Without its query string, which often holds a token. */
  url: string;
  scope: string;
  active: boolean;
  pausedReason: string | null;
  /** Added by an agent and not approved yet. */
  waiting: boolean;
  createdBy: string;
  delivered: number;
  lastDelivered: string | null;
  lastError: string | null;
}

const field =
  "h-9 rounded-lg border border-white/10 bg-abyss px-3 text-xs text-ink outline-none focus:border-plasma/40";
const button =
  "inline-flex h-8 items-center gap-1.5 rounded-lg border border-plasma/30 bg-plasma/10 px-3 text-xs text-plasma transition hover:bg-plasma/20 disabled:opacity-50";
const quiet =
  "inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs text-ink-dim transition hover:bg-white/5 hover:text-ink disabled:opacity-50";

/** Settings · Connections: addresses apOS calls when a work item changes. */
export function WebhooksCard({ hooks, projects }: { hooks: WebhookRow[]; projects: { id: string; name: string }[] }) {
  const [adding, setAdding] = useState(false);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const waiting = hooks.filter((h) => h.waiting).length;

  return (
    <section className="glass rounded-2xl p-4" aria-labelledby="webhooks-title">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="webhooks-title" className="flex items-center gap-2 font-display text-sm font-semibold text-ink">
            <Webhook className="size-4 text-ion" /> Webhooks
          </h3>
          <p className="mt-1 text-xs leading-snug text-ink-dim">
            apOS calls these addresses within seconds of a work item changing: the item, its title, and its old and new status.
            An address outside this Mac that an agent adds stays off until you switch it on here.
          </p>
        </div>
        {!adding && (
          <button type="button" className={cn(button, "shrink-0")} onClick={() => setAdding(true)}>
            <Plus className="size-3.5" /> Add webhook
          </button>
        )}
      </div>

      {waiting > 0 && (
        <p className="mt-3 rounded-lg bg-solar/10 px-3 py-2 text-xs text-solar">
          {waiting === 1 ? "1 webhook added by an agent is" : `${waiting} webhooks added by agents are`} waiting for you. Check
          the address before you switch it on.
        </p>
      )}
      {secret && <SecretOnce {...secret} onClose={() => setSecret(null)} />}
      {adding && (
        <AddForm
          projects={projects}
          onClose={() => setAdding(false)}
          onCreated={(name, value) => {
            setAdding(false);
            setSecret({ name, value });
          }}
        />
      )}
      {hooks.length === 0 && !adding && <p className="mt-3 text-xs text-ink-faint">No webhooks yet.</p>}
      {hooks.length > 0 && (
        <ul className="mt-3 divide-y divide-white/5">
          {hooks.map((h) => (
            <HookRow key={h.id} hook={h} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** The signing secret is stored but never sent to the browser again. */
function SecretOnce({ name, value, onClose }: { name: string; value: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-3 rounded-xl border border-plasma/30 bg-plasma/5 p-3">
      <p className="text-xs text-ink">
        Signing secret for <b>{name}</b>. Copy it now: it isn&apos;t shown again. The receiver uses it to check that a call
        really came from apOS.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-lg bg-abyss px-2 py-1.5 font-mono text-[11px] text-ink">{value}</code>
        <button
          type="button"
          className={button}
          onClick={() =>
            navigator.clipboard.writeText(value).then(
              () => setCopied(true),
              () => failed("Couldn't copy", "Select the text and copy it by hand"),
            )
          }
        >
          <Copy className="size-3.5" /> {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className={quiet} onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}

function AddForm({
  projects,
  onClose,
  onCreated,
}: {
  projects: { id: string; name: string }[];
  onClose: () => void;
  onCreated: (name: string, secret: string) => void;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [projectId, setProjectId] = useState("");
  const [toStatus, setToStatus] = useState("");
  const [pending, start] = useTransition();
  return (
    <form
      className="mt-3 flex flex-col gap-2 rounded-xl bg-white/[0.03] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await act(
            () => createWebhookAction({ name, url: url.trim(), projectId: projectId || null, toStatus: toStatus || null }),
            { failed: "Couldn't add the webhook" },
          );
          if (r.ok && r.value.ok) onCreated(name.trim(), r.value.secret);
        });
      }}
    >
      <div className="flex flex-wrap gap-2">
        <input
          autoFocus
          required
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name"
          aria-label="Webhook name"
          maxLength={80}
          className={cn(field, "w-40")}
        />
        <input
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://… or http://127.0.0.1:8000/…"
          aria-label="Address to call"
          className={cn(field, "min-w-60 flex-1 font-mono")}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={projectId} onChange={(e) => setProjectId(e.target.value)} aria-label="Project" className={field}>
          <option value="">Every project</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select value={toStatus} onChange={(e) => setToStatus(e.target.value)} aria-label="Which changes" className={field}>
          <option value="">Every change</option>
          {TASK_STATUSES.map((s) => (
            <option key={s} value={s}>
              Only when an item moves to {s}
            </option>
          ))}
        </select>
        <span className="flex-1" />
        <button type="button" className={quiet} onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className={button} disabled={pending || !name.trim() || !url.trim()}>
          {pending ? "Adding…" : "Add"}
        </button>
      </div>
    </form>
  );
}

function HookRow({ hook: h }: { hook: WebhookRow }) {
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const status = h.active
    ? h.lastError
      ? `Failing: ${h.lastError}`
      : h.lastDelivered
        ? `Last call ${h.lastDelivered} · ${h.delivered} in all`
        : "On, nothing to send yet"
    : h.waiting
      ? "Off until you switch it on"
      : `Off: ${h.pausedReason ?? "paused"}`;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
      <div className="min-w-48 flex-1">
        <p className="text-sm text-ink">
          {h.name} <span className="text-xs text-ink-faint">{h.scope}</span>
        </p>
        <p className="truncate font-mono text-[11px] text-ink-dim" title={h.url}>
          {h.url}
        </p>
        <p className={cn("text-[11px]", h.waiting || (h.active && h.lastError) ? "text-solar" : "text-ink-faint")}>
          {status}
          {h.waiting && ` · added by ${h.createdBy}`}
        </p>
      </div>
      {confirming ? (
        <>
          <span className="text-xs text-ink-dim">Delete it? Its secret stops working.</span>
          <button
            type="button"
            className={cn(quiet, "text-flare hover:text-flare")}
            disabled={pending}
            onClick={() => start(async () => void (await act(() => deleteWebhookAction(h.id), { done: `Deleted ${h.name}`, failed: "Couldn't delete the webhook" })))}
          >
            Delete
          </button>
          <button type="button" className={quiet} onClick={() => setConfirming(false)}>
            Keep
          </button>
        </>
      ) : (
        <>
          {h.active && (
            <button
              type="button"
              className={quiet}
              disabled={pending}
              onClick={() => start(async () => void (await act(() => testWebhookAction(h.id), { done: `${h.name} answered`, failed: `${h.name} didn't answer` })))}
            >
              Send test
            </button>
          )}
          <button
            type="button"
            className={h.active ? quiet : button}
            disabled={pending}
            onClick={() => start(async () => void (await act(() => setWebhookActiveAction(h.id, !h.active), { failed: "Couldn't change the webhook" })))}
          >
            {h.active ? "Switch off" : "Switch on"}
          </button>
          <button type="button" className={quiet} aria-label={`Delete ${h.name}`} onClick={() => setConfirming(true)}>
            <Trash2 className="pointer-events-none size-3.5" />
          </button>
        </>
      )}
    </li>
  );
}
