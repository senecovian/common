import { useEffect } from "react";
import { api } from "./api.ts";
import { Approvals } from "./components/approvals.tsx";
import { CommandPalette } from "./components/palette.tsx";
import { Button, Icon, IconButton } from "./components/ui.tsx";
import { Settings } from "./settings/settings.tsx";
import { activeRun, attempt, runTool, toggleGame, useStore } from "./store.ts";
import { Agent } from "./views/agent.tsx";
import { Home } from "./views/home.tsx";
import { Workbench } from "./views/workbench.tsx";

export function App() {
  const service = useStore((state) => state.service);
  const app = useStore((state) => state.app);
  const settings = useStore((state) => state.settings);
  const palette = useStore((state) => state.palette);
  const chat = useStore((state) => state.chat);
  const set = useStore((state) => state.set);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const control = event.ctrlKey || event.metaKey;
      if (control && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        set({ palette: true });
      } else if (event.key === "F5" && useStore.getState().app?.project) {
        event.preventDefault();
        void toggleGame();
      } else if (event.key === "Escape" && !event.defaultPrevented && useStore.getState().settings) set({ settings: null });
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [set]);

  if (service.status === "stopped") {
    return (
      <main className="center">
        <TitleBar />
        <h1>Common's background service is not running</h1>
        <pre className="log">{service.message}</pre>
        <Button kind="primary" onClick={() => void attempt(() => window.common.restartService())}>Start it again</Button>
      </main>
    );
  }
  if (!app) return <main className="center"><TitleBar /><p role="status">Starting Common</p></main>;
  return (
    <>
      <TitleBar />
      <div className="body">
        {settings ? <Settings page={settings} /> : null}
        {/* Hidden and not removed, so that terminals and editors survive a look at the settings. */}
        {app.project ? <Workbench key={app.project.root} hidden={Boolean(settings)} /> : settings ? null : <Home />}
        {chat ? <Agent /> : null}
      </div>
      <Approvals />
      {palette ? <CommandPalette /> : null}
      <Toasts />
    </>
  );
}

function TitleBar() {
  const app = useStore((state) => state.app);
  const run = useStore(activeRun);
  const approvals = useStore((state) => state.approvals.length);
  const settings = useStore((state) => state.settings);
  const chat = useStore((state) => state.chat);
  const set = useStore((state) => state.set);
  const project = app?.project;
  return (
    <header className={`title-bar ${window.common.platform}`}>
      {project ? <IconButton icon="home" label="Close project" onClick={() => void attempt(() => api("project.close"))} /> : null}
      <strong>{project?.name ?? "Common"}</strong>
      {project ? <span className="muted">{project.engine}{project.engineVersion ? ` ${project.engineVersion}` : ""}</span> : null}
      {project ? (
        <div className="title-actions">
          <IconButton icon={run ? "stop" : "play"} label={run ? "Stop the game (F5)" : "Run the game (F5)"} className={run ? "stop" : "go"} onClick={() => void toggleGame()} />
          <Button onClick={() => void runTool("engine_editor_open")}>Open editor</Button>
          <IconButton icon="undo" label="Undo the last change" onClick={() => void attempt(() => api("history.undo"), "Undone")} />
        </div>
      ) : null}
      <span className="spacer" />
      {app ? (
        <select aria-label="How much the AI may do on its own" title={app.modes[app.policy.mode].description} value={app.policy.mode} onChange={(event) => void attempt(() => api("permissions.set", { ...app.policy, mode: event.target.value as typeof app.policy.mode }))}>
          {Object.entries(app.modes).map(([id, mode]) => <option key={id} value={id}>{mode.title}</option>)}
        </select>
      ) : null}
      {approvals ? <span className="badge warn" role="status">{approvals} waiting for you</span> : null}
      <IconButton icon="search" label="Commands (Ctrl+Shift+P)" onClick={() => set({ palette: true })} />
      <IconButton icon="gear" label="Settings" active={Boolean(settings)} onClick={() => set({ settings: settings ? null : "ai" })} />
      <IconButton icon="chat" label="AI" active={chat} onClick={() => set({ chat: !chat })} />
    </header>
  );
}

function Toasts() {
  const toasts = useStore((state) => state.toasts);
  const set = useStore((state) => state.set);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.level}`}>
          <Icon name={toast.level === "error" ? "close" : "check"} />
          <div>
            {toast.text}
            {toast.hint ? <small>{toast.hint}</small> : null}
          </div>
          <IconButton icon="close" label="Dismiss" onClick={() => set({ toasts: toasts.filter((other) => other.id !== toast.id) })} />
        </div>
      ))}
    </div>
  );
}
