import type { Diagnostic, EngineInstallMethod } from "@common/sdk";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, Empty, ErrorNote, ExternalLink } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const STATUS: Record<string, string> = { ok: "Ready", missing: "Missing", outdated: "Outdated", incompatible: "Does not fit", unknown: "Unknown" };

export function EnvironmentSettings() {
  const [refresh, setRefresh] = useState(0);
  // The number makes a new request. Only later requests search again.
  const params = { refresh: refresh > 0, round: refresh };
  const engines = useQuery("environment.engines", params, ["environment.changed", "plugins.changed"]);
  const components = useQuery("environment.components", params, ["environment.changed", "plugins.changed"]);
  return (
    <>
      <section>
        <header><h2>Game engines</h2><Button disabled={engines.loading || components.loading} onClick={() => setRefresh(refresh + 1)}>{engines.loading || components.loading ? "Checking" : "Check again"}</Button></header>
        <ErrorNote error={engines.error} />
        <ul className="cards">
          {engines.data?.map((engine) => (
            <li key={engine.engine} className="card">
              <header><strong>{engine.name}</strong><span className={`badge ${engine.ready ? "good" : "warn"}`}>{engine.ready ? "Ready" : engine.installs.length ? "Needs setup" : "Not installed"}</span></header>
              <ul className="plain">{engine.installs.map((install) => <li key={install.id}>{install.version} <small className="path">{install.path}</small><Diagnostics items={install.diagnostics} /></li>)}</ul>
              <ul className="plain">{engine.requirements.filter((item) => item.status !== "ok").map((item) => <li key={item.component}>{item.name}: {STATUS[item.status]}{item.optional ? " (optional)" : ""}. <small>{item.reason}</small></li>)}</ul>
              <Methods kind="engine" id={engine.engine} name={engine.name} methods={engine.installMethods} />
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Tools and SDKs</h2>
        <ErrorNote error={components.error} />
        <ul className="cards">
          {components.data?.map((component) => (
            <li key={component.id} className="card">
              <header><strong>{component.name}</strong>{component.version}<span className={`badge ${component.status === "ok" ? "good" : "warn"}`}>{STATUS[component.status]}</span></header>
              <p>{component.purpose}.</p>
              <Diagnostics items={component.diagnostics} />
              {component.install ? <Methods kind="component" id={component.id} name={component.name} methods={component.install} /> : null}
            </li>
          ))}
        </ul>
        {components.loading && !components.data ? <Empty>Looking at this computer</Empty> : null}
      </section>
    </>
  );
}

function Diagnostics({ items }: { items?: Diagnostic[] }) {
  return items?.map((item, index) => <div key={index} className={`note ${item.severity === "error" ? "error" : "warn"}`}>{item.message}{item.hint ? <small>{item.hint}</small> : null}{item.url ? <ExternalLink url={item.url}>More</ExternalLink> : null}</div>);
}

function Methods({ kind, id, name, methods }: { kind: "engine" | "component"; id: string; name: string; methods: EngineInstallMethod[] }) {
  const [busy, setBusy] = useState(false);
  const [instructions, setInstructions] = useState("");
  const start = async (method: EngineInstallMethod) => {
    if (!method.command) {
      setInstructions(method.instructions ?? "");
      if (method.url) await attempt(() => window.common.openExternal(method.url!));
      return;
    }
    const command = [method.command.command, ...method.command.args].join(" ");
    if (!confirm(`${method.title}?\n\nCommon runs:\n${command}\n\n${method.command.elevated ? "The system may ask for administrator rights. " : ""}By installing ${name} you accept its license.`)) return;
    setBusy(true);
    useStore.getState().set({ bottom: "output" });
    const result = await attempt(() => api("environment.install", { kind, id, method: method.id }));
    setBusy(false);
    if (result) useStore.getState().notify(result.verified ? "info" : "error", `${name}: ${result.message}`);
  };
  return (
    <>
      <div className="checks">{methods.map((method) => <Button key={method.id} disabled={busy} onClick={() => void start(method)}>{busy && method.command ? "Installing" : method.title}</Button>)}</div>
      {instructions ? <p>{instructions}</p> : null}
    </>
  );
}
