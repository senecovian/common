import { definePlugin, defineTool, failure, success } from "@common/sdk";

const FILE = "NOTES.md";

export default definePlugin({
  tools: [
    defineTool<{ glob: string }>({
      id: "__PREFIX___count",
      title: "Count files",
      description: "Count the project files that match a glob and add up their size.",
      inputSchema: {
        type: "object",
        properties: { glob: { type: "string", minLength: 1, description: "For example **/*.png" } },
        required: ["glob"],
        additionalProperties: false,
      },
      effects: ["read"],
      requiresProject: true,
      async execute({ glob }, ctx) {
        const files = (await ctx.host.files.list({ glob })).filter((entry) => entry.type === "file");
        const bytes = files.reduce((sum, file) => sum + file.size, 0);
        return success({ count: files.length, bytes }, `${files.length} files, ${bytes} bytes`);
      },
    }),
    defineTool<{ note: string }>({
      id: "__PREFIX___add_note",
      title: "Add note",
      description: "Append one line to NOTES.md in the project.",
      inputSchema: {
        type: "object",
        properties: { note: { type: "string", minLength: 1, maxLength: 500 } },
        required: ["note"],
        additionalProperties: false,
      },
      effects: ["write"],
      requiresProject: true,
      // The user sees this before the file changes.
      async preview({ note }, ctx) {
        const before = (await ctx.host.files.exists(FILE)) ? await ctx.host.files.read(FILE) : null;
        return { summary: `Add a note to ${FILE}`, files: [{ path: FILE, before, after: append(before, note) }] };
      },
      async execute({ note }, ctx) {
        if (note.includes("\n")) return failure("invalid_input", "A note is one line", "Call the tool once for each line.");
        const before = (await ctx.host.files.exists(FILE)) ? await ctx.host.files.read(FILE) : null;
        await ctx.host.files.write(FILE, append(before, note));
        return success({ path: FILE }, "Note added");
      },
    }),
  ],
});

function append(before: string | null, note: string): string {
  const start = before === null || before.endsWith("\n") || before === "" ? (before ?? "") : `${before}\n`;
  return `${start}- ${note}\n`;
}
