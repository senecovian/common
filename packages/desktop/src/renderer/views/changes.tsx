import { api, useQuery } from "../api.ts";
import { Button, Empty, IconButton, timeOf } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

/** Review of everything that changed since the human last accepted, and the history below it. */
export function Changes() {
  const pending = useStore((state) => state.pending);
  const openTab = useStore((state) => state.openTab);
  const history = useQuery("history.list", { limit: 100 }, ["checkpoint.created", "review.changed"]);
  const review = (action: "accept" | "reject", paths?: string[]) => attempt(() => api(`review.${action}`, { paths }));
  return (
    <>
      <header className="pane-head">
        <h2>Changes</h2>
        <Button disabled={!pending.length} onClick={() => confirm(`Reject all ${pending.length} changes? You can restore them from the history below.`) && void review("reject")}>Reject all</Button>
        <Button kind="primary" disabled={!pending.length} onClick={() => void review("accept")}>Accept all</Button>
      </header>
      <ul className="list compact" aria-label="Files to review">
        {pending.map((change) => (
          <li key={change.path}>
            <button type="button" className="row" onClick={() => openTab({ kind: "diff", path: change.path })}><span className={`kind ${change.kind}`}>{change.kind[0]!.toUpperCase()}</span>{change.path}</button>
            <IconButton icon="close" label={`Reject ${change.path}`} onClick={() => void review("reject", [change.path])} />
            <IconButton icon="check" label={`Accept ${change.path}`} onClick={() => void review("accept", [change.path])} />
          </li>
        ))}
      </ul>
      {pending.length ? null : <Empty>Nothing to review.</Empty>}
      <h3 className="pane-title">History</h3>
      <ul className="list compact scroll" aria-label="Checkpoints">
        {history.data?.map((checkpoint) => (
          <li key={checkpoint.id}>
            <button type="button" className="row" onClick={() => openTab({ kind: "checkpoint", checkpoint: checkpoint.id, title: checkpoint.label })}>
              <span className={`origin ${checkpoint.origin}`} title={checkpoint.origin === "agent" ? "Made by the AI" : checkpoint.origin === "human" ? "Made by you" : "Made outside Common"} />
              {checkpoint.label}
              <small>{checkpoint.changed.length} files, {timeOf(checkpoint.createdAt)}</small>
            </button>
            <IconButton icon="undo" label={`Go back to the state after "${checkpoint.label}"`} onClick={() => confirm(`Restore all project files to the state after "${checkpoint.label}"? The current state stays in the history.`) && void attempt(() => api("history.restore", { id: checkpoint.id }), "Restored")} />
          </li>
        ))}
      </ul>
    </>
  );
}
