import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, Empty, ErrorNote, Icon, IconButton } from "../components/ui.tsx";
import { activeRun, attempt, useStore } from "../store.ts";
import { useCapability } from "./files.tsx";

/** Objects as engines report them. Each engine names its fields a little differently. */
type Node = Record<string, unknown> & { children?: Node[] };

const titleOf = (node: Node) => String(node.name ?? String(node.path ?? node.id ?? "").split("/").at(-1) ?? "Object");
const addressOf = (node: Node) => String(node.path ?? node.id ?? node.name ?? "");
const kindOf = (node: Node) => String(node.type ?? node.class ?? (Array.isArray(node.components) ? node.components.join(", ") : ""));

/** The top objects of a result: a list, one object with children, or an object that holds a list. */
function asNodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.filter((item) => item && typeof item === "object") as Node[];
  if (!value || typeof value !== "object") return [];
  if ("children" in value) return [value as Node];
  const list = Object.values(value).find((item) => Array.isArray(item) && item.length && typeof item[0] === "object");
  return list ? asNodes(list) : [value as Node];
}

export function Scene() {
  const connections = useStore((state) => state.connections);
  const project = useStore((state) => state.app!.project!);
  const run = useStore(activeRun);
  const [mode, setMode] = useState<"live" | "saved">("saved");
  const [path, setPath] = useState(project.info.mainScene?.replace(/^res:\/\//, "") ?? "");
  const [nodes, setNodes] = useState<Node[] | null>(null);
  const [selected, setSelected] = useState<Node | null>(null);
  const [busy, setBusy] = useState(false);
  const readable = useCapability("scene_read");
  const tree = useCapability("live_tree");
  // Some engines answer through their own tools and not over the bridge.
  const live = tree.supported && (tree.via !== "bridge" || connections.some((connection) => connection.methods.includes("scene.tree")));
  const [plain, setPlain] = useState("");
  const scenes = useQuery("files.list", { glob: "**/*.{tscn,scn,unity,umap,prefab,vmf,vmap,scene}", limit: 2000 }, ["files.changed"]);

  const load = async (next: "live" | "saved", file = path) => {
    setMode(next);
    setSelected(null);
    setBusy(true);
    const outcome = await attempt(() => api("tools.call", next === "live" ? { tool: "engine_live_tree", input: { depth: 6 } } : { tool: "engine_scene_read", input: { path: file } }));
    setBusy(false);
    if (!outcome) return;
    if (outcome.ok) {
      setNodes(asNodes(outcome.data));
      setPlain(outcome.data ? "" : (outcome.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"));
    } else useStore.getState().notify("error", outcome.error?.message ?? "The scene could not be read", outcome.error?.hint);
  };
  return (
    <>
      <header className="pane-head">
        <h2>Scene</h2>
        <Button disabled={!live} title={live ? undefined : tree.supported ? "Run the game or open the editor first" : `This engine integration cannot do that. ${tree.note ?? ""}`} onClick={() => void load("live")}>Running {run ? "game" : "editor"}</Button>
        <IconButton icon="refresh" label="Read again" disabled={busy || (mode === "saved" && !path)} onClick={() => void load(mode)} />
      </header>
      {readable.supported ? (
        <select aria-label="Saved scene" value={path} onChange={(event) => { setPath(event.target.value); if (event.target.value) void load("saved", event.target.value); }}>
          <option value="">Choose a scene</option>
          {scenes.data?.map((file) => <option key={file.path}>{file.path}</option>)}
        </select>
      ) : <div className="note warn">This engine integration cannot read saved scenes. {readable.note}</div>}
      <div className="scroll tree" role="tree" aria-label="Objects" aria-busy={busy}>
        {busy ? <Empty>Reading the scene</Empty> : plain ? <pre className="log">{plain}</pre> : nodes ? nodes.map((node, index) => <Branch key={index} node={node} level={1} selected={selected} onSelect={setSelected} />) : <Empty>Choose a scene to see its objects.</Empty>}
      </div>
      {selected ? <Inspector key={addressOf(selected)} node={selected} live={mode === "live"} /> : null}
    </>
  );
}

function Branch({ node, level, selected, onSelect }: { node: Node; level: number; selected: Node | null; onSelect(node: Node): void }) {
  const [open, setOpen] = useState(level < 3);
  const children = Array.isArray(node.children) ? node.children : [];
  return (
    <div role="none">
      <button
        type="button"
        role="treeitem"
        aria-level={level}
        aria-expanded={children.length ? open : undefined}
        aria-selected={selected === node}
        style={{ paddingInlineStart: level * 12 - 4 }}
        onClick={() => onSelect(node)}
        onDoubleClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") setOpen(true);
          if (event.key === "ArrowLeft") setOpen(false);
        }}
      >
        {children.length ? <span className={open ? "turn" : ""} onClick={(event) => (event.stopPropagation(), setOpen(!open))}><Icon name="chevron" size={10} /></span> : <span className="indent" />}
        {titleOf(node)} <small>{kindOf(node)}{typeof node.childCount === "number" ? `, ${node.childCount} inside` : ""}</small>
      </button>
      {open && children.length ? <div role="group">{children.map((child, index) => <Branch key={index} node={child} level={level + 1} selected={selected} onSelect={onSelect} />)}</div> : null}
    </div>
  );
}

function Inspector({ node, live }: { node: Node; live: boolean }) {
  const target = addressOf(node);
  const values = useQuery("tools.call", live ? { tool: "engine_live_get", input: { target } } : null);
  const { children: _children, properties, ...own } = node;
  const shown = live ? (values.data?.data as Record<string, unknown> | undefined) : { ...own, ...(properties as object | undefined) };
  const save = async (name: string, text: string) => {
    let value: unknown = text;
    try {
      value = JSON.parse(text);
    } catch {
      // Not JSON, so it is text in the engine's own form.
    }
    const outcome = await attempt(() => api("tools.call", { tool: "engine_live_set", input: { target, properties: { [name]: value } } }));
    if (outcome && !outcome.ok) useStore.getState().notify("error", outcome.error?.message ?? "The value was not changed", outcome.error?.hint);
    await values.reload();
  };
  return (
    <section className="inspector" aria-label="Properties">
      <h3>{titleOf(node)}</h3>
      <ErrorNote error={values.error} />
      {values.data?.error ? <div className="note error">{values.data.error.message}</div> : null}
      <table>
        <tbody>
          {Object.entries(shown ?? {}).map(([name, value]) => {
            const text = typeof value === "string" ? value : JSON.stringify(value);
            return (
              <tr key={name}>
                <th scope="row">{name}</th>
                <td>{live ? <input aria-label={name} defaultValue={text} key={text} onKeyDown={(event) => event.key === "Enter" && void save(name, event.currentTarget.value)} /> : text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {live ? <small className="muted">Press Enter to apply. Live changes end with the game.</small> : null}
    </section>
  );
}
