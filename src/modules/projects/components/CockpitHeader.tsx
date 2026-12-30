"use client";

import { useOptimistic, useState, useTransition } from "react";
import { Check, Pencil, X } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act } from "@/core/ui/feedback";
import { timeAgo } from "@/core/ui/time";
import { HEALTH_META } from "../health";
import { PROJECT_COLORS, projectColor, swatchColor } from "../project-color";
import { CategoryPicker } from "./CategoryPicker";
import { StatusCycleButton } from "./StatusCycleButton";
import type { ProjectHealth, ProjectStatus } from "../schema";

/** One inline-editable line (goal / next action). Enter or ✓ saves; Esc cancels. */
function EditableLine({
  value,
  placeholder,
  icon,
  accent,
  failedTitle,
  onSave,
  onComplete,
}: {
  value: string | null;
  placeholder: string;
  icon?: React.ReactNode;
  accent?: string;
  /** Error title when saving fails, e.g. "Couldn't save the goal". */
  failedTitle: string;
  onSave: (v: string | null) => Promise<void>;
  /** When set, a ✓ Done control appears while a value exists (next action). */
  onComplete?: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value ?? "");
  const [pending, startTransition] = useTransition();

  const commit = () => {
    const next = draft.trim();
    setEditing(false);
    if (next === (value ?? "")) return;
    startTransition(async () => {
      await act(() => onSave(next || null), { failed: failedTitle });
    });
  };

  if (editing) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setDraft(value ?? "");
              setEditing(false);
            }
          }}
          onBlur={commit}
          placeholder={placeholder}
          className="h-8 min-w-0 flex-1 rounded-lg bg-ink/5 px-2.5 text-[13.5px] text-ink outline-none placeholder:text-ink-faint focus:bg-ink/8"
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={commit}
          className="rounded-md p-1.5 text-plasma transition hover:bg-plasma/10"
          title="Save"
        >
          <Check className="size-3.5" />
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setDraft(value ?? "");
            setEditing(false);
          }}
          className="rounded-md p-1.5 text-ink-faint transition hover:bg-ink/6 hover:text-ink"
          title="Cancel"
        >
          <X className="size-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "group/line -ml-1.5 flex w-full items-start gap-2 rounded-lg px-1.5 py-1 transition hover:bg-ink/4",
        pending && "opacity-50",
      )}
    >
      <button
        type="button"
        onClick={() => {
          setDraft(value ?? "");
          setEditing(true);
        }}
        className="flex flex-1 items-start gap-2 text-left"
      >
        {icon && (
          <span className="mt-0.5 shrink-0" style={{ color: accent }}>
            {icon}
          </span>
        )}
        <span
          dir="auto"
          className={cn(
            "min-w-0 flex-1 break-words text-[13.5px] leading-snug",
            value ? "text-ink" : "text-ink-faint",
          )}
        >
          {value ?? placeholder}
        </span>
      </button>
      {onComplete && value && (
        <button
          type="button"
          onClick={() =>
            startTransition(async () => {
              await act(onComplete, { failed: "Couldn't complete the next action" });
            })
          }
          title="Mark done — records it and clears for the next step"
          className="wk-btn primary shrink-0 !gap-1 !px-2 !py-0.5 text-[11.5px]"
        >
          <Check className="size-3" /> Done
        </button>
      )}
      <Pencil className="mt-0.5 size-3 shrink-0 text-ink-faint opacity-0 transition group-hover/line:opacity-100" />
    </div>
  );
}

/** Goal and next action, both editable in place. */
export function ProjectPlan({
  id,
  goal,
  nextAction,
  setGoal,
  setNextAction,
  completeNextAction,
}: {
  id: string;
  goal: string | null;
  nextAction: string | null;
  completeNextAction: (id: string) => Promise<void>;
  setGoal: (id: string, goal: string | null) => Promise<void>;
  setNextAction: (id: string, nextAction: string | null) => Promise<void>;
}) {
  return (
    <>
      <section className="pj-sec">
        <h4>Goal</h4>
        <EditableLine value={goal} placeholder="What outcome is this project for?" failedTitle="Couldn't save the goal" onSave={(v) => setGoal(id, v)} />
      </section>
      <section className="pj-sec">
        <h4>Next action</h4>
        <EditableLine
          value={nextAction}
          placeholder="One concrete step"
          failedTitle="Couldn't save the next action"
          onSave={(v) => setNextAction(id, v)}
          onComplete={() => completeNextAction(id)}
        />
      </section>
    </>
  );
}

