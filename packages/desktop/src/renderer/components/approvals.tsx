import type { ApprovalAnswer, ApprovalRequest } from "@common/core";
import { useState } from "react";
import { api } from "../api.ts";
import { attempt, useStore } from "../store.ts";
import { DiffView } from "./code.tsx";
import { Button, Dialog } from "./ui.tsx";

const EFFECTS: Record<string, string> = {
  read: "reads",
  write: "changes project files",
  execute: "runs a program",
  network: "uses the network",
  live: "changes the running game",
  destructive: "can do things Common cannot undo",
  system: "changes this computer",
  notes: "updates project notes",
  publish: "becomes visible to others",
};

/** Asks for one decision at a time. Closing the dialog leaves the request open. */
export function Approvals() {
  const approvals = useStore((state) => state.approvals);
  const [hidden, setHidden] = useState<string | null>(null);
  const request = approvals[0];
  if (!request) return null;
  if (hidden === request.id) {
    return (
      <div className="approval-strip" role="alert">
        <span>{request.title} is waiting for your decision</span>
        <Button kind="primary" onClick={() => setHidden(null)}>Review</Button>
      </div>
    );
  }
  return <Approval key={request.id} request={request} more={approvals.length - 1} onHide={() => setHidden(request.id)} />;
}

function Approval({ request, more, onHide }: { request: ApprovalRequest; more: number; onHide(): void }) {
  const [feedback, setFeedback] = useState("");
  const [file, setFile] = useState(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const { preview } = request;
  const files = preview?.files ?? [];
  const shown = files[file];
  const answer = (value: ApprovalAnswer) => void attempt(() => api("approvals.answer", { id: request.id, answer: value }));
  const approve = (remember?: "session" | "always") => {
    if (editing === null) return answer({ decision: "approve", remember });
    try {
      answer({ decision: "approve", remember, input: JSON.parse(editing) });
    } catch (error) {
      setProblem((error as Error).message);
    }
  };
  const risky = request.effects.some((effect) => ["destructive", "system", "publish"].includes(effect));
  return (
    <Dialog title={request.title} onClose={onHide} wide={files.length > 0}>
      <p>{preview?.summary ?? `${request.origin === "agent" ? "The AI" : "A plugin"} wants to use ${request.tool}.`}</p>
      <p className={risky ? "warn-text" : "muted"}>This {request.effects.map((effect) => EFFECTS[effect]).join(", ")}.{more ? ` ${more} more waiting.` : ""}</p>
      {preview?.command ? <pre className="log">{preview.command}</pre> : null}
      {files.length > 1 ? (
        <select aria-label="File" value={file} onChange={(event) => setFile(Number(event.target.value))}>
          {files.map((item, index) => <option key={item.path} value={index}>{item.path}</option>)}
        </select>
      ) : null}
      {shown ? <div className="approval-diff"><DiffView path={shown.path} before={shown.before} after={shown.after} /></div> : null}
      {editing === null ? (
        <details>
          <summary>Exact input</summary>
          <pre className="log">{JSON.stringify(request.input, null, 2)}</pre>
          <Button onClick={() => setEditing(JSON.stringify(request.input, null, 2))}>Edit before approving</Button>
        </details>
      ) : (
        <textarea aria-label="Input as JSON" className="mono" rows={12} value={editing} onChange={(event) => setEditing(event.target.value)} />
      )}
      {problem ? <div className="note error" role="alert">{problem}</div> : null}
      <input aria-label="Message to the AI when you reject" placeholder="When you reject: what should be different?" value={feedback} onChange={(event) => setFeedback(event.target.value)} />
      <footer>
        <Button kind="danger" onClick={() => answer({ decision: "reject", feedback: feedback.trim() || undefined })}>Reject</Button>
        <span className="spacer" />
        {risky ? null : <Button onClick={() => approve("always")}>Always allow</Button>}
        <Button onClick={() => approve("session")}>Allow in this session</Button>
        <Button kind="primary" onClick={() => approve()}>Approve</Button>
      </footer>
    </Dialog>
  );
}
