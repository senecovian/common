import { definePlugin, defineTool, failure, success, text } from "@common/sdk";
import type { CallContext, FilePreview } from "@common/sdk";

const PAGE = 2000;
const MAX_DOWNLOAD = 200 * 1024 * 1024;

const file = { type: "string", minLength: 1, description: "Path relative to the project root." };

async function current(ctx: CallContext, path: string): Promise<string | null> {
  return (await ctx.host.files.exists(path)) ? ctx.host.files.read(path) : null;
}

interface Edit {
  path: string;
  old: string;
  new: string;
  all?: boolean;
}

/** The file after the edit. Throws when the edit is not clear. */
async function applyEdit(ctx: CallContext, edit: Edit): Promise<{ before: string; after: string; count: number }> {
  const before = await ctx.host.files.read(edit.path);
  // Models write \n. Files with Windows line endings must still match, and must keep them.
  const windows = before.includes("\r\n");
  const convert = (value: string) => (windows ? value.replace(/\r?\n/g, "\r\n") : value);
  const [from, to] = [convert(edit.old), convert(edit.new)];
  const count = before.split(from).length - 1;
  if (!count) throw Object.assign(new Error(`The text to replace is not in ${edit.path}`), { code: "text_not_found", hint: "Read the file again and copy the text exactly, including indentation." });
  if (count > 1 && !edit.all) throw Object.assign(new Error(`The text to replace appears ${count} times in ${edit.path}`), { code: "text_ambiguous", hint: "Include more surrounding lines, or set all to true." });
  return { before, after: before.split(from).join(to), count };
}

const numbered = (lines: string[], first: number) => lines.map((line, index) => `${first + index}\t${line}`).join("\n");

