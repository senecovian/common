import fs from "node:fs/promises";
import path from "node:path";
import type { EngineCallContext, EngineInstall, OpResult } from "@common/sdk";

interface Entry {
  symbol: string;
  kind: string;
  signature: string;
  description?: string;
}

interface Argument {
  name: string;
  type: string;
  default_value?: string;
}

interface Method {
  name: string;
  arguments?: Argument[];
  return_value?: { type: string };
  return_type?: string;
  description?: string;
  is_static?: boolean;
}

interface ApiClass {
  name: string;
  inherits?: string;
  brief_description?: string;
  description?: string;
  methods?: Method[];
  properties?: { name: string; type: string; description?: string }[];
  members?: { name: string; type: string; description?: string }[];
  signals?: { name: string; arguments?: Argument[]; description?: string }[];
  constants?: { name: string; value: unknown; description?: string }[];
  enums?: { name: string; values: { name: string; value: number; description?: string }[] }[];
}

const cache = new Map<string, Promise<Entry[]>>();

/** API index of one Godot version, taken from the engine binary itself. */
export function apiIndex(install: EngineInstall, ctx: EngineCallContext): Promise<Entry[]> {
  let index = cache.get(install.id);
  if (!index) {
    index = build(install, ctx);
    index.catch(() => cache.delete(install.id));
    cache.set(install.id, index);
  }
  return index;
}

async function build(install: EngineInstall, ctx: EngineCallContext): Promise<Entry[]> {
  const dir = path.join(ctx.dataDir, "api", `${install.version}${install.features?.includes("mono") ? "-mono" : ""}`);
  const file = path.join(dir, "extension_api.json");
  let source = await fs.readFile(file, "utf8").catch(() => null);
  if (!source) {
    await fs.mkdir(dir, { recursive: true });
    ctx.progress("Reading the engine's API");
    // Godot writes extension_api.json into the working directory.
    await ctx.host.exec(install.executable!, ["--headless", "--dump-extension-api-with-docs"], { cwd: dir, timeoutMs: 120_000 });
    source = await fs.readFile(file, "utf8").catch(() => null);
    if (!source) throw new Error(`Godot ${install.version} did not export its API`);
  }
  const api = JSON.parse(source) as { classes: ApiClass[]; builtin_classes: ApiClass[]; utility_functions: Method[]; global_enums: { name: string; values: { name: string; value: number; description?: string }[] }[] };
  const entries: Entry[] = [];
  const signature = (name: string, method: Method) => `${method.is_static ? "static " : ""}${name}(${(method.arguments ?? []).map((item) => `${item.name}: ${item.type}${item.default_value === undefined ? "" : ` = ${item.default_value}`}`).join(", ")}) -> ${method.return_value?.type ?? method.return_type ?? "void"}`;
  for (const item of [...api.classes, ...api.builtin_classes]) {
    entries.push({ symbol: item.name, kind: "class", signature: item.inherits ? `${item.name} extends ${item.inherits}` : item.name, description: item.brief_description || item.description });
    for (const method of item.methods ?? []) entries.push({ symbol: `${item.name}.${method.name}`, kind: "method", signature: signature(method.name, method), description: method.description });
    for (const property of item.properties ?? item.members ?? []) entries.push({ symbol: `${item.name}.${property.name}`, kind: "property", signature: `${property.name}: ${property.type}`, description: property.description });
    for (const signal of item.signals ?? []) entries.push({ symbol: `${item.name}.${signal.name}`, kind: "signal", signature: signature(signal.name, signal).replace(/ -> void$/, ""), description: signal.description });
    for (const constant of item.constants ?? []) entries.push({ symbol: `${item.name}.${constant.name}`, kind: "constant", signature: `${constant.name} = ${String(constant.value)}`, description: constant.description });
    for (const group of item.enums ?? []) for (const value of group.values) entries.push({ symbol: `${item.name}.${value.name}`, kind: `enum ${group.name}`, signature: `${value.name} = ${value.value}`, description: value.description });
  }
  for (const method of api.utility_functions) entries.push({ symbol: method.name, kind: "function", signature: signature(method.name, method), description: method.description });
  for (const group of api.global_enums) for (const value of group.values) entries.push({ symbol: value.name, kind: `enum ${group.name}`, signature: `${value.name} = ${value.value}`, description: value.description });
  return entries;
}

export async function lookup(symbol: string, limit: number, install: EngineInstall, ctx: EngineCallContext): Promise<OpResult> {
  const entries = await apiIndex(install, ctx);
  const wanted = symbol.trim().toLowerCase().replace(/\(.*\)$/, "").replace(/^@globalscope\./, "");
  const classes = new Map(entries.filter((entry) => entry.kind === "class").map((entry) => [entry.symbol.toLowerCase(), entry]));
  const exact = entries.filter((entry) => entry.symbol.toLowerCase() === wanted);
  if (!exact.length && wanted.includes(".")) {
    // A member can come from a base class: Player.position is Node2D.position.
    const [owner, member] = [wanted.slice(0, wanted.lastIndexOf(".")), wanted.slice(wanted.lastIndexOf(".") + 1)];
    for (let current = classes.get(owner); current; current = classes.get(/ extends (\w+)$/.exec(current.signature)?.[1]?.toLowerCase() ?? "")) {
      const inherited = entries.find((entry) => entry.symbol.toLowerCase() === `${current!.symbol.toLowerCase()}.${member}`);
      if (inherited) {
        exact.push({ ...inherited, symbol: `${classes.get(owner)!.symbol}.${inherited.symbol.split(".")[1]}`, signature: `${inherited.signature} (inherited from ${current.symbol})` });
        break;
      }
    }
  }
  const isClass = exact[0]?.kind === "class";
  const members = isClass ? entries.filter((entry) => entry.symbol.toLowerCase().startsWith(`${wanted}.`)) : [];
  const similar = exact.length ? [] : entries.filter((entry) => entry.symbol.toLowerCase().includes(wanted.split(".").at(-1)!)).sort((a, b) => a.symbol.length - b.symbol.length);
  const shorten = (entry: Entry): Entry => ({ ...entry, description: entry.description?.replace(/\s+/g, " ").slice(0, 600) });
  return {
    kind: "result",
    summary: exact.length ? undefined : `${symbol} does not exist in Godot ${install.version}. Similar names are listed.`,
    data: { version: install.version, matches: [...exact, ...similar.slice(0, limit)].map(shorten), members: members.slice(0, Math.max(limit, 80)).map((entry) => `${entry.kind} ${entry.signature}`), memberCount: isClass ? members.length : undefined },
  };
}
