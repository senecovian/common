---
name: o3de-development
description: Develop O3DE projects. Covers Gems, entities and components, builds, the asset processor and editor Python.
version: 1.0.0
engine: o3de
engineVersions: ">=2.0"
tags: [cpp, lua, cmake, gem, level]
sources:
  - title: O3DE user guide
    url: https://docs.o3de.org/docs/user-guide/
  - title: O3DE command line reference
    url: https://docs.o3de.org/docs/user-guide/project-config/cli-reference/
  - title: Python scripting in the editor
    url: https://docs.o3de.org/docs/user-guide/editor/editor-automation/
symbols:
  - AZ::Component
  - AZ::Vector3
---

# O3DE

- Features come as Gems. Enable one with `engine_project_configure` and `gems.PhysX5: true`, then build again.
- The first build takes from many minutes to over an hour. Later builds only compile changes. Tell the user before you start the first one.
- Behavior lives in components. Lua is the fast choice, because the asset processor reloads it without a build. Use C++ for performance.
- Components talk through EBuses: `TransformBus::Event(entityId, &TransformBus::Events::SetWorldTranslation, position)`.
- A C++ component needs `AZ_COMPONENT` with its own UUID, `Reflect`, and registration in the module's descriptor list. A component that is not registered does not show up, and there is no error.
- Levels are prefabs in `Levels/<Name>/<Name>.prefab`. They are JSON, but change them through `engine_scene_edit` or `engine_script_exec`, because the format holds generated ids.
- Properties in editor Python use the labels of the inspector: `"Mesh:Controller|Configuration|Model Asset"`.
- Assets are processed into `Cache/`. If a new asset does not appear, run `engine_assets_import` and read the errors.
- Z is up, units are meters, and Y is forward.
