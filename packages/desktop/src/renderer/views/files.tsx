import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Empty, ErrorNote, Icon, IconButton } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

export function Files() {
  const root = useStore((state) => state.app!.project!.root);
  const [generated, setGenerated] = useState(false);
  const [target, setTarget] = useState("");
  const [creating, setCreating] = useState(false);
  const openTab = useStore((state) => state.openTab);
  const importFiles = async (sources: string[], dir: string) => {
    if (sources.length) await attempt(() => api("files.import", { sources, dir }), `Imported ${sources.length} files`);
  };
  return (
    <>
      <header className="pane-head">
        <h2>Files</h2>
        <IconButton icon="plus" label="New file" onClick={() => setCreating(!creating)} />
        <IconButton icon="files" label={`Import assets into ${target || "the project folder"}`} onClick={async () => importFiles(await window.common.pickFiles("Import assets"), target)} />
        <IconButton icon="home" label="Show in the file manager" onClick={() => void window.common.showInFolder(target ? `${root}/${target}` : root)} />
      </header>
      {creating ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            const path = String(new FormData(event.currentTarget).get("path")).trim();
            if (!path) return;
            const done = await attempt(async () => {
              if ((await api("files.list", { glob: path, limit: 1 })).length) throw new Error(`${path} already exists`);
              await api("files.write", { path, content: "" });
              return true;
            });
            if (!done) return;
            setCreating(false);
            openTab({ kind: "file", path });
          }}
        >
          <input name="path" autoFocus aria-label="Path of the new file" defaultValue={target ? `${target}/` : ""} />
        </form>
      ) : null}
      <div
        className="scroll tree"
        role="tree"
        aria-label="Project files"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void importFiles([...event.dataTransfer.files].map((file) => window.common.pathOf(file)).filter(Boolean), target);
        }}
      >
        <Folder dir="" level={1} generated={generated} target={target} onTarget={setTarget} />
      </div>
      <label className="check foot"><input type="checkbox" checked={generated} onChange={(event) => setGenerated(event.target.checked)} />Show generated files</label>
    </>
  );
}

function Folder({ dir, level, generated, target, onTarget }: { dir: string; level: number; generated: boolean; target: string; onTarget(dir: string): void }) {
  const entries = useQuery("files.tree", { dir }, ["files.changed", "checkpoint.created"]);
  const pending = useStore((state) => state.pending);
  const openTab = useStore((state) => state.openTab);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (entries.error) return <ErrorNote error={entries.error} />;
  return entries.data
    ?.filter((entry) => (generated || !entry.generated) && entry.name !== ".git")
    .map((entry) => {
      const folder = entry.type === "directory";
      const changed = folder ? pending.some((change) => change.path.startsWith(`${entry.path}/`)) : pending.some((change) => change.path === entry.path);
      return (
        <div key={entry.path} role="none">
          <button
            type="button"
            role="treeitem"
            aria-level={level}
            aria-expanded={folder ? Boolean(open[entry.path]) : undefined}
            aria-selected={folder && target === entry.path}
            className={`${changed ? "changed" : ""} ${entry.generated ? "dim" : ""}`}
            style={{ paddingInlineStart: level * 12 - 4 }}
            onClick={() => {
              if (!folder) return openTab({ kind: "file", path: entry.path });
              onTarget(entry.path);
              setOpen({ ...open, [entry.path]: !open[entry.path] });
            }}
          >
            {folder ? <span className={open[entry.path] ? "turn" : ""}><Icon name="chevron" size={10} /></span> : <span className="indent" />}
            {entry.name}
          </button>
          {folder && open[entry.path] ? <div role="group"><Folder dir={entry.path} level={level + 1} generated={generated} target={target} onTarget={onTarget} /></div> : null}
        </div>
      );
    });
}

export function Search() {
  const openTab = useStore((state) => state.openTab);
  const [form, setForm] = useState({ pattern: "", glob: "", regex: false, caseSensitive: false });
  const [query, setQuery] = useState<typeof form | null>(null);
  const results = useQuery("files.search", query && { ...query, glob: query.glob || undefined, limit: 500 });
  const groups = Object.entries(Object.groupBy(results.data ?? [], (match) => match.path));
  return (
    <>
      <header className="pane-head"><h2>Search</h2></header>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (form.pattern) setQuery({ ...form });
        }}
      >
        <input autoFocus aria-label="Text to find" placeholder="Find in files" value={form.pattern} onChange={(event) => setForm({ ...form, pattern: event.target.value })} />
        <input aria-label="Files to search" placeholder="Files, for example *.cs" value={form.glob} onChange={(event) => setForm({ ...form, glob: event.target.value })} />
        <div className="checks">
          <label className="check"><input type="checkbox" checked={form.caseSensitive} onChange={(event) => setForm({ ...form, caseSensitive: event.target.checked })} />Match case</label>
          <label className="check"><input type="checkbox" checked={form.regex} onChange={(event) => setForm({ ...form, regex: event.target.checked })} />Regular expression</label>
        </div>
        <button type="submit" hidden />
      </form>
      <ErrorNote error={results.error} />
      <div className="scroll" role="status">
        {query && results.data && !groups.length ? <Empty>Nothing found.</Empty> : null}
        {groups.map(([path, matches]) => (
          <details key={path} open>
            <summary>{path} <span className="badge">{matches!.length}</span></summary>
            {matches!.map((match) => <button type="button" className="match" key={match.line} onClick={() => openTab({ kind: "file", path, line: match.line })}><small>{match.line}</small>{match.text.trim()}</button>)}
          </details>
        ))}
        {results.data?.length === 500 ? <Empty>Only the first 500 results are shown.</Empty> : null}
      </div>
    </>
  );
}

/** Can the engine of the open project do this? */
export function useCapability(op: string): { supported: boolean; via?: string; note?: string } {
  const capabilities = useQuery("project.capabilities", {}, ["project.opened"]);
  const found = capabilities.data?.find((item) => item.op === op)?.capability;
  return { supported: Boolean(found && found.level !== "none"), via: found?.via, note: found?.note };
}

