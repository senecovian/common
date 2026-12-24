import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CommonError, walk } from "./util.ts";

/** Folder with files that ship with Common: templates and bundled plugins. */
export function resourceDir(name: "templates" | "plugins"): string {
  if (process.env.COMMON_RESOURCES) return path.join(process.env.COMMON_RESOURCES, name);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const packaged = path.join(here, name);
  return existsSync(packaged) ? packaged : path.resolve(here, "..", "..", "..", name);
}

/** Files of a new plugin, filled in from a template. */
export async function scaffoldPlugin(input: { id: string; name: string; description: string; template?: string }): Promise<Record<string, string>> {
  if (!/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(input.id)) throw new CommonError("invalid_input", `"${input.id}" is not a valid plugin id. Use a form such as studio.level-tools.`);
  const template = path.basename(input.template ?? "node");
  const dir = path.join(resourceDir("templates"), `plugin-${template}`);
  if (!existsSync(dir)) throw new CommonError("not_found", `There is no plugin template "${template}"`);
  const prefix = input.id.split(".").at(-1)!.replaceAll("-", "_");
  // JSON.stringify without the quotes escapes the text for JSON and for string literals.
  const escape = (value: string) => JSON.stringify(value).slice(1, -1);
  const files: Record<string, string> = {};
  for await (const entry of walk(dir)) {
    if (entry.type !== "file") continue;
    const content = await fs.readFile(path.join(dir, entry.path), "utf8");
    files[entry.path] = content.replaceAll("__ID__", input.id).replaceAll("__NAME__", escape(input.name)).replaceAll("__DESCRIPTION__", escape(input.description)).replaceAll("__PREFIX__", prefix);
  }
  return files;
}
