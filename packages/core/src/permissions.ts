import type { Effect, ToolDefinition, ToolPreview } from "@common/sdk";
import type { EventBus } from "./events.ts";
import { CommonError, globToRegExp, newId } from "./util.ts";
import type { JsonStore } from "./util.ts";

export type PermissionMode = "observe" | "ask" | "auto-edit" | "autonomous";
export type Decision = "allow" | "ask" | "deny";
/** Who wants to run the tool. */
export type Origin = "human" | "agent" | "plugin" | "mcp";

export interface PermissionRule {
  /** Tool id or glob. */
  tool: string;
  decision: Decision;
}

export interface PermissionPolicy {
  mode: PermissionMode;
  /** Checked in order, before the mode. */
  rules: PermissionRule[];
}

export const MODES: Record<PermissionMode, { title: string; description: string; allow: Effect[]; other: Decision }> = {
  observe: { title: "Observe", description: "AI can read and explain. It cannot change or run anything.", allow: ["read"], other: "deny" },
  ask: { title: "Ask first", description: "AI asks before every change and every command.", allow: ["read", "notes"], other: "ask" },
  "auto-edit": { title: "Edit freely", description: "AI edits project files on its own. Every edit can be undone. It asks before running commands.", allow: ["read", "notes", "write", "live"], other: "ask" },
  autonomous: {
    title: "Autonomous",
    description: "AI edits, builds, runs and tests on its own. It still asks before installing software, publishing or anything that cannot be undone.",
    allow: ["read", "notes", "write", "live", "execute", "network"],
    other: "ask",
  },
};

export interface ApprovalRequest {
  id: string;
  tool: string;
  title: string;
  effects: Effect[];
  origin: Origin;
  sessionId?: string;
  input: unknown;
  preview: ToolPreview | null;
  createdAt: string;
}

export interface ApprovalAnswer {
  decision: "approve" | "reject";
  /** Do not ask again for this tool. */
  remember?: "session" | "always";
  /** Told to the agent, e.g. why it was rejected. */
  feedback?: string;
  /** The human changed the input before approving. */
  input?: unknown;
}

export class Permissions {
  #policy: JsonStore<PermissionPolicy>;
  #events: EventBus;
  #session: { sessionId: string | undefined; tool: string }[] = [];
  #pending = new Map<string, { request: ApprovalRequest; resolve(answer: ApprovalAnswer): void }>();
  /** false when nobody can answer, e.g. in scripts. Requests are then refused with an explanation. */
  interactive = true;

  constructor(policy: JsonStore<PermissionPolicy>, events: EventBus) {
    this.#policy = policy;
    this.#events = events;
  }

  get policy(): PermissionPolicy {
    return this.#policy.value;
  }

  async setPolicy(policy: PermissionPolicy): Promise<void> {
    if (!(policy.mode in MODES)) throw new CommonError("invalid_input", `Unknown permission mode: ${policy.mode}`);
    await this.#policy.update(() => policy);
    this.#events.emit("permissions.changed", policy);
  }

  decide(tool: ToolDefinition, origin: Origin, sessionId?: string): Decision {
    // A click in Common is the approval.
    if (origin === "human") return "allow";
    const rule = this.policy.rules.find((entry) => globToRegExp(entry.tool).test(tool.id));
    if (rule) return rule.decision;
    if (this.#session.some((entry) => entry.tool === tool.id && entry.sessionId === sessionId)) return "allow";
    const mode = MODES[this.policy.mode];
    return tool.effects.every((effect) => mode.allow.includes(effect)) ? "allow" : mode.other;
  }

  ask(request: Omit<ApprovalRequest, "id" | "createdAt">, signal?: AbortSignal): Promise<ApprovalAnswer> {
    if (!this.interactive) {
      return Promise.resolve({
        decision: "reject",
        feedback: `This needs a person's approval and none is available. Mode "${this.policy.mode}" does not allow ${request.effects.join(", ")}. Use another mode or add a rule for ${request.tool}.`,
      });
    }
    const full: ApprovalRequest = { ...request, id: newId("ap"), createdAt: new Date().toISOString() };
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#pending.delete(full.id);
        this.#events.emit("approval.resolved", { id: full.id, decision: "cancelled" });
        reject(new CommonError("cancelled", "Cancelled while waiting for approval"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(full.id, {
        request: full,
        resolve: (answer) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(answer);
        },
      });
      this.#events.emit("approval.requested", full);
    });
  }

  pending(): ApprovalRequest[] {
    return [...this.#pending.values()].map((entry) => entry.request);
  }

  async answer(id: string, answer: ApprovalAnswer): Promise<void> {
    const entry = this.#pending.get(id);
    if (!entry) throw new CommonError("unknown_approval", "This request was already answered or cancelled");
    this.#pending.delete(id);
    if (answer.decision === "approve" && answer.remember === "session") this.#session.push({ sessionId: entry.request.sessionId, tool: entry.request.tool });
    if (answer.remember === "always") {
      const rule: PermissionRule = { tool: entry.request.tool, decision: answer.decision === "approve" ? "allow" : "deny" };
      await this.setPolicy({ ...this.policy, rules: [rule, ...this.policy.rules.filter((other) => other.tool !== rule.tool)] });
    }
    this.#events.emit("approval.resolved", { id, decision: answer.decision });
    entry.resolve(answer);
  }
}
