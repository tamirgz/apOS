import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  doublePrecision,
  index,
  integer,
  boolean,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { MILESTONE_STATUSES, TASK_PRIORITIES, TASK_STATUSES } from "./constants";
import type { RelationSide } from "./states";

export * from "./constants";


export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    title: text("title").notNull(),
    /** A short display title for list views, made by a local model from `title`
     *  (which is never rewritten). Valid only while `shortTitleOf` equals
     *  `titleHash(title)` — an edited title falls back to the original. */
    shortTitle: text("short_title"),
    shortTitleOf: text("short_title_of"),
    notes: text("notes"),
    status: text("status", { enum: TASK_STATUSES }).notNull().default("todo"),
    priority: text("priority", { enum: TASK_PRIORITIES })
      .notNull()
      .default("medium"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    /** When work is planned to start (the Timeline bar's left edge). */
    startAt: timestamp("start_at", { withTimezone: true }),
    /** Cross-module entity ref, e.g. "projects:<uuid>" — text, not FK, so modules stay droppable. */
    projectRef: text("project_ref"),
    /**
     * Optional "features:<uuid>" ref when this task is part of a multi-task
     * feature. featureRef set → task belongs to that feature (and still carries
     * the feature's projectRef so it rolls up to the project); null → a
     * standalone project/loose task.
     */
    featureRef: text("feature_ref"),
    /**
     * Per-scope sequence number — the N in the human identifier "KEY-N"
     * (project key, or "T" for unfiled work). Assigned from work_counters;
     * reassigned when an item moves to another project.
     */
    number: integer("number"),
    /** Parent work item (sub-items). Same table, no FK — deleting a parent orphans children to top level. */
    parentId: uuid("parent_id"),
    /** Size in points (1/2/3/5/8…). Null = unestimated. */
    estimate: integer("estimate"),
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    /** Manual order inside a board column / list group (fractional, so a move writes one row). */
    sortOrder: doublePrecision("sort_order").notNull().default(0),
    /** Where an imported item came from, e.g. "plane:<uuid>" — makes re-import idempotent. */
    externalRef: text("external_ref"),
    /** The cycle (time-boxed iteration) this item is planned into. No FK. */
    cycleId: uuid("cycle_id"),
    /** Bumped by every write to a tracked field; a writer passing `ifVersion`
     *  gets a conflict instead of overwriting a change it didn't see. */
    version: integer("version").notNull().default(1),
    /** A creator's retry key: a second tasks.create with the same key in the
     *  same project returns this item instead of making a duplicate. */
    idempotencyKey: text("idempotency_key"),
    /** Who is responsible for the item — a person or an agent, free text.
     *  Unlike a claim it doesn't lock or expire; it's ownership, not activity. */
    assignee: text("assignee"),
    /** Who is working this item (an actor, e.g. "agent:claude-code/2.1#3f9a1c")
     *  and until when. A claim past its expiry is free to take; the worker
     *  clears expired ones (work_backfill). */
    claimedBy: text("claimed_by"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    /** What "done" means for this item — checked one by one by the Workbench
     *  judge when the item is delegated. Same shape as a milestone's exit criteria. */
    acceptance: jsonb("acceptance").$type<MilestoneCriterion[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    index("tasks_project").on(t.projectRef),
    index("tasks_parent").on(t.parentId),
    index("tasks_feature").on(t.featureRef),
    index("tasks_cycle").on(t.cycleId),
    uniqueIndex("tasks_external_ref").on(t.externalRef).where(sql`${t.externalRef} is not null`),
    uniqueIndex("tasks_idempotency")
      .on(sql`coalesce(${t.projectRef}, '')`, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
  ],
);

export type Task = typeof tasks.$inferSelect;

/** Sort helper: urgent → high → medium → low (text enum, so plain desc would be wrong). */
export const priorityRank = sql`case ${tasks.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end`;

/** SQL predicate: the item is still open (not done / cancelled). */
export const taskIsOpen = sql`${tasks.status} not in ('done','cancelled')`;

/**
 * Atomic per-scope counters behind work-item numbers. scope = a project id, or
 * "loose" for unfiled items. One upsert per new item; never decremented, so a
 * deleted item's number is never reused (links in commits stay unambiguous).
 */
export const workCounters = pgTable("work_counters", {
  scope: text("scope").primaryKey(),
  value: integer("value").notNull().default(0),
});

export const TASK_ACTIVITY_KINDS = ["created", "changed", "comment", "attachment"] as const;
export type TaskActivityKind = (typeof TASK_ACTIVITY_KINDS)[number];

/**
 * The item's history + discussion, one row per event. `actor` is "user",
 * "agent:<name>", or "system:<source>" — so an agent's edits are always
 * attributable. A "changed" row records one field's from → to (display text).
 */
export const taskActivity = pgTable(
  "task_activity",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: uuid("task_id").notNull(),
    actor: text("actor").notNull(),
    kind: text("kind", { enum: TASK_ACTIVITY_KINDS }).notNull(),
    field: text("field"),
    fromValue: text("from_value"),
    toValue: text("to_value"),
    body: text("body"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("task_activity_task").on(t.taskId, t.createdAt)],
);

export type TaskActivity = typeof taskActivity.$inferSelect;

export const ATTACHMENT_KINDS = ["screenshot", "log", "findings", "brief", "evidence", "harness-output", "other"] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];

/**
 * A file on a work item (optionally cited by one of its comments). Immutable:
 * re-attaching the same name adds version N+1 and keeps the old row. The bytes
 * live outside the DB in the attachments folder (AIOS_ATTACHMENTS_DIR, one
 * sub-folder per project), content-addressed by sha256 and shared between
 * rows of the same project; `storagePath` is relative to that folder. Deleting
 * is soft — the row is hidden, the bytes stay.
 */
export const taskAttachments = pgTable(
  "task_attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: uuid("task_id").notNull(),
    /** The task_activity comment row that cites this file, if any. */
    commentId: uuid("comment_id"),
    /** Owning project at upload time (quota + folder); null = unfiled item. */
    projectId: uuid("project_id"),
    name: text("name").notNull(),
    version: integer("version").notNull().default(1),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    kind: text("kind", { enum: ATTACHMENT_KINDS }).notNull().default("other"),
    caption: text("caption"),
    storagePath: text("storage_path").notNull(),
    /** The local path the file was read from (MCP `path` uploads). */
    sourcePath: text("source_path"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
  },
  (t) => [
    index("task_attachments_task").on(t.taskId, t.createdAt),
    index("task_attachments_project_sha").on(t.projectId, t.sha256),
    uniqueIndex("task_attachments_version").on(t.taskId, t.name, t.version),
  ],
);

export type TaskAttachment = typeof taskAttachments.$inferSelect;

/**
 * A time-boxed iteration (Plane "cycle", a.k.a. sprint). projectId null = a
 * cross-project cycle (e.g. "this week"). Items join via tasks.cycle_id.
 * Status is derived from the dates — upcoming / current / completed.
 */
export const cycles = pgTable(
  "cycles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id"),
    name: text("name").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** What the cycle is for — the outcome it commits to (markdown). */
    goal: text("goal"),
    /** Points the team can take on in this cycle. Null = not set (velocity is
     *  then the only yardstick). */
    capacity: doublePrecision("capacity"),
    externalRef: text("external_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** False when the item history can't rebuild what the cycle held at its
     *  start (see cycle-history.ts) — its plan figures are then not shown. */
    historyComplete: boolean("history_complete").notNull().default(true),
  },
  (t) => [
    index("cycles_project").on(t.projectId),
    uniqueIndex("cycles_external_ref").on(t.externalRef).where(sql`${t.externalRef} is not null`),
  ],
);

