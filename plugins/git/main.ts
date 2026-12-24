import { definePlugin, defineTool, failure, success, text } from "@common/sdk";
import type { CallContext, ToolResult } from "@common/sdk";

/** Large binary formats of games, kept in Git LFS. */
const BINARY = "png jpg jpeg tga psd tif tiff exr hdr dds bmp gif webp wav ogg mp3 flac fbx blend glb obj dae abc uasset umap ttf otf zip mp4 mov webm vtf mdl vtx vvd bsp unitypackage".split(" ");

const refName = { type: "string", pattern: "^(?!-)[^\\s~^:?*\\[\\\\]+$", maxLength: 200 };
const none = { type: "object", properties: {}, additionalProperties: false };

async function git(ctx: CallContext, args: string[], options: { ok?: number[]; timeoutMs?: number; input?: string } = {}): Promise<string> {
  // GIT_TERMINAL_PROMPT stops Git from waiting for a password that nobody can type.
  const result = await ctx.host.exec("git", ["-c", "core.quotepath=false", ...args], { cwd: ctx.project!.root, env: { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "", GIT_EDITOR: "true" }, timeoutMs: options.timeoutMs ?? 60_000, input: options.input });
  if (!(options.ok ?? [0]).includes(result.code ?? -1)) {
    const message = (result.stderr || result.stdout).trim().slice(-2000);
    const hint = /not a git repository/i.test(message)
      ? "Create one with git_init."
      : /user\.(name|email)|tell me who you are/i.test(message)
        ? 'Git needs a name and email once: git config --global user.name "..." and user.email "...".'
        : /could not read Username|Authentication failed|Permission denied/i.test(message)
          ? "Sign in to the Git server once in the terminal, for example with git push."
          : undefined;
    throw Object.assign(new Error(message || `git ${args[0]} failed`), { code: "git_failed", hint });
  }
  return result.stdout;
}

async function isRepository(ctx: CallContext): Promise<boolean> {
  const result = await ctx.host.exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: ctx.project!.root }).catch(() => null);
  return result?.code === 0 && result.stdout.trim() === "true";
}

const STATES: Record<string, string> = { M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", U: "conflicted", T: "type changed" };

async function status(ctx: CallContext): Promise<ToolResult> {
  if (!(await isRepository(ctx))) return success({ repository: false }, "The project has no Git repository yet");
  const output = await git(ctx, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]);
  const branch = { name: "", upstream: null as string | null, ahead: 0, behind: 0 };
  const files: { path: string; staged: string | null; unstaged: string | null; from?: string }[] = [];
  const records = output.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (record.startsWith("# branch.head ")) branch.name = record.slice(14);
    else if (record.startsWith("# branch.upstream ")) branch.upstream = record.slice(18);
    else if (record.startsWith("# branch.ab ")) [branch.ahead, branch.behind] = record.slice(12).split(" ").map((value) => Math.abs(Number(value))) as [number, number];
    else if (record.startsWith("? ")) files.push({ path: record.slice(2), staged: null, unstaged: "untracked" });
    else if (/^[12u] /.test(record)) {
      const fields = record.split(" ");
      const [x, y] = [...fields[1]!] as [string, string];
      // Type 1 has 8 fields before the path, type 2 has 9 and its old path follows, unmerged has 10.
      const path = fields.slice(record[0] === "1" ? 8 : record[0] === "2" ? 9 : 10).join(" ");
      const from = record[0] === "2" ? records[++index] : undefined;
      files.push({ path, staged: x === "." ? null : (STATES[x] ?? x), unstaged: y === "." ? null : (STATES[y] ?? y), from });
    }
  }
  return success({ repository: true, branch, files }, files.length ? `${files.length} changed files on ${branch.name}` : `Nothing to commit on ${branch.name}`);
}

