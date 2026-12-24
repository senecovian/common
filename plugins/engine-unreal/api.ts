import fs from "node:fs/promises";
import path from "node:path";
import type { ApiEntry, ProjectRef } from "@common/sdk";

/**
 * Unreal writes a stub of its whole Python API into the project when the Python plugin runs with
 * developer mode, and Common asks for that file. It covers the reflected part of the engine API.
 */
export function stubPath(project: ProjectRef): string {
  return path.join(project.root, "Intermediate", "PythonStub", "unreal.py");
}

export async function pythonApi(file: string): Promise<ApiEntry[]> {
  const lines = (await fs.readFile(file, "utf8")).split(/\r?\n/);
  const entries: ApiEntry[] = [];
  let owner = "";
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const type = /^class (\w+)(?:\(([^)]*)\))?:/.exec(line);
    const member = !type && /^ {4}def (\w+)(\(.*)$/.exec(line);
    if (!type && !member) continue;
    if (type) owner = type[1]!;
    const description = documentation(lines, index + 1);
    if (type) entries.push({ symbol: owner, kind: "class", signature: type[2] ? `${owner}(${type[2]})` : owner, description });
    else if (member && !member[1]!.startsWith("_")) {
      const property = lines[index - 1]?.trim() === "@property";
      entries.push({ symbol: `${owner}.${member[1]}`, kind: property ? "property" : "method", signature: `${owner}.${member[1]}${property ? "" : member[2]!.replace(/:\s*(?:\.\.\.)?$/, "")}`, description });
    }
  }
  return entries;
}

function documentation(lines: string[], start: number): string | undefined {
  const first = lines[start]?.trim() ?? "";
  if (!/^r?"""/.test(first)) return undefined;
  const out: string[] = [first.replace(/^r?"""/, "")];
  for (let index = start + 1; index < Math.min(lines.length, start + 14) && !out.at(-1)!.includes('"""'); index++) out.push(lines[index]!.trim());
  return out.join(" ").split('"""')[0]!.replace(/\s+/g, " ").trim() || undefined;
}

export interface HeaderMatch {
  file: string;
  line: number;
  text: string;
}

/** Finds a C++ class and its members in the engine headers, for API that is not in the Python stub. */
export async function headerClass(engineRoot: string, name: string, member: string | undefined): Promise<HeaderMatch[]> {
  const wanted = new RegExp(`^\\s*(?:class|struct|enum class)\\s+(?:\\w+_API\\s+)?(${escape(name)}|[AUFEIST]${escape(name)})\\b(?!.*;\\s*$)`);
  const base = name.replace(/^[AUFEIST](?=[A-Z])/, "").toLowerCase();
  const matches: HeaderMatch[] = [];
  const files: string[] = [];
  // Unreal names headers after the class, so reading the matching files is enough and fast.
  const collect = async (folder: string, depth: number): Promise<void> => {
    if (depth > 9) return;
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) {
        if (!/^(Private|Intermediate|Binaries|ThirdParty|Content|Tests)$/.test(entry.name)) await collect(path.join(folder, entry.name), depth + 1);
      } else if (entry.name.toLowerCase() === `${base}.h`) files.push(path.join(folder, entry.name));
    }
  };
  await Promise.all([collect(path.join(engineRoot, "Engine", "Source", "Runtime"), 0), collect(path.join(engineRoot, "Engine", "Source", "Editor"), 0), collect(path.join(engineRoot, "Engine", "Plugins"), 0)]);
  for (const file of files) {
    const lines = (await fs.readFile(file, "utf8")).split(/\r?\n/);
    const start = lines.findIndex((line) => wanted.test(line));
    if (start < 0) continue;
    const place = (index: number): HeaderMatch => ({ file: path.relative(engineRoot, file).replaceAll("\\", "/"), line: index + 1, text: lines[index]!.trim() });
    if (!member) matches.push(place(start));
    const end = lines.findIndex((line, index) => index > start && /^\};/.test(line));
    const pattern = member ? new RegExp(`\\b${escape(member)}\\b`, "i") : /^\s+(?:virtual |static |inline |FORCEINLINE |UE_DEPRECATED.*)*(?:\w+_API )?[\w:<>*&, ]+\s\w+\(.*/;
    for (let index = start + 1; index < (end < 0 ? lines.length : end) && matches.length < 120; index++) {
      if (pattern.test(lines[index]!) && !/^\s*(?:\/\/|\*|\/\*)/.test(lines[index]!)) matches.push(place(index));
    }
  }
  return matches;
}

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
