"use client";

import { Plus, Sparkles } from "lucide-react";
import Link from "next/link";
import type { WorkHead } from "../WorkView";

/** The all-work page's header: where you are, the counts beside the title, and Ask and New item on the right. */
export function Head({ head, onNew }: { head: WorkHead; onNew: () => void }) {
  return (
    <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
      <div className="min-w-0">
        <div className="font-mono text-xs text-ink-faint">{head.crumb}</div>
        <div className="mt-0.5 flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-[26px] font-semibold leading-tight tracking-[0.02em] text-ink">{head.title}</h2>
          {head.chips}
        </div>
      </div>
      <div className="flex-1" />
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/m/ask?q=${encodeURIComponent(head.askQuery)}`} className="wk-btn" title="A cited answer over everything linked here">
          <Sparkles className="size-3.5 text-ion" />
          {head.askLabel}
        </Link>
        <button type="button" onClick={onNew} className="wk-btn primary">
          <Plus className="size-3.5 text-plasma" />
          New item <kbd className="wk-kbd">C</kbd>
        </button>
      </div>
    </header>
  );
}
