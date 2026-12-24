CREATE TABLE "day_notes" (
	"date" text PRIMARY KEY NOT NULL,
	"top" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"closing_line" text,
	"closed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quarter_goals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quarter" text NOT NULL,
	"title" text NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"milestone_id" uuid,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "timebox_repeats" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" text NOT NULL,
	"kind" text DEFAULT 'personal' NOT NULL,
	"days" jsonb NOT NULL,
	"start_time" text NOT NULL,
	"minutes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "timeboxes" ADD COLUMN "repeat_id" uuid;--> statement-breakpoint
ALTER TABLE "timeboxes" ADD COLUMN "repeat_date" text;--> statement-breakpoint
CREATE INDEX "quarter_goals_quarter" ON "quarter_goals" USING btree ("quarter");--> statement-breakpoint
CREATE UNIQUE INDEX "timeboxes_repeat_day" ON "timeboxes" USING btree ("repeat_id","repeat_date");