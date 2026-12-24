import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { EventBus } from "./events.ts";
import { CommonError, Mutex, newId, pathFilter, readJson, resolveInside, walk, writeAtomic } from "./util.ts";
import type { PathFilter } from "./util.ts";

/** Content hash, size and modification time of one file. */
type FileState = [hash: string, size: number, mtimeMs: number];
type Manifest = Record<string, FileState>;

export interface CheckpointInfo {
  id: string;
  label: string;
  createdAt: string;
  /** Who made the change. */
  origin: "agent" | "human" | "external" | "system";
  sessionId?: string;
  tool?: string;
  changed: FileChange[];
  /** Set by undo: the checkpoint whose state came back. The next undo goes on from there. */
  undoneTo?: string;
}

interface Checkpoint extends CheckpointInfo {
  files: Manifest;
}

export interface FileChange {
  path: string;
  kind: "added" | "modified" | "deleted";
}

export interface FileDiff extends FileChange {
  binary: boolean;
  before: string | null;
  after: string | null;
}

export interface ChangeMeta {
  origin: CheckpointInfo["origin"];
  sessionId?: string;
  tool?: string;
  undoneTo?: string;
}

/** Files above this size are noticed but their content is not kept. */
const MAX_BLOB = 512 * 1024 * 1024;
const MAX_CHECKPOINTS = 300;
const MAX_TEXT = 2 * 1024 * 1024;
const LARGE = "large:";

const ALWAYS_IGNORE = [".common/history", ".common/sessions", ".common/captures", ".common/local.json", ".git/", ".svn/", ".hg/", "node_modules/", ".DS_Store", "Thumbs.db"];

/**
 * Content-addressed file history for one project. It works on any project, with or without Git,
 * and never touches the user's repository. Every agent change is a checkpoint that can be
 * inspected, rejected per file or rolled back.
 */
export class History {
  readonly root: string;
  #dir: string;
  #ignore: PathFilter;
  #events: EventBus;
  /** State of the project after the last scan. */
  #index: Manifest = {};
  /** State the human has accepted. The difference to the index is what awaits review. */
  #accepted: Manifest = {};
  #log: CheckpointInfo[] = [];
  #lock = new Mutex();
  /** Paths announced by host file writes during the current transaction. */
  #touched: Set<string> | null = null;
  /** The outermost transaction. Its own earlier writes must not count as changes from outside. */
  #open: { full: boolean; written: Set<string> } | null = null;

  private constructor(root: string, ignore: string[], events: EventBus) {
    this.root = root;
    this.#dir = path.join(root, ".common", "history");
    this.#ignore = pathFilter([...ALWAYS_IGNORE, ...ignore]);
    this.#events = events;
  }

