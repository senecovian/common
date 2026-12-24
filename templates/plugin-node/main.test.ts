import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestHost } from "@common/sdk/testing";
import plugin from "./main.ts";

test("adds a note after the existing ones", async () => {
  const host = await createTestHost(plugin, { files: { "NOTES.md": "- first" } });
  const result = await host.callTool("__PREFIX___add_note", { note: "second" });
  assert.equal(result.ok, true);
  assert.equal(host.files.get("NOTES.md"), "- first\n- second\n");
  await host.close();
});

test("refuses more than one line", async () => {
  const host = await createTestHost(plugin);
  const result = await host.callTool("__PREFIX___add_note", { note: "a\nb" });
  assert.equal(result.error?.code, "invalid_input");
  assert.equal(host.files.size, 0);
  await host.close();
});
