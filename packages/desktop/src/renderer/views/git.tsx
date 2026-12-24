import { useState } from "react";
import { useQuery } from "../api.ts";
import { Button, Empty, ErrorNote, timeOf } from "../components/ui.tsx";
import { runTool, useStore } from "../store.ts";

interface Status {
  repository: boolean;
  branch?: { name: string; upstream: string | null; ahead: number; behind: number };
  files?: { path: string; staged: string | null; unstaged: string | null }[];
}

/** A small interface on the tools of the Git plugin. */
export function Git() {
  const events = ["files.changed", "checkpoint.created"];
  const status = useQuery("tools.call", { tool: "git_status", input: {} }, events);
  const log = useQuery("tools.call", { tool: "git_log", input: { limit: 30 } });
  const openTab = useStore((state) => state.openTab);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const data = status.data?.data as Status | undefined;
  const run = async (tool: string, input: object = {}) => {
    setBusy(true);
    const outcome = await runTool(tool, input);
    setBusy(false);
    await Promise.all([status.reload(), log.reload()]);
    return outcome?.ok ?? false;
  };
  const failure = status.data?.error;
  return (
    <>
      <header className="pane-head">
        <h2>{data?.branch?.name ?? "Git"}</h2>
        {data?.branch?.upstream ? <small className="muted">{data.branch.ahead} ahead, {data.branch.behind} behind</small> : null}
        {data?.repository ? <><Button disabled={busy || !data.branch?.upstream} onClick={() => void run("git_pull")}>Pull</Button><Button disabled={busy} onClick={() => void run("git_push")}>Push</Button></> : null}
      </header>
      <ErrorNote error={status.error} />
      {failure ? <div className="note error">{failure.message}{failure.hint ? <small>{failure.hint}</small> : null}</div> : null}
      {data && !data.repository ? <Empty>This project has no Git repository. <Button kind="primary" disabled={busy} onClick={() => void run("git_init")}>Create one</Button></Empty> : null}
      {data?.repository ? (
        <>
          <form
            className="stack"
            onSubmit={async (event) => {
              event.preventDefault();
              if (await run("git_commit", { message })) setMessage("");
            }}
          >
            <textarea rows={2} aria-label="Commit message" placeholder="What changed?" value={message} onChange={(event) => setMessage(event.target.value)} />
            <Button kind="primary" type="submit" disabled={busy || !message.trim() || !data.files?.length}>Commit {data.files?.length ?? 0} files</Button>
          </form>
          <ul className="list compact" aria-label="Changed files">
            {data.files?.map((file) => <li key={file.path}><button type="button" className="row" onClick={() => openTab({ kind: "file", path: file.path })}>{file.path}<small>{file.unstaged ?? file.staged}</small></button></li>)}
          </ul>
          <h3 className="pane-title">Commits</h3>
          <ul className="list compact scroll">
            {(log.data?.data as { commit: string; subject: string; author: string; date: string }[] | undefined)?.map((commit) => <li key={commit.commit} title={`${commit.commit}\n${commit.author}`}><span className="row">{commit.subject}<small>{timeOf(commit.date)}</small></span></li>)}
          </ul>
        </>
      ) : null}
    </>
  );
}