/** The repo behind the project: where it is, how fresh the copy is, and the repo watcher's latest read of the code. */
export function ProjectRepo({
  id,
  repoUrl,
  repoReady,
  repoSyncedAt,
  repoSyncError,
  repoDigest,
  imported,
  setRepo,
}: {
  id: string;
  repoUrl: string | null;
  /** True once the read-only clone exists (or the local path is a git repo). */
  repoReady: boolean;
  /** Last successful nightly refresh of the copy, and the last failure (if any). */
  repoSyncedAt: Date | null;
  repoSyncError: string | null;
  /** Repo-watcher routine's latest "what's moving in the code" digest. */
  repoDigest: string | null;
  /** The items came from a Plane workspace. */
  imported: boolean;
  setRepo: (id: string, repoUrl: string | null) => Promise<void>;
}) {
  return (
    <>
      <section className="pj-sec">
        <h4>Address</h4>
        <EditableLine value={repoUrl} placeholder="GitHub URL or local path, so agents read the real code" failedTitle="Couldn't attach the repo" onSave={(v) => setRepo(id, v)} />
      </section>
      {repoUrl && (
        <section className="pj-sec">
          <h4>Copy on this computer</h4>
          <p className={repoSyncError ? "text-flare" : undefined}>
            {repoSyncError
              ? `The last refresh failed: ${repoSyncError}`
              : repoReady
                ? `Read-only copy of the main branch${repoSyncedAt ? `, refreshed ${timeAgo(repoSyncedAt)}` : ""}.`
                : "Copying in the background."}
          </p>
        </section>
      )}
      {/* A digest outlives a detached repo, and one written before the
          agents were bound per project described another repo entirely. */}
      {repoUrl && repoDigest && (
        <section className="pj-sec">
          <h4>What is moving in the code</h4>
          <p dir="auto">{repoDigest}</p>
        </section>
      )}
      {imported && (
        <section className="pj-sec">
          <h4>Import</h4>
          <p>Items were imported from a Plane workspace.</p>
        </section>
      )}
    </>
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Health, colour, category, status and what the project is, for the Plan panel. */
export function ProjectVitals({
  id,
  projectKey,
  color,
  status,
  description,
  category,
  categories,
  health,
  healthReason,
  healthSource,
  lastActive,
  setCategory,
  setColor,
  clearHealth,
}: {
  id: string;
  projectKey: string | null;
  color: string | null;
  status: ProjectStatus;
  description: string | null;
  category: string | null;
  categories: string[];
  health: ProjectHealth;
  healthReason: string;
  healthSource: "agent" | "derived";
  lastActive: string;
  setCategory: (id: string, category: string | null) => Promise<void>;
  setColor: (id: string, color: string | null) => Promise<void>;
  clearHealth: (id: string) => Promise<void>;
}) {
  const meta = HEALTH_META[health];
  const [clearing, startClear] = useTransition();
  return (
    <>
      <section className="pj-sec">
        <h4 title={healthSource === "agent" ? "Set by the Project-pulse agent" : "Read from the project's activity"}>Health</h4>
        <p>
          <b style={{ color: status === "active" ? meta.accent : undefined }}>{cap(status === "active" ? meta.label : status)}.</b> {healthReason !== status && healthReason}
        </p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span className="text-[12px] text-ink-faint">{lastActive}</span>
          {healthSource === "agent" && health !== "on_track" && status === "active" && (
            <button
              type="button"
              disabled={clearing}
              onClick={() =>
                startClear(async () => {
                  await act(() => clearHealth(id), { failed: "Couldn't clear the health" });
                })
              }
              title="Overrule the Project-pulse agent: drop its call and go back to the live signals"
              className="pj-btn"
            >
              Not {meta.label}
            </button>
          )}
        </div>
      </section>
      {description && (
        <section className="pj-sec">
          <h4>About</h4>
          <p dir="auto">{description}</p>
        </section>
      )}
      <section className="pj-sec">
        <h4>Colour</h4>
        <ColorPicker id={id} projectKey={projectKey} color={color} onSet={setColor} />
      </section>
      <section className="pj-sec">
        <h4>Status, category and key</h4>
        <div className="flex flex-wrap items-center gap-2 pt-1 text-[12.5px]">
          <StatusCycleButton id={id} status={status} />
          <CategoryPicker id={id} category={category} categories={categories} onSet={setCategory} />
          {projectKey && (
            <span className="wk-chip font-mono" title="Items are numbered KEY-N">
              {projectKey}
            </span>
          )}
        </div>
      </section>
    </>
  );
}

/** The project's colour on cards, timelines and charts. "Default" goes back to the built-in one. */
function ColorPicker({ id, projectKey, color, onSet }: { id: string; projectKey: string | null; color: string | null; onSet: (id: string, color: string | null) => Promise<void> }) {
  const [pending, start] = useTransition();
  const [now, show] = useOptimistic(color);
  const pick = (c: string | null) =>
    start(async () => {
      show(c);
      await act(() => onSet(id, c), { failed: "Couldn't save the colour" });
    });
  return (
    <div className="pj-swatches" role="group" aria-label="Project colour" aria-busy={pending}>
      <button type="button" aria-pressed={now === null} onClick={() => pick(null)}>
        <i style={{ background: projectColor({ key: projectKey }) }} aria-hidden /> Default
      </button>
      {PROJECT_COLORS.map((c) => (
        <button key={c.light} type="button" aria-pressed={now === c.light} aria-label={c.name} title={c.name} onClick={() => pick(c.light)}>
          <i style={{ background: swatchColor(c) }} aria-hidden />
        </button>
      ))}
    </div>
  );
}
