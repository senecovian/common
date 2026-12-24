import fs from "node:fs/promises";
import path from "node:path";
import type { EngineInstall, ExecOptions, JsonObject, PluginManifest } from "@common/sdk";
import type { RpcPeer } from "@common/sdk/rpc";
import type { Bridge } from "./bridge.ts";
import type { EventBus } from "./events.ts";
import type { ProjectFiles } from "./files.ts";
import { cleanEnvironment, exec } from "./process.ts";
import type { Secrets } from "./secrets.ts";
import type { ToolRegistry } from "./tools.ts";
import { CommonError, globToRegExp, isInside, readJson, toPosix, which, writeAtomic } from "./util.ts";

export interface HostServices {
  home: string;
  events: EventBus;
  secrets: Secrets;
  bridge: Bridge;
  tools(): ToolRegistry;
  files(): ProjectFiles | null;
  installs(): EngineInstall[];
  config(pluginId: string): JsonObject;
}

/** Serves the host API to one plugin process and enforces the permissions in its manifest. */
export function registerHostApi(peer: RpcPeer, id: string, manifest: PluginManifest, services: HostServices): void {
  const permissions = manifest.permissions ?? {};
  const deny = (what: string, permission: string): never => {
    throw new CommonError("permission_denied", `${manifest.name} may not ${what}`, `Declare the permission "${permission}" in the plugin manifest.`);
  };
  const files = (access: "read" | "write"): ProjectFiles => {
    if (permissions.files !== "write" && !(access === "read" && permissions.files === "read")) deny(access === "read" ? "read project files" : "change project files", `files: ${access}`);
    const project = services.files();
    if (!project) throw new CommonError("no_project", "No project is open");
    return project;
  };
  const writable = (): ProjectFiles => {
    const project = files("write");
    // Writes outside a tool call would escape approval and checkpoints.
    if (!services.tools().currentCall(id)) throw new CommonError("permission_denied", "Project files can only be changed while a tool of this plugin runs");
    return project;
  };
  const storageFile = path.join(services.home, "plugin-data", id, "storage.json");

  peer
    .handle("host/log", ({ level, message }) => services.events.emit("plugin.log", { plugin: id, level, message: String(message) }))
    .handle("host/emit", ({ event, payload }) => services.events.emit(`plugin.${id}.${String(event)}`, payload))
    .handle("host/progress", ({ callId, message, fraction }) => services.tools().progress(callId, String(message), fraction))
    .handle("host/config", () => services.config(id))
    .handle("host/storage.get", async ({ key }) => (await readJson<JsonObject>(storageFile, {}))[key] ?? null)
    .handle("host/storage.set", async ({ key, value }) => {
      const all = await readJson<JsonObject>(storageFile, {});
      all[key] = value;
      await writeAtomic(storageFile, JSON.stringify(all));
    })
    .handle("host/secret", ({ name }) => (permissions.secrets?.includes(name) ? services.secrets.get(name) : deny(`use the credential "${name}"`, "secrets")))
    .handle("host/files.read", ({ path: file }) => files("read").read(file))
    .handle("host/files.readBase64", async ({ path: file }) => (await files("read").readBuffer(file)).toString("base64"))
    .handle("host/files.exists", ({ path: file }) => files("read").exists(file))
    .handle("host/files.list", (options) => files("read").list(options))
    .handle("host/files.search", (options) => files("read").search(options))
    .handle("host/files.write", ({ path: file, content }) => writable().write(file, content))
    .handle("host/files.writeBase64", ({ path: file, data }) => writable().write(file, Buffer.from(String(data), "base64")))
    .handle("host/files.remove", ({ path: file }) => writable().remove(file))
    .handle("host/files.move", ({ from, to }) => writable().move(from, to))
    .handle("host/exec", async ({ command, args, options }: { command: string; args: string[]; options?: ExecOptions }, signal) => {
      const program = await resolveProgram(command, permissions.process ?? [], services.installs());
      if (!program) return deny(`start ${command}`, "process");
      return exec(program, args.map(String), { ...options, env: cleanEnvironment(options?.env), cwd: options?.cwd ?? services.files()?.root, signal });
    })
    .handle("host/tools.call", ({ tool, input }, signal) => {
      if (!permissions.tools) deny("use other tools", "tools");
      const current = services.tools().currentCall(id);
      // The call keeps the origin of the person or agent behind it, but a plugin cannot act as the human.
      const origin = current && current.origin !== "human" ? current.origin : "plugin";
      return services.tools().call({ tool, input, origin, sessionId: current?.sessionId, parent: current?.callId, caller: id, signal });
    })
    .handle("host/bridge", ({ method, params }, signal) => (permissions.bridge ? services.bridge.call(method, params ?? {}, signal) : deny("control running games", "bridge")));
}

/** Absolute program path when the manifest allows it, otherwise null. */
async function resolveProgram(command: string, allowed: string[], installs: EngineInstall[]): Promise<string | null> {
  const hasPath = /[\\/]/.test(command);
  if (allowed.includes("$engine") && path.isAbsolute(command)) {
    // Real paths, so a link inside an engine folder cannot point somewhere else.
    const real = await fs.realpath(command).catch(() => null);
    for (const install of installs) {
      const root = await fs.realpath(install.path).catch(() => null);
      if (real && root && isInside(root, real)) return command;
    }
  }
  const name = path.basename(command).replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  // An entry such as "**/Godot*" allows programs by name wherever they are, for engine discovery.
  if (path.isAbsolute(command) && allowed.some((item) => item.startsWith("**/") && globToRegExp(item).test(toPosix(path.resolve(command))))) return command;
  if (hasPath) return allowed.includes("*") || allowed.some((item) => path.isAbsolute(item) && path.resolve(item) === path.resolve(command)) ? command : null;
  if (!allowed.includes("*") && !allowed.some((item) => item.toLowerCase() === name)) return null;
  return which(command) ?? command;
}
