import Anthropic from "@anthropic-ai/sdk";
import { definePlugin, defineProvider } from "@common/sdk";
import type { CallContext, MessagePart, ModelInfo, ModelMessage, ModelRequest, ModelResponse, ReasoningLevel, StopReason } from "@common/sdk";

type Beta = Anthropic.Beta.Messages.MessageCreateParams;

/** These models always think, so "off" is not offered for them. */
const ALWAYS_THINKS = /^claude-(fable|mythos)|^claude-(opus|sonnet)-5-[56]/;
/** Older models with a fixed thinking budget and without adaptive thinking. */
const FIXED_BUDGET = /^claude-(3|(haiku|sonnet|opus)-4(-[015])?(-\d{8})?$)/;
/** Models that accept server-side fallbacks after a refusal. */
const FALLBACKS = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

async function client(ctx: CallContext): Promise<Anthropic> {
  const apiKey = await ctx.host.secret("anthropic");
  // Without a stored key, the SDK looks for the profile that "ant auth login" creates.
  return apiKey ? new Anthropic({ apiKey }) : new Anthropic();
}

/** Common shows `code` and `hint` to the user. */
function explain(error: unknown): Error {
  const fail = (code: string, message: string, hint?: string) => Object.assign(new Error(message), { code, hint });
  if (error instanceof Anthropic.APIUserAbortError) return fail("cancelled", "Stopped");
  if (error instanceof Anthropic.AuthenticationError) return fail("not_authenticated", "Anthropic did not accept the credentials", "Sign in with `ant auth login`, or enter an API key in Settings > AI.");
  if (error instanceof Anthropic.RateLimitError) return fail("rate_limited", "The rate limit of your Anthropic organization is reached", "Wait a moment, or choose another model.");
  if (error instanceof Anthropic.APIConnectionError) return fail("connection_failed", "Anthropic could not be reached", "Check the internet connection.");
  if (error instanceof Anthropic.APIError) return fail("provider_failed", error.message);
  const message = error instanceof Error ? error.message : String(error);
  return /credential|api.?key|auth/i.test(message) ? fail("not_authenticated", message, "Sign in with `ant auth login`, or enter an API key in Settings > AI.") : fail("provider_failed", message);
}

function toBlocks(message: ModelMessage): Anthropic.Beta.Messages.BetaContentBlockParam[] {
  // An assistant turn goes back exactly as it came. Its thinking blocks are only valid unchanged.
  if (message.native?.provider === "anthropic") return message.native.content as Anthropic.Beta.Messages.BetaContentBlockParam[];
  const blocks = message.parts.flatMap((part: MessagePart): Anthropic.Beta.Messages.BetaContentBlockParam[] => {
    switch (part.type) {
      case "text":
        return part.text.trim() ? [{ type: "text", text: part.text }] : [];
      case "image":
        return [image(part)];
      case "tool_call":
        return [{ type: "tool_use", id: part.id, name: part.name, input: part.input && typeof part.input === "object" ? part.input : {} }];
      case "tool_result":
        return [{ type: "tool_result", tool_use_id: part.id, is_error: part.isError, content: part.content.map((item) => (item.type === "text" ? { type: "text" as const, text: item.text || "(empty)" } : image(item))) }];
      case "thinking":
        // Thinking from other providers has no meaning here.
        return [];
    }
  });
  // The API wants tool results before any other content of the same message.
  return blocks.sort((a, b) => Number(b.type === "tool_result") - Number(a.type === "tool_result"));
}

function image(part: { mimeType: string; data: string }): Anthropic.Beta.Messages.BetaImageBlockParam {
  return { type: "image", source: { type: "base64", media_type: part.mimeType as "image/png", data: part.data } };
}

function reasoning(model: string, level: ReasoningLevel, maxTokens: number): Pick<Beta, "thinking" | "output_config"> {
  if (FIXED_BUDGET.test(model)) {
    const budget = { off: 0, low: 2048, medium: 8192, high: 16_384, max: 32_000 }[level];
    return budget ? { thinking: { type: "enabled", budget_tokens: Math.min(budget, maxTokens - 1024) } } : {};
  }
  if (level === "off" && !ALWAYS_THINKS.test(model)) return { thinking: { type: "disabled" } };
  return { thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: level === "off" ? "low" : level } };
}

const STOP: Record<string, StopReason> = { end_turn: "end", stop_sequence: "end", pause_turn: "end", tool_use: "tool_calls", max_tokens: "max_tokens", model_context_window_exceeded: "max_tokens", refusal: "refusal", schema_enforcement_failed: "error" };

