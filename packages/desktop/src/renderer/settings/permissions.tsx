import type { PermissionMode, PermissionPolicy } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, IconButton } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

export function PermissionSettings() {
  const { policy, modes } = useStore((state) => state.app!);
  const tools = useQuery("tools.list", {}, ["plugins.changed"]);
  const [tool, setTool] = useState("");
  const [decision, setDecision] = useState<PermissionPolicy["rules"][number]["decision"]>("ask");
  const save = (change: Partial<PermissionPolicy>) => void attempt(() => api("permissions.set", { ...policy, ...change }));
  return (
    <>
      <section>
        <h2>What the AI may do on its own</h2>
        <fieldset className="choices">
          <legend className="hidden">Mode</legend>
          {(Object.entries(modes) as [PermissionMode, { title: string; description: string }][]).map(([id, mode]) => (
            <label key={id} className="choice">
              <input type="radio" name="mode" checked={policy.mode === id} onChange={() => save({ mode: id })} />
              <span><strong>{mode.title}</strong><small>{mode.description}</small></span>
            </label>
          ))}
        </fieldset>
        <p className="muted">Your own actions are never blocked. Every change to project files is kept in the history, whatever the mode.</p>
      </section>
      <section>
        <h2>Exceptions</h2>
        <p className="muted">They come before the mode. The first rule that matches a tool decides. A star matches any text.</p>
        <ul className="list compact">
          {policy.rules.map((rule, index) => (
            <li key={`${rule.tool}${index}`}>
              <code className="grow">{rule.tool}</code>
              <select aria-label={`Decision for ${rule.tool}`} value={rule.decision} onChange={(event) => save({ rules: policy.rules.with(index, { ...rule, decision: event.target.value as typeof rule.decision }) })}><option value="allow">Allow</option><option value="ask">Ask</option><option value="deny">Never</option></select>
              <IconButton icon="close" label={`Remove the rule for ${rule.tool}`} onClick={() => save({ rules: policy.rules.toSpliced(index, 1) })} />
            </li>
          ))}
        </ul>
        <form
          className="with-button"
          onSubmit={(event) => {
            event.preventDefault();
            save({ rules: [{ tool: tool.trim(), decision }, ...policy.rules.filter((rule) => rule.tool !== tool.trim())] });
            setTool("");
          }}
        >
          <input list="tool-ids" aria-label="Tool" placeholder="Tool, for example engine_project_build or git_*" value={tool} onChange={(event) => setTool(event.target.value)} />
          <datalist id="tool-ids">{tools.data?.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}</datalist>
          <select aria-label="Decision" value={decision} onChange={(event) => setDecision(event.target.value as typeof decision)}><option value="allow">Allow</option><option value="ask">Ask</option><option value="deny">Never</option></select>
          <Button type="submit" disabled={!tool.trim()}>Add</Button>
        </form>
      </section>
    </>
  );
}
