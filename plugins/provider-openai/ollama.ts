import type { MessagePart, ModelDelta, ModelInfo, ModelMessage, ModelRequest, ModelResponse } from "@common/sdk";
import { fail, lines, send } from "./http.ts";

/**
 * Ollama's own API. Its OpenAI-compatible API cannot set the context size, and then Ollama cuts
 * long conversations without an error.
 */
export async function ollamaModels(url: string, context: number): Promise<ModelInfo[]> {
  const options = { name: "Ollama", local: true };
  const { models } = (await (await send(`${url}/api/tags`, options)).json()) as { models: { name: string }[] };
  return Promise.all(
    models.map(async ({ name }) => {
      const details = (await (await send(`${url}/api/show`, { ...options, body: { model: name } })).json()) as { capabilities?: string[]; model_info?: Record<string, unknown> };
      const limit = Number(Object.entries(details.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1]) || context;
      const capabilities = details.capabilities ?? [];
      return {
        id: name,
        name,
        contextWindow: Math.min(limit, context),
        maxOutput: Math.floor(Math.min(limit, context) / 4),
        supportsTools: capabilities.includes("tools"),
        supportsImages: capabilities.includes("vision"),
        reasoning: (capabilities.includes("thinking") ? ["off", "medium"] : ["off"]) as ModelInfo["reasoning"],
        local: true,
      };
    }),
  );
}

function toMessages(message: ModelMessage): object[] {
  const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  if (message.role === "assistant") {
    const calls = message.parts.flatMap((part) => (part.type === "tool_call" ? [{ function: { name: part.name, arguments: part.input ?? {} } }] : []));
    return [{ role: "assistant", content: text, ...(calls.length ? { tool_calls: calls } : {}) }];
  }
  const out: object[] = message.parts.flatMap((part) => {
    if (part.type !== "tool_result") return [];
    const images = part.content.flatMap((item) => (item.type === "image" ? [item.data] : []));
    return [{ role: "tool", tool_name: part.name, content: part.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"), ...(images.length ? { images } : {}) }];
  });
  const images = message.parts.flatMap((part) => (part.type === "image" ? [part.data] : []));
  if (text || images.length) out.push({ role: "user", content: text, ...(images.length ? { images } : {}) });
  return out;
}

interface Chunk {
  error?: string;
  message?: { content?: string; thinking?: string; tool_calls?: { function: { name: string; arguments: unknown } }[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

export async function streamOllama(url: string, context: number, request: ModelRequest, onDelta: (delta: ModelDelta) => void, signal: AbortSignal): Promise<ModelResponse> {
  const info = (await ollamaModels(url, context)).find((model) => model.id === request.model);
  const response = await send(`${url}/api/chat`, {
    name: "Ollama",
    local: true,
    signal,
    body: {
      model: request.model,
      stream: true,
      messages: [{ role: "system", content: request.system }, ...request.messages.flatMap(toMessages)],
      tools: request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
      ...(info?.reasoning.includes("medium") ? { think: request.reasoning !== "off" } : {}),
      options: { num_ctx: info?.contextWindow ?? context, ...(request.maxOutputTokens ? { num_predict: request.maxOutputTokens } : {}) },
    },
  });
  let text = "";
  let thinking = "";
  let last: Chunk | null = null;
  const calls: MessagePart[] = [];
  for await (const line of lines(response)) {
    if (!line.trim()) continue;
    const chunk = JSON.parse(line) as Chunk;
    if (chunk.error) throw fail("provider_failed", chunk.error);
    if (chunk.message?.thinking) {
      thinking += chunk.message.thinking;
      onDelta({ type: "thinking", text: chunk.message.thinking });
    }
    if (chunk.message?.content) {
      text += chunk.message.content;
      onDelta({ type: "text", text: chunk.message.content });
    }
    for (const call of chunk.message?.tool_calls ?? []) {
      const id = `call_${crypto.randomUUID()}`;
      calls.push({ type: "tool_call", id, name: call.function.name, input: call.function.arguments });
      onDelta({ type: "tool_call_start", id, name: call.function.name });
    }
    if (chunk.done) last = chunk;
  }
  if (!last) throw fail("connection_failed", "Ollama ended the answer early");
  return {
    message: { role: "assistant", parts: [...(thinking ? [{ type: "thinking" as const, text: thinking }] : []), ...(text ? [{ type: "text" as const, text }] : []), ...calls] },
    stopReason: calls.length ? "tool_calls" : last.done_reason === "length" ? "max_tokens" : "end",
    usage: { inputTokens: last.prompt_eval_count ?? 0, outputTokens: last.eval_count ?? 0 },
  };
}
