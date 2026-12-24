import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export class CommonError extends Error {
  code: string;
  hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "CommonError";
    this.code = code;
    this.hint = hint;
  }
}

/** Per-user folder for plugins, settings and caches. */
export function defaultHome(): string {
  if (process.env.COMMON_HOME) return path.resolve(process.env.COMMON_HOME);
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "Common");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Common");
  return path.join(process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"), "common");
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
}

export async function writeAtomic(file: string, content: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(temporary, content);
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(temporary, file);
      return;
    } catch (error) {
      // Windows refuses the rename while a virus scanner or editor holds the target open.
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  let source: string;
  try {
    source = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(source) as T;
  } catch (error) {
    throw new CommonError("corrupt_file", `${file} is not valid JSON: ${(error as Error).message}`, "Fix or delete the file, then try again.");
  }
}

/** A JSON file held in memory, with writes applied in order. */
export class JsonStore<T> {
  #file: string;
  #value: T;
  #writes: Promise<void> = Promise.resolve();

  private constructor(file: string, value: T) {
    this.#file = file;
    this.#value = value;
  }

  static async open<T>(file: string, fallback: T): Promise<JsonStore<T>> {
    return new JsonStore(file, await readJson(file, fallback));
  }

  get value(): T {
    return this.#value;
  }

  update(change: (value: T) => T | void): Promise<void> {
    const next = change(this.#value);
    if (next !== undefined) this.#value = next as T;
    const content = JSON.stringify(this.#value, null, 2);
    this.#writes = this.#writes.catch(() => {}).then(() => writeAtomic(this.#file, content));
    return this.#writes;
  }
}

/** Runs tasks one at a time in call order. */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve();
  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task);
    this.#tail = result.catch(() => {});
    return result;
  }
}

/** Supports `*`, `**`, `?` and `{a,b}`. Paths use "/". Dotfiles match like any other file. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "{") {
      out += "(?:";
      depth++;
    } else if (char === "}" && depth) {
      out += ")";
      depth--;
    } else if (char === "," && depth) out += "|";
    else out += char.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, process.platform === "linux" ? "" : "i");
}

export type PathFilter = (relative: string) => boolean;

/** Matches a path when a glob covers it or one of its parent folders. "Library/" means the folder and its content. */
export function pathFilter(globs: string[]): PathFilter {
  const expressions = globs.map((glob) => {
    const trimmed = glob.replace(/\/+$/, "");
    const base = globToRegExp(trimmed.includes("/") ? trimmed.replace(/^\.?\//, "") : `**/${trimmed}`);
    return new RegExp(base.source.replace(/\$/, "(?:/.*)?$"), base.flags);
  });
  return (relative) => expressions.some((expression) => expression.test(relative));
}

export interface WalkEntry {
  path: string;
  type: "file" | "directory";
}

/** Relative paths with "/". Does not follow links, so a linked folder cannot leak content from outside. */
export async function* walk(root: string, ignore: PathFilter = () => false, base = ""): AsyncGenerator<WalkEntry> {
  let entries;
  try {
    entries = await fs.readdir(path.join(root, base), { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM") return;
    throw error;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const relative = base ? `${base}/${entry.name}` : entry.name;
    if (ignore(relative)) continue;
    if (entry.isDirectory()) {
      yield { path: relative, type: "directory" };
      yield* walk(root, ignore, relative);
    } else if (entry.isFile()) yield { path: relative, type: "file" };
  }
}

export function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * Resolves a project-relative path and refuses anything that leaves the root, including through
 * links in a folder that already exists.
 */
export async function resolveInside(root: string, relative: string): Promise<string> {
  const target = path.resolve(root, relative);
  const refuse = () => new CommonError("path_outside_project", `${relative} is outside the project`);
  if (!isInside(root, target)) throw refuse();
  const realRoot = await fs.realpath(root);
  let existing = target;
  while (!existsSync(existing)) existing = path.dirname(existing);
  if (!isInside(realRoot, await fs.realpath(existing))) throw refuse();
  return target;
}

/** Absolute path of an executable on PATH, or null. */
export function which(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (path.isAbsolute(command)) return existsSync(command) ? command : null;
  const extensions = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""];
  const separator = process.platform === "win32" ? ";" : ":";
  for (const folder of (env.PATH ?? env.Path ?? "").split(separator)) {
    if (!folder) continue;
    for (const extension of extensions) {
      const candidate = path.join(folder, command + extension.toLowerCase());
      // An extensionless match on Windows is a Unix script that cannot be started.
      if (process.platform === "win32" && !path.extname(candidate)) continue;
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function truncateMiddle(value: string, max: number): string {
  if (value.length <= max) return value;
  const half = Math.floor((max - 60) / 2);
  return `${value.slice(0, half)}\n... ${value.length - half * 2} characters omitted ...\n${value.slice(-half)}`;
}
