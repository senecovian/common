import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { api, onEvent, useQuery } from "../api.ts";
import { CodeEditor, DiffView } from "../components/code.tsx";
import { Button, Empty, ErrorNote, IconButton } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";
import type { Tab } from "../store.ts";
import { Preview } from "./preview.tsx";

function titleOf(tab: Tab): string {
  switch (tab.kind) {
    case "file":
      return tab.path.split("/").at(-1)!;
    case "diff":
      return `Review ${tab.path.split("/").at(-1)}`;
    case "preview":
      return "Game";
    case "compare":
      return "Compare images";
    default:
      return tab.title;
  }
}

export function Documents() {
  const { tabs, activeTab, drafts, set, closeTab, openTab } = useStore(useShallow(({ tabs, activeTab, drafts, set, closeTab, openTab }) => ({ tabs, activeTab, drafts, set, closeTab, openTab })));
  const active = tabs.find((tab) => tab.id === activeTab);
  const move = (event: ReactKeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step || !tabs.length) return;
    const next = tabs[(tabs.findIndex((tab) => tab.id === activeTab) + step + tabs.length) % tabs.length]!;
    set({ activeTab: next.id });
    document.getElementById(`tab-${next.id}`)?.focus();
  };
  return (
    <section className="documents" aria-label="Documents">
      <div className="tab-bar documents-tabs">
        <div role="tablist" aria-label="Open documents" onKeyDown={move}>
          {tabs.map((tab) => (
            <span key={tab.id} className={tab.id === activeTab ? "document-tab active" : "document-tab"} role="none">
              <button type="button" role="tab" id={`tab-${tab.id}`} aria-selected={tab.id === activeTab} tabIndex={tab.id === activeTab ? 0 : -1} title={"path" in tab ? tab.path : undefined} onClick={() => set({ activeTab: tab.id })} onAuxClick={() => closeTab(tab.id)}>
                {titleOf(tab)}
                {tab.kind === "file" && drafts[tab.path] !== undefined ? <span aria-label="not saved"> ●</span> : null}
              </button>
              <button type="button" className="tab-close" aria-label={`Close ${titleOf(tab)}`} onClick={() => closeTab(tab.id)}>×</button>
            </span>
          ))}
        </div>
        <span className="spacer" />
        <Button onClick={() => openTab({ kind: "preview" })}>Game view</Button>
        <Button onClick={() => openTab({ kind: "compare" })}>Compare images</Button>
      </div>
      <div className="document" role="tabpanel">{active ? <Document key={active.id} tab={active} /> : <Empty>Open a file, or describe to the AI what you want.</Empty>}</div>
    </section>
  );
}

function Document({ tab }: { tab: Tab }) {
  switch (tab.kind) {
    case "file":
      return <FileDocument path={tab.path} line={tab.line} />;
    case "diff":
      return <Review path={tab.path} />;
    case "checkpoint":
      return <Checkpoint id={tab.checkpoint} />;
    case "preview":
      return <Preview />;
    case "compare":
      return <Compare />;
    case "panel":
      return <PluginPanel plugin={tab.plugin} entry={tab.entry} title={tab.title} />;
  }
}

/** The version each draft started from. If the file moves on, saving would overwrite someone's work. */
const bases = new Map<string, string>();

