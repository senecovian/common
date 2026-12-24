import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseKeyValues } from "@common/sdk";
import type { EngineCallContext, KeyValues } from "@common/sdk";

export interface SteamApp {
  id: string;
  name: string;
  path: string;
  buildId: string;
}

export function child(entries: KeyValues, key: string): KeyValues {
  const value = entries.find((entry) => entry.key.toLowerCase() === key.toLowerCase())?.value;
  return Array.isArray(value) ? value : [];
}

export function field(entries: KeyValues, key: string): string | undefined {
  const value = entries.find((entry) => entry.key.toLowerCase() === key.toLowerCase())?.value;
  return typeof value === "string" ? value : undefined;
}

async function steamRoot(ctx: EngineCallContext): Promise<string | null> {
  const config = await ctx.host.config();
  const candidates = [config.steamPath as string | undefined];
  if (ctx.platform === "win32") {
    const query = await ctx.host.exec("reg", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"], { timeoutMs: 10_000 }).catch(() => null);
    candidates.push(/REG_SZ\s+(.+)/.exec(query?.stdout ?? "")?.[1]?.trim(), "C:\\Program Files (x86)\\Steam");
  } else if (ctx.platform === "darwin") candidates.push(path.join(os.homedir(), "Library", "Application Support", "Steam"));
  else candidates.push(path.join(os.homedir(), ".steam", "steam"), path.join(os.homedir(), ".local", "share", "Steam"));
  for (const candidate of candidates) {
    if (candidate && (await fs.stat(path.join(candidate, "steamapps")).catch(() => null))) return path.resolve(candidate);
  }
  return null;
}

/** All installed Steam apps in every library folder. */
export async function steamApps(ctx: EngineCallContext): Promise<SteamApp[]> {
  const root = await steamRoot(ctx);
  if (!root) return [];
  // Steam writes the same folder with different letter case in different places.
  const real = (folder: string) => fs.realpath(folder).catch(() => path.resolve(folder));
  const libraries = new Set([await real(root)]);
  const list = await fs.readFile(path.join(root, "steamapps", "libraryfolders.vdf"), "utf8").catch(() => "");
  for (const { value } of child(parseKeyValues(list), "libraryfolders")) {
    const folder = Array.isArray(value) ? field(value, "path") : undefined;
    if (folder) libraries.add(await real(folder));
  }
  const apps: SteamApp[] = [];
  for (const library of libraries) {
    const folder = path.join(library, "steamapps");
    for (const name of await fs.readdir(folder).catch(() => [] as string[])) {
      if (!/^appmanifest_\d+\.acf$/.test(name)) continue;
      const state = child(parseKeyValues(await fs.readFile(path.join(folder, name), "utf8").catch(() => "")), "AppState");
      const directory = path.join(folder, "common", field(state, "installdir") ?? "");
      if (field(state, "installdir") && (await fs.stat(directory).catch(() => null))) apps.push({ id: field(state, "appid") ?? "", name: field(state, "name") ?? name, path: directory, buildId: field(state, "buildid") ?? "0" });
    }
  }
  return apps;
}

export function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}
