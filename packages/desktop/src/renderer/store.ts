import type { ActivityEntry, ApiResult, ApprovalRequest, BridgeConnection, FileChange, LogLine, RunInfo, SessionInfo, Task } from "@common/core";
import { create } from "zustand";
import type { ServiceState } from "../shared.ts";
import { ApiError, api, onEvent } from "./api.ts";

type AppState = ApiResult<"app.state">;

export type Tab =
  | { id: string; kind: "file"; path: string; line?: number }
  | { id: string; kind: "diff"; path: string }
  | { id: string; kind: "checkpoint"; checkpoint: string; title: string }
  | { id: string; kind: "preview" }
  | { id: string; kind: "compare" }
  | { id: string; kind: "panel"; plugin: string; entry: string; title: string };

export type SideView = "files" | "search" | "scene" | "changes" | "tasks" | "git";
export type BottomView = "output" | "problems" | "terminal" | "activity" | "performance";
export type SettingsPage = "ai" | "permissions" | "environment" | "plugins" | "skills" | "project";

export interface Toast {
  id: number;
  level: "info" | "error";
  text: string;
  hint?: string;
}

const MAX_LOG = 5000;

interface Store {
  service: ServiceState;
  app: AppState | null;
  approvals: ApprovalRequest[];
  pending: FileChange[];
  runs: RunInfo[];
  logs: Record<string, LogLine[]>;
  connections: BridgeConnection[];
  activity: ActivityEntry[];
  tasks: Task[];
  sessions: SessionInfo[];
  sessionId: string | null;
  tabs: Tab[];
  activeTab: string | null;
  /** Unsaved text by path. */
  drafts: Record<string, string>;
  side: SideView | null;
  bottom: BottomView | null;
  chat: boolean;
  settings: SettingsPage | null;
  palette: boolean;
  runId: string | null;
  toasts: Toast[];

  set(change: Partial<Store>): void;
  openTab(tab: Tab extends infer T ? (T extends Tab ? Omit<T, "id"> : never) : never): void;
  closeTab(id: string): void;
  notify(level: Toast["level"], text: string, hint?: string): void;
  /** Loads everything again. `select` also shows the newest conversation. */
  refresh(select?: boolean): Promise<void>;
}

let toastId = 1;

const tabId = (tab: Omit<Tab, "id"> & Record<string, unknown>) => [tab.kind, tab.path, tab.checkpoint, tab.plugin, tab.entry].filter(Boolean).join(":");

export const useStore = create<Store>()((set, get) => ({
  service: { status: "starting" },
  app: null,
  approvals: [],
  pending: [],
  runs: [],
  logs: {},
  connections: [],
  activity: [],
  tasks: [],
  sessions: [],
  sessionId: null,
  tabs: [],
  activeTab: null,
  drafts: {},
  side: "files",
  bottom: "output",
  chat: true,
  settings: null,
  palette: false,
  runId: null,
  toasts: [],

  set,
  openTab(input) {
    const tab = { ...input, id: tabId(input) } as Tab;
    const { tabs } = get();
    const exists = tabs.some((other) => other.id === tab.id);
    set({ tabs: exists ? tabs.map((other) => (other.id === tab.id ? tab : other)) : [...tabs, tab], activeTab: tab.id, settings: null });
  },
  closeTab(id) {
    const { tabs, activeTab, drafts } = get();
    const index = tabs.findIndex((tab) => tab.id === id);
    const tab = tabs[index];
    if (!tab) return;
    if (tab.kind === "file" && drafts[tab.path] !== undefined && !confirm(`Discard the unsaved changes in ${tab.path}?`)) return;
    const rest = tabs.filter((other) => other.id !== id);
    const { [tab.kind === "file" ? tab.path : ""]: _draft, ...others } = drafts;
    set({ tabs: rest, drafts: others, activeTab: activeTab === id ? ((rest[index] ?? rest[index - 1])?.id ?? null) : activeTab });
  },
  notify(level, text, hint) {
    const id = toastId++;
    set({ toasts: [...get().toasts, { id, level, text, hint }].slice(-4) });
    setTimeout(() => set({ toasts: get().toasts.filter((toast) => toast.id !== id) }), level === "error" ? 12_000 : 5000);
  },
  async refresh(select = false) {
    const app = await api("app.state");
    const [newestRuns, connections, activity] = await Promise.all([api("runs.list"), api("bridge.connections"), api("tools.activity", { limit: 300 })]);
    // The service lists the newest run first. Here new runs go to the end.
    set({ app, approvals: app.approvals, runs: newestRuns.toReversed(), connections, activity });
    const [pending, tasks] = app.project ? await Promise.all([api("review.pending"), api("tasks.list")]) : [[], []];
    const sessions = await api("agent.sessions");
    set({ pending, tasks, sessions, ...(select ? { sessionId: get().sessionId ?? sessions[0]?.id ?? null } : {}) });
  },
}));

