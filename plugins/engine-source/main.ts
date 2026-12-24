import path from "node:path";
import { definePlugin, defineTool, failure, success } from "@common/sdk";
import { sbox, sboxTools } from "./sbox.ts";
import { source } from "./source.ts";
import { source2 } from "./source2.ts";

export default definePlugin({
  engines: [source, source2, sbox],
  tools: [
    ...sboxTools,
    defineTool<{ command: string }>({
      id: "source_console",
      title: "Send Source console command",
      description: "Send a console command to the running Source game, such as \"map start\", \"noclip\" or \"jpeg\". Read the answer with run_logs.",
      inputSchema: { type: "object", properties: { command: { type: "string", pattern: "^[^\\r\\n]+$" } }, required: ["command"], additionalProperties: false },
      effects: ["live", "execute"],
      engine: "source",
      async execute({ command }, ctx) {
        if (!ctx.install?.executable) return failure("engine_not_installed", "The game is not installed");
        const [name, ...args] = command.split(/\s+/);
        // -hijack hands the command to the instance that is already running.
        const result = await ctx.host.exec(ctx.install.executable, ["-game", ctx.project!.root, "-hijack", `+${name}`, ...args], { cwd: path.dirname(ctx.install.executable), timeoutMs: 15_000 });
        return result.timedOut ? failure("not_running", "The game did not take the command", "Start it with engine_game_run first.") : success(undefined, `Sent ${command}`);
      },
    }),
  ],
});
