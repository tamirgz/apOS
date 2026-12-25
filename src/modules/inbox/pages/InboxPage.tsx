import { listInbox } from "../actions";
import { InboxList } from "../components/InboxList";
import { dumpProjects } from "../core";

export async function InboxPage() {
  const [items, projects] = await Promise.all([listInbox(), dumpProjects()]);
  return <InboxList items={items} projects={projects} />;
}
