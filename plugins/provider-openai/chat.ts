import type { MessagePart, ModelDelta, ModelMessage, ModelRequest, ModelResponse, StopReason } from "@common/sdk";
import { fail, lines, parseInput, send } from "./http.ts";

export interface ChatEndpoint {
  provider: string;
  name: string;
  /** Up to and including /v1. */
  url: string;
  key: string | null;
  local?: boolean;
  /** How the service takes the reasoning level. */
  reasoning: "effort" | "openrouter" | "none";
  /** OpenAI replaced max_tokens. Other servers still expect it. */
  tokenLimit: "max_completion_tokens" | "max_tokens";
}

const imageUrl = (part: { mimeType: string; data: string }) => ({ type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } });

function toMessages(message: ModelMessage): object[] {
  if (message.role === "assistant") {
    const text = message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    const calls = message.parts.flatMap((part) => (part.type === "tool_call" ? [{ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.input ?? {}) } }] : []));
    return [{ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }];
  }
  const out: object[] = [];
  const content: object[] = [];
  for (const part of message.parts) {
    if (part.type === "tool_result") {
      const text = part.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
      const images = part.content.filter((item) => item.type === "image");
      out.push({ role: "tool", tool_call_id: part.id, content: text || (images.length ? "The image follows in the next message." : "(empty)") });
      // Tool messages can only hold text.
      for (const item of images) content.push({ type: "text", text: `Image from ${part.name}:` }, imageUrl(item));
    } else if (part.type === "text") content.push({ type: "text", text: part.text });
    else if (part.type === "image") content.push(imageUrl(part));
  }
  if (content.length) out.push({ role: "user", content });
  return out;
}

interface Chunk {
  error?: { message?: string };
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  choices?: {
    finish_reason?: string | null;
    delta?: { content?: string | null; refusal?: string | null; reasoning_content?: string | null; reasoning?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] };
  }[];
}

/** Chat Completions, the API that nearly every other service copies. */
export async function streamChat(endpoint: ChatEndpoint, request: ModelRequest, onDelta: (delta: ModelDelta) => void, signal: AbortSignal): Promise<ModelResponse> {
  const effort = request.reasoning === "max" ? "high" : request.reasoning;
  const response = await send(`${endpoint.url}/chat/completions`, {
    name: endpoint.name,
    key: endpoint.key,
    local: endpoint.local,
    signal,
    body: {
      model: request.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "system", content: request.system }, ...request.messages.flatMap(toMessages)],
      ...(request.tools.length ? { tools: request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })) } : {}),
      ...(request.maxOutputTokens ? { [endpoint.tokenLimit]: request.maxOutputTokens } : {}),
      ...(effort !== "off" && endpoint.reasoning === "effort" ? { reasoning_effort: effort } : {}),
      ...(effort !== "off" && endpoint.reasoning === "openrouter" ? { reasoning: { effort } } : {}),
    },
  });
  let text = "";
  let thinking = "";
  let refusal = "";
  let finish: string | null = null;
  let usage: Chunk["usage"];
  const calls: { id: string; name: string; arguments: string; announced?: boolean }[] = [];
  for await (const line of lines(response)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    const chunk = JSON.parse(data) as Chunk;
    if (chunk.error) throw fail("provider_failed", chunk.error.message ?? "The service reported an error");
    usage = chunk.usage ?? usage;
    const [choice] = chunk.choices ?? [];
    if (!choice) continue;
    finish = choice.finish_reason ?? finish;
    const { delta } = choice;
    if (delta?.content) {
      text += delta.content;
      onDelta({ type: "text", text: delta.content });
    }
    const thought = delta?.reasoning_content ?? delta?.reasoning;
    if (thought) {
      thinking += thought;
      onDelta({ type: "thinking", text: thought });
    }
    if (delta?.refusal) refusal += delta.refusal;
    for (const part of delta?.tool_calls ?? []) {
      const call = (calls[part.index ?? 0] ??= { id: "", name: "", arguments: "" });
      if (part.id) call.id = part.id;
      if (part.function?.name && !call.name) call.name = part.function.name;
      call.arguments += part.function?.arguments ?? "";
      if (call.name && !call.announced) {
        call.announced = true;
        call.id ||= `call_${crypto.randomUUID()}`;
        onDelta({ type: "tool_call_start", id: call.id, name: call.name });
      }
    }
  }
  if (finish === null) throw fail("connection_failed", `${endpoint.name} ended the answer early`);
  // Some servers report "stop" although the answer has tool calls.
  const complete = calls.filter((call) => call?.name);
  const stopReason: StopReason = refusal || finish === "content_filter" ? "refusal" : finish === "length" ? "max_tokens" : complete.length ? "tool_calls" : "end";
  const parts: MessagePart[] = [];
  if (thinking) parts.push({ type: "thinking", text: thinking });
  if (text) parts.push({ type: "text", text });
  if (stopReason === "tool_calls") for (const call of complete) parts.push({ type: "tool_call", id: call.id, name: call.name, ...parseInput(call.arguments) });
  return {
    message: { role: "assistant", parts },
    stopReason,
    stopDetail: stopReason === "refusal" ? refusal || "The service filtered the answer" : undefined,
    usage: { inputTokens: usage?.prompt_tokens ?? 0, outputTokens: usage?.completion_tokens ?? 0, cacheReadTokens: usage?.prompt_tokens_details?.cached_tokens },
  };
}
