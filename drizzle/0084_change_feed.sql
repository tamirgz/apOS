CREATE TABLE "webhooks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"secret" text NOT NULL,
	"project_id" uuid,
	"ops" jsonb,
	"to_statuses" jsonb,
	"active" boolean DEFAULT true NOT NULL,
	"paused_reason" text,
	"cursor_xid" bigint DEFAULT 0 NOT NULL,
	"cursor_seq" bigint DEFAULT 0 NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_status" integer,
	"last_error" text,
	"last_delivered_at" timestamp with time zone,
	"delivered" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_events" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"xid" bigint DEFAULT (pg_current_xact_id()::text)::bigint NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"op" text NOT NULL,
	"task_id" uuid NOT NULL,
	"project_id" uuid,
	"identifier" text,
	"title" text,
	"status" text,
	"from_status" text,
	"fields" jsonb,
	"actor" text
);
--> statement-breakpoint
CREATE TABLE "work_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"actor" text NOT NULL,
	"role" text,
	"model" text,
	"verdict" text,
	"score" double precision,
	"summary" text,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence" text,
	"minutes" double precision,
	"input_tokens" bigint,
	"output_tokens" bigint,
	"cost_usd" double precision,
	"external_id" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cycles" ADD COLUMN "capacity" double precision;--> statement-breakpoint
CREATE INDEX "work_events_cursor" ON "work_events" USING btree ("xid","seq");--> statement-breakpoint
CREATE INDEX "work_events_project" ON "work_events" USING btree ("project_id","xid","seq");--> statement-breakpoint
CREATE INDEX "work_events_at" ON "work_events" USING btree ("at");--> statement-breakpoint
CREATE INDEX "work_runs_task" ON "work_runs" USING btree ("task_id","created_at");--> statement-breakpoint
CREATE INDEX "work_runs_project" ON "work_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "work_runs_external" ON "work_runs" USING btree ("project_id","external_id") WHERE "work_runs"."external_id" is not null;--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_event_add(p_op text, p_task uuid, p_ref text, p_number integer, p_title text, p_status text, p_from text, p_fields jsonb, p_actor text) RETURNS void AS $$
DECLARE
	pid uuid := CASE WHEN p_ref ~ '^projects:[0-9a-f-]{36}$' THEN substring(p_ref from 10)::uuid END;
	pkey text;
BEGIN
	IF pid IS NOT NULL THEN SELECT key INTO pkey FROM projects WHERE id = pid; END IF;
	INSERT INTO work_events (op, task_id, project_id, identifier, title, status, from_status, fields, actor)
	VALUES (p_op, p_task, pid,
		CASE WHEN p_number IS NULL THEN NULL WHEN pid IS NULL THEN 'T-' || p_number WHEN pkey IS NOT NULL THEN pkey || '-' || p_number END,
		p_title, p_status, p_from, p_fields, p_actor);
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_event_task() RETURNS trigger AS $$
DECLARE
	changed jsonb;
	was text;
BEGIN
	IF TG_OP = 'INSERT' THEN
		PERFORM work_event_add('created', NEW.id, NEW.project_ref, NEW.number, NEW.title, NEW.status, NULL, NULL, NULL);
	ELSIF TG_OP = 'DELETE' THEN
		PERFORM work_event_add('deleted', OLD.id, OLD.project_ref, OLD.number, OLD.title, OLD.status, NULL, NULL, NULL);
	ELSE
		-- Bookkeeping columns are not a change anybody would react to.
		SELECT jsonb_agg(n.key ORDER BY n.key) INTO changed
		FROM jsonb_each(to_jsonb(NEW) - ARRAY['updated_at','version','sort_order','short_title','short_title_of','claim_expires_at']) n
		WHERE n.value IS DISTINCT FROM to_jsonb(OLD) -> n.key;
		IF changed IS NULL THEN RETURN NULL; END IF;
		was := CASE WHEN NEW.status IS DISTINCT FROM OLD.status THEN OLD.status END;
		-- A move is news in both projects: the old one would otherwise never hear.
		IF NEW.project_ref IS DISTINCT FROM OLD.project_ref THEN
			PERFORM work_event_add('changed', OLD.id, OLD.project_ref, OLD.number, OLD.title, NEW.status, was, changed, NULL);
		END IF;
		PERFORM work_event_add('changed', NEW.id, NEW.project_ref, NEW.number, NEW.title, NEW.status, was, changed, NULL);
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_event_side() RETURNS trigger AS $$
DECLARE
	t record;
	ids uuid[];
	op text;
	who text;
BEGIN
	IF TG_TABLE_NAME = 'task_activity' THEN
		IF NEW.kind NOT IN ('comment', 'attachment') THEN RETURN NULL; END IF;
		op := CASE NEW.kind WHEN 'comment' THEN 'commented' ELSE 'attached' END;
		ids := ARRAY[NEW.task_id];
		who := NEW.actor;
	ELSIF TG_TABLE_NAME = 'work_runs' THEN
		IF NEW.task_id IS NULL THEN RETURN NULL; END IF;
		IF TG_OP = 'UPDATE' AND NEW.status = OLD.status AND NEW.verdict IS NOT DISTINCT FROM OLD.verdict THEN RETURN NULL; END IF;
		op := 'run';
		ids := ARRAY[NEW.task_id];
		who := NEW.actor;
	ELSIF TG_OP = 'DELETE' THEN
		op := 'unrelated';
		ids := ARRAY[OLD.from_id, OLD.to_id];
	ELSE
		op := 'related';
		ids := ARRAY[NEW.from_id, NEW.to_id];
	END IF;
	FOR t IN SELECT id, project_ref, number, title, status FROM tasks WHERE id = ANY(ids) LOOP
		PERFORM work_event_add(op, t.id, t.project_ref, t.number, t.title, t.status, NULL, NULL, who);
	END LOOP;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "tasks_work_event" AFTER INSERT OR UPDATE OR DELETE ON "tasks" FOR EACH ROW EXECUTE FUNCTION work_event_task();
--> statement-breakpoint
CREATE TRIGGER "task_activity_work_event" AFTER INSERT ON "task_activity" FOR EACH ROW EXECUTE FUNCTION work_event_side();
--> statement-breakpoint
CREATE TRIGGER "task_relations_work_event" AFTER INSERT OR DELETE ON "task_relations" FOR EACH ROW EXECUTE FUNCTION work_event_side();
--> statement-breakpoint
CREATE TRIGGER "work_runs_work_event" AFTER INSERT OR UPDATE ON "work_runs" FOR EACH ROW EXECUTE FUNCTION work_event_side();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION notify_work_event() RETURNS trigger AS $$
BEGIN
	-- Only the webhook sender listens; without one, stay quiet.
	IF EXISTS (SELECT 1 FROM webhooks WHERE active) THEN PERFORM pg_notify('work_event', 'new'); END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "work_events_notify" AFTER INSERT ON "work_events" FOR EACH STATEMENT EXECUTE FUNCTION notify_work_event();
