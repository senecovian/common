import type { ToolDefinition } from "@common/sdk";
import { useDeferredValue, useMemo, useState } from "react";
import { api, useQuery } from "../api.ts";
import type { SettingsPage } from "../store.ts";
import { attempt, runTool, useStore } from "../store.ts";
import { SchemaForm } from "./schema-form.tsx";
import { Button, Dialog } from "./ui.tsx";

interface Command {
  id: string;
  title: string;
  detail: string;
  run(): void;
}

const PAGES: Record<SettingsPage, string> = { ai: "AI", permissions: "Permissions", environment: "Environment", plugins: "Plugins", skills: "Skills", project: "Project" };

/** Every tool, plugin command, workflow and settings page, by name. */
export function CommandPalette() {
  const set = useStore((state) => state.set);
  const openTab = useStore((state) => state.openTab);
  const project = useStore((state) => state.app?.project);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [tool, setTool] = useState<ToolDefinition | null>(null);
  const search = useDeferredValue(query.toLowerCase());
  const tools = useQuery("tools.list", {});
  const plugins = useQuery("plugins.list", {});
  const files = useQuery("files.list", project ? { limit: 20_000 } : null);
  const close = () => set({ palette: false });

  const commands = useMemo((): Command[] => {
    const start = (definition: ToolDefinition) => {
      if (Object.keys((definition.inputSchema.properties as object | undefined) ?? {}).length) return setTool(definition);
      close();
      void runTool(definition.id).then((outcome) => outcome?.ok && useStore.getState().notify("info", outcome.summary ?? `${definition.title} finished`));
    };
    return [
      ...Object.entries(PAGES).map(([page, title]) => ({ id: `settings:${page}`, title: `Settings: ${title}`, detail: "", run: () => set({ settings: page as SettingsPage, palette: false }) })),
      ...(plugins.data ?? []).flatMap((plugin) => [
        ...plugin.contributes.commands.map((command) => ({ id: `command:${plugin.id}:${command.id}`, title: command.title, detail: plugin.name, run: () => (close(), void runTool(command.tool, command.input)) })),
        ...plugin.contributes.panels.map((panel) => ({ id: `panel:${plugin.id}:${panel.id}`, title: `Open ${panel.title}`, detail: plugin.name, run: () => (close(), openTab({ kind: "panel", plugin: plugin.id, entry: panel.entry, title: panel.title })) })),
      ]),
      ...(tools.data ?? []).map((definition) => ({ id: definition.id, title: definition.title, detail: definition.id, run: () => start(definition) })),
    ];
  }, [tools.data, plugins.data]);

  const results = useMemo(() => {
    const words = search.split(/\s+/).filter(Boolean);
    const matches = (text: string) => words.every((word) => text.toLowerCase().includes(word));
    const found = commands.filter((command) => matches(`${command.title} ${command.detail}`)).slice(0, 40);
    if (!search) return found;
    const paths = (files.data ?? []).filter((file) => matches(file.path)).slice(0, 40);
    return [...paths.map((file): Command => ({ id: `file:${file.path}`, title: file.path, detail: "File", run: () => (close(), openTab({ kind: "file", path: file.path })) })), ...found];
  }, [search, commands, files.data]);

  if (tool) return <ToolForm tool={tool} onClose={close} />;
  return (
    <Dialog title="Commands and files" onClose={close}>
      <input
        autoFocus
        role="combobox"
        aria-expanded="true"
        aria-controls="palette-list"
        aria-activedescendant={results[selected] ? `palette-${selected}` : undefined}
        aria-label="Search"
        placeholder="Type a command or file name"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelected(0);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") results[selected]?.run();
          const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
          if (!step || !results.length) return;
          event.preventDefault();
          const next = (selected + step + results.length) % results.length;
          setSelected(next);
          document.getElementById(`palette-${next}`)?.scrollIntoView({ block: "nearest" });
        }}
      />
      <ul id="palette-list" role="listbox" className="palette">
        {results.map((command, index) => (
          <li key={command.id} id={`palette-${index}`} role="option" aria-selected={index === selected} onClick={command.run}>
            <span>{command.title}</span>
            <small>{command.detail}</small>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

export function ToolForm({ tool, onClose }: { tool: ToolDefinition; onClose(): void }) {
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    const outcome = await attempt(() => api("tools.call", { tool: tool.id, input: values }));
    setBusy(false);
    if (!outcome) return;
    const texts = (outcome.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : []));
    setResult([outcome.error?.message, outcome.error?.hint, outcome.summary, ...texts, outcome.data === undefined ? "" : JSON.stringify(outcome.data, null, 2)].filter(Boolean).join("\n") || "Done");
  };
  return (
    <Dialog title={tool.title} onClose={onClose}>
      <p className="muted">{tool.description}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <SchemaForm schema={tool.inputSchema} values={values} onChange={setValues} />
        {result ? <pre className="log">{result}</pre> : null}
        <footer>
          <Button onClick={onClose}>Close</Button>
          <Button kind="primary" type="submit" disabled={busy}>{busy ? "Running" : "Run"}</Button>
        </footer>
      </form>
    </Dialog>
  );
}
