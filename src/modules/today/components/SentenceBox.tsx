"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { describeWhen, parseWhen, type When } from "../when";

/**
 * One line that says what and when: "Vendor call Tue 4pm for 45 min". Shows what
 * it understood before anything is saved.
 */
export function SentenceBox({
  onAdd,
  disabled,
  day,
}: {
  onAdd: (w: When) => void;
  disabled?: boolean;
  /** The day a time without a day falls on; the next such time when left out. */
  day?: Date;
}) {
  const [text, setText] = useState("");
  const now = new Date();
  const when = text.trim() ? parseWhen(text, now) : null;
  if (when && day && !when.repeat && !when.day && when.time != null) when.day = day;
  const understood = when && describeWhen(when, now);
  const missing = when?.repeat && when.time == null;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!when?.title || missing) return;
        onAdd(when);
        setText("");
      }}
    >
      <div className="flex items-center gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Gym 7pm for 1h"
          aria-label="New box, in a sentence"
          aria-describedby="sentence-box-read"
          dir="auto"
          className="min-w-0 flex-1 rounded-lg border border-white/8 bg-white/4 px-3 py-1.5 text-sm text-ink placeholder:text-ink-faint focus:border-plasma/40 focus:outline-none"
        />
        <button
          type="submit"
          disabled={disabled || !when?.title || !!missing}
          title="Add the box"
          aria-label="Add the box"
          className="rounded-lg border border-white/10 p-1.5 text-ink-dim transition hover:text-plasma disabled:opacity-35"
        >
          <Plus className="pointer-events-none size-4" />
        </button>
      </div>
      <p id="sentence-box-read" data-testid="sentence-read" aria-live="polite" className="mt-1 min-h-4 truncate px-0.5 font-mono text-[10px] text-ink-dim">
        {!when ? (
          ""
        ) : !when.title ? (
          "add a name for it"
        ) : missing ? (
          <span className="text-solar">add a time, e.g. “at 9”</span>
        ) : (
          <>
            <span className="text-plasma">{understood && when.time != null ? understood : ["next free slot", understood ?? "30m"].join(" · ")}</span> · {when.title}
          </>
        )}
      </p>
    </form>
  );
}
