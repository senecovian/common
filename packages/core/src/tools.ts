import fs from "node:fs/promises";
import path from "node:path";
import type { ContentPart, DeclarativeTool, Diagnostic, JsonObject, ToolDefinition, ToolPreview, ToolResult } from "@common/sdk";
import type { EventBus } from "./events.ts";
import type { FileChange, History } from "./history.ts";
import type { Origin, Permissions } from "./permissions.ts";
import type { PluginManager } from "./plugins.ts";
import type { Runs } from "./runs.ts";
import { validateSchema } from "./schema.ts";
import { CommonError, Mutex, errorMessage, newId } from "./util.ts";

export interface ToolCall {
  tool: string;
  input: unknown;
  origin: Origin;
  sessionId?: string;
  signal?: AbortSignal;
  /** Set for calls a plugin makes while its own tool is running. */
  parent?: string;
  /** Plugin that makes the call. */
  caller?: string;
}

export interface ToolRunContext {
  callId: string;
  origin: Origin;
  sessionId?: string;
  signal: AbortSignal;
}

export interface ToolEntry {
  definition: ToolDefinition;
  /** Plugin id, or "common" for tools of the core. */
  owner: string;
  run(input: any, context: ToolRunContext): Promise<ToolResult>;
  preview?(input: any, context: ToolRunContext): Promise<ToolPreview | null>;
  /** The tool changes files only through the host API, so checkpoints need not scan the project. */
  tracked?: boolean;
}

export type ToolOutcome = ToolResult & { callId: string; durationMs: number; changes?: FileChange[]; checkpoint?: string | null };

export interface ActivityEntry {
  callId: string;
  tool: string;
  title: string;
  origin: Origin;
  sessionId?: string;
  input: unknown;
  status: "waiting" | "running" | "succeeded" | "failed" | "rejected" | "cancelled";
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
  changes?: FileChange[];
  checkpoint?: string | null;
  diagnostics?: Diagnostic[];
  progress?: { message: string; fraction?: number };
}

export interface ToolRegistryOptions {
  events: EventBus;
  permissions: Permissions;
  plugins: PluginManager;
  runs: Runs;
  project(): { root: string; engine: string; history: History } | null;
}

/**
 * The single path for every action in Common, whoever asks for it: validate, decide, ask,
 * checkpoint, run, record. Core tools, engine operations, plugins and MCP servers all pass
 * through here.
 */
export class ToolRegistry {
  #options: ToolRegistryOptions;
  #sources: (() => ToolEntry[])[] = [];
  #activity: ActivityEntry[] = [];
  #running = new Map<string, { entry: ActivityEntry; owner: string; controller: AbortController; writes: boolean }>();
  /** Tools that change files run one at a time, so each checkpoint belongs to one tool. */
  #writes = new Mutex();

