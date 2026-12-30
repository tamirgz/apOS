-- "work_changed" now says which project a write was in: `<table>:<project id>`,
-- `tasks:` for an item without a project, or just the table name when the write
-- can show anywhere (shared cycles, the projects list). An open project page
-- then reloads for its own project only. Same triggers, new function body.
CREATE OR REPLACE FUNCTION notify_work_changed() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  old_project text;
  new_project text;
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    IF TG_OP <> 'INSERT' THEN old_project := coalesce(substring(OLD.project_ref from '^projects:(.+)$'), ''); END IF;
    IF TG_OP <> 'DELETE' THEN new_project := coalesce(substring(NEW.project_ref from '^projects:(.+)$'), ''); END IF;
  ELSIF TG_TABLE_NAME IN ('features', 'cycles', 'milestones') THEN
    IF TG_OP <> 'INSERT' THEN old_project := OLD.project_id::text; END IF;
    IF TG_OP <> 'DELETE' THEN new_project := NEW.project_id::text; END IF;
    -- Shared (no project) on either side: every page may show it.
    IF (TG_OP <> 'INSERT' AND old_project IS NULL) OR (TG_OP <> 'DELETE' AND new_project IS NULL) THEN
      PERFORM pg_notify('work_changed', TG_TABLE_NAME);
      RETURN NULL;
    END IF;
  ELSIF TG_TABLE_NAME IN ('milestone_capabilities', 'milestone_content') THEN
    IF TG_OP <> 'INSERT' THEN SELECT m.project_id::text INTO old_project FROM milestones m WHERE m.id = OLD.milestone_id; END IF;
    IF TG_OP <> 'DELETE' THEN SELECT m.project_id::text INTO new_project FROM milestones m WHERE m.id = NEW.milestone_id; END IF;
  ELSIF TG_TABLE_NAME = 'task_relations' THEN
    IF TG_OP = 'DELETE' THEN
      SELECT coalesce(substring(t.project_ref from '^projects:(.+)$'), '') INTO old_project FROM tasks t WHERE t.id = OLD.from_id;
      SELECT coalesce(substring(t.project_ref from '^projects:(.+)$'), '') INTO new_project FROM tasks t WHERE t.id = OLD.to_id;
    ELSE
      SELECT coalesce(substring(t.project_ref from '^projects:(.+)$'), '') INTO old_project FROM tasks t WHERE t.id = NEW.from_id;
      SELECT coalesce(substring(t.project_ref from '^projects:(.+)$'), '') INTO new_project FROM tasks t WHERE t.id = NEW.to_id;
    END IF;
  END IF;

  IF old_project IS NULL AND new_project IS NULL THEN
    PERFORM pg_notify('work_changed', TG_TABLE_NAME);
    RETURN NULL;
  END IF;
  IF new_project IS NOT NULL THEN
    PERFORM pg_notify('work_changed', TG_TABLE_NAME || ':' || new_project);
  END IF;
  IF old_project IS NOT NULL AND old_project IS DISTINCT FROM new_project THEN
    PERFORM pg_notify('work_changed', TG_TABLE_NAME || ':' || old_project);
  END IF;
  RETURN NULL;
END;
$$;
