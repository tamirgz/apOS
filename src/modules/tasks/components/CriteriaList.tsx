"use client";

import { useState } from "react";
import { Check, Circle, Paperclip, X } from "lucide-react";
import { cn } from "@/core/ui/cn";
import type { MilestoneCriterion } from "../schema";

const isUrl = (s: string) => /^https?:\/\/\S+$/.test(s);

/**
 * What proves one criterion: a link, a commit, an item key or a sentence.
 * Read as a line under the criterion, edited in place; an empty value clears it.
 */
function Evidence({ c, onSave }: { c: MilestoneCriterion; onSave: (evidence: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const close = (keep: boolean) => {
    if (keep && draft !== null && draft.trim() !== (c.evidence ?? "")) onSave(draft.trim());
    setDraft(null);
  };
  if (draft !== null)
    return (
      <input
        autoFocus
        dir="auto"
        value={draft}
        maxLength={2000}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => close(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            close(true);
          }
          if (e.key === "Escape") {
            e.stopPropagation();
            close(false);
          }
        }}
        placeholder="What proves it: a link, a commit, an item key"
        aria-label={`Evidence for "${c.text}"`}
        className="wk-inline mt-0.5 w-full !px-1 text-[12px]"
      />
    );
  if (!c.evidence)
    return (
      <button
        type="button"
        onClick={() => setDraft("")}
        aria-label={`Add evidence for "${c.text}"`}
        className="mt-0.5 block text-[11.5px] text-ink-faint transition hover:text-ink-dim"
      >
        {c.done ? "No evidence yet. Add it" : "Add evidence"}
      </button>
    );
  return (
    <span className="mt-0.5 flex min-w-0 items-baseline gap-1.5 text-[11.5px] text-ink-faint">
      <Paperclip className="size-3 shrink-0 self-center" aria-hidden />
      {isUrl(c.evidence) ? (
        <a href={c.evidence} target="_blank" rel="noreferrer" className="min-w-0 truncate underline decoration-dotted underline-offset-2 transition hover:text-ink">
          {c.evidence.replace(/^https?:\/\//, "")}
        </a>
      ) : (
        <span dir="auto" className="min-w-0 break-words">
          {c.evidence}
        </span>
      )}
      <button type="button" onClick={() => setDraft(c.evidence ?? "")} aria-label={`Edit the evidence for "${c.text}"`} className="shrink-0 transition hover:text-ink">
        Edit
      </button>
    </span>
  );
}

/** Criteria with a check, their evidence and a remove. Shared by a work item's acceptance and a milestone's exit criteria. */
export function CriteriaList({ items, onChange }: { items: MilestoneCriterion[]; onChange: (next: MilestoneCriterion[], failed: string) => void }) {
  const patch = (id: string, p: Partial<MilestoneCriterion>, failed: string) => onChange(items.map((x) => (x.id === id ? { ...x, ...p } : x)), failed);
  return (
    <ul className="flex flex-col gap-1.5">
      {items.map((c) => (
        <li key={c.id} className="group flex items-start gap-2 text-[13px]">
          <button
            type="button"
            onClick={() => patch(c.id, { done: !c.done }, "Couldn't update the criterion")}
            aria-label={c.done ? `Mark "${c.text}" as not met` : `Mark "${c.text}" as met`}
            className="mt-0.5 shrink-0 rounded transition hover:scale-110"
          >
            {c.done ? <Check className="size-3.5 text-plasma" /> : <Circle className="size-3.5 text-ink-faint" />}
          </button>
          <div className="min-w-0 flex-1">
            <span dir="auto" className={cn("block", c.done ? "text-ink-dim" : "text-ink")}>
              {c.text}
            </span>
            <Evidence c={c} onSave={(evidence) => patch(c.id, { evidence: evidence || undefined }, "Couldn't save the evidence")} />
          </div>
          <button
            type="button"
            onClick={() => onChange(items.filter((x) => x.id !== c.id), "Couldn't remove the criterion")}
            aria-label={`Remove "${c.text}"`}
            className="shrink-0 rounded p-0.5 text-ink-faint opacity-0 transition group-hover:opacity-100 hover:text-flare focus-visible:opacity-100"
          >
            <X className="size-3" />
          </button>
        </li>
      ))}
    </ul>
  );
}