export type Cycle = typeof cycles.$inferSelect;

/**
 * One stay of an item in a cycle: when it joined, when it left and where to.
 * A trigger on tasks.cycle_id writes the "live" rows (migration 0079), so
 * every writer is recorded; "history" rows are rebuilt from task_activity
 * for the time before it. Read for a cycle's plan — what it held at its start
 * — after roll-over and the done-date refile have moved items on.
 */
export const cycleMembership = pgTable(
  "cycle_membership",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    cycleId: uuid("cycle_id").notNull(),
    taskId: uuid("task_id").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    /** The cycle it moved to; null = out of any cycle, or still here. */
    leftTo: uuid("left_to"),
    /** "carried" = moved on by a roll-over; null = any other move. */
    leftReason: text("left_reason"),
    source: text("source", { enum: ["live", "history"] }).notNull().default("live"),
  },
  (t) => [index("cycle_membership_cycle").on(t.cycleId), index("cycle_membership_task").on(t.taskId)],
);

export type CycleStay = typeof cycleMembership.$inferSelect;

/**
 * Item ↔ item relations. Stored once, read from both sides:
 *   blocks      from blocks to   (to is "blocked by" from)
 *   relates     symmetric
 *   duplicates  from duplicates to
 */
export const RELATION_KINDS = ["blocks", "relates", "duplicates"] as const;
export type RelationKind = (typeof RELATION_KINDS)[number];

export const taskRelations = pgTable(
  "task_relations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    fromId: uuid("from_id").notNull(),
    toId: uuid("to_id").notNull(),
    kind: text("kind", { enum: RELATION_KINDS }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_relations_pair").on(t.fromId, t.toId, t.kind),
    index("task_relations_to").on(t.toId),
  ],
);

export type TaskRelation = typeof taskRelations.$inferSelect;