  constructor(options: ToolRegistryOptions) {
    this.#options = options;
    this.addSource(() => this.#pluginTools());
  }

  addSource(source: () => ToolEntry[]): void {
    this.#sources.push(source);
  }

  /** Tools that make sense right now, keyed by id. The first owner of an id keeps it. */
  entries(): Map<string, ToolEntry> {
    const project = this.#options.project();
    const all = new Map<string, ToolEntry>();
    // Core sources were added after the plugin source but win conflicts.
    for (const source of [...this.#sources].reverse()) {
      for (const entry of source()) {
        const { definition } = entry;
        if (all.has(definition.id)) continue;
        if (definition.requiresProject && !project) continue;
        if (definition.engine && definition.engine !== project?.engine) continue;
        all.set(definition.id, entry);
      }
    }
    return all;
  }

  list(): (ToolDefinition & { owner: string })[] {
    return [...this.entries().values()].map((entry) => ({ ...entry.definition, owner: entry.owner })).sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /** Keyword search over names, descriptions and tags. */
  search(query: string, limit = 12): (ToolDefinition & { owner: string })[] {
    const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return this.list()
      .map((tool) => {
        const name = `${tool.id} ${tool.title}`.toLowerCase();
        const rest = `${tool.description} ${(tool.tags ?? []).join(" ")} ${tool.owner}`.toLowerCase();
        return { tool, score: words.reduce((sum, word) => sum + (name.includes(word) ? 3 : 0) + (rest.includes(word) ? 1 : 0), 0) };
      })
      .filter((item) => item.score > 0 || !words.length)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => item.tool);
  }

  // -- Calling ----------------------------------------------------------------------------------

  async call(call: ToolCall): Promise<ToolOutcome> {
    const started = Date.now();
    const callId = newId("call");
    const entry = this.entries().get(call.tool);
    if (!entry) return { ok: false, callId, durationMs: 0, error: this.#unknownTool(call.tool) };
    const { definition } = entry;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (call.signal?.aborted) onAbort();
    call.signal?.addEventListener("abort", onAbort, { once: true });
    const activity: ActivityEntry = { callId, tool: definition.id, title: definition.title, origin: call.origin, sessionId: call.sessionId, input: call.input, status: "running", startedAt: new Date().toISOString() };
    const writes = definition.effects.includes("write");
    this.#running.set(callId, { entry: activity, owner: entry.owner, controller, writes });
    this.#activity.push(activity);
    if (this.#activity.length > 1000) this.#activity.splice(0, 200);
    this.#options.events.emit("tool.started", activity);

    let outcome: ToolOutcome;
    try {
      outcome = { ...(await this.#execute(entry, call, activity, controller.signal)), callId, durationMs: Date.now() - started };
    } catch (error) {
      outcome = { ok: false, callId, durationMs: Date.now() - started, error: toolError(error) };
    } finally {
      call.signal?.removeEventListener("abort", onAbort);
      this.#running.delete(callId);
    }
    if (outcome.ok) activity.status = "succeeded";
    else if (outcome.error?.code === "rejected") activity.status = "rejected";
    else activity.status = controller.signal.aborted ? "cancelled" : "failed";
    activity.finishedAt = new Date().toISOString();
    activity.summary = outcome.summary;
    activity.error = outcome.error?.message;
    activity.changes = outcome.changes;
    activity.checkpoint = outcome.checkpoint;
    activity.diagnostics = outcome.diagnostics;
    delete activity.progress;
    this.#options.events.emit("tool.finished", activity);
    void this.#audit(activity);
    return outcome;
  }

  async #execute(entry: ToolEntry, call: ToolCall, activity: ActivityEntry, signal: AbortSignal): Promise<Omit<ToolOutcome, "callId" | "durationMs">> {
    const { definition } = entry;
    const { permissions, events } = this.#options;
    let input: any = call.input ?? {};
    const validate = () => {
      const problems = validateSchema(definition.inputSchema, input);
      if (problems.length) throw new CommonError("invalid_input", problems.join("; "), `Check the input schema of ${definition.id}.`);
    };
    validate();
    const context: ToolRunContext = { callId: activity.callId, origin: call.origin, sessionId: call.sessionId, signal };

    const decision = permissions.decide(definition, call.origin, call.sessionId);
    if (decision === "deny") {
      throw new CommonError("permission_denied", `The permission settings do not allow ${definition.id} (${definition.effects.join(", ")})`, "Do not work around this. Tell the user what you need and why.");
    }
    if (decision === "ask") {
      activity.status = "waiting";
      events.emit("tool.updated", activity);
      const preview = (await entry.preview?.(input, context).catch((error: unknown): ToolPreview => ({ summary: `No preview: ${errorMessage(error)}` }))) ?? null;
      const answer = await permissions.ask({ tool: definition.id, title: definition.title, effects: definition.effects, origin: call.origin, sessionId: call.sessionId, input, preview }, signal);
      if (answer.decision === "reject") {
        throw new CommonError("rejected", answer.feedback ? `The user rejected this: ${answer.feedback}` : "The user rejected this action", "Do not try the same action again. Adjust the approach or ask.");
      }
      if (answer.input !== undefined) {
        input = answer.input;
        activity.input = input;
        validate();
      }
      activity.status = "running";
      events.emit("tool.updated", activity);
    }

    const run = async (): Promise<ToolResult> => {
      if (signal.aborted) throw new CommonError("cancelled", "Cancelled");
      return normalize(await withTimeout(entry.run(input, context), definition.timeoutMs ?? 120_000, signal, () => this.#running.get(activity.callId)?.controller.abort()));
    };
    const project = this.#options.project();
    if (!definition.effects.includes("write") || !project) return run();

    const transaction = async () => {
      const { result, changes, checkpoint } = await project.history.transaction(
        definition.title,
        { origin: call.origin === "human" ? "human" : "agent", sessionId: call.sessionId, tool: definition.id },
        !entry.tracked,
        // A failure must still produce a checkpoint of whatever was changed before it.
        () => run().catch((error: unknown): ToolResult => ({ ok: false, error: toolError(error) })),
      );
      if (changes.length) {
        // What a person does by hand needs no review by the same person.
        if (call.origin === "human") await project.history.accept(changes.map((change) => change.path));
        events.emit("files.changed", { changes, origin: call.origin });
      }
      return { ...result, changes, checkpoint };
    };
    // A nested call runs inside its parent's transaction and must not wait for it.
    const nested = call.parent && this.#running.get(call.parent)?.writes;
    return nested ? transaction() : this.#writes.run(transaction);
  }

  #unknownTool(id: string) {
    const similar = this.search(id.replace(/[_-]+/g, " "), 4).map((tool) => tool.id);
    return { code: "unknown_tool", message: `There is no tool ${id} for the current project`, hint: similar.length ? `Similar tools: ${similar.join(", ")}` : undefined };
  }

  /** The call a plugin is working on, used to nest calls it makes. */
  currentCall(owner: string): { callId: string; sessionId?: string; origin: Origin } | null {
    for (const [callId, running] of [...this.#running].reverse()) if (running.owner === owner) return { callId, sessionId: running.entry.sessionId, origin: running.entry.origin };
    return null;
  }

  progress(callId: string, message: string, fraction?: number): void {
    const running = this.#running.get(callId);
    if (!running) return;
    running.entry.progress = { message, fraction };
    this.#options.events.emit("tool.updated", running.entry);
  }

  cancel(callId: string): void {
    this.#running.get(callId)?.controller.abort();
  }

  activity(limit = 200): ActivityEntry[] {
    return this.#activity.slice(-limit);
  }

  async #audit(entry: ActivityEntry): Promise<void> {
    const project = this.#options.project();
    if (!project || entry.origin === "human") return;
    const line = JSON.stringify({ ...entry, input: JSON.stringify(entry.input ?? null).slice(0, 2000) });
    const file = path.join(project.root, ".common", "history", "activity.jsonl");
    await fs.mkdir(path.dirname(file), { recursive: true }).then(() => fs.appendFile(file, line + "\n")).catch(() => {});
  }

  // -- Plugin tools -----------------------------------------------------------------------------

  #pluginTools(): ToolEntry[] {
    const { plugins } = this.#options;
    return plugins.active().flatMap(({ id, dir, manifest, contributions }) => {
      const permissions = manifest.permissions ?? {};
      const tracked = manifest.runtime.type === "node" && !permissions.process?.length && !permissions.paths?.write?.length && !permissions.nativeProcess && !permissions.tools;
      const context = async (run: ToolRunContext, definition: ToolDefinition) => {
        const project = this.#options.project();
        return { callId: run.callId, project: project && this.projectRef(), install: definition.engine && project ? await this.installRef() : null };
      };
      const coded = (contributions.tools ?? []).map(
        (definition): ToolEntry => ({
          definition,
          owner: id,
          tracked,
          // The registry enforces the timeout, so the request itself needs none.
          run: async (input, run) => plugins.request<ToolResult>(id, "tool/call", { tool: definition.id, input, context: await context(run, definition) }, { signal: run.signal }),
          preview: async (input, run) => plugins.request<ToolPreview | null>(id, "tool/preview", { tool: definition.id, input, context: await context(run, definition) }, { timeoutMs: 15_000 }),
        }),
      );
      const declared = (manifest.contributes?.tools ?? []).map((tool) => this.#declarative(tool, id, dir));
      return [...coded, ...declared];
    });
  }

  /** Set by the project service: the reference plugins receive. */
  projectRef: () => unknown = () => null;
  /** The engine install of the open project, for engine-specific plugin tools. */
  installRef: () => Promise<unknown> = async () => null;

  #declarative(tool: DeclarativeTool, owner: string, dir: string): ToolEntry {
    const { run: spec, ...definition } = tool;
    const variables = (input: JsonObject): JsonObject => ({ ...input, project: this.#options.project()?.root ?? "", plugin: dir });
    if (spec.type === "command") {
      const build = (input: JsonObject) => {
        const values = variables(input);
        // An argument made of one empty placeholder is dropped, so optional inputs work.
        const args = spec.args.flatMap((arg) => {
          const list = /^\{\{(\w+)\}\}$/.exec(arg);
          const value = list ? values[list[1]!] : undefined;
          if (list && Array.isArray(value)) return value.map(String);
          if (list && (value === undefined || value === "" || value === null)) return [];
          return [fill(arg, values)];
        });
        return { command: spec.command.startsWith("./") ? path.join(dir, spec.command) : spec.command, args, cwd: spec.cwd ? fill(spec.cwd, values) : (this.#options.project()?.root ?? dir) };
      };
      return {
        definition,
        owner,
        preview: async (input) => {
          const { command, args } = build(input);
          return { summary: definition.title, command: [command, ...args].join(" ") };
        },
        run: async (input, context) => {
          const { command, args, cwd } = build(input);
          const run = this.#options.runs.start({ command, args, cwd, matchers: spec.matchers }, { label: definition.title, kind: "tool", root: this.#options.project()?.root });
          const stop = () => void this.#options.runs.stop(run.id);
          context.signal.addEventListener("abort", stop, { once: true });
          const info = await this.#options.runs.wait(run.id);
          context.signal.removeEventListener("abort", stop);
          const output = this.#options.runs.logs(run.id, { limit: 2000 }).lines;
          const text = output.map((line) => line.text).join("\n");
          if (info.status !== "succeeded") return { ok: false, error: { code: "command_failed", message: `${command} ended with exit code ${info.exitCode}` }, diagnostics: info.diagnostics, content: [{ type: "text", text }] };
          return { ok: true, diagnostics: info.diagnostics, ...(spec.output === "json" ? { data: JSON.parse(output.filter((line) => line.stream === "stdout").map((line) => line.text).join("\n")) } : { content: [{ type: "text", text }] }) };
        },
      };
    }
    return {
      definition,
      owner,
      tracked: true,
      run: async (input, context) => {
        const values = variables(input);
        const encoded = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, encodeURIComponent(String(value))]));
        const response = await fetch(fill(spec.url, encoded), {
          method: spec.method,
          headers: { ...(spec.body === undefined ? {} : { "content-type": "application/json" }), ...Object.fromEntries(Object.entries(spec.headers ?? {}).map(([key, value]) => [key, fill(value, values)])) },
          body: spec.body === undefined ? undefined : JSON.stringify(fillDeep(spec.body, values)),
          signal: context.signal,
        });
        const text = await response.text();
        if (!response.ok) return { ok: false, error: { code: "http_error", message: `${response.status} ${response.statusText}` }, content: [{ type: "text", text: text.slice(0, 4000) }] };
        return spec.output === "json" ? { ok: true, data: JSON.parse(text) } : { ok: true, content: [{ type: "text", text }] };
      },
    };
  }
}

export function fill(template: string, values: JsonObject): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, name: string) => {
    const value = name.split(".").reduce<unknown>((current, key) => (current && typeof current === "object" ? (current as JsonObject)[key] : undefined), values);
    return value === undefined || value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  });
}

/** Like `fill` for nested values. A string that is only a placeholder keeps the value's type. */
export function fillDeep(value: unknown, values: JsonObject): unknown {
  if (typeof value === "string") {
    const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(value);
    if (whole) return whole[1]!.split(".").reduce<unknown>((current, key) => (current && typeof current === "object" ? (current as JsonObject)[key] : undefined), values);
    return fill(value, values);
  }
  if (Array.isArray(value)) return value.map((item) => fillDeep(item, values));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillDeep(item, values)]));
  return value;
}

export function toolError(error: unknown): NonNullable<ToolResult["error"]> {
  const detail = error as { code?: unknown; hint?: string; data?: { code?: string; hint?: string; timeout?: boolean } };
  const code = typeof detail?.code === "string" ? detail.code : (detail?.data?.code ?? (detail?.data?.timeout ? "timeout" : "tool_failed"));
  return { code, message: errorMessage(error), hint: detail?.hint ?? detail?.data?.hint };
}

function normalize(result: ToolResult | null | undefined): ToolResult {
  if (!result || typeof result !== "object" || typeof result.ok !== "boolean") return { ok: false, error: { code: "invalid_result", message: "The tool returned something that is not a tool result" } };
  if (!result.ok && !result.error) return { ...result, error: { code: "tool_failed", message: result.summary ?? "The tool failed without a reason" } };
  return result;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = timeoutMs
      ? setTimeout(() => {
          reject(new CommonError("timeout", `Stopped after ${Math.round(timeoutMs / 1000)} seconds`));
          onTimeout();
        }, timeoutMs)
      : undefined;
    signal.addEventListener("abort", () => reject(new CommonError("cancelled", "Cancelled")), { once: true });
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Text form of a result for models that only read text. */
export function resultText(result: ToolResult): string {
  const parts: string[] = [];
  if (result.error) parts.push(`Error (${result.error.code}): ${result.error.message}${result.error.hint ? `\nHint: ${result.error.hint}` : ""}`);
  if (result.summary) parts.push(result.summary);
  for (const part of (result.content ?? []) as ContentPart[]) {
    if (part.type === "text") parts.push(part.text);
    else if (part.type === "json") parts.push(JSON.stringify(part.value));
    else if (part.caption) parts.push(`[image: ${part.caption}]`);
  }
  if (result.data !== undefined && result.data !== null) parts.push(typeof result.data === "string" ? result.data : JSON.stringify(result.data));
  if (result.diagnostics?.length) {
    parts.push(result.diagnostics.map((item) => `${item.severity}: ${item.file ? `${item.file}${item.line ? `:${item.line}${item.column ? `:${item.column}` : ""}` : ""}: ` : ""}${item.message}${item.code ? ` [${item.code}]` : ""}${item.hint ? ` (${item.hint})` : ""}`).join("\n"));
  }
  return parts.join("\n") || "Done.";
}
