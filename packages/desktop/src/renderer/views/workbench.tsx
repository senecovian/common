import { useStore } from "../store.ts";
import type { SideView } from "../store.ts";
import { IconButton } from "../components/ui.tsx";
import type { IconName } from "../components/ui.tsx";
import { Bottom } from "./bottom.tsx";
import { Changes } from "./changes.tsx";
import { Documents } from "./documents.tsx";
import { Files, Search } from "./files.tsx";
import { Git } from "./git.tsx";
import { Scene } from "./scene.tsx";
import { Tasks } from "./tasks.tsx";

const SIDES: Record<SideView, { title: string; icon: IconName; view: () => React.ReactNode }> = {
  files: { title: "Files and assets", icon: "files", view: Files },
  search: { title: "Search", icon: "search", view: Search },
  scene: { title: "Scene", icon: "scene", view: Scene },
  changes: { title: "Changes to review", icon: "changes", view: Changes },
  tasks: { title: "Plan", icon: "tasks", view: Tasks },
  git: { title: "Git", icon: "git", view: Git },
};

export function Workbench({ hidden }: { hidden: boolean }) {
  const side = useStore((state) => state.side);
  const bottom = useStore((state) => state.bottom);
  const pending = useStore((state) => state.pending.length);
  const set = useStore((state) => state.set);
  const Side = side ? SIDES[side].view : null;
  return (
    <main className={`workbench ${side ? "" : "no-side"}`} hidden={hidden}>
      <nav className="rail" aria-label="Views">
        {(Object.keys(SIDES) as SideView[]).map((id) => (
          <span key={id} className="rail-item">
            <IconButton icon={SIDES[id].icon} label={SIDES[id].title} active={side === id} onClick={() => set({ side: side === id ? null : id })} />
            {id === "changes" && pending ? <span className="badge">{pending}</span> : null}
          </span>
        ))}
        <span className="spacer" />
        <IconButton icon="panel" label="Output and terminal" active={Boolean(bottom)} onClick={() => set({ bottom: bottom ? null : "output" })} />
      </nav>
      {Side && side ? (
        <section className="side" aria-label={SIDES[side].title}>
          <Side />
        </section>
      ) : null}
      <div className="center-column">
        <Documents />
        <Bottom view={bottom} />
      </div>
    </main>
  );
}
