import fs from "node:fs/promises";
import path from "node:path";
import type { MessagePart, ModelMessage, ModelTool, ReasoningLevel, ToolResult } from "@common/sdk";
import type { EventBus } from "./events.ts";
import type { FileChange } from "./history.ts";
import type { ProjectService } from "./project.ts";
import { COMPACTION_REQUEST } from "./prompt.ts";
import type { ProviderService } from "./providers.ts";
import { resultText } from "./tools.ts";
import type { ToolRegistry } from "./tools.ts";
import { CommonError, errorMessage, newId, readJson, writeAtomic } from "./util.ts";

export interface AgentSettings {
  provider: string;
  model: string;
  reasoning: ReasoningLevel;
  /** Model turns before the agent pauses and asks whether to go on. 0 is unlimited. */
  maxSteps: number;
  /** Input tokens after which older conversation is summarized. */
  compactAt: number;
}

/** What the interface shows. The model sees `messages` instead. */
export type TranscriptItem = { id: string; at: string } & (
  | { type: "user"; text: string; images?: number }
  | { type: "assistant"; text: string; thinking?: string }
  | { type: "tool"; callId: string; tool: string; title: string; input: unknown; status: "running" | "succeeded" | "failed" | "rejected" | "cancelled"; summary?: string; error?: string; changes?: FileChange[]; checkpoint?: string | null; images?: { mimeType: string; data: string }[] }
  | { type: "notice"; level: "info" | "warning" | "error"; text: string }
);

export type SessionStatus = "idle" | "running" | "stopping";

interface SessionData {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  settings: AgentSettings;
  system: string;
  tools: ModelTool[];
  messages: ModelMessage[];
  transcript: TranscriptItem[];
  usage: { input: number; output: number; cached: number; context: number };
}

export interface SessionInfo {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  settings: AgentSettings;
  usage: SessionData["usage"];
  queued: number;
}

interface Session {
  data: SessionData;
  file: string | null;
  status: SessionStatus;
  controller: AbortController | null;
  queue: MessagePart[][];
  /** Full text of results that were shortened for the model. */
  overflow: Map<string, string>;
}

const MAX_RESULT = 30_000;

export interface AgentServiceOptions {
  events: EventBus;
  tools: ToolRegistry;
  providers: ProviderService;
  project: ProjectService;
  defaults(): AgentSettings;
  systemPrompt(): Promise<string>;
}

/** Runs agent sessions: model turns, tool calls, steering, compaction and persistence. */
export class AgentService {
  #options: AgentServiceOptions;
  #sessions = new Map<string, Session>();

  constructor(options: AgentServiceOptions) {
    this.#options = options;
  }

  // -- Sessions ---------------------------------------------------------------------------------

  async create(settings: Partial<AgentSettings> = {}): Promise<SessionInfo> {
    const merged = { ...this.#options.defaults(), ...settings };
    if (!merged.provider || !merged.model) throw new CommonError("no_model", "No AI model is selected", "Choose a provider and model under Models.");
    const now = new Date().toISOString();
    const root = this.#options.project.current?.ref.root;
    const id = newId("ses");
    const data: SessionData = {
      id,
      title: "New session",
      createdAt: now,
      updatedAt: now,
      settings: merged,
      system: await this.#options.systemPrompt(),
      tools: this.#toolset(),
      messages: [],
      transcript: [],
      usage: { input: 0, output: 0, cached: 0, context: 0 },
    };
    const session: Session = { data, file: root ? path.join(root, ".common", "sessions", `${id}.json`) : null, status: "idle", controller: null, queue: [], overflow: new Map() };
    this.#sessions.set(id, session);
    this.#options.events.emit("agent.sessions");
    return this.#info(session);
  }

  /** Core tools only. The rest is reachable through tools_search and tool_use, which keeps requests small and cacheable. */
  #toolset(): ModelTool[] {
    return this.#options.tools
      .list()
      .filter((tool) => tool.core)
      .map((tool) => ({ name: tool.id, description: tool.description, inputSchema: tool.inputSchema }));
  }