const anthropic = defineProvider({
  id: "anthropic",
  name: "Anthropic",
  secret: "anthropic",
  // A profile from "ant auth login" works without a stored key.
  secretRequired: false,
  defaultModel: "claude-opus-5-6",
  docsUrl: "https://platform.claude.com/docs",

  async models(ctx) {
    try {
      const api = await client(ctx);
      const models: ModelInfo[] = [];
      for await (const model of api.models.list({ limit: 100 })) {
        if (model.lifecycle === "retired") continue;
        models.push({
          id: model.id,
          name: model.lifecycle === "deprecated" ? `${model.display_name} (deprecated)` : model.display_name,
          contextWindow: model.max_input_tokens ?? 200_000,
          maxOutput: model.max_tokens ?? 32_000,
          supportsTools: true,
          supportsImages: model.capabilities?.image_input.supported ?? true,
          reasoning: ALWAYS_THINKS.test(model.id) ? ["low", "medium", "high", "max"] : ["off", "low", "medium", "high", "max"],
        });
      }
      return models;
    } catch (error) {
      throw explain(error);
    }
  },

  async stream(request: ModelRequest, onDelta, ctx): Promise<ModelResponse> {
    const { refusalFallback = true } = await ctx.host.config();
    const maxTokens = request.maxOutputTokens ?? 64_000;
    const fallback = refusalFallback && FALLBACKS.test(request.model);
    const params = {
      model: request.model,
      max_tokens: maxTokens,
      system: request.system,
      cache_control: { type: "ephemeral" as const },
      messages: request.messages.map((message) => ({ role: message.role, content: toBlocks(message) })),
      // Large inputs such as whole files then arrive while they are written. Common validates every input.
      tools: request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema, eager_input_streaming: true })),
      ...reasoning(request.model, request.reasoning, maxTokens),
      ...(fallback ? { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const } : {}),
    };
    try {
      const api = await client(ctx);
      for (let attempt = 0; ; attempt++) {
        try {
          const stream = api.beta.messages.stream(params, { signal: ctx.signal });
          stream.on("text", (text) => onDelta({ type: "text", text }));
          stream.on("thinking", (text) => onDelta({ type: "thinking", text }));
          stream.on("streamEvent", (event) => {
            if (event.type === "content_block_start" && event.content_block.type === "tool_use") onDelta({ type: "tool_call_start", id: event.content_block.id, name: event.content_block.name });
          });
          return toResponse(await stream.finalMessage(), request.model);
        } catch (error) {
          // With eager streaming a tool input can arrive as broken JSON. Asking again usually helps.
          const broken = !(error instanceof Anthropic.APIError) && error instanceof Error && /JSON/i.test(error.message);
          if (!broken || attempt >= 2 || ctx.signal.aborted) throw error;
          ctx.host.log("warn", `The model sent an invalid tool input, trying again: ${error.message}`);
        }
      }
    } catch (error) {
      throw explain(error);
    }
  },
});

function toResponse(message: Anthropic.Beta.Messages.BetaMessage, requested: string): ModelResponse {
  const parts = message.content.flatMap((block): MessagePart[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    if (block.type === "thinking") return block.thinking ? [{ type: "thinking", text: block.thinking }] : [];
    if (block.type === "tool_use") return [{ type: "tool_call", id: block.id, name: block.name, input: block.input }];
    return [];
  });
  const stopReason = STOP[message.stop_reason ?? "end_turn"] ?? "end";
  // A call in an unfinished answer may have a cut-off input, so it must not run.
  const usable = stopReason === "tool_calls" ? parts : parts.filter((part) => part.type !== "tool_call");
  const { usage } = message;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const details = message.stop_details as { category?: string | null; explanation?: string | null } | null;
  return {
    message: {
      role: "assistant",
      parts: usable,
      native: usable.length === parts.length ? { provider: "anthropic", model: message.model, content: message.content } : undefined,
    },
    stopReason,
    stopDetail:
      stopReason === "refusal"
        ? [`${requested} declined this request`, details?.category && `(${details.category})`, details?.explanation].filter(Boolean).join(" ")
        : stopReason === "error"
          ? "The model could not produce a valid tool call"
          : message.stop_reason === "model_context_window_exceeded"
            ? "The conversation is longer than the model's context window"
            : undefined,
    usage: { inputTokens: usage.input_tokens + cacheRead + cacheWrite, outputTokens: usage.output_tokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite },
  };
}

export default definePlugin({ providers: [anthropic] });
