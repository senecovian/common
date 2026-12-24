import type { AdvisorResult } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, Empty, ErrorNote, ExternalLink, Field, timeOf } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const PLATFORMS = ["Windows", "macOS", "Linux", "Android", "iOS", "Web", "Consoles"];
const PRIORITIES = [
  ["visual3d", "3D visual quality"],
  ["performance", "Performance"],
  ["easeOfUse", "Easy to learn"],
  ["aiOperability", "How much the AI can do"],
  ["iterationSpeed", "Fast iteration"],
  ["ecosystem", "Assets and community"],
] as const;

export function Home() {
  const recent = useStore((state) => state.app!.recent);
  const [engine, setEngine] = useState<string | null>(null);
  const open = async () => {
    const folder = await window.common.pickFolder("Open a game project");
    if (folder) await attempt(() => api("project.open", { path: folder }));
  };
  return (
    <main className="home">
      <section aria-labelledby="recent-title">
        <header>
          <h2 id="recent-title">Projects</h2>
          <Button onClick={() => void open()}>Open folder</Button>
        </header>
        <ul className="list">
          {recent.map((project) => (
            <li key={project.root}>
              <button type="button" className="row" onClick={() => void attempt(() => api("project.open", { path: project.root }))}>
                <strong>{project.name}</strong>
                <span className="muted">{project.engine}</span>
                <small className="path">{project.root}</small>
                <time dateTime={project.openedAt}>{timeOf(project.openedAt)}</time>
              </button>
              <Button kind="link" onClick={() => void attempt(async () => { await api("project.forget", { root: project.root }); await useStore.getState().refresh(); })}>Forget</Button>
            </li>
          ))}
        </ul>
        {recent.length ? null : <Empty>No projects yet. Create one, or open the folder of an existing game.</Empty>}
      </section>
      <CreateProject engine={engine} setEngine={setEngine} />
      <Advisor onChoose={setEngine} />
    </main>
  );
}

function CreateProject({ engine, setEngine }: { engine: string | null; setEngine(engine: string): void }) {
  const folder = useStore((state) => state.app!.projectsFolder);
  const set = useStore((state) => state.set);
  const engines = useQuery("environment.engines", {}, ["environment.changed", "plugins.changed", "engines.discovered"]);
  const chosen = engines.data?.find((item) => item.engine === engine) ?? engines.data?.find((item) => item.installs.length);
  const templates = useQuery("project.templates", chosen ? { engine: chosen.engine } : null);
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [install, setInstall] = useState("");
  const [template, setTemplate] = useState("");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    const result = await attempt(() => api("project.create", { engine: chosen!.engine, parent: parent || folder, name, installId: install || undefined, template: template || undefined, brief: brief || undefined }));
    setBusy(false);
    if (result && !result.ok) useStore.getState().notify("error", result.error?.message ?? "The project could not be created", result.error?.hint);
  };
  return (
    <section aria-labelledby="create-title">
      <h2 id="create-title">New game</h2>
      <ErrorNote error={engines.error} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <div className="columns">
          <Field label="Name"><input required pattern="[^<>:&quot;\/\\\|?*]+" value={name} onChange={(event) => setName(event.target.value)} /></Field>
          <Field label="Engine">
            <select value={chosen?.engine ?? ""} onChange={(event) => { setEngine(event.target.value); setInstall(""); setTemplate(""); }}>
              {engines.data?.map((item) => <option key={item.engine} value={item.engine}>{item.name}{item.installs.length ? "" : " (not installed)"}</option>)}
            </select>
          </Field>
          {chosen && chosen.installs.length > 1 ? (
            <Field label="Version">
              <select value={install} onChange={(event) => setInstall(event.target.value)}>
                <option value="">Newest</option>
                {chosen.installs.map((item) => <option key={item.id} value={item.id}>{item.version}</option>)}
              </select>
            </Field>
          ) : null}
          {templates.data?.length ? (
            <Field label="Template">
              <select value={template} onChange={(event) => setTemplate(event.target.value)}>
                <option value="">Empty project</option>
                {templates.data.map((item) => <option key={item.id} value={item.id} title={item.description}>{item.title}</option>)}
              </select>
            </Field>
          ) : null}
        </div>
        <Field label="Folder">
          <span className="with-button">
            <input value={parent || folder} onChange={(event) => setParent(event.target.value)} />
            <Button onClick={async () => setParent((await window.common.pickFolder("Folder for the new project")) ?? parent)}>Choose</Button>
          </span>
        </Field>
        <Field label="What is the game about?" hint="The AI starts from this. You can change it later."><textarea rows={3} value={brief} onChange={(event) => setBrief(event.target.value)} /></Field>
        {chosen && !chosen.ready ? (
          <div className="note warn">
            {chosen.installs.length ? `${chosen.name} needs ${chosen.requirements.filter((item) => !item.optional && item.status !== "ok").map((item) => item.name).join(", ")}.` : `${chosen.name} was not found on this computer.`}
            <Button onClick={() => set({ settings: "environment" })}>Set it up</Button>
          </div>
        ) : null}
        <footer><Button kind="primary" type="submit" disabled={busy || !name.trim() || !chosen?.installs.length}>{busy ? "Creating" : "Create"}</Button></footer>
      </form>
    </section>
  );
}

