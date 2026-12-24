import type { ContextDocument, Task } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, Empty, IconButton } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const STATUS: Record<Task["status"], string> = { doing: "In progress", todo: "To do", done: "Done", dropped: "Dropped" };
const DOCUMENTS: Record<ContextDocument, string> = { brief: "Brief", decisions: "Decisions", conventions: "Conventions", journal: "Journal" };

export function Tasks() {
  const tasks = useStore((state) => state.tasks);
  const [title, setTitle] = useState("");
  const [document, setDocument] = useState<ContextDocument | null>(null);
  if (document) return <ContextEditor document={document} onClose={() => setDocument(null)} />;
  return (
    <>
      <header className="pane-head"><h2>Plan</h2></header>
      <div className="checks" role="group" aria-label="Project documents the AI reads">
        {(Object.keys(DOCUMENTS) as ContextDocument[]).map((id) => <Button key={id} onClick={() => setDocument(id)}>{DOCUMENTS[id]}</Button>)}
      </div>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (title.trim() && (await attempt(() => api("tasks.save", { title: title.trim() })))) setTitle("");
        }}
      >
        <input aria-label="New task" placeholder="Add a task" value={title} onChange={(event) => setTitle(event.target.value)} />
      </form>
      <div className="scroll">
        {(Object.keys(STATUS) as Task["status"][]).map((status) => {
          const group = tasks.filter((task) => task.status === status);
          if (!group.length) return null;
          return (
            <section key={status}>
              <h3 className="pane-title">{STATUS[status]}</h3>
              <ul className="list compact">
                {group.map((task) => (
                  <li key={task.id}>
                    <details className="grow">
                      <summary>{task.title}</summary>
                      <textarea rows={3} aria-label="Notes" defaultValue={task.notes} onBlur={(event) => event.target.value !== (task.notes ?? "") && void attempt(() => api("tasks.save", { id: task.id, notes: event.target.value }))} />
                    </details>
                    <select aria-label={`Status of ${task.title}`} value={task.status} onChange={(event) => void attempt(() => api("tasks.save", { id: task.id, status: event.target.value as Task["status"] }))}>
                      {Object.entries(STATUS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                    </select>
                    <IconButton icon="close" label={`Delete ${task.title}`} onClick={() => void attempt(() => api("tasks.delete", { id: task.id }))} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {tasks.length ? null : <Empty>You and the AI share this list.</Empty>}
      </div>
    </>
  );
}

function ContextEditor({ document, onClose }: { document: ContextDocument; onClose(): void }) {
  const content = useQuery("context.read", { document });
  const [text, setText] = useState<string | null>(null);
  return (
    <>
      <header className="pane-head">
        <h2>{DOCUMENTS[document]}</h2>
        <Button onClick={onClose}>Back</Button>
        <Button kind="primary" disabled={text === null} onClick={async () => { if ((await attempt(async () => { await api("context.write", { document, content: text! }); return true; }, "Saved. New conversations use it.")) !== undefined) onClose(); }}>Save</Button>
      </header>
      <textarea className="fill mono" aria-label={DOCUMENTS[document]} value={text ?? content.data ?? ""} onChange={(event) => setText(event.target.value)} />
    </>
  );
}