export default definePlugin({
  tools: [
    defineTool({
      id: "git_status",
      title: "Git status",
      description: "Branch, distance to the remote, and changed files.",
      inputSchema: none,
      effects: ["read"],
      requiresProject: true,
      execute: (_input, ctx) => status(ctx),
    }),
    defineTool<{ paths?: string[]; staged?: boolean; from?: string; to?: string }>({
      id: "git_diff",
      title: "Git diff",
      description: "Text differences: of the working folder, of staged changes, or between two commits.",
      inputSchema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } }, staged: { type: "boolean", default: false }, from: { ...refName, description: "Commit or branch." }, to: { ...refName, description: "Commit or branch." } }, additionalProperties: false },
      effects: ["read"],
      requiresProject: true,
      async execute({ paths = [], staged, from, to }, ctx) {
        const output = await git(ctx, ["diff", "--no-ext-diff", "--no-textconv", ...(staged ? ["--cached"] : []), ...(from ? [from] : []), ...(to ? [to] : []), "--", ...paths]);
        return { ok: true, content: [text(output || "No differences.")] };
      },
    }),
    defineTool<{ limit?: number; path?: string }>({
      id: "git_log",
      title: "Git history",
      description: "Recent commits, newest first.",
      inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 500, default: 30 }, path: { type: "string", description: "Only commits that changed this path." } }, additionalProperties: false },
      effects: ["read"],
      requiresProject: true,
      async execute({ limit = 30, path }, ctx) {
        // Exit code 128 also means a repository without commits.
        const output = await git(ctx, ["log", `--max-count=${limit}`, "--format=%H%x1f%an%x1f%aI%x1f%D%x1f%s", ...(path ? ["--", path] : [])], { ok: [0, 128] });
        return success(output.split("\n").filter(Boolean).map((line) => {
          const [commit, author, date, refs, subject] = line.split("\x1f");
          return { commit, author, date, refs, subject };
        }));
      },
    }),
    defineTool<{ lfs?: boolean }>({
      id: "git_init",
      title: "Create Git repository",
      description: "Create a repository for the project and, when Git LFS is installed, store large asset types in it.",
      inputSchema: { type: "object", properties: { lfs: { type: "boolean", default: true } }, additionalProperties: false },
      effects: ["write", "execute"],
      requiresProject: true,
      preview: () => ({ summary: "Create a Git repository in the project folder", command: "git init -b main" }),
      async execute({ lfs = true }, ctx) {
        const top = await ctx.host.exec("git", ["rev-parse", "--show-toplevel"], { cwd: ctx.project!.root });
        if (top.code === 0) return failure("already_exists", `The project is already inside the repository ${top.stdout.trim()}`);
        await git(ctx, ["init", "-b", "main"]);
        const hasLfs = lfs && (await ctx.host.exec("git", ["lfs", "version"])).code === 0;
        if (hasLfs) await git(ctx, ["lfs", "install", "--local"]);
        if (!(await ctx.host.files.exists(".gitattributes"))) {
          const rules = hasLfs ? BINARY.map((type) => `*.${type} filter=lfs diff=lfs merge=lfs -text`) : BINARY.map((type) => `*.${type} binary`);
          await ctx.host.files.write(".gitattributes", `* text=auto\n${rules.join("\n")}\n`);
        }
        return success({ lfs: hasLfs }, `Created a repository${hasLfs ? " with Git LFS for assets" : lfs ? ". Git LFS is not installed, so large assets go into normal history" : ""}`);
      },
    }),
    defineTool<{ message: string; paths?: string[] }>({
      id: "git_commit",
      title: "Commit",
      description: "Commit the given paths, or all changes when no paths are given.",
      inputSchema: { type: "object", properties: { message: { type: "string", minLength: 1 }, paths: { type: "array", items: { type: "string" }, minItems: 1 } }, required: ["message"], additionalProperties: false },
      effects: ["execute"],
      requiresProject: true,
      timeoutMs: 600_000,
      async preview({ message, paths }, ctx) {
        const { data } = await status(ctx);
        const files = (data as { files?: { path: string }[] }).files ?? [];
        return { summary: `Commit ${paths ? paths.join(", ") : `all ${files.length} changed files`}\n\n${message}`, command: "git commit" };
      },
      async execute({ message, paths }, ctx) {
        await git(ctx, ["add", "--all", "--", ...(paths ?? ["."])], { timeoutMs: 600_000 });
        await git(ctx, ["commit", "--file=-", ...(paths ? ["--only", "--", ...paths] : [])], { input: message, timeoutMs: 600_000 });
        return success({ commit: (await git(ctx, ["rev-parse", "HEAD"])).trim() }, `Committed: ${message.split("\n")[0]}`);
      },
    }),
    defineTool({
      id: "git_branches",
      title: "List branches",
      description: "Local and remote branches.",
      inputSchema: none,
      effects: ["read"],
      requiresProject: true,
      async execute(_input, ctx) {
        const output = await git(ctx, ["branch", "--all", "--format=%(HEAD)%1f%(refname:short)%1f%(upstream:short)"]);
        return success(output.split("\n").filter(Boolean).map((line) => {
          const [head, name, upstream] = line.split("\x1f");
          return { name, upstream: upstream || null, current: head === "*" };
        }));
      },
    }),
    defineTool<{ name: string; create?: boolean }>({
      id: "git_switch",
      title: "Switch branch",
      description: "Switch to a branch, or create it from the current commit. Git refuses when that would overwrite uncommitted changes.",
      inputSchema: { type: "object", properties: { name: refName, create: { type: "boolean", default: false } }, required: ["name"], additionalProperties: false },
      effects: ["write", "execute"],
      requiresProject: true,
      preview: ({ name, create }) => ({ summary: `${create ? "Create and switch" : "Switch"} to the branch ${name}`, command: `git switch ${create ? "-c " : ""}${name}` }),
      async execute({ name, create }, ctx) {
        await git(ctx, ["switch", ...(create ? ["-c"] : []), name], { timeoutMs: 600_000 });
        return success(undefined, `Now on ${name}`);
      },
    }),
    defineTool({
      id: "git_pull",
      title: "Pull",
      description: "Get new commits from the remote. Only fast-forwards, so it never creates a merge by itself.",
      inputSchema: none,
      effects: ["write", "execute", "network"],
      requiresProject: true,
      timeoutMs: 1_800_000,
      preview: () => ({ summary: "Get new commits from the remote", command: "git pull --ff-only" }),
      async execute(_input, ctx) {
        return { ok: true, content: [text(await git(ctx, ["pull", "--ff-only"], { timeoutMs: 1_800_000 }))] };
      },
    }),
    defineTool<{ remote?: string }>({
      id: "git_push",
      title: "Push",
      description: "Upload the current branch to the remote. Never forces.",
      inputSchema: { type: "object", properties: { remote: { ...refName, default: "origin" } }, additionalProperties: false },
      effects: ["publish", "network"],
      requiresProject: true,
      timeoutMs: 1_800_000,
      async preview({ remote = "origin" }, ctx) {
        const url = (await git(ctx, ["remote", "get-url", "--push", remote])).trim().replace(/\/\/[^/@]+@/, "//");
        return { summary: `Upload ${(await git(ctx, ["branch", "--show-current"])).trim()} to ${url}`, command: `git push --set-upstream ${remote} HEAD` };
      },
      async execute({ remote = "origin" }, ctx) {
        await git(ctx, ["push", "--set-upstream", remote, "HEAD"], { timeoutMs: 1_800_000 });
        return success(undefined, `Pushed to ${remote}`);
      },
    }),
  ],
});