function Advisor({ onChoose }: { onChoose(engine: string): void }) {
  const [dimension, setDimension] = useState<"2d" | "3d">("3d");
  const [platforms, setPlatforms] = useState<string[]>(["Windows"]);
  const [openSourceOnly, setOpenSource] = useState(false);
  const [noRoyalties, setNoRoyalties] = useState(false);
  const [priorities, setPriorities] = useState<Partial<Record<string, number>>>({});
  const results = useQuery("engines.advise", { dimension, platforms, openSourceOnly, noRoyalties, priorities }, ["plugins.changed", "engines.discovered"]);
  const engines = useQuery("engines.list", {}, ["plugins.changed"]);
  return (
    <section className="advisor" aria-labelledby="advisor-title">
      <h2 id="advisor-title">Which engine fits?</h2>
      <div className="columns">
        <Field label="Game">
          <select value={dimension} onChange={(event) => setDimension(event.target.value as "2d" | "3d")}><option value="3d">3D</option><option value="2d">2D</option></select>
        </Field>
        {PRIORITIES.map(([id, title]) => (
          <Field key={id} label={title}>
            <select value={priorities[id] ?? ""} onChange={(event) => setPriorities({ ...priorities, [id]: event.target.value ? Number(event.target.value) : undefined })}>
              <option value="">Normal</option><option value="0">Not important</option><option value="5">Very important</option>
            </select>
          </Field>
        ))}
      </div>
      <fieldset className="checks">
        <legend>Platforms</legend>
        {PLATFORMS.map((platform) => (
          <label className="check" key={platform}>
            <input type="checkbox" checked={platforms.includes(platform)} onChange={(event) => setPlatforms(event.target.checked ? [...platforms, platform] : platforms.filter((other) => other !== platform))} />
            {platform}
          </label>
        ))}
        <label className="check"><input type="checkbox" checked={openSourceOnly} onChange={(event) => setOpenSource(event.target.checked)} />Open source only</label>
        <label className="check"><input type="checkbox" checked={noRoyalties} onChange={(event) => setNoRoyalties(event.target.checked)} />No royalties</label>
      </fieldset>
      <ErrorNote error={results.error} />
      <ul className="cards">
        {results.data?.map((result) => <AdvisorCard key={result.engine} result={result} engine={engines.data?.find((item) => item.id === result.engine)} onChoose={() => onChoose(result.engine)} />)}
      </ul>
    </section>
  );
}

function AdvisorCard({ result, engine, onChoose }: { result: AdvisorResult; engine?: { profile: { summary: string; docsUrl: string; reviewed: string; licensing: { summary: string; url: string } } }; onChoose(): void }) {
  return (
    <li className={result.excluded ? "card dim" : "card"}>
      <header>
        <strong>{result.name}</strong>
        {result.excluded ? <span className="badge warn">{result.excluded}</span> : <meter min={0} max={100} value={result.score} aria-label="Match">{result.score}%</meter>}
        <span className="spacer" />
        <Button onClick={onChoose}>Use</Button>
      </header>
      {engine ? <p>{engine.profile.summary} {engine.profile.licensing.summary}</p> : null}
      <ul className="pros">{result.reasons.map((item) => <li key={item}>{item}</li>)}</ul>
      <ul className="cons">{result.concerns.map((item) => <li key={item}>{item}</li>)}</ul>
      {engine ? <small><ExternalLink url={engine.profile.docsUrl}>Documentation</ExternalLink> · <ExternalLink url={engine.profile.licensing.url}>License</ExternalLink> · facts from {engine.profile.reviewed}</small> : null}
    </li>
  );
}
