import fs from "node:fs/promises";
import path from "node:path";
import type { FileEntry, SearchMatch } from "@common/sdk";
import type { History } from "./history.ts";
import { CommonError, globToRegExp, pathFilter, resolveInside, toPosix, walk, writeAtomic } from "./util.ts";

/** Files that usually hold credentials. AI and plugins cannot read them; the human can. */
const PROTECTED = pathFilter([".env", ".env.*", "*.pem", "*.pfx", "*.p12", "*.keystore", "*.jks", "id_rsa", "id_ed25519", ".npmrc", ".netrc", "credentials.json", "export_credentials.cfg"]);
const MAX_READ = 16 * 1024 * 1024;

/** File access inside one project. Every path is checked, and every write is undoable. */
export class ProjectFiles {
  readonly root: string;
  #history: History;

  constructor(root: string, history: History) {
    this.root = root;
    this.#history = history;
  }

  async #resolve(relative: string, guarded: boolean): Promise<string> {
    if (typeof relative !== "string" || !relative) throw new CommonError("invalid_input", "A path is required");
    const absolute = await resolveInside(this.root, relative);
    const normalized = this.normalize(absolute);
    if (guarded && PROTECTED(normalized)) throw new CommonError("protected_file", `${normalized} may contain credentials, so tools cannot access it`, "Ask the user to open the file themselves.");
    if (/^\.common(\/history|\/sessions|$)/.test(normalized)) throw new CommonError("protected_file", "Common's own records cannot be changed through file tools");
    return absolute;
  }

  normalize(value: string): string {
    return toPosix(path.relative(this.root, path.resolve(this.root, value)));
  }

  async readBuffer(relative: string, guarded = true): Promise<Buffer> {
    const absolute = await this.#resolve(relative, guarded);
    let stat;
    try {
      stat = await fs.stat(absolute);
    } catch {
      throw new CommonError("file_not_found", `${relative} does not exist`, "List files to find the right path.");
    }
    if (stat.isDirectory()) throw new CommonError("is_directory", `${relative} is a folder`);
    if (stat.size > MAX_READ) throw new CommonError("file_too_large", `${relative} is ${Math.round(stat.size / 1048576)} MB`, "Use an engine tool that understands the format.");
    return fs.readFile(absolute);
  }

  async read(relative: string, guarded = true): Promise<string> {
    const content = await this.readBuffer(relative, guarded);
    if (content.subarray(0, 8000).includes(0)) throw new CommonError("binary_file", `${relative} is a binary file`, "Use an engine tool that understands the format.");
    return content.toString("utf8");
  }

  async exists(relative: string): Promise<boolean> {
    const absolute = await resolveInside(this.root, relative);
    return fs.access(absolute).then(
      () => true,
      () => false,
    );
  }

  async write(relative: string, content: string | Uint8Array): Promise<void> {
    const absolute = await this.#resolve(relative, true);
    await this.#history.touch(this.normalize(absolute));
    await writeAtomic(absolute, content);
  }

  /** A save from the human's editor. */
  async writeHuman(relative: string, content: string | Uint8Array): Promise<void> {
    const absolute = await this.#resolve(relative, false);
    const normalized = this.normalize(absolute);
    await this.#history.syncExternal([normalized]);
    await writeAtomic(absolute, content);
    await this.#history.recordHuman(normalized, `Edited ${normalized}`);
  }

  async remove(relative: string): Promise<void> {
    const absolute = await this.#resolve(relative, true);
    if (absolute === this.root) throw new CommonError("invalid_input", "The project root cannot be removed");
    const stat = await fs.stat(absolute).catch(() => null);
    if (!stat) throw new CommonError("file_not_found", `${relative} does not exist`);
    for (const file of await this.#filesUnder(absolute, stat.isDirectory())) await this.#history.touch(file);
    await fs.rm(absolute, { recursive: true });
  }

  async move(from: string, to: string): Promise<void> {
    const source = await this.#resolve(from, true);
    const target = await this.#resolve(to, true);
    const stat = await fs.stat(source).catch(() => null);
    if (!stat) throw new CommonError("file_not_found", `${from} does not exist`);
    if (await this.exists(to)) throw new CommonError("already_exists", `${to} already exists`);
    const files = await this.#filesUnder(source, stat.isDirectory());
    for (const file of files) await this.#history.touch(file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(source, target);
    const [sourceRoot, targetRoot] = [this.normalize(source), this.normalize(target)];
    for (const file of files) await this.#history.touchNew(targetRoot + file.slice(sourceRoot.length));
  }

  async #filesUnder(absolute: string, directory: boolean): Promise<string[]> {
    const base = this.normalize(absolute);
    if (!directory) return [base];
    const files: string[] = [];
    for await (const entry of walk(absolute)) if (entry.type === "file") files.push(`${base}/${entry.path}`);
    return files;
  }

  async list(options: { glob?: string; limit?: number; directories?: boolean } = {}): Promise<FileEntry[]> {
    const expression = options.glob ? globToRegExp(options.glob.replace(/^\.\//, "")) : null;
    const entries: FileEntry[] = [];
    for await (const entry of walk(this.root, this.#history.filter)) {
      if (entry.type === "directory" && !options.directories) continue;
      if (expression && !expression.test(entry.path)) continue;
      const size = entry.type === "file" ? ((await fs.stat(path.join(this.root, entry.path)).catch(() => null))?.size ?? 0) : 0;
      entries.push({ path: entry.path, type: entry.type, size });
      if (entries.length >= (options.limit ?? 5000)) break;
    }
    return entries;
  }

  async search(options: { pattern: string; glob?: string; regex?: boolean; caseSensitive?: boolean; limit?: number }): Promise<SearchMatch[]> {
    let expression: RegExp;
    try {
      expression = new RegExp(options.regex ? options.pattern : options.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), options.caseSensitive ? "" : "i");
    } catch (error) {
      throw new CommonError("invalid_input", `Invalid regular expression: ${(error as Error).message}`);
    }
    const filter = options.glob ? globToRegExp(options.glob.includes("/") ? options.glob : `**/${options.glob}`) : null;
    const limit = options.limit ?? 200;
    const matches: SearchMatch[] = [];
    for await (const entry of walk(this.root, this.#history.filter)) {
      if (entry.type !== "file" || (filter && !filter.test(entry.path)) || PROTECTED(entry.path)) continue;
      const absolute = path.join(this.root, entry.path);
      const stat = await fs.stat(absolute).catch(() => null);
      if (!stat || stat.size > 2 * 1024 * 1024) continue;
      const content = await fs.readFile(absolute).catch(() => null);
      if (!content || content.subarray(0, 8000).includes(0)) continue;
      const lines = content.toString("utf8").split(/\r?\n/);
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!;
        if (!expression.test(line)) continue;
        matches.push({ path: entry.path, line: index + 1, text: line.length > 300 ? `${line.slice(0, 300)}...` : line });
        if (matches.length >= limit) return matches;
      }
    }
    return matches;
  }
}