  async list(): Promise<SessionInfo[]> {
    const root = this.#options.project.current?.ref.root;
    const infos = new Map([...this.#sessions.values()].filter((session) => !session.file || (root && session.file.startsWith(root))).map((session) => [session.data.id, this.#info(session)]));
    if (root) {
      const dir = path.join(root, ".common", "sessions");
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        const id = name.replace(/\.json$/, "");
        if (!name.endsWith(".json") || infos.has(id)) continue;
        try {
          infos.set(id, this.#info(await this.#load(id)));
        } catch {
          // A damaged session file must not hide the others.
        }
      }
    }
    return [...infos.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  async #load(id: string): Promise<Session> {
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    const root = this.#options.project.current?.ref.root;
    const file = root && path.join(root, ".common", "sessions", `${path.basename(id)}.json`);
    const data = file ? await readJson<SessionData | null>(file, null) : null;
    if (!file || !data) throw new CommonError("unknown_session", `There is no session ${id}`);
    const session: Session = { data, file, status: "idle", controller: null, queue: [], overflow: new Map() };
    this.#sessions.set(id, session);
    return session;
  }

  async get(id: string): Promise<SessionInfo & { transcript: TranscriptItem[] }> {
    const session = await this.#load(id);
    return { ...this.#info(session), transcript: session.data.transcript };
  }

  async remove(id: string): Promise<void> {
    const session = await this.#load(id);
    this.stop(id);
    this.#sessions.delete(id);
    if (session.file) await fs.rm(session.file, { force: true });
    session.file = null;
    this.#options.events.emit("agent.sessions");
  }

  async configure(id: string, settings: Partial<AgentSettings>): Promise<SessionInfo> {
    const session = await this.#load(id);
    session.data.settings = { ...session.data.settings, ...settings };
    await this.#save(session);
    this.#status(session, session.status);
    return this.#info(session);
  }

  #info(session: Session): SessionInfo {
    const { id, title, createdAt, updatedAt, settings, usage } = session.data;
    return { id, title, createdAt, updatedAt, settings, usage, status: session.status, queued: session.queue.length };
  }

  async #save(session: Session): Promise<void> {
    session.data.updatedAt = new Date().toISOString();
    if (session.file) await writeAtomic(session.file, JSON.stringify(session.data));
  }

  #status(session: Session, status: SessionStatus): void {
    session.status = status;
    this.#options.events.emit("agent.status", this.#info(session));
  }

  #show(session: Session, item: Omit<Extract<TranscriptItem, { type: "user" }>, "id" | "at"> | Omit<Extract<TranscriptItem, { type: "assistant" }>, "id" | "at"> | Omit<Extract<TranscriptItem, { type: "tool" }>, "id" | "at"> | Omit<Extract<TranscriptItem, { type: "notice" }>, "id" | "at">): TranscriptItem {
    const full = { id: newId("item"), at: new Date().toISOString(), ...item } as TranscriptItem;
    session.data.transcript.push(full);
    this.#options.events.emit("agent.item", { sessionId: session.data.id, item: full });
    return full;
  }

  // -- Conversation -----------------------------------------------------------------------------

  /** Sends a message. While the agent works, the message is delivered with the next tool results. */
  async send(id: string, message: { text: string; images?: { mimeType: string; data: string }[] }): Promise<void> {
    const session = await this.#load(id);
    const text = message.text.trim();
    if (!text && !message.images?.length) throw new CommonError("invalid_input", "The message is empty");
    const parts: MessagePart[] = [...(message.images ?? []).map((image): MessagePart => ({ type: "image", ...image })), ...(text ? [{ type: "text", text } as const] : [])];
    this.#show(session, { type: "user", text, images: message.images?.length });
    if (session.data.title === "New session" && text) session.data.title = text.split("\n")[0]!.slice(0, 80);
    if (session.status !== "idle") {
      session.queue.push(parts);
      this.#status(session, session.status);
      return;
    }
    session.data.messages.push({ role: "user", parts });
    void this.#run(session);
  }

  /** Continues after a stop, an error or the step limit. */
  async resume(id: string): Promise<void> {
    const session = await this.#load(id);
    if (session.status !== "idle") return;
    const last = session.data.messages.at(-1);
    if (!last) throw new CommonError("invalid_input", "There is nothing to continue");
    if (last.role === "assistant") session.data.messages.push({ role: "user", parts: [{ type: "text", text: "Continue." }] });
    void this.#run(session);
  }

  stop(id: string): void {
    const session = this.#sessions.get(id);
    if (session?.status !== "running") return;
    this.#status(session, "stopping");
    session.controller?.abort();
  }

  /** Resolves when the session is idle. Used by the command line. */
  waitIdle(id: string): Promise<void> {
    return new Promise((resolve) => {
      if ((this.#sessions.get(id)?.status ?? "idle") === "idle") return resolve();
      const stop = this.#options.events.on("agent.status", (event) => {
        const info = event.payload as SessionInfo;
        if (info.id !== id || info.status !== "idle") return;
        stop();
        resolve();
      });
    });
  }

  /** Rest of a shortened tool result. */
  readOverflow(sessionId: string | undefined, callId: string, offset: number, length: number): { text: string; total: number } {
    const text = sessionId ? this.#sessions.get(sessionId)?.overflow.get(callId) : undefined;
    if (text === undefined) throw new CommonError("not_found", `No stored result for ${callId}`, "Results are kept only while Common runs. Call the tool again.");
    return { text: text.slice(offset, offset + length), total: text.length };
  }