function FileDocument({ path, line }: { path: string; line?: number }) {
  const file = useQuery("files.read", { path }, ["files.changed", "checkpoint.created"]);
  const draft = useStore((state) => state.drafts[path]);
  const setDraft = (text: string | undefined) =>
    useStore.setState((state) => {
      const { [path]: _old, ...rest } = state.drafts;
      return { drafts: text === undefined ? rest : { ...rest, [path]: text } };
    });
  if (file.error && !file.data) return <ErrorNote error={file.error} />;
  if (!file.data) return <Empty>Loading</Empty>;
  if (file.data.kind === "image") return <div className="image-view"><img alt={path} src={`data:${file.data.mimeType};base64,${file.data.data}`} /></div>;
  if (file.data.kind === "binary") return <Empty>This is a binary file ({Math.ceil(file.data.size / 1024)} KB). Open it in the engine's editor. <Button onClick={() => void attempt(() => api("tools.call", { tool: "engine_editor_open", input: { path } }))}>Open editor</Button></Empty>;
  const { text } = file.data;
  if (draft === undefined) bases.set(path, text);
  const conflict = draft !== undefined && bases.has(path) && bases.get(path) !== text;
  const save = async () => {
    const content = useStore.getState().drafts[path];
    if (content === undefined) return;
    if (conflict && !confirm(`${path} changed on disk while you edited it. Overwrite it with your version? The other version stays in the history.`)) return;
    const saved = await attempt(async () => { await api("files.write", { path, content }); return true; });
    if (!saved) return;
    await file.reload();
    if (useStore.getState().drafts[path] === content) setDraft(undefined);
  };
  return (
    <div className="stack fill">
      {conflict ? <div className="note warn">This file changed on disk while you edited it. <Button onClick={() => setDraft(undefined)}>Use the version on disk</Button></div> : null}
      <CodeEditor path={path} line={line} value={draft ?? text} onChange={(value) => setDraft(value === text ? undefined : value)} onSave={() => void save()} />
    </div>
  );
}

function Review({ path }: { path: string }) {
  const diff = useQuery("review.diff", { path }, ["review.changed", "files.changed"]);
  const closeTab = useStore((state) => state.closeTab);
  const openTab = useStore((state) => state.openTab);
  const decide = async (action: "accept" | "reject") => {
    if (await attempt(async () => { await api(`review.${action}`, { paths: [path] }); return true; })) closeTab(`diff:${path}`);
  };
  if (diff.error) return <ErrorNote error={diff.error} />;
  if (!diff.data) return <Empty>Loading</Empty>;
  return (
    <div className="stack fill">
      <div className="tool-bar">
        <span className="path">{path}</span>
        <span className="spacer" />
        <Button onClick={() => openTab({ kind: "file", path })}>Edit</Button>
        <Button kind="danger" onClick={() => void decide("reject")}>Reject</Button>
        <Button kind="primary" onClick={() => void decide("accept")}>Accept</Button>
      </div>
      {diff.data.binary ? <BinaryDiff path={path} /> : <DiffView path={path} before={diff.data.before} after={diff.data.after} />}
    </div>
  );
}

function BinaryDiff({ path }: { path: string }) {
  const type = /\.(png|jpe?g|gif|webp|bmp)$/i.exec(path)?.[1]?.toLowerCase().replace("jpg", "jpeg");
  const before = useQuery("review.image", type ? { path, side: "before" } : null);
  const after = useQuery("review.image", type ? { path, side: "after" } : null);
  if (!type) return <Empty>This binary file changed. It has no text to compare.</Empty>;
  const url = (data: string | null | undefined) => (data ? `data:image/${type};base64,${data}` : null);
  return <Slider before={url(before.data)} after={url(after.data)} />;
}

/** Two pictures on top of each other with a movable border. */
function Slider({ before, after }: { before: string | null; after: string | null }) {
  const [position, setPosition] = useState(50);
  if (!before || !after) {
    const only = before ?? after;
    return only ? <div className="image-view"><figure><img alt="" src={only} /><figcaption>{before ? "Deleted image" : "New image"}</figcaption></figure></div> : <Empty>Loading</Empty>;
  }
  return (
    <div className="stack fill">
      <label className="tool-bar">Before <input className="grow" type="range" min={0} max={100} value={position} onChange={(event) => setPosition(event.target.valueAsNumber)} aria-label="Border between before and after" /> After</label>
      <div className="image-view">
        <div className="overlay">
          <img alt="After" src={after} />
          <img alt="Before" src={before} style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }} />
        </div>
      </div>
    </div>
  );
}

