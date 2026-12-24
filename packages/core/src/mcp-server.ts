import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { API_VERSION } from "@common/sdk";
import type { Common } from "./common.ts";
import { resultText } from "./tools.ts";

/**
 * Offers Common's tools to other AI clients over MCP. The same permission policy applies, so a
 * client that cannot ask the user gets a refusal that explains which setting is missing.
 */
export async function serveMcp(common: Common): Promise<void> {
  const server = new Server({ name: "common", version: API_VERSION }, { capabilities: { tools: { listChanged: true } }, instructions: "Common operates game engines. Start with engine_project_inspect. Tools that are not listed can be found with tools_search and called with tool_use." });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: common.tools
      .list()
      .filter((tool) => tool.core)
      .map((tool) => ({
        name: tool.id,
        title: tool.title,
        description: tool.description,
        inputSchema: { type: "object" as const, ...tool.inputSchema },
        annotations: { readOnlyHint: tool.effects.every((effect) => effect === "read") && tool.id !== "tool_use", destructiveHint: tool.effects.includes("destructive"), openWorldHint: tool.effects.includes("network") },
      })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await common.tools.call({ tool: request.params.name, input: request.params.arguments ?? {}, origin: "mcp", signal: extra.signal });
    return {
      isError: !result.ok,
      content: [{ type: "text" as const, text: resultText(result) }, ...(result.content ?? []).flatMap((part) => (part.type === "image" ? [{ type: "image" as const, mimeType: part.mimeType, data: part.data }] : []))],
    };
  });
  common.events.on(["project.opened", "project.closed", "plugins.changed"], () => void server.sendToolListChanged().catch(() => {}));
  await server.connect(new StdioServerTransport());
  await new Promise<void>((resolve) => {
    server.onclose = resolve;
    process.stdin.on("end", resolve);
  });
}
