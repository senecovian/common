import { api, useQuery } from "../api.ts";
import { ErrorNote, Field } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

const LEVEL = { full: "Yes", partial: "Partly", none: "No" } as const;

export function ProjectSettings() {
  const project = useStore((state) => state.app!.project)!;
  const installs = useQuery("engines.installs", {}, ["engines.discovered"]);
  const capabilities = useQuery("project.capabilities", {});
  const own = installs.data?.filter((install) => install.engine === project.engine) ?? [];
  return (
    <>
      <section>
        <h2>{project.name}</h2>
        <p className="path">{project.root}</p>
        <Field label="Engine version" hint={project.engineVersion ? `The project was made with ${project.engineVersion}. Another version can upgrade its files.` : undefined}>
          <select value={project.installId ?? ""} onChange={(event) => void attempt(() => api("project.selectInstall", { installId: event.target.value }), "Changed")}>
            <option value="">Best match</option>
            {own.map((install) => <option key={install.id} value={install.id}>{install.version} ({install.path})</option>)}
          </select>
        </Field>
      </section>
      <section>
        <h2>What Common can do with this engine</h2>
        <ErrorNote error={capabilities.error} />
        <table className="capabilities">
          <thead><tr><th>Operation</th><th>Supported</th><th>How, and limits</th></tr></thead>
          <tbody>{capabilities.data?.map(({ op, title, capability }) => <tr key={op}><td>{title}</td><td className={capability.level}>{LEVEL[capability.level]}</td><td>{[capability.via, capability.note].filter(Boolean).join(". ")}</td></tr>)}</tbody>
        </table>
      </section>
    </>
  );
}