function Checkpoint({ id }: { id: string }) {
  const files = useQuery("history.diff", { id });
  const [selected, setSelected] = useState(0);
  if (files.error) return <ErrorNote error={files.error} />;
  if (!files.data) return <Empty>Loading</Empty>;
  const file = files.data[selected];
  if (!file) return <Empty>This checkpoint changed no files.</Empty>;
  return (
    <div className="stack fill">
      <div className="tool-bar">
        <select aria-label="File" value={selected} onChange={(event) => setSelected(Number(event.target.value))}>
          {files.data.map((item, index) => <option key={item.path} value={index}>{item.path} ({item.kind})</option>)}
        </select>
        <span className="spacer" />
        <Button onClick={() => void attempt(() => api("history.restore", { id, paths: [file.path] }), `Restored ${file.path}`)}>Restore this version</Button>
      </div>
      {file.binary ? <Empty>Binary file</Empty> : <DiffView path={file.path} before={file.before} after={file.after} />}
    </div>
  );
}

function Compare() {
  const captures = useQuery("captures.list", {}, ["captures.changed"]);
  const [names, setNames] = useState<[string, string]>(["", ""]);
  const [mode, setMode] = useState<"slider" | "difference">("slider");
  const ready = names[0] && names[1];
  const before = useQuery("captures.read", names[0] ? { name: names[0] } : null);
  const after = useQuery("captures.read", names[1] ? { name: names[1] } : null);
  const difference = useQuery("captures.compare", ready && mode === "difference" ? { before: names[0], after: names[1] } : null);
  const url = (name: string, data?: string) => (name && data ? `data:image/${/\.jpe?g$/i.test(name) ? "jpeg" : "png"};base64,${data}` : null);
  return (
    <div className="stack fill">
      <div className="tool-bar">
        {(["Before", "After"] as const).map((label, index) => (
          <select key={label} aria-label={label} value={names[index]} onChange={(event) => setNames(names.with(index, event.target.value) as [string, string])}>
            <option value="">{label}</option>
            {captures.data?.map((name) => <option key={name}>{name}</option>)}
          </select>
        ))}
        <select aria-label="Way to compare" value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}><option value="slider">Slider</option><option value="difference">Marked differences</option></select>
        {mode === "difference" && difference.data ? <span>{difference.data.changedPercent}% of the pixels changed</span> : null}
      </div>
      <ErrorNote error={difference.error} />
      {!ready ? (
        <Empty>{captures.data?.length ? "Choose two pictures." : "Save pictures with the camera button of the game view."}</Empty>
      ) : mode === "slider" ? (
        <Slider before={url(names[0], before.data)} after={url(names[1], after.data)} />
      ) : (
        <div className="image-view">{difference.data ? <img alt="Differences" src={`data:image/png;base64,${difference.data.image}`} /> : null}</div>
      )}
    </div>
  );
}

/** A plugin's own interface, in a frame without access to the application, its storage or the network. */
function PluginPanel({ plugin, entry, title }: { plugin: string; entry: string; title: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    // The frame has an opaque origin, so "*" is the only target that reaches it. Nothing secret is sent.
    const post = (message: object) => frame.current?.contentWindow?.postMessage({ common: 1, ...message }, "*");
    const onMessage = async ({ source, data }: MessageEvent) => {
      if (source !== frame.current?.contentWindow || data?.common !== 1) return;
      if (data.type === "ready") post({ type: "theme", theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" });
      if (data.type !== "tool") return;
      try {
        post({ type: "result", id: data.id, result: await api("plugins.panelCall", { id: plugin, tool: String(data.tool), input: data.input }) });
      } catch (error) {
        post({ type: "result", id: data.id, error: (error as Error).message });
      }
    };
    addEventListener("message", onMessage);
    const stop = onEvent((event) => {
      const own = `plugin.${plugin}.`;
      if (event.type.startsWith(own)) post({ type: "event", event: { ...event, type: event.type.slice(own.length) } });
      else if (event.type === "plugin.reloaded" && (event.payload as { id: string }).id === plugin) setVersion((old) => old + 1);
    });
    return () => {
      removeEventListener("message", onMessage);
      stop();
    };
  }, [plugin]);
  return (
    <div className="stack fill">
      <iframe key={version} ref={frame} className="fill" title={title} sandbox="allow-scripts" src={`common-panel://${plugin}/${entry}`} />
      <IconButton className="floating" icon="refresh" label="Reload the panel" onClick={() => setVersion(version + 1)} />
    </div>
  );
}
