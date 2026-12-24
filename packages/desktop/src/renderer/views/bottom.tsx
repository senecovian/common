import type { Diagnostic } from "@common/sdk";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, onEvent } from "../api.ts";
import { Button, Empty, IconButton, TabBar, timeOf } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";
import type { BottomView } from "../store.ts";

/** Stays mounted while it is closed, so that the terminal keeps its shell. */
export function Bottom({ view }: { view: BottomView | null }) {
  const set = useStore((state) => state.set);
  const runs = useStore((state) => state.runs);
  const activity = useStore((state) => state.activity);
  const problems = useMemo(() => {
    const latest = new Map<string, Diagnostic[]>();
    // Only the newest run of each kind counts, so fixed problems disappear.
    for (const run of runs) latest.set(`${run.kind}:${run.label}`, run.diagnostics);
    for (const entry of activity) if (entry.diagnostics) latest.set(entry.tool, entry.diagnostics);
    const seen = new Set<string>();
    return [...latest.values()].flat().filter((item) => {
      const key = [item.file, item.line, item.message].join("|");
      return !seen.has(key) && seen.add(key);
    });
  }, [runs, activity]);
  const running = activity.filter((entry) => entry.status === "running" || entry.status === "waiting").length;
  return (
    <section className="bottom" aria-label="Output" hidden={!view}>
      <TabBar
        label="Output"
        active={view}
        onSelect={(bottom) => set({ bottom })}
        tabs={[
          { id: "output", title: "Output" },
          { id: "problems", title: "Problems", badge: problems.filter((item) => item.severity === "error").length },
          { id: "terminal", title: "Terminal" },
          { id: "activity", title: "Activity", badge: running },
          { id: "performance", title: "Performance" },
        ]}
      >
        <IconButton icon="close" label="Close the panel" onClick={() => set({ bottom: null })} />
      </TabBar>
      <div className="bottom-body">
        {view === "output" ? <Output /> : view === "problems" ? <Problems items={problems} /> : view === "activity" ? <Activity /> : view === "performance" ? <Performance /> : null}
        {/* Stays mounted, so the shell survives a change of tab. */}
        <Terminal visible={view === "terminal"} />
      </div>
    </section>
  );
}