export default definePlugin({
  tools: [
    defineTool<{ path: string; offset?: number; limit?: number }>({
      id: "file_read",
      title: "Read file",
      description: "Read a text file with line numbers, or look at an image. Long files come in pages: continue with offset.",
      inputSchema: { type: "object", properties: { path: file, offset: { type: "integer", minimum: 1, default: 1, description: "First line." }, limit: { type: "integer", minimum: 1, maximum: PAGE, default: PAGE } }, required: ["path"], additionalProperties: false },
      effects: ["read"],
      core: true,
      requiresProject: true,
      async execute({ path, offset = 1, limit = PAGE }, ctx) {
        const type = /\.(png|jpe?g|gif|webp)$/i.exec(path)?.[1]?.toLowerCase();
        if (type) return { ok: true, content: [{ type: "image", mimeType: `image/${type.replace("jpg", "jpeg")}`, data: await ctx.host.files.readBase64(path), caption: path }] };
        const lines = (await ctx.host.files.read(path)).split(/\r?\n/);
        const page = lines.slice(offset - 1, offset - 1 + limit);
        const rest = lines.length - (offset - 1 + page.length);
        return { ok: true, content: [text(`${numbered(page, offset)}${rest > 0 ? `\n(${rest} more lines, continue with offset ${offset + page.length})` : ""}`)] };
      },
    }),
    defineTool<{ glob?: string; limit?: number }>({
      id: "file_list",
      title: "List files",
      description: "List project files, without generated ones.",
      inputSchema: { type: "object", properties: { glob: { type: "string", description: "For example **/*.gd or scenes/*." }, limit: { type: "integer", minimum: 1, maximum: 5000, default: 500 } }, additionalProperties: false },
      effects: ["read"],
      core: true,
      requiresProject: true,
      async execute({ glob, limit = 500 }, ctx) {
        const entries = await ctx.host.files.list({ glob, limit: limit + 1 });
        const shown = entries.slice(0, limit).map((entry) => entry.path);
        return { ok: true, content: [text(`${shown.join("\n") || "No files match."}${entries.length > limit ? "\n(more files exist, narrow the glob)" : ""}`)] };
      },
    }),
    defineTool<{ pattern: string; glob?: string; regex?: boolean; caseSensitive?: boolean; limit?: number }>({
      id: "file_search",
      title: "Search in files",
      description: "Find text in project files. Returns path, line number and line.",
      inputSchema: { type: "object", properties: { pattern: { type: "string", minLength: 1 }, glob: { type: "string", description: "Only files that match, e.g. *.cs." }, regex: { type: "boolean", default: false }, caseSensitive: { type: "boolean", default: false }, limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 } }, required: ["pattern"], additionalProperties: false },
      effects: ["read"],
      core: true,
      requiresProject: true,
      async execute(input, ctx) {
        const limit = input.limit ?? 200;
        const matches = await ctx.host.files.search({ ...input, limit });
        return { ok: true, content: [text(`${matches.map((match) => `${match.path}:${match.line}: ${match.text}`).join("\n") || "No matches."}${matches.length >= limit ? "\n(stopped at the limit)" : ""}`)] };
      },
    }),
    defineTool<{ path: string; content: string }>({
      id: "file_write",
      title: "Write file",
      description: "Create a text file or replace it completely. To change part of an existing file use file_edit.",
      inputSchema: { type: "object", properties: { path: file, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
      effects: ["write"],
      core: true,
      requiresProject: true,
      async preview({ path, content }, ctx) {
        const before = await current(ctx, path);
        return { summary: `${before === null ? "Create" : "Replace"} ${path}`, files: [{ path, before, after: content }] };
      },
      async execute({ path, content }, ctx) {
        const existed = await ctx.host.files.exists(path);
        await ctx.host.files.write(path, content);
        return success(undefined, `${existed ? "Replaced" : "Created"} ${path}`);
      },
    }),
    defineTool<Edit>({
      id: "file_edit",
      title: "Edit file",
      description: "Replace exact text in a file. The old text must appear once, unless all is true.",
      inputSchema: { type: "object", properties: { path: file, old: { type: "string", minLength: 1, description: "Text to replace, exactly as in the file and without line numbers." }, new: { type: "string" }, all: { type: "boolean", default: false } }, required: ["path", "old", "new"], additionalProperties: false },
      effects: ["write"],
      core: true,
      requiresProject: true,
      async preview(input, ctx) {
        const { before, after } = await applyEdit(ctx, input);
        return { summary: `Edit ${input.path}`, files: [{ path: input.path, before, after }] };
      },
      async execute(input, ctx) {
        const { before, after, count } = await applyEdit(ctx, input);
        if (before === after) return failure("no_change", "The old and the new text are the same");
        await ctx.host.files.write(input.path, after);
        return success(undefined, `Edited ${input.path}${count > 1 ? ` in ${count} places` : ""}`);
      },
    }),
    defineTool<{ path: string }>({
      id: "file_delete",
      title: "Delete file",
      description: "Delete a file or folder of the project. The user can restore it from the checkpoint.",
      inputSchema: { type: "object", properties: { path: file }, required: ["path"], additionalProperties: false },
      effects: ["write"],
      requiresProject: true,
      async preview({ path }, ctx) {
        const inside = await ctx.host.files.list({ glob: `${path.replace(/\/+$/, "")}/**`, limit: 200 });
        const paths = inside.length ? inside.map((entry) => entry.path) : [path];
        const files: FilePreview[] = await Promise.all(paths.slice(0, 20).map(async (item) => ({ path: item, before: await ctx.host.files.read(item).catch(() => "(binary file)"), after: null })));
        return { summary: inside.length ? `Delete ${path} with ${inside.length}${inside.length === 200 ? " or more" : ""} files` : `Delete ${path}`, files };
      },
      async execute({ path }, ctx) {
        await ctx.host.files.remove(path);
        return success(undefined, `Deleted ${path}`);
      },
    }),
    defineTool<{ from: string; to: string }>({
      id: "file_move",
      title: "Move file",
      description: "Move or rename a file or folder. This does not update references in other files. Prefer the engine's own tools for assets that others refer to.",
      inputSchema: { type: "object", properties: { from: file, to: file }, required: ["from", "to"], additionalProperties: false },
      effects: ["write"],
      requiresProject: true,
      preview: ({ from, to }) => ({ summary: `Move ${from} to ${to}` }),
      async execute({ from, to }, ctx) {
        await ctx.host.files.move(from, to);
        return success(undefined, `Moved ${from} to ${to}`);
      },
    }),
    defineTool<{ url: string; path: string }>({
      id: "file_download",
      title: "Download file",
      description: "Download a file, such as a free asset, into the project. Check first that its license allows use in the game, and record the source and license in the project's credits.",
      inputSchema: { type: "object", properties: { url: { type: "string", pattern: "^https://" }, path: file }, required: ["url", "path"], additionalProperties: false },
      effects: ["write", "network"],
      requiresProject: true,
      timeoutMs: 600_000,
      preview: ({ url, path }) => ({ summary: `Download ${url} to ${path}` }),
      async execute({ url, path }, ctx) {
        const response = await fetch(url, { signal: ctx.signal });
        if (!response.ok) return failure("http_error", `HTTP ${response.status} from ${new URL(url).host}`);
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of response.body!) {
          size += chunk.length;
          if (size > MAX_DOWNLOAD) return failure("file_too_large", "The file is larger than 200 MB");
          chunks.push(chunk);
        }
        await ctx.host.files.writeBase64(path, Buffer.concat(chunks).toString("base64"));
        return success({ path, size, type: response.headers.get("content-type") }, `Downloaded ${path} (${Math.ceil(size / 1024)} KB)`);
      },
    }),
    defineTool<{ command: string; timeoutSeconds?: number }>({
      id: "shell_run",
      title: "Run command",
      description: `Run a shell command in the project folder and return its output. The shell is ${process.platform === "win32" ? "Windows PowerShell 5.1" : "sh"}. Prefer the file and engine tools where they fit. The command must end by itself: start games with engine_game_run.`,
      inputSchema: { type: "object", properties: { command: { type: "string", minLength: 1 }, timeoutSeconds: { type: "integer", minimum: 1, maximum: 3600, default: 120 } }, required: ["command"], additionalProperties: false },
      // A command can reach beyond the project, where Common cannot undo it.
      effects: ["execute", "write", "network", "destructive"],
      core: true,
      requiresProject: true,
      timeoutMs: 3_660_000,
      preview: ({ command }) => ({ summary: "Run a command", command }),
      async execute({ command, timeoutSeconds = 120 }, ctx) {
        const [program, args] =
          ctx.platform === "win32"
            ? // The encoded form avoids every quoting problem.
              ["powershell", ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(`$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`, "utf16le").toString("base64")]]
            : ["sh", ["-c", command]];
        const result = await ctx.host.exec(program as string, args as string[], { timeoutMs: timeoutSeconds * 1000 });
        const output = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n");
        const content = [text(output || "(no output)")];
        if (result.timedOut) return { ...failure("timeout", `Stopped after ${timeoutSeconds} seconds`), content };
        if (result.code !== 0) return { ...failure("command_failed", `Exit code ${result.code}`), content };
        return { ok: true, content };
      },
    }),
  ],
});
