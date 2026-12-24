/**
 * Entry point of the Node plugin host process: `node host.ts <plugin main>`.
 * Common starts it with Node's permission model, so file, process and network access that the
 * manifest does not declare fails inside the plugin process as well as at the host API.
 */
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import type { PluginModule } from "./index.ts";
import { streamPeer } from "./rpc.ts";
import { servePlugin } from "./runtime.ts";

const main = process.argv[2];
if (!main) {
  process.stderr.write("Usage: node host.ts <plugin main>\n");
  process.exit(2);
}

// Plugins import "@common/sdk" without installing it: they always get the SDK Common ships.
const sdk = new URL(import.meta.url.endsWith(".ts") ? "./index.ts" : "./index.js", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@common/sdk") return { url: sdk, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// stdout carries the protocol. Anything a plugin prints goes to the log instead.
for (const method of ["log", "info", "debug", "warn"] as const) console[method] = (...args: unknown[]) => console.error(...args);

const allowed = process.env.COMMON_PLUGIN_NETWORK ? (JSON.parse(process.env.COMMON_PLUGIN_NETWORK) as string[]) : null;
if (allowed && !allowed.includes("*")) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const ok = allowed.some((host) => url.hostname === host || (host.startsWith("*.") && url.hostname.endsWith(host.slice(1))));
    if (!ok) return Promise.reject(new Error(`Network access to ${url.hostname} is not declared in the plugin manifest`));
    return original(input, init);
  };
}

const peer = streamPeer(process.stdin, process.stdout);
process.stdin.on("end", () => process.exit(0));
process.on("uncaughtException", (error) => {
  process.stderr.write(`Uncaught: ${error.stack ?? error.message}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`Unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
});

const loaded = (await import(pathToFileURL(main).href)) as { default?: PluginModule };
if (!loaded.default || typeof loaded.default !== "object") {
  process.stderr.write(`${main} must default-export a plugin created with definePlugin()\n`);
  process.exit(3);
}
servePlugin(loaded.default, peer, () => process.exit(0));
