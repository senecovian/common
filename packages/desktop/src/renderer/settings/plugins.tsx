import type { PluginInfo } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { SchemaForm } from "../components/schema-form.tsx";
import { Button, Empty, ErrorNote, ExternalLink } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const STATUS: Record<PluginInfo["status"], string> = { ready: "Ready", running: "Running", disabled: "Off", "needs-approval": "Needs your approval", invalid: "Invalid", faulted: "Stopped after errors" };

export function PluginSettings() {
  const plugins = useQuery("plugins.list", {}, ["plugins.changed", "plugin.reloaded"]);
  const registries = useStore((state) => state.app!.settings.registries);
  const [location, setLocation] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const found = useQuery("plugins.search", query === null ? null : { query }, ["plugins.changed"]);
  const install = async (source: string) => {
    const info = await attempt(() => api("plugins.install", { location: source }));
    if (info) useStore.getState().notify("info", `${info.name}: ${STATUS[info.status]}`);
    return info;
  };
  return (
    <>
      <section>
        <h2>Add a plugin</h2>
        <form className="with-button" onSubmit={async (event) => { event.preventDefault(); if (await install(location.trim())) setLocation(""); }}>
          <input aria-label="Where the plugin is" placeholder="Git address, folder or .commonplugin file" value={location} onChange={(event) => setLocation(event.target.value)} />
          <Button onClick={async () => setLocation((await window.common.pickFolder("Plugin folder")) ?? location)}>Folder</Button>
          <Button onClick={async () => setLocation((await window.common.pickFiles("Plugin package"))[0] ?? location)}>File</Button>
          <Button kind="primary" type="submit" disabled={!location.trim()}>Add</Button>
        </form>
        <p className="muted">A new plugin does nothing until you approve what it may do. Common does not check plugins of other developers.</p>
        <form className="with-button" onSubmit={(event) => { event.preventDefault(); setQuery(String(new FormData(event.currentTarget).get("query"))); }}>
          <input name="query" aria-label="Search the registries" placeholder={registries.length ? "Search the registries" : "Add a registry below to search"} disabled={!registries.length} />
          <Button type="submit" disabled={!registries.length}>Search</Button>
        </form>
        <ErrorNote error={found.error} />
        <ul className="list">
          {found.data?.entries.map((entry) => <li key={`${entry.registry}${entry.id}`}><span className="grow"><strong>{entry.name}</strong> <small>{entry.author}</small><br />{entry.description}</span>{entry.installed ? <span className="badge">{entry.installed} installed</span> : <Button onClick={() => void install(`registry:${entry.id}`)}>Add</Button>}</li>)}
        </ul>
        {found.data && !found.data.entries.length ? <Empty>No plugin matches.</Empty> : null}
        {found.data?.diagnostics.map((item) => <div key={item.message} className="note warn">{item.message}</div>)}
        <details>
          <summary>Registries</summary>
          <textarea rows={2} aria-label="Registry addresses, one per line" placeholder="https://example.org/registry/index.json" defaultValue={registries.join("\n")} onBlur={(event) => void attempt(() => api("settings.update", { registries: event.target.value.split("\n").map((line) => line.trim()).filter(Boolean) }))} />
        </details>
      </section>
      <section>
        <h2>Installed</h2>
        <ErrorNote error={plugins.error} />
        <ul className="cards">{plugins.data?.map((plugin) => <Plugin key={plugin.id} plugin={plugin} />)}</ul>
      </section>
    </>
  );
}

function Plugin({ plugin }: { plugin: PluginInfo }) {
  const [values, setValues] = useState(plugin.settings?.values ?? {});
  const openTab = useStore((state) => state.openTab);
  const act = (work: () => Promise<unknown>, done?: string) => void attempt(work, done);
  const { contributes } = plugin;
  const offers = [[contributes.engines, "Engines"], [contributes.providers, "AI providers"], [contributes.tools, "Tools"], [contributes.workflows, "Workflows"], [contributes.templates, "Templates"]] as const;
  return (
    <li className="card">
      <header>
        <strong>{plugin.name}</strong><small>{plugin.version}{plugin.author ? `, ${plugin.author}` : ""}</small>
        <span className={`badge ${plugin.status === "ready" || plugin.status === "running" ? "good" : plugin.status === "disabled" ? "" : "warn"}`}>{STATUS[plugin.status]}</span>
        <span className="spacer" />
        {plugin.status === "needs-approval" ? null : <label className="check"><input type="checkbox" checked={plugin.status !== "disabled"} onChange={(event) => act(() => api("plugins.setEnabled", { id: plugin.id, enabled: event.target.checked }))} />On</label>}
      </header>
      <p>{plugin.description}</p>
      {plugin.diagnostics.map((item, index) => <div key={index} className={`note ${item.severity === "error" ? "error" : "warn"}`}>{item.message}{item.hint ? <small>{item.hint}</small> : null}</div>)}
      <details open={plugin.status === "needs-approval"}>
        <summary>What it may do{plugin.sandboxed ? "" : " (not isolated)"}</summary>
        <ul className="plain">{plugin.permissions.map((item) => <li key={item.text} className={item.risk === "high" ? "warn-text" : undefined}>{item.text}</li>)}</ul>
        {plugin.permissions.length ? null : <p>Nothing outside its own folder.</p>}
        {plugin.sandboxed ? null : <p className="warn-text">This plugin runs as a normal program with your rights. These limits describe what it says it does, and Common cannot enforce them. Only approve it if you trust its author.</p>}
      </details>
      {offers.some(([items]) => items.length) || contributes.skills ? (
        <details>
          <summary>What it adds</summary>
          <ul className="plain">{offers.map(([items, title]) => (items.length ? <li key={title}>{title}: {items.join(", ")}</li> : null))}{contributes.skills ? <li>Skill folders: {contributes.skills}</li> : null}</ul>
        </details>
      ) : null}
      {plugin.settings ? (
        <details>
          <summary>Settings</summary>
          <SchemaForm schema={plugin.settings.schema} values={values} onChange={setValues} />
          <Button kind="primary" onClick={() => act(() => api("plugins.configure", { id: plugin.id, values }), "Saved")}>Save</Button>
        </details>
      ) : null}
      <div className="checks">
        {plugin.status === "needs-approval" ? <Button kind="primary" onClick={() => act(() => api("plugins.approve", { id: plugin.id }))}>Approve and turn on</Button> : null}
        {contributes.panels.map((panel) => <Button key={panel.id} onClick={() => openTab({ kind: "panel", plugin: plugin.id, entry: panel.entry, title: panel.title })}>{panel.title}</Button>)}
        {plugin.status === "faulted" || plugin.status === "running" ? <Button onClick={() => act(() => api("plugins.restart", { id: plugin.id }))}>Restart</Button> : null}
        {plugin.source.type === "git" || plugin.source.type === "registry" ? <Button onClick={() => act(() => api("plugins.update", { id: plugin.id }), "Up to date")}>Update</Button> : null}
        {plugin.source.type === "bundled" ? null : <Button kind="danger" onClick={() => confirm(`Remove ${plugin.name}? ${plugin.source.type === "local" ? "Its folder stays where it is." : "Its files are deleted."}`) && act(() => api("plugins.uninstall", { id: plugin.id }))}>Remove</Button>}
        {plugin.homepage?.startsWith("https://") ? <ExternalLink url={plugin.homepage}>Website</ExternalLink> : null}
      </div>
    </li>
  );
}
