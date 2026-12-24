import { definePlugin, defineProvider } from "@common/sdk";
import type { CallContext, ModelInfo, ProviderModule, ReasoningLevel } from "@common/sdk";
import { streamChat } from "./chat.ts";
import type { ChatEndpoint } from "./chat.ts";
import { fail, send } from "./http.ts";
import { ollamaModels, streamOllama } from "./ollama.ts";

const LEVELS: ReasoningLevel[] = ["off", "low", "medium", "high"];

async function setting(ctx: CallContext, name: string, fallback: string): Promise<string> {
  const value = (await ctx.host.config())[name];
  return (typeof value === "string" && value.trim() ? value.trim() : fallback).replace(/\/+$/, "");
}

/** A service that speaks Chat Completions. */
function chatProvider(descriptor: Omit<ProviderModule, "models" | "stream">, connect: (ctx: CallContext) => Promise<Omit<ChatEndpoint, "provider" | "name">>, models: (endpoint: ChatEndpoint, ctx: CallContext) => Promise<ModelInfo[]>): ProviderModule {
  const endpoint = async (ctx: CallContext): Promise<ChatEndpoint> => ({ provider: descriptor.id, name: descriptor.name, ...(await connect(ctx)) });
  return defineProvider({
    ...descriptor,
    models: async (ctx) => models(await endpoint(ctx), ctx),
    stream: async (request, onDelta, ctx) => streamChat(await endpoint(ctx), request, onDelta, ctx.signal),
  });
}

async function list<T>(endpoint: ChatEndpoint, url = `${endpoint.url}/models`): Promise<T[]> {
  return ((await (await send(url, endpoint)).json()) as { data: T[] }).data;
}

const openai = chatProvider(
  { id: "openai", name: "OpenAI", secret: "openai", docsUrl: "https://platform.openai.com/docs" },
  async (ctx) => ({ url: "https://api.openai.com/v1", key: await ctx.host.secret("openai"), reasoning: "effort", tokenLimit: "max_completion_tokens" }),
  async (endpoint) => {
    const models = await list<{ id: string }>(endpoint);
    return models
      .filter(({ id }) => /^(gpt-[4-9]|o\d|chatgpt)/.test(id) && !/(audio|realtime|transcribe|tts|image|search|instruct|embedding)/.test(id))
      .map(({ id }) => {
        const reasons = /^(o\d|gpt-[5-9])/.test(id) && !/chat/.test(id);
        // The list has no limits, so these are values that every model of the family supports.
        return { id, name: id, contextWindow: reasons ? 200_000 : 128_000, maxOutput: 16_000, supportsTools: true, supportsImages: true, reasoning: reasons ? LEVELS : (["off"] satisfies ReasoningLevel[]) };
      })
      .sort((a, b) => b.id.localeCompare(a.id));
  },
);

const openrouter = chatProvider(
  { id: "openrouter", name: "OpenRouter", secret: "openrouter", docsUrl: "https://openrouter.ai/docs" },
  async (ctx) => ({ url: "https://openrouter.ai/api/v1", key: await ctx.host.secret("openrouter"), reasoning: "openrouter", tokenLimit: "max_tokens" }),
  async (endpoint) =>
    (await list<{ id: string; name: string; context_length?: number; supported_parameters?: string[]; architecture?: { input_modalities?: string[] }; top_provider?: { max_completion_tokens?: number | null } }>(endpoint)).map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.context_length ?? 128_000,
      maxOutput: model.top_provider?.max_completion_tokens ?? 16_000,
      supportsTools: model.supported_parameters?.includes("tools") ?? false,
      supportsImages: model.architecture?.input_modalities?.includes("image") ?? false,
      reasoning: model.supported_parameters?.includes("reasoning") ? LEVELS : ["off"],
    })),
);

const lmstudio = chatProvider(
  { id: "lmstudio", name: "LM Studio", secretRequired: false, docsUrl: "https://lmstudio.ai/docs" },
  async (ctx) => ({ url: `${await setting(ctx, "lmStudioUrl", "http://127.0.0.1:1234")}/v1`, key: null, local: true, reasoning: "none", tokenLimit: "max_tokens" }),
  async (endpoint) =>
    (await list<{ id: string; type?: string; loaded_context_length?: number; max_context_length?: number; capabilities?: string[] }>(endpoint, `${endpoint.url.replace(/\/v1$/, "")}/api/v0/models`))
      .filter((model) => model.type !== "embeddings")
      .map((model) => {
        const contextWindow = model.loaded_context_length ?? Math.min(model.max_context_length ?? 8192, 32_768);
        return { id: model.id, name: model.id, contextWindow, maxOutput: Math.floor(contextWindow / 4), supportsTools: model.capabilities?.includes("tool_use") ?? false, supportsImages: model.type === "vlm", reasoning: ["off"], local: true };
      }),
);

const custom = chatProvider(
  { id: "custom", name: "Custom server", secret: "custom-ai", secretRequired: false },
  async (ctx) => {
    const url = await setting(ctx, "customUrl", "");
    if (!url) throw fail("not_configured", "No address is set for the custom server", 'Enter it in the settings of the plugin "OpenAI and compatible services".');
    return { url, key: await ctx.host.secret("custom-ai"), reasoning: "none", tokenLimit: "max_tokens" };
  },
  async (endpoint, ctx) => {
    const contextWindow = Number((await ctx.host.config()).customContext) || 128_000;
    return (await list<{ id: string }>(endpoint)).map(({ id }) => ({ id, name: id, contextWindow, maxOutput: Math.min(16_000, Math.floor(contextWindow / 4)), supportsTools: true, supportsImages: false, reasoning: ["off"] }));
  },
);

const ollamaOptions = async (ctx: CallContext) => ({ url: await setting(ctx, "ollamaUrl", "http://127.0.0.1:11434"), context: Number((await ctx.host.config()).ollamaContext) || 32_768 });

const ollama = defineProvider({
  id: "ollama",
  name: "Ollama",
  secretRequired: false,
  docsUrl: "https://docs.ollama.com",
  async models(ctx) {
    const { url, context } = await ollamaOptions(ctx);
    return ollamaModels(url, context);
  },
  async stream(request, onDelta, ctx) {
    const { url, context } = await ollamaOptions(ctx);
    return streamOllama(url, context, request, onDelta, ctx.signal);
  },
});

export default definePlugin({ providers: [openai, openrouter, ollama, lmstudio, custom] });