/**
 * Evidence attached to an item: commits that mention its identifier, and the
 * Workbench runs it was delegated to. `ref` is the sha / workbench task id;
 * `state` is the last Workbench status written back (so a status is applied
 * to the item once, on transition).
 */
export const LINK_KINDS = ["commit", "workbench"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const taskLinks = pgTable(
  "task_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: uuid("task_id").notNull(),
    kind: text("kind", { enum: LINK_KINDS }).notNull(),
    ref: text("ref").notNull(),
    title: text("title"),
    url: text("url"),
    state: text("state"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_links_unique").on(t.taskId, t.kind, t.ref),
    index("task_links_ref").on(t.kind, t.ref),
  ],
);

export type TaskLink = typeof taskLinks.$inferSelect;

/** The filter set a saved view restores (all optional; "" / absent = no filter). */
export interface WorkViewFilters {
  q?: string;
  label?: string;
  project?: string;
  feature?: string;
  cycle?: string;
  milestone?: string;
  /** Only the late items, or only the blocked ones. */
  only?: "" | "late" | "blocked";
  layout?: "board" | "list" | "calendar";
}

/**
 * Saved views — named filter sets on the Work items tab. projectId scopes a
 * view to one project page; null = a view on all work.
 */
export const workViews = pgTable(
  "work_views",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id"),
    name: text("name").notNull(),
    filters: jsonb("filters").$type<WorkViewFilters>().notNull().default({}),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("work_views_project").on(t.projectId)],
);

export type WorkView = typeof workViews.$inferSelect;

/**
 * Milestones — a named product stage (Visibility, MVP, …) in one project,
 * made of capabilities and delivery content. Unlike a module (one feature's
 * items) a milestone cuts across modules: it takes whole modules, single
 * items from partly-in-scope modules, other milestones, and any other apOS
 * entity. Progress is resolved from the content at read time.
 */

/** One exit criterion — a checkbox the milestone must tick besides its content. */
export interface MilestoneCriterion {
  id: string;
  text: string;
  done: boolean;
  /** What shows it is met: a URL, an item key or a short statement. */
  evidence?: string;
}

export const milestones = pgTable(
  "milestones",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    /** The goal — what reaching this stage means, markdown. */
    description: text("description"),
    status: text("status", { enum: MILESTONE_STATUSES }).notNull().default("planned"),
    targetAt: timestamp("target_at", { withTimezone: true }),
    /** Milestones that must be reached first (the readiness gate). No FK. */
    requires: uuid("requires").array().notNull().default(sql`'{}'::uuid[]`),
    criteria: jsonb("criteria").$type<MilestoneCriterion[]>().notNull().default([]),
    /** Order on the project's roadmap — Visibility before MVP. */
    sortOrder: integer("sort_order").notNull().default(0),
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("milestones_project").on(t.projectId)],
);

export type Milestone = typeof milestones.$inferSelect;

/** A named capability inside a milestone — the unit its content is grouped by. */
export const milestoneCapabilities = pgTable(
  "milestone_capabilities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    milestoneId: uuid("milestone_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("milestone_capabilities_milestone").on(t.milestoneId)],
);

export type MilestoneCapability = typeof milestoneCapabilities.$inferSelect;

/**
 * What a milestone delivers, one row each:
 *   module     a whole module — its items, live (items filed later count too)
 *   item       one work item (task, bug, phase…)
 *   milestone  another milestone's whole scope (the MVP contains Visibility)
 *   entity     any other apOS entity (a note, a knowledge item…), with its own
 *              done flag; `entityKind` is its search-index kind
 * `exclude` takes a module or item OUT of what the rest brings in — "all of
 * S17 except S17.9". `label` snapshots the title for entities.
 */
export const MILESTONE_CONTENT_KINDS = ["module", "item", "milestone", "entity"] as const;
export type MilestoneContentKind = (typeof MILESTONE_CONTENT_KINDS)[number];

export const milestoneContent = pgTable(
  "milestone_content",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    milestoneId: uuid("milestone_id").notNull(),
    capabilityId: uuid("capability_id"),
    kind: text("kind", { enum: MILESTONE_CONTENT_KINDS }).notNull(),
    targetId: text("target_id").notNull(),
    entityKind: text("entity_kind"),
    label: text("label"),
    exclude: boolean("exclude").notNull().default(false),
    done: boolean("done").notNull().default(false),
    doneAt: timestamp("done_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("milestone_content_target").on(t.milestoneId, t.kind, t.targetId),
    index("milestone_content_capability").on(t.capabilityId),
  ],
);

export type MilestoneContent = typeof milestoneContent.$inferSelect;

// ------------------------------------------------------- the change feed