function upsert<T>(list: T[], item: T, same: (other: T) => boolean): T[] {
  const index = list.findIndex(same);
  return index < 0 ? [...list, item] : list.with(index, item);
}

/** Runs an action and shows its error. Returns undefined when it failed. */
export async function attempt<T>(work: () => Promise<T>, done?: string): Promise<T | undefined> {
  try {
    const value = await work();
    if (done) useStore.getState().notify("info", done);
    return value;
  } catch (error) {
    useStore.getState().notify("error", (error as Error).message, (error as ApiError).hint);
    return undefined;
  }
}

/** Runs a tool for the human and shows its error. */
export async function runTool(tool: string, input: object = {}): Promise<ApiResult<"tools.call"> | undefined> {
  const outcome = await attempt(() => api("tools.call", { tool, input }));
  if (outcome && !outcome.ok) useStore.getState().notify("error", outcome.error?.message ?? "The tool failed", outcome.error?.hint);
  return outcome;
}

/** Keeps the store in step with the service. Called once. */
export function connect(): void {
  const { getState, setState } = useStore;
  const refresh = (select = false) => void attempt(() => getState().refresh(select));
  const onService = (service: ServiceState) => {
    const before = getState().service.status;
    setState({ service });
    if (service.status === "ready" && before !== "ready") refresh(true);
  };
  window.common.onService(onService);
  void window.common.serviceState().then(onService);

  onEvent(({ type, payload }) => {
    const data = payload as any;
    switch (type) {
      case "project.opened":
        if (getState().app?.project?.root === data.root) return refresh();
        setState({ tabs: [], activeTab: null, drafts: {}, sessionId: null, runId: null });
        return refresh(true);
      case "project.closed":
        setState({ tabs: [], activeTab: null, drafts: {}, sessionId: null });
        return refresh();
      case "settings.changed":
      case "permissions.changed":
        return refresh();
      case "approval.requested":
        return setState((state) => ({ approvals: upsert(state.approvals, data, (other) => other.id === data.id) }));
      case "approval.resolved":
        return setState((state) => ({ approvals: state.approvals.filter((other) => other.id !== data.id) }));
      case "review.changed":
        return setState({ pending: data.pending });
      case "tasks.changed":
        return setState({ tasks: data });
      case "tool.started":
      case "tool.updated":
      case "tool.finished":
        return setState((state) => ({ activity: upsert(state.activity, data, (other) => other.callId === data.callId).slice(-500) }));
      case "run.started":
        return setState((state) => ({ runs: upsert(state.runs, data, (other) => other.id === data.id), runId: data.id }));
      case "run.finished":
        return setState((state) => ({ runs: upsert(state.runs, data, (other) => other.id === data.id) }));
      case "run.output":
        return setState((state) => {
          const known = state.logs[data.id] ?? [];
          const last = known.at(-1)?.seq ?? -1;
          return { logs: { ...state.logs, [data.id]: [...known, ...(data.lines as LogLine[]).filter((line) => line.seq > last)].slice(-MAX_LOG) } };
        });
      case "bridge.connected":
      case "bridge.disconnected":
        return void api("bridge.connections").then((connections) => setState({ connections }));
      case "agent.status":
        return setState((state) => ({ sessions: upsert(state.sessions, data, (other) => other.id === data.id) }));
      case "agent.sessions":
        return void api("agent.sessions").then((sessions) => setState({ sessions }));
    }
  });
}

export const activeRun = (state: Store): RunInfo | undefined => state.runs.findLast((run) => run.kind === "game" && run.status === "running");

/** Starts the game, or stops the one that runs. */
export async function toggleGame(): Promise<void> {
  const state = useStore.getState();
  const run = activeRun(state);
  if (run) {
    await attempt(() => api("runs.stop", { id: run.id }));
    return;
  }
  const outcome = await runTool("engine_game_run");
  if (outcome?.ok) useStore.getState().openTab({ kind: "preview" });
}