  static async open(root: string, ignore: string[], events: EventBus): Promise<History> {
    const history = new History(root, ignore, events);
    history.#index = await readJson(path.join(history.#dir, "index.json"), {});
    history.#log = await readJson(path.join(history.#dir, "log.json"), []);
    const accepted = await readJson<Manifest | null>(path.join(history.#dir, "accepted.json"), null);
    const first = accepted === null;
    history.#accepted = accepted ?? {};
    if (first) {
      await history.#scan();
      history.#accepted = { ...history.#index };
      await history.#record("Project opened", { origin: "system" }, []);
    } else await history.syncExternal();
    return history;
  }

  ignored(relative: string): boolean {
    return this.#ignore(relative);
  }

  get filter(): PathFilter {
    return this.#ignore;
  }

  // -- Recording --------------------------------------------------------------------------------

  /** Attributes changes made outside Common to the human, so they do not show up as agent work. */
  syncExternal(paths?: string[]): Promise<void> {
    return this.#lock.run(() => this.#syncExternal(paths));
  }

  async #syncExternal(paths?: string[]): Promise<void> {
    const pending = new Set(this.#pendingPaths());
    const changed = await this.#scan(paths);
    if (!changed.length) return;
    for (const change of changed) if (!pending.has(change.path)) this.#accept(change.path);
    await this.#record("Changed outside Common", { origin: "external" }, changed);
  }

  /**
   * Runs work that changes files and records the result as one checkpoint. `full` scans the whole
   * project, for work that starts processes. Otherwise only paths passed to `touch` are examined.
   */
  async transaction<T>(label: string, meta: ChangeMeta, full: boolean, work: () => Promise<T>): Promise<{ result: T; changes: FileChange[]; checkpoint: string | null }> {
    const outermost = !this.#open;
    if (full && !this.#open?.full) {
      const own = [...(this.#open?.written ?? [])];
      if (own.length) {
        await this.#lock.run(async () => {
          const found = await this.#scan(own);
          if (found.length) await this.#record(label, meta, found);
        });
      }
      await this.syncExternal();
    }
    const open = (this.#open ??= { full: false, written: new Set() });
    open.full ||= full;
    const outer = this.#touched;
    const touched = (this.#touched = new Set<string>());
    let result: T;
    try {
      result = await work();
    } finally {
      this.#touched = outer;
      if (outer) for (const item of touched) outer.add(item);
      if (outermost) this.#open = null;
    }
    const { changes, checkpoint } = await this.#lock.run(async () => {
      const found = await this.#scan(full ? undefined : [...touched]);
      return { changes: found, checkpoint: found.length ? await this.#record(label, meta, found) : null };
    });
    return { result, changes, checkpoint };
  }

  /** Undoes everything a failed transaction left behind. */
  async revertTo(changes: FileChange[], checkpoint: string): Promise<void> {
    const position = this.#log.findIndex((entry) => entry.id === checkpoint);
    const before = this.#log[position - 1];
    if (before) await this.restore(before.id, changes.map((change) => change.path));
  }

  /** Must be called before a host file write, so the earlier content is safe. */
  async touch(relative: string): Promise<void> {
    if (!this.#open?.full && !this.#open?.written.has(relative)) await this.syncExternal([relative]);
    this.#open?.written.add(relative);
    this.#touched?.add(relative);
  }

  /** Announces a file that the current transaction creates. */
  async touchNew(relative: string): Promise<void> {
    this.#open?.written.add(relative);
    this.#touched?.add(relative);
  }

  /** Records an edit the human made inside Common. Files that await review stay in review. */
  async recordHuman(relative: string, label: string): Promise<void> {
    await this.#lock.run(async () => {
      const pending = new Set(this.#pendingPaths());
      const changed = await this.#scan([relative]);
      if (!changed.length) return;
      for (const change of changed) if (!pending.has(change.path)) this.#accept(change.path);
      await this.#record(label, { origin: "human" }, changed);
    });
  }

  // -- Review -----------------------------------------------------------------------------------

  #accept(relative: string): void {
    const state = this.#index[relative];
    if (state) this.#accepted[relative] = state;
    else delete this.#accepted[relative];
  }

  #pendingPaths(): string[] {
    return compare(this.#accepted, this.#index).map((change) => change.path);
  }

  pending(): FileChange[] {
    return compare(this.#accepted, this.#index);
  }

  async accept(paths?: string[]): Promise<void> {
    await this.#lock.run(async () => {
      for (const item of paths ?? this.#pendingPaths()) this.#accept(item);
      await this.#save();
    });
    this.#events.emit("review.changed", { pending: this.pending() });
  }

  /** Puts files back to the state the human last accepted. */
  async reject(paths?: string[]): Promise<FileChange[]> {
    const selected = paths ?? this.#pendingPaths();
    return this.#apply(this.#accepted, selected, `Rejected ${selected.length} file${selected.length === 1 ? "" : "s"}`);
  }

  // -- Reading ----------------------------------------------------------------------------------

  list(limit = 100): CheckpointInfo[] {
    return this.#log.slice(-limit).reverse();
  }

  /** Content of a pending file before and after. */
  async pendingDiff(relative: string): Promise<FileDiff> {
    return this.#fileDiff(relative, this.#accepted[relative], this.#index[relative]);
  }

  async checkpointDiff(id: string): Promise<FileDiff[]> {
    const position = this.#log.findIndex((entry) => entry.id === id);
    if (position < 0) throw new CommonError("unknown_checkpoint", `There is no checkpoint ${id}`);
    const after = await this.#load(id);
    const previous = this.#log[position - 1];
    const before = previous ? (await this.#load(previous.id)).files : {};
    return Promise.all(after.changed.map((change) => this.#fileDiff(change.path, before[change.path], after.files[change.path])));
  }

  async #fileDiff(relative: string, before?: FileState, after?: FileState): Promise<FileDiff> {
    const read = async (state?: FileState): Promise<{ text: string | null; binary: boolean }> => {
      if (!state) return { text: null, binary: false };
      if (state[0].startsWith(LARGE) || state[1] > MAX_TEXT) return { text: null, binary: true };
      const content = await fs.readFile(this.#blob(state[0]));
      return content.includes(0) ? { text: null, binary: true } : { text: content.toString("utf8"), binary: false };
    };
    const [old, current] = await Promise.all([read(before), read(after)]);
    return { path: relative, kind: !before ? "added" : !after ? "deleted" : "modified", binary: old.binary || current.binary, before: old.text, after: current.text };
  }

  /** Raw content of a file as accepted ("before") or on disk at the last scan ("after"). For image comparison. */
  async content(relative: string, side: "before" | "after"): Promise<Buffer | null> {
    const state = (side === "before" ? this.#accepted : this.#index)[relative];
    if (!state || state[0].startsWith(LARGE)) return null;
    return fs.readFile(this.#blob(state[0]));
  }

  // -- Restoring --------------------------------------------------------------------------------

  /** Returns the project, or some paths, to a checkpoint. The restore is itself a checkpoint, so it can be undone. */
  async restore(id: string, paths?: string[]): Promise<FileChange[]> {
    const checkpoint = await this.#load(id);
    return this.#apply(checkpoint.files, paths, `Restored "${checkpoint.label}"`);
  }

  /** Reverts the last change. Called again, it goes one change further back. */
  async undo(): Promise<FileChange[]> {
    await this.syncExternal();
    const last = this.#log.at(-1);
    const position = last?.undoneTo ? this.#log.findIndex((entry) => entry.id === last.undoneTo) : this.#log.length - 1;
    const previous = this.#log[position - 1];
    if (!previous) throw new CommonError("nothing_to_undo", "There is nothing to undo");
    return this.#apply((await this.#load(previous.id)).files, undefined, `Undid "${this.#log[position]!.label}"`, previous.id);
  }

  async #apply(goal: Manifest, paths: string[] | undefined, label: string, undoneTo?: string): Promise<FileChange[]> {
    const changes = await this.#lock.run(async () => {
      await this.#syncExternal();
      const pending = new Set(this.#pendingPaths());
      const wanted = paths ? new Set(paths) : null;
      const changes = compare(this.#index, goal).filter((change) => !wanted || wanted.has(change.path));
      const lost = changes.filter((change) => goal[change.path]?.[0].startsWith(LARGE)).map((change) => change.path);
      if (lost.length) throw new CommonError("content_not_kept", `Common did not keep the earlier content of very large files: ${lost.join(", ")}`, "Restore the other files by selecting them individually.");
      for (const change of changes) {
        const target = await resolveInside(this.root, change.path);
        const state = goal[change.path];
        if (!state) await fs.rm(target, { force: true });
        else {
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.copyFile(this.#blob(state[0]), target, constants.COPYFILE_FICLONE);
          // Blobs are read-only on some file systems after a clone.
          await fs.chmod(target, 0o644);
        }
      }
      const changed = await this.#scan(changes.map((change) => change.path));
      // The human chose this state. Only files with unreviewed AI work stay in review.
      for (const change of changed) if (!pending.has(change.path)) this.#accept(change.path);
      if (changed.length) await this.#record(label, { origin: "human", undoneTo }, changed);
      return changed;
    });
    this.#events.emit("files.changed", { changes, origin: "human" });
    return changes;
  }

  // -- Storage ----------------------------------------------------------------------------------

  #blob(hash: string): string {
    return path.join(this.#dir, "blobs", hash.slice(0, 2), hash);
  }

  /** Updates the index and stores new content. Returns what changed. */
  async #scan(paths?: string[]): Promise<FileChange[]> {
    const next: Manifest = paths ? { ...this.#index } : {};
    const visit = async (relative: string) => {
      const absolute = path.join(this.root, relative);
      let stat;
      try {
        stat = await fs.lstat(absolute);
      } catch {
        delete next[relative];
        return;
      }
      if (!stat.isFile()) return;
      const known = this.#index[relative];
      if (known && known[1] === stat.size && known[2] === stat.mtimeMs) {
        next[relative] = known;
        return;
      }
      try {
        next[relative] = [await this.#store(absolute, stat.size, stat.mtimeMs), stat.size, stat.mtimeMs];
      } catch (error) {
        // Engines lock files while they write them. Keep the old state and pick it up on the next scan.
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES" && code !== "ENOENT") throw error;
        if (known) next[relative] = known;
      }
    };
    if (paths) for (const item of paths) await (this.#ignore(item) ? undefined : visit(item));
    else {
      let batch: Promise<void>[] = [];
      for await (const entry of walk(this.root, this.#ignore)) {
        if (entry.type !== "file") continue;
        batch.push(visit(entry.path));
        if (batch.length >= 64) {
          await Promise.all(batch);
          batch = [];
        }
      }
      await Promise.all(batch);
    }
    const changes = compare(this.#index, next);
    this.#index = next;
    return changes;
  }

  async #store(absolute: string, size: number, mtimeMs: number): Promise<string> {
    if (size > MAX_BLOB) return `${LARGE}${size}:${mtimeMs}`;
    const hash = createHash("sha256");
    await pipeline(createReadStream(absolute), hash);
    const digest = hash.digest("hex");
    const blob = this.#blob(digest);
    if (!existsSync(blob)) {
      await fs.mkdir(path.dirname(blob), { recursive: true });
      const temporary = `${blob}.${newId("t")}`;
      await fs.copyFile(absolute, temporary, constants.COPYFILE_FICLONE);
      await fs.rename(temporary, blob);
    }
    return digest;
  }

  async #record(label: string, meta: ChangeMeta, changed: FileChange[]): Promise<string> {
    const info: CheckpointInfo = { id: newId("cp"), label, createdAt: new Date().toISOString(), ...meta, changed };
    await writeAtomic(path.join(this.#dir, "checkpoints", `${info.id}.json`), JSON.stringify({ ...info, files: this.#index } satisfies Checkpoint));
    this.#log.push(info);
    await this.#prune();
    await this.#save();
    this.#events.emit("checkpoint.created", info);
    this.#events.emit("review.changed", { pending: this.pending() });
    return info.id;
  }

  async #load(id: string): Promise<Checkpoint> {
    const checkpoint = await readJson<Checkpoint | null>(path.join(this.#dir, "checkpoints", `${path.basename(id)}.json`), null);
    if (!checkpoint) throw new CommonError("unknown_checkpoint", `There is no checkpoint ${id}`);
    return checkpoint;
  }

  async #save(): Promise<void> {
    await writeAtomic(path.join(this.#dir, "index.json"), JSON.stringify(this.#index));
    await writeAtomic(path.join(this.#dir, "accepted.json"), JSON.stringify(this.#accepted));
    await writeAtomic(path.join(this.#dir, "log.json"), JSON.stringify(this.#log));
  }

  async #prune(): Promise<void> {
    // Prune in batches: garbage collection reads every remaining checkpoint.
    if (this.#log.length < MAX_CHECKPOINTS + 50) return;
    const removed = this.#log.splice(0, this.#log.length - MAX_CHECKPOINTS);
    for (const entry of removed) await fs.rm(path.join(this.#dir, "checkpoints", `${entry.id}.json`), { force: true });
    const used = new Set<string>();
    for (const manifest of [this.#index, this.#accepted]) for (const state of Object.values(manifest)) used.add(state[0]);
    for (const entry of this.#log) for (const state of Object.values((await this.#load(entry.id)).files)) used.add(state[0]);
    const blobs = path.join(this.#dir, "blobs");
    for await (const entry of walk(blobs)) if (entry.type === "file" && !used.has(path.basename(entry.path))) await fs.rm(path.join(blobs, entry.path), { force: true });
  }
}

function compare(before: Manifest, after: Manifest): FileChange[] {
  const changes: FileChange[] = [];
  for (const [file, state] of Object.entries(after)) {
    const old = before[file];
    if (!old) changes.push({ path: file, kind: "added" });
    else if (old[0] !== state[0]) changes.push({ path: file, kind: "modified" });
  }
  for (const file of Object.keys(before)) if (!after[file]) changes.push({ path: file, kind: "deleted" });
  return changes.sort((a, b) => (a.path < b.path ? -1 : 1));
}
