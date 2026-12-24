import type { ComponentType } from "react";
import { IconButton, TabBar } from "../components/ui.tsx";
import { useStore } from "../store.ts";
import type { SettingsPage } from "../store.ts";
import { AiSettings } from "./ai.tsx";
import { EnvironmentSettings } from "./environment.tsx";
import { PermissionSettings } from "./permissions.tsx";
import { PluginSettings } from "./plugins.tsx";
import { ProjectSettings } from "./project.tsx";
import { SkillSettings } from "./skills.tsx";

const PAGES: Record<SettingsPage, { title: string; view: ComponentType }> = {
  ai: { title: "AI", view: AiSettings },
  permissions: { title: "Permissions", view: PermissionSettings },
  environment: { title: "Environment", view: EnvironmentSettings },
  plugins: { title: "Plugins", view: PluginSettings },
  skills: { title: "Skills", view: SkillSettings },
  project: { title: "Project", view: ProjectSettings },
};

export function Settings({ page }: { page: SettingsPage }) {
  const set = useStore((state) => state.set);
  const project = useStore((state) => state.app?.project);
  const View = PAGES[page].view;
  return (
    <main className="settings" aria-label="Settings">
      <TabBar label="Settings" active={page} onSelect={(settings) => set({ settings })} tabs={(Object.keys(PAGES) as SettingsPage[]).filter((id) => id !== "project" || project).map((id) => ({ id, title: PAGES[id].title }))}>
        <IconButton icon="close" label="Close settings" onClick={() => set({ settings: null })} />
      </TabBar>
      <div className="settings-body scroll"><View /></div>
    </main>
  );
}
