import { sql } from "drizzle-orm";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * The attention item — the single atom of the Life-OS loop (ONE-STOP §3.2).
 *
 * Everything a chief-of-staff agent surfaces is one of these: a typed,
 * project-anchored thing that wants the user's attention. The "Needs you"
 * queue and Plan-my-day are just different filters over these rows (plus the
 * pre-existing approvals + Workbench needs_input, which the queue aggregates
 * — we do NOT duplicate those here).
 */
export const ATTENTION_TYPES = [
  "notify", // FYI, no action needed
  "question", // needs a decision
  "review", // check my work / a draft
  "approve", // sign off before an action happens
  "do", // a suggested next action you can accept into the day
] as const;
export type AttentionType = (typeof ATTENTION_TYPES)[number];

export const ATTENTION_STATUSES = [
  "open",
  "snoozed",
  "done",
  "dismissed",
  // An agent-raised card nobody acted on within its TTL (see
  // expireStaleAgentCards) — kept apart from a user 'dismissed' for telemetry.
  "expired",
] as const;
export type AttentionStatus = (typeof ATTENTION_STATUSES)[number];

export const attentionItems = pgTable(
  "attention_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    type: text("type", { enum: ATTENTION_TYPES }).notNull().default("notify"),
    title: text("title").notNull(),
    /** Why it surfaced — one or two sentences. */
    body: text("body"),
    /** Anchored to a project ("projects:<uuid>") or null = personal. */
    projectRef: text("project_ref"),
    /** Anchored to a person ("people:<uuid>") — L3 follow-ups. */
    personRef: text("person_ref"),
    /** Who raised it: "agent:Daily planner", "system", "connector"… */
    source: text("source").notNull().default("system"),
    status: text("status", { enum: ATTENTION_STATUSES })
      .notNull()
      .default("open"),
    /** Higher = more urgent. Drives queue sort and day-slotting. */
    urgency: integer("urgency").notNull().default(0),
    dueAt: timestamp("due_at", { withTimezone: true }),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    /** Optional in-app link (a task, project, idea, workbench task…). */
    href: text("href"),
    /**
     * Type-specific extras: a proposed next-action string, a draft reply, a
     * diff ref — whatever the acting surface needs. Never a secret.
     */
    payload: jsonb("payload").notNull().default({}),
    /** Idempotency key so an agent re-run doesn't raise the same card twice. */
    dedupeKey: text("dedupe_key"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("attention_status").on(t.status, t.urgency),
    index("attention_project").on(t.projectRef),
    index("attention_person").on(t.personRef),
    // DB-level idempotency guard: at most one OPEN card per dedupe key, so a
    // re-running agent can never stack a duplicate nudge (mirrors the
    // agent_ledger / agent_runs_one_live partial-unique convention). NULL keys
    // are exempt, but insertAttentionItem always derives one.
    uniqueIndex("attention_dedupe_open")
      .on(t.dedupeKey)
      .where(sql`${t.status} = 'open' and ${t.dedupeKey} is not null`),
  ],
);

export type AttentionItem = typeof attentionItems.$inferSelect;

/**
 * A timebox — a slot of the user's own day (start → end) committed to one
 * thing. The user's activities only: fleet work lives on the project
 * timeline, never here. Planned boxes sync two-way with the user's
 * "Timeboxes" Google calendar; drafts stay local until the plan is locked.
 */
export const TIMEBOX_KINDS = ["deep", "shallow", "admin", "inbox", "personal"] as const;
export type TimeboxKind = (typeof TIMEBOX_KINDS)[number];

export const TIMEBOX_STATUSES = [
  "draft", // placed on the Plan screen, not yet locked (never pushed to Google)
  "planned",
  "done",
  "pushed", // moved to a later day
  "dropped", // deliberately not done (or deleted in Google)
] as const;
export type TimeboxStatus = (typeof TIMEBOX_STATUSES)[number];

