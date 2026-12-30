"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Check, Pencil, X } from "lucide-react";
import { cn } from "@/core/ui/cn";
import { act } from "@/core/ui/feedback";
import { updateProject } from "../actions";

/**
 * Inline-editable project name. Because every cross-module link is by project
 * id (never the name), saving here propagates the new name everywhere it's
 * shown; updateProject also nulls the embedding so the sweep re-ingests it.
 */
export function ProjectTitle({ id, name, size = "hero" }: { id: string; name: string; /** "head": sits inside the Work header's title line. */ size?: "hero" | "head" }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [pending, start] = useTransition();

  const commit = () => {
    const next = value.trim();
    setEditing(false);
    if (!next || next === name) {
      setValue(name);
      return;
    }
    start(async () => {
      if (!(await act(() => updateProject(id, { name: next }), { failed: "Couldn't rename the project" })).ok) {
        setValue(name);
        return;
      }
      router.refresh(); // reflect the new name across this page + refs
    });
  };

  if (editing) {
    return (
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
            if (e.key === "Escape") {
              setValue(name);
              setEditing(false);
            }
          }}
          onBlur={commit}
          className={cn(
            "w-full max-w-lg rounded-lg bg-ink/5 px-2 py-1 font-display font-semibold text-ink outline-none focus:bg-ink/8",
            size === "head" ? "text-[26px] leading-tight" : "text-3xl",
          )}
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={commit}
          title="Save"
          className="rounded-md p-1.5 text-plasma transition hover:bg-plasma/10"
        >
          <Check className="size-4" />
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            setValue(name);
            setEditing(false);
          }}
          title="Cancel"
          className="rounded-md p-1.5 text-ink-faint transition hover:bg-ink/6 hover:text-ink"
        >
          <X className="size-4" />
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        setValue(name);
        setEditing(true);
      }}
      title="Rename project"
      className={cn(
        "group/title relative flex items-center gap-2 rounded-lg text-left transition hover:bg-ink/4",
        pending && "opacity-50",
      )}
    >
      {size === "head" ? <span>{name}</span> : <h1 className="font-display text-3xl font-semibold text-ink">{name}</h1>}
      <Pencil
        className={cn(
          "size-3.5 shrink-0 text-ink-faint opacity-0 transition group-hover/title:opacity-100",
          // In the page header the pills follow the name closely: the pencil sits on its corner.
          size === "head" && "absolute -right-2.5 -top-1",
        )}
      />
    </button>
  );
}
