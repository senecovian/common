import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { API_VERSION } from "@common/sdk";
import type { Diagnostic, PluginManifest } from "@common/sdk";
import schema from "@common/sdk/manifest.schema.json" with { type: "json" };
import semver from "semver";
import { validateSchema } from "./schema.ts";
import { CommonError, isInside } from "./util.ts";

export const MANIFEST_FILE = "common-plugin.json";

/** Structure, versions and file references. Returns problems instead of throwing, so the UI can list them all. */
export function checkManifest(manifest: PluginManifest, dir: string): Diagnostic[] {
  const problems: Diagnostic[] = [];
  const error = (message: string, hint?: string) => problems.push({ severity: "error", message, hint, file: MANIFEST_FILE, source: "manifest" });
  for (const message of validateSchema(schema, manifest)) error(message);
  if (problems.length) return problems;
  if (!semver.validRange(manifest.common)) error(`"common" is not a version range: ${manifest.common}`);
  else if (!semver.satisfies(API_VERSION, manifest.common)) {
    error(`This plugin needs plugin API ${manifest.common}, and this version of Common provides ${API_VERSION}`, "Update the plugin or Common.");
  }
  if (manifest.platforms && !manifest.platforms.includes(process.platform as "win32")) error(`This plugin does not support ${process.platform}`);
  const reference = (relative: string, what: string) => {
    const target = path.resolve(dir, relative);
    if (!isInside(dir, target)) error(`${what} points outside the plugin: ${relative}`);
    else if (!existsSync(target)) error(`${what} does not exist: ${relative}`);
  };
  if (manifest.runtime.type === "node") reference(manifest.runtime.main, "runtime.main");
  for (const panel of manifest.contributes?.panels ?? []) reference(panel.entry, `Panel "${panel.id}"`);
  for (const template of manifest.contributes?.templates ?? []) reference(template.path, `Template "${template.id}"`);
  for (const skill of manifest.contributes?.skills ?? []) reference(skill.replace(/\/\*$/, ""), "Skill folder");
  for (const tool of manifest.contributes?.tools ?? []) {
    if (tool.run.type === "command" && !tool.effects.includes("execute")) error(`Tool "${tool.id}" runs a command, so its effects must include "execute"`);
    if (tool.run.type === "http" && !tool.effects.includes("network")) error(`Tool "${tool.id}" uses the network, so its effects must include "network"`);
  }
  return problems;
}

export async function readManifest(dir: string): Promise<PluginManifest> {
  const file = path.join(dir, MANIFEST_FILE);
  let source: string;
  try {
    source = await fs.readFile(file, "utf8");
  } catch {
    throw new CommonError("not_a_plugin", `${dir} has no ${MANIFEST_FILE}`);
  }
  try {
    return JSON.parse(source) as PluginManifest;
  } catch (error) {
    throw new CommonError("invalid_manifest", `${file} is not valid JSON: ${(error as Error).message}`);
  }
}

/** Changes whenever the plugin could do more than the user agreed to. */
export function permissionKey(manifest: PluginManifest): string {
  const { runtime } = manifest;
  // Commands and addresses in declarative tools are capabilities too.
  const tools = (manifest.contributes?.tools ?? []).map((tool) => (tool.run.type === "command" ? tool.run.command : tool.run.url));
  return createHash("sha256").update(JSON.stringify([manifest.permissions ?? {}, runtime.type === "node" ? "node" : runtime, tools])).digest("hex");
}

/** The permissions in words, for the approval dialog. */
export function describePermissions(manifest: PluginManifest): { text: string; risk: "low" | "medium" | "high" }[] {
  const permissions = manifest.permissions ?? {};
  const out: { text: string; risk: "low" | "medium" | "high" }[] = [];
  if (permissions.files === "read") out.push({ text: "Read project files", risk: "low" });
  if (permissions.files === "write") out.push({ text: "Read and change project files. Changes can be undone.", risk: "medium" });
  for (const item of permissions.paths?.read ?? []) out.push(item === "*" ? { text: "Read any file on this computer", risk: "high" } : { text: `Read ${item}`, risk: "medium" });
  for (const item of permissions.paths?.write ?? []) out.push({ text: `Change files in ${item}. Common cannot undo this.`, risk: "high" });
  if (permissions.process?.length) {
    out.push(permissions.process.includes("*") ? { text: "Start any program", risk: "high" } : { text: `Start: ${permissions.process.map((item) => (item === "$engine" ? "installed game engines" : item)).join(", ")}`, risk: "medium" });
  }
  if (permissions.network?.length) out.push({ text: permissions.network.includes("*") ? "Connect to any network address" : `Connect to ${permissions.network.join(", ")}`, risk: "medium" });
  for (const secret of permissions.secrets ?? []) out.push({ text: `Use the stored credential "${secret}"`, risk: "medium" });
  if (permissions.tools) out.push({ text: "Use other tools, within your approval settings", risk: "medium" });
  if (permissions.bridge) out.push({ text: "Inspect and control running games", risk: "medium" });
  if (permissions.nativeProcess) out.push({ text: "Start programs without supervision. This removes most of the isolation.", risk: "high" });
  const { runtime } = manifest;
  if (runtime.type === "process" || (runtime.type === "mcp" && runtime.transport === "stdio")) out.push({ text: `Runs the program "${runtime.command}" with your user rights. Common cannot sandbox it.`, risk: "high" });
  if (runtime.type === "mcp" && runtime.transport === "http") out.push({ text: `Sends tool input to ${new URL(runtime.url).host}`, risk: "medium" });
  for (const tool of manifest.contributes?.tools ?? []) if (tool.run.type === "command") out.push({ text: `Tool "${tool.title}" runs "${tool.run.command}"`, risk: "medium" });
  return out;
}