export const timeboxes = pgTable(
  "timeboxes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    title: text("title").notNull(),
    /** The work item this box is for, or null for a free-text box. No FK. */
    taskId: uuid("task_id"),
    /** The Needs-you card this box is for, if any. No FK. */
    attentionId: uuid("attention_id"),
    startAt: timestamp("start_at", { withTimezone: true }).notNull(),
    endAt: timestamp("end_at", { withTimezone: true }).notNull(),
    kind: text("kind", { enum: TIMEBOX_KINDS }).notNull().default("shallow"),
    /** soft = may run over into the next box; hard = stop at the end. */
    endMode: text("end_mode", { enum: ["soft", "hard"] }).notNull().default("soft"),
    status: text("status", { enum: TIMEBOX_STATUSES }).notNull().default("draft"),
    /** What really happened — written by the close card (Phase 2). */
    actualStartAt: timestamp("actual_start_at", { withTimezone: true }),
    actualEndAt: timestamp("actual_end_at", { withTimezone: true }),
    outcome: text("outcome"),
    /** The mirrored event on the Timeboxes Google calendar. */
    googleEventId: text("google_event_id"),
    googleEtag: text("google_etag"),
    syncState: text("sync_state", { enum: ["pending", "synced", "error"] })
      .notNull()
      .default("pending"),
    /** The rule that made this box, and the day it stands for (kept when the box is moved). */
    repeatId: uuid("repeat_id"),
    repeatDate: text("repeat_date"),
    /** Where the box was made: in apOS, or directly in Google Calendar. */
    origin: text("origin", { enum: ["apos", "google"] }).notNull().default("apos"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("timeboxes_start").on(t.startAt),
    index("timeboxes_status_start").on(t.status, t.startAt),
    uniqueIndex("timeboxes_google_event").on(t.googleEventId),
    // One box per rule per day, whatever its status: a dropped day stays dropped.
    uniqueIndex("timeboxes_repeat_day").on(t.repeatId, t.repeatDate),
  ],
);

export type Timebox = typeof timeboxes.$inferSelect;

/** "Deep work every Sun–Thu at 9" — a rule the user wrote. Its days become ordinary boxes (see ./repeats). */
export const timeboxRepeats = pgTable("timebox_repeats", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  kind: text("kind", { enum: TIMEBOX_KINDS }).notNull().default("personal"),
  /** Weekdays, 0 = Sunday. */
  days: jsonb("days").$type<number[]>().notNull(),
  /** Local "HH:MM". */
  startTime: text("start_time").notNull(),
  minutes: integer("minutes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type TimeboxRepeat = typeof timeboxRepeats.$inferSelect;

/** One of the day's three: a work item, an attention card, or plain words. */
export interface TopItem {
  id: string;
  title: string;
  /** "task:<uuid>" | "attention:<uuid>" — absent for plain words. */
  ref?: string;
  /** Only for plain words; a work item or card carries its own state. */
  done?: boolean;
}

/** What the user decided about a day: its top three, and the line that closed it. */
export const dayNotes = pgTable("day_notes", {
  /** Local "YYYY-MM-DD". */
  date: text("date").primaryKey(),
  top: jsonb("top").$type<TopItem[]>().notNull().default([]),
  closingLine: text("closing_line"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type DayNote = typeof dayNotes.$inferSelect;

export interface GoalStep {
  id: string;
  title: string;
  done: boolean;
}

/** A quarter's goal, in the user's words. Agents never write here. */
export const quarterGoals = pgTable(
  "quarter_goals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** "2027-Q1" */
    quarter: text("quarter").notNull(),
    title: text("title").notNull(),
    steps: jsonb("steps").$type<GoalStep[]>().notNull().default([]),
    /** The product milestone it rides on, if any (tasks.milestones). */
    milestoneId: uuid("milestone_id"),
    status: text("status", { enum: ["open", "done", "dropped"] }).notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("quarter_goals_quarter").on(t.quarter)],
);

export type QuarterGoal = typeof quarterGoals.$inferSelect;