  async #run(session: Session): Promise<void> {
    const controller = new AbortController();
    session.controller = controller;
    this.#status(session, "running");
    try {
      await this.#loop(session, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) this.#show(session, { type: "notice", level: "info", text: "Stopped." });
      else {
        const hint = (error as CommonError).hint;
        this.#show(session, { type: "notice", level: "error", text: `${errorMessage(error)}${hint ? `\n${hint}` : ""}` });
      }
    } finally {
      session.controller = null;
      await this.#save(session).catch((error: unknown) => this.#show(session, { type: "notice", level: "error", text: `The session could not be saved: ${errorMessage(error)}` }));
      // Messages that arrived too late for the last turn start a new one.
      const late = session.queue.splice(0);
      this.#status(session, "idle");
      if (late.length && !controller.signal.aborted) {
        session.data.messages.push({ role: "user", parts: late.flat() });
        void this.#run(session);
      } else if (late.length) session.data.messages.push({ role: "user", parts: late.flat() });
    }
  }

  async #loop(session: Session, signal: AbortSignal): Promise<void> {
    const { data } = session;
    let truncated = 0;
    for (let step = 1; ; step++) {
      if (data.settings.maxSteps && step > data.settings.maxSteps) {
        this.#show(session, { type: "notice", level: "warning", text: `Paused after ${data.settings.maxSteps} steps. Continue if the work is heading the right way.` });
        return;
      }
      const model = await this.#options.providers.model(data.settings.provider, data.settings.model);
      if (data.usage.context > Math.min(model.contextWindow * 0.75, data.settings.compactAt)) await this.#compact(session, signal);

      const response = await this.#options.providers.stream(
        data.settings.provider,
        { model: data.settings.model, system: data.system, messages: data.messages, tools: model.supportsTools ? data.tools : [], reasoning: data.settings.reasoning, maxOutputTokens: model.maxOutput },
        (delta) => this.#options.events.emit("agent.delta", { sessionId: data.id, delta }),
        signal,
      );
      const { usage } = response;
      data.usage.input += usage.inputTokens;
      data.usage.output += usage.outputTokens;
      data.usage.cached += usage.cacheReadTokens ?? 0;
      data.usage.context = usage.inputTokens + usage.outputTokens;

      const calls = response.message.parts.filter((part) => part.type === "tool_call");
      const text = response.message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
      const thinking = response.message.parts.flatMap((part) => (part.type === "thinking" && part.text ? [part.text] : [])).join("\n").trim();
      if (text || thinking) this.#show(session, { type: "assistant", text, thinking: thinking || undefined });

      if (response.stopReason === "refusal" || response.stopReason === "error") {
        // The turn may end inside a tool call. Leaving it out keeps the conversation valid.
        this.#show(session, { type: "notice", level: "warning", text: response.stopReason === "refusal" ? `The model declined this request.${response.stopDetail ? ` ${response.stopDetail}` : ""}` : `The model stopped with an error.${response.stopDetail ? ` ${response.stopDetail}` : ""}` });
        return;
      }
      if (response.message.parts.length) data.messages.push(response.message);

      if (response.stopReason === "max_tokens") {
        if (++truncated > 2) {
          this.#answerCalls(data, calls, "Not executed: the reply was cut off.");
          this.#show(session, { type: "notice", level: "warning", text: "The reply was cut off three times by the output limit. Ask for the work in smaller parts." });
          return;
        }
        // A cut-off call can look valid, so it must not run.
        const note = "Your reply hit the output limit. Continue in smaller steps.";
        if (calls.length) this.#answerCalls(data, calls, `Not executed: the call was cut off. ${note}`);
        else data.messages.push({ role: "user", parts: [{ type: "text", text: note }] });
        continue;
      }
      truncated = 0;

      if (!calls.length) {
        if (!session.queue.length) return;
        data.messages.push({ role: "user", parts: session.queue.splice(0).flat() });
        continue;
      }
      const results = await this.#executeCalls(session, calls, model.supportsImages, signal);
      data.messages.push({ role: "user", parts: [...results, ...session.queue.splice(0).flat()] });
      await this.#save(session);
      this.#status(session, session.status);
      signal.throwIfAborted();
    }
  }

  #answerCalls(data: SessionData, calls: Extract<MessagePart, { type: "tool_call" }>[], message: string): void {
    if (!calls.length) return;
    data.messages.push({ role: "user", parts: calls.map((call) => ({ type: "tool_result", id: call.id, name: call.name, isError: true, content: [{ type: "text", text: message }] })) });
  }

  async #executeCalls(session: Session, calls: Extract<MessagePart, { type: "tool_call" }>[], images: boolean, signal: AbortSignal): Promise<MessagePart[]> {
    const entries = this.#options.tools.entries();
    const readOnly = calls.every((call) => entries.get(call.name)?.definition.effects.every((effect) => effect === "read"));
    const execute = (call: (typeof calls)[number]) => this.#executeCall(session, call, images, signal);
    if (readOnly) return Promise.all(calls.map(execute));
    const results: MessagePart[] = [];
    for (const call of calls) results.push(await execute(call));
    return results;
  }

  async #executeCall(session: Session, call: Extract<MessagePart, { type: "tool_call" }>, images: boolean, signal: AbortSignal): Promise<MessagePart> {
    const reply = (text: string, isError: boolean, pictures: { mimeType: string; data: string }[] = []): MessagePart => ({
      type: "tool_result",
      id: call.id,
      name: call.name,
      isError,
      content: [{ type: "text", text }, ...pictures.map((picture) => ({ type: "image" as const, ...picture }))],
    });
    if (signal.aborted) return reply("Not executed: the user stopped the session.", true);
    if (call.invalid !== undefined) return reply(`The arguments were not valid JSON: ${call.invalid.slice(0, 500)}`, true);
    // tool_use is a thin wrapper. Showing and approving the real tool is what the user needs.
    const inner = call.name === "tool_use" ? (call.input as { tool?: unknown; input?: unknown } | null) : null;
    const tool = inner ? String(inner.tool ?? "") : call.name;
    const input = inner ? (inner.input ?? {}) : call.input;
    const title = this.#options.tools.entries().get(tool)?.definition.title ?? tool;
    const item = this.#show(session, { type: "tool", callId: call.id, tool, title, input, status: "running" }) as Extract<TranscriptItem, { type: "tool" }>;

    const outcome = await this.#options.tools.call({ tool, input, origin: "agent", sessionId: session.data.id, signal });
    const pictures = (outcome.content ?? []).flatMap((part) => (part.type === "image" ? [{ mimeType: part.mimeType, data: part.data }] : []));
    item.status = outcome.ok ? "succeeded" : outcome.error?.code === "rejected" ? "rejected" : signal.aborted ? "cancelled" : "failed";
    item.summary = outcome.summary;
    item.error = outcome.error?.message;
    item.changes = outcome.changes;
    item.checkpoint = outcome.checkpoint;
    if (pictures.length) item.images = pictures;
    this.#options.events.emit("agent.item", { sessionId: session.data.id, item });

    return reply(this.#shorten(session, outcome.callId, outcome) + (pictures.length && !images ? "\n(The result has an image, but this model cannot see images.)" : ""), !outcome.ok, images ? pictures : []);
  }

  #shorten(session: Session, callId: string, result: ToolResult): string {
    const text = resultText(result);
    if (text.length <= MAX_RESULT) return text;
    session.overflow.set(callId, text);
    return `${text.slice(0, MAX_RESULT)}\n(Shortened: ${text.length} characters in total. Read more with result_read, callId "${callId}", offset ${MAX_RESULT}.)`;
  }

  /** Replaces the conversation with a summary the model writes, as a fresh conversation. */
  async #compact(session: Session, signal: AbortSignal): Promise<void> {
    const { data } = session;
    const { settings } = data;
    this.#show(session, { type: "notice", level: "info", text: "Summarizing the earlier conversation to free up space." });
    const model = await this.#options.providers.model(settings.provider, settings.model);
    const response = await this.#options.providers.stream(
      settings.provider,
      { model: settings.model, system: data.system, messages: [...data.messages, { role: "user", parts: [{ type: "text", text: COMPACTION_REQUEST }] }], tools: model.supportsTools ? data.tools : [], reasoning: settings.reasoning, maxOutputTokens: Math.min(model.maxOutput, 32_000) },
      () => {},
      signal,
    );
    const summary = response.message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n").trim();
    if (!summary) throw new CommonError("compaction_failed", "The earlier conversation could not be summarized", "Start a new session. Project context and tasks carry over.");
    // The user's own words are kept as they are, because a summary can shift their meaning.
    const requests = data.transcript.flatMap((item) => (item.type === "user" && item.text ? [item.text] : [])).slice(-5);
    data.messages = [{ role: "user", parts: [{ type: "text", text: `This continues an earlier conversation.\n\n<summary>\n${summary}\n</summary>\n\n<latest_user_messages>\n${requests.map((request) => `- ${request}`).join("\n")}\n</latest_user_messages>\n\nGo on with the work from where the summary ends.` }] }];
    data.usage.context = 0;
    data.usage.input += response.usage.inputTokens;
    data.usage.output += response.usage.outputTokens;
  }
}
