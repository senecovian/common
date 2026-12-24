import type { Skill } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Markdown } from "../components/markdown.tsx";
import { Button, Dialog, ErrorNote, ExternalLink } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const FIT: Record<Skill["compatibility"], string> = { compatible: "Fits this engine version", "untested-version": "Written for another version", "other-engine": "For another engine", unknown: "" };

export function SkillSettings() {
  const skills = useQuery("skills.list", {}, ["skills.changed", "plugins.changed", "project.opened"]);
  const [location, setLocation] = useState("");
  const [open, setOpen] = useState<Skill | null>(null);
  const validate = async (skill: Skill) => {
    const result = await attempt(() => api("skills.validate", { name: skill.name }));
    if (result) useStore.getState().notify(result.passed ? "info" : "error", result.passed ? `${skill.name}: all ${result.checked} names exist in ${result.engineVersion}` : `${skill.name}: not found in ${result.engineVersion}: ${result.missing.join(", ")}`);
    await skills.reload();
  };
  return (
    <section>
      <h2>Skills</h2>
      <p className="muted">Skills teach the AI how to work with an engine. The AI can write new ones, and you can add them from Git.</p>
      <form className="with-button" onSubmit={async (event) => { event.preventDefault(); if (await attempt(() => api("skills.install", { location: location.trim() }), "Added")) setLocation(""); }}>
        <input aria-label="Where the skills are" placeholder="Git address or folder" value={location} onChange={(event) => setLocation(event.target.value)} />
        <Button type="submit" disabled={!location.trim()}>Add</Button>
        <Button onClick={() => void attempt(() => api("skills.update", {}), "Skills from Git are up to date")}>Update all</Button>
      </form>
      <ErrorNote error={skills.error} />
      <ul className="cards">
        {skills.data?.map((skill) => (
          <li key={skill.id} className={skill.applies ? "card" : "card dim"}>
            <header><strong>{skill.name}</strong><small>{skill.version}{skill.engine ? `, ${skill.engine} ${skill.engineVersions ?? ""}` : ""}</small>{FIT[skill.compatibility] ? <span className={`badge ${skill.compatibility === "compatible" ? "good" : ""}`}>{FIT[skill.compatibility]}</span> : null}</header>
            <p>{skill.description}</p>
            {skill.diagnostics.map((item) => <div key={item.message} className="note warn">{item.message}</div>)}
            {skill.validation ? <small>{skill.validation.passed ? `Checked against ${skill.validation.engineVersion}` : `Missing in ${skill.validation.engineVersion}: ${skill.validation.missing.join(", ")}`}</small> : null}
            <div className="checks">
              <Button onClick={() => setOpen(skill)}>Read</Button>
              {skill.symbols?.length && skill.applies ? <Button onClick={() => void validate(skill)}>Check against the engine</Button> : null}
              {skill.editable ? <Button kind="danger" onClick={() => confirm(`Delete the skill ${skill.name}? This cannot be undone.`) && void attempt(() => api("skills.remove", { name: skill.name }))}>Delete</Button> : null}
              {skill.sources?.filter((source) => source.url.startsWith("https://")).map((source) => <ExternalLink key={source.url} url={source.url}>{source.title}</ExternalLink>)}
            </div>
          </li>
        ))}
      </ul>
      {open ? <SkillReader skill={open} onClose={() => setOpen(null)} /> : null}
    </section>
  );
}

function SkillReader({ skill, onClose }: { skill: Skill; onClose(): void }) {
  const content = useQuery("skills.read", { name: skill.name });
  return <Dialog title={skill.name} onClose={onClose} wide><ErrorNote error={content.error} /><Markdown text={content.data?.content ?? ""} /></Dialog>;
}