function Output() {
  const runs = useStore((state) => state.runs);
  const runId = useStore((state) => state.runId) ?? runs.at(-1)?.id ?? null;
  const lines = useStore((state) => (runId ? state.logs[runId] : undefined));
  const set = useStore((state) => state.set);
  const [filter, setFilter] = useState("");
  const scroller = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const run = runs.find((item) => item.id === runId);

  useEffect(() => {
    if (!runId || lines) return;
    // Output from before the window opened.
    void api("runs.logs", { id: runId, limit: 2000 }).then(({ lines: older }) => useStore.setState((state) => (state.logs[runId] ? state : { logs: { ...state.logs, [runId]: older } })));
  }, [runId, lines]);
  const shown = useMemo(() => (lines ?? []).filter((line) => line.text.toLowerCase().includes(filter.toLowerCase())).slice(-2000), [lines, filter]);
  useLayoutEffect(() => {
    if (follow.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [shown]);

  if (!run) return <Empty>Games, builds and imports write here.</Empty>;
  return (
    <div className="stack fill">
      <div className="tool-bar">
        <select aria-label="Run" value={run.id} onChange={(event) => set({ runId: event.target.value })}>
          {runs.toReversed().map((item) => <option key={item.id} value={item.id}>{item.label} · {timeOf(item.startedAt)} · {item.status}</option>)}
        </select>
        <input aria-label="Filter" placeholder="Filter" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <span className="spacer" />
        {run.status === "running" ? <Button onClick={() => void attempt(() => api("runs.stop", { id: run.id }))}>Stop</Button> : null}
      </div>
      <pre ref={scroller} className="log fill" tabIndex={0} title={run.command} onScroll={({ currentTarget }) => (follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 30)}>
        {shown.map((line) => <div key={line.seq} className={line.stream === "stderr" ? "stderr" : undefined}>{line.text}</div>)}
      </pre>
    </div>
  );
}

function Problems({ items }: { items: Diagnostic[] }) {
  const openTab = useStore((state) => state.openTab);
  if (!items.length) return <Empty>No problems reported by the last runs.</Empty>;
  return (
    <ul className="list compact scroll fill">
      {items.map((item, index) => (
        <li key={index}>
          <button type="button" className="row" disabled={!item.file} onClick={() => openTab({ kind: "file", path: item.file!, line: item.line })}>
            <span className={`severity ${item.severity}`}>{item.severity}</span>
            <span className="wrap">{item.message}{item.hint ? <small> {item.hint}</small> : null}</span>
            <small>{item.file ? `${item.file}${item.line ? `:${item.line}` : ""}` : item.source}</small>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Everything that tools did, whoever asked for it. */
function Activity() {
  const activity = useStore((state) => state.activity);
  const openTab = useStore((state) => state.openTab);
  const [everything, setEverything] = useState(false);
  const shown = activity.filter((entry) => everything || entry.origin !== "human").toReversed();
  return (
    <div className="stack fill">
      <label className="check foot"><input type="checkbox" checked={everything} onChange={(event) => setEverything(event.target.checked)} />Also show my own actions</label>
      <ul className="list compact scroll fill">
        {shown.map((entry) => (
          <li key={entry.callId}>
            <details className={`tool grow ${entry.status}`}>
              <summary><span className="status" aria-label={entry.status} />{entry.title}<small>{entry.progress?.message ?? entry.error ?? entry.summary}</small><small>{entry.origin}, {timeOf(entry.startedAt)}</small></summary>
              <pre className="log">{JSON.stringify(entry.input, null, 2)}</pre>
              {entry.checkpoint ? <Button onClick={() => openTab({ kind: "checkpoint", checkpoint: entry.checkpoint!, title: entry.title })}>Show the change</Button> : null}
            </details>
            {entry.status === "running" ? <IconButton icon="stop" label={`Cancel ${entry.title}`} onClick={() => void attempt(() => api("tools.cancel", { callId: entry.callId }))} /> : null}
          </li>
        ))}
      </ul>
      {shown.length ? null : <Empty>Nothing yet.</Empty>}
    </div>
  );
}

const SAMPLES = 120;

function Performance() {
  const link = useStore((state) => state.connections.find((connection) => connection.methods.includes("metrics.get")));
  const [samples, setSamples] = useState<Record<string, number>[]>([]);
  useEffect(() => {
    if (!link) return;
    setSamples([]);
    let live = true;
    let busy = false;
    const timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void api("bridge.call", { method: "metrics.get" })
        .then((value) => {
          const numbers = Object.fromEntries(Object.entries(value as object).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
          if (live) setSamples((old) => [...old, numbers].slice(-SAMPLES));
        })
        .catch(() => {})
        .finally(() => (busy = false));
    }, 500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [link?.id]);
  if (!link) return <Empty>Run the game to see its performance. Not every engine integration reports it.</Empty>;
  const latest = samples.at(-1) ?? {};
  return (
    <div className="metrics scroll fill">
      {Object.entries(latest).map(([name, value]) => <Metric key={name} name={name} value={value} history={samples.map((sample) => sample[name] ?? 0)} />)}
    </div>
  );
}

function Metric({ name, value, history }: { name: string; value: number; history: number[] }) {
  const top = Math.max(...history, 0.001);
  const points = history.map((sample, index) => `${((index + SAMPLES - history.length) / (SAMPLES - 1)) * 100},${29 - (sample / top) * 28}`).join(" ");
  const format = (number: number) => number.toLocaleString([], { maximumFractionDigits: number < 100 ? 1 : 0 });
  return (
    <figure>
      <figcaption>{name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (first) => first.toUpperCase())}<strong>{format(value)}</strong></figcaption>
      <svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label={`Last minute, highest ${format(top)}`}><polyline points={points} /></svg>
      <small className="muted">highest {format(top)}</small>
    </figure>
  );
}

function Terminal({ visible }: { visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [started, setStarted] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [ended, setEnded] = useState("");
  const fit = useRef<FitAddon>(null);
  useEffect(() => {
    if (visible) setStarted(true);
  }, [visible]);
  useEffect(() => {
    if (!started) return;
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const terminal = new XTerm({ fontSize: 13, fontFamily: "Cascadia Mono, Consolas, Menlo, monospace", cursorBlink: true, scrollback: 5000, theme: dark ? { background: "#1b1e23", foreground: "#dfe3e8" } : { background: "#ffffff", foreground: "#1b1f24", cursor: "#1b1f24", selectionBackground: "#b5d5ff" } });
    const addon = new FitAddon();
    terminal.loadAddon(addon);
    terminal.open(host.current!);
    fit.current = addon;
    addon.fit();
    let id: string | null = null;
    let closed = false;
    // Output can arrive before the answer that tells the id.
    const early: { id: string; data: string }[] = [];
    const stop = onEvent(({ type, payload }) => {
      const data = payload as { id: string; data: string; exitCode: number };
      if (type === "terminal.data") {
        if (id === null) early.push(data);
        else if (data.id === id) terminal.write(data.data);
      } else if (type === "terminal.exit" && data.id === id) setEnded(`The shell ended with code ${data.exitCode}.`);
    });
    void api("terminal.open", { cols: terminal.cols, rows: terminal.rows }).then(
      (opened) => {
        if (closed) return void api("terminal.close", { id: opened.id });
        id = opened.id;
        for (const item of early) if (item.id === id) terminal.write(item.data);
      },
      (error: Error & { hint?: string }) => setEnded(`${error.message} ${error.hint ?? ""}`),
    );
    terminal.onData((data) => id && void api("terminal.write", { id, data }).catch(() => {}));
    terminal.onResize(({ cols, rows }) => id && void api("terminal.resize", { id, cols, rows }).catch(() => {}));
    const observer = new ResizeObserver(() => host.current?.offsetParent && addon.fit());
    observer.observe(host.current!);
    return () => {
      closed = true;
      stop();
      observer.disconnect();
      if (id) void api("terminal.close", { id }).catch(() => {});
      terminal.dispose();
    };
  }, [started, generation]);
  return (
    <div className="stack fill" hidden={!visible}>
      {ended ? <div className="note warn">{ended} <Button onClick={() => { setEnded(""); setGeneration(generation + 1); }}>New terminal</Button></div> : null}
      <div ref={host} className="terminal fill" />
    </div>
  );
}
