ALTER TABLE "work_events" ADD COLUMN "relation" text;--> statement-breakpoint
ALTER TABLE "work_events" ADD COLUMN "other" text;--> statement-breakpoint
CREATE FUNCTION work_item_ref(p_ref text, p_number integer) RETURNS text AS $$
	-- KEY-12, or T-12 for an item in no project; null without a number or a key.
	SELECT CASE
		WHEN p_number IS NULL THEN NULL
		WHEN p_ref ~ '^projects:[0-9a-f-]{36}$' THEN (SELECT key || '-' || p_number FROM projects WHERE id = substring(p_ref from 10)::uuid)
		ELSE 'T-' || p_number
	END;
$$ LANGUAGE sql STABLE;
--> statement-breakpoint
-- Two more arguments: replacing it in place would leave both versions, and every call ambiguous.
DROP FUNCTION work_event_add(text, uuid, text, integer, text, text, text, jsonb, text);
--> statement-breakpoint
CREATE FUNCTION work_event_add(p_op text, p_task uuid, p_ref text, p_number integer, p_title text, p_status text, p_from text, p_fields jsonb, p_actor text, p_relation text DEFAULT NULL, p_other text DEFAULT NULL) RETURNS void AS $$
BEGIN
	INSERT INTO work_events (op, task_id, project_id, identifier, title, status, from_status, fields, actor, relation, other)
	VALUES (p_op, p_task,
		CASE WHEN p_ref ~ '^projects:[0-9a-f-]{36}$' THEN substring(p_ref from 10)::uuid END,
		work_item_ref(p_ref, p_number), p_title, p_status, p_from, p_fields, p_actor, p_relation, p_other);
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE FUNCTION work_event_relation() RETURNS trigger AS $$
DECLARE
	rel record;
	t record;
	other_id uuid;
	other_name text;
BEGIN
	IF TG_OP = 'DELETE' THEN rel := OLD; ELSE rel := NEW; END IF;
	FOR t IN SELECT id, project_ref, number, title, status FROM tasks WHERE id IN (rel.from_id, rel.to_id) LOOP
		other_id := CASE WHEN t.id = rel.from_id THEN rel.to_id ELSE rel.from_id END;
		SELECT coalesce(work_item_ref(o.project_ref, o.number), o.title) INTO other_name FROM tasks o WHERE o.id = other_id;
		-- A deleted item takes its relations with it, just after its own row: its last event still names it.
		IF NOT FOUND THEN
			SELECT coalesce(e.identifier, e.title) INTO other_name FROM work_events e
			WHERE e.task_id = other_id AND e.op = 'deleted' ORDER BY e.seq DESC LIMIT 1;
		END IF;
		PERFORM work_event_add(
			CASE TG_OP WHEN 'DELETE' THEN 'unrelated' ELSE 'related' END,
			t.id, t.project_ref, t.number, t.title, t.status, NULL, NULL,
			-- Set by the app for this transaction (signed() in tasks/core.ts).
			nullif(current_setting('apos.actor', true), ''),
			-- Read from this item's side, in the words tasks.relate takes.
			CASE
				WHEN t.id = rel.from_id OR rel.kind = 'relates' THEN rel.kind
				WHEN rel.kind = 'blocks' THEN 'blocked_by'
				WHEN rel.kind = 'duplicates' THEN 'duplicated_by'
				ELSE rel.kind
			END,
			other_name);
	END LOOP;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER "task_relations_work_event" ON "task_relations";
--> statement-breakpoint
CREATE TRIGGER "task_relations_work_event" AFTER INSERT OR DELETE ON "task_relations" FOR EACH ROW EXECUTE FUNCTION work_event_relation();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION work_event_side() RETURNS trigger AS $$
DECLARE
	t record;
	op text;
BEGIN
	IF NEW.task_id IS NULL THEN RETURN NULL; END IF;
	IF TG_TABLE_NAME = 'task_activity' THEN
		IF NEW.kind NOT IN ('comment', 'attachment') THEN RETURN NULL; END IF;
		op := CASE NEW.kind WHEN 'comment' THEN 'commented' ELSE 'attached' END;
	ELSE
		IF TG_OP = 'UPDATE' AND NEW.status = OLD.status AND NEW.verdict IS NOT DISTINCT FROM OLD.verdict THEN RETURN NULL; END IF;
		op := 'run';
	END IF;
	SELECT id, project_ref, number, title, status INTO t FROM tasks WHERE id = NEW.task_id;
	IF FOUND THEN
		PERFORM work_event_add(op, t.id, t.project_ref, t.number, t.title, t.status, NULL, NULL, NEW.actor);
	END IF;
	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