export const WORK_EVENT_OPS = ["created", "changed", "deleted", "commented", "attached", "related", "unrelated", "run"] as const;
export type WorkEventOp = (typeof WORK_EVENT_OPS)[number];

/**
 * One row per change to a work item, written by DB triggers (0084), so every
 * write path is covered: the UI, agents, the commit linker, raw SQL. It keeps
 * its own copy of the item's key and title, so a deleted item still leaves a
 * record. Readers page by (xid, seq) and only see transactions older than
 * every one still running — `seq` alone is handed out before commit, and a
 * reader could step past a row that had not landed yet. See changes.ts.
 */
export const workEvents = pgTable(
  "work_events",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    xid: bigint("xid", { mode: "number" }).notNull().default(sql`(pg_current_xact_id()::text)::bigint`),
    at: timestamp("at", { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
    op: text("op", { enum: WORK_EVENT_OPS }).notNull(),
    taskId: uuid("task_id").notNull(),
    projectId: uuid("project_id"),
    identifier: text("identifier"),
    title: text("title"),
    /** Status after the change (its last one, for a deleted item). */
    status: text("status"),
    /** Only when this change moved the status. */
    fromStatus: text("from_status"),
    /** The fields that changed, for op "changed". */
    fields: jsonb("fields").$type<string[]>(),
    actor: text("actor"),
    /** For related / unrelated: how this item stands to the other one, and which one that is. */
    relation: text("relation").$type<RelationSide>(),
    other: text("other"),
  },
  (t) => [
    index("work_events_cursor").on(t.xid, t.seq),
    index("work_events_project").on(t.projectId, t.xid, t.seq),
    index("work_events_at").on(t.at),
  ],
);
export type WorkEvent = typeof workEvents.$inferSelect;

/**
 * An address apOS calls when work items change. Delivery is in order and at
 * least once: `cursorXid`/`cursorSeq` move only after the receiver answers 2xx
 * (webhooks.ts), so the row is its own ledger.
 */
export const webhooks = pgTable("webhooks", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull(),
  /** Signs each delivery (HMAC-SHA256). Shown once, at creation. */
  secret: text("secret").notNull(),
  /** Null = every project. */
  projectId: uuid("project_id"),
  /** Null = every kind of change. */
  ops: jsonb("ops").$type<WorkEventOp[]>(),
  /** Null = every status; otherwise only changes that moved an item to one. */
  toStatuses: jsonb("to_statuses").$type<string[]>(),
  active: boolean("active").notNull().default(true),
  /** Why it is off: waiting for the user's OK, or too many failures. */
  pausedReason: text("paused_reason"),
  cursorXid: bigint("cursor_xid", { mode: "number" }).notNull().default(0),
  cursorSeq: bigint("cursor_seq", { mode: "number" }).notNull().default(0),
  failures: integer("failures").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  lastStatus: integer("last_status"),
  lastError: text("last_error"),
  lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
  delivered: integer("delivered").notNull().default(0),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
export type Webhook = typeof webhooks.$inferSelect;

// ----------------------------------------------- runs, effort and verdicts

export const WORK_RUN_KINDS = ["build", "qa", "review", "plan", "research", "other"] as const;
export const WORK_RUN_STATUSES = ["running", "succeeded", "failed", "cancelled"] as const;
export const WORK_RUN_VERDICTS = ["pass", "partial", "fail"] as const;

/**
 * One piece of agent (or human) work on an item, reported by whoever did it:
 * what it took and how it was judged. Workbench attempts stay in their own
 * table; runs.ts adds the two together for an item's actuals.
 */
export const workRuns = pgTable(
  "work_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id").notNull(),
    taskId: uuid("task_id"),
    kind: text("kind", { enum: WORK_RUN_KINDS }).notNull(),
    status: text("status", { enum: WORK_RUN_STATUSES }).notNull(),
    /** Who did it (an actor name), and in which role or team. */
    actor: text("actor").notNull(),
    role: text("role"),
    model: text("model"),
    verdict: text("verdict", { enum: WORK_RUN_VERDICTS }),
    /** 0–100, when the judge gives one. */
    score: doublePrecision("score"),
    summary: text("summary"),
    /** What the judge found missing or wrong. */
    findings: jsonb("findings").$type<string[]>().notNull().default([]),
    /** URL, commit or item key that shows the result. */
    evidence: text("evidence"),
    minutes: doublePrecision("minutes"),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    costUsd: doublePrecision("cost_usd"),
    /** The reporter's own id for the run: sending it again updates the row. */
    externalId: text("external_id"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("work_runs_task").on(t.taskId, t.createdAt),
    index("work_runs_project").on(t.projectId, t.createdAt),
    uniqueIndex("work_runs_external").on(t.projectId, t.externalId).where(sql`${t.externalId} is not null`),
  ],
);
export type WorkRun = typeof workRuns.$inferSelect;
