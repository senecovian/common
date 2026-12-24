---
name: unity-scenes
description: Build and change Unity scenes with Common's scene tools, and check them in play mode. Read before creating levels, prefabs or interfaces in Unity.
version: 1.0.0
engine: unity
engineVersions: ">=2021.3"
tags: [scene, prefab, ui, verification]
sources:
  - title: Scenes
    url: https://docs.unity3d.com/Manual/CreatingScenes.html
  - title: Command-line arguments
    url: https://docs.unity3d.com/Manual/EditorCommandLineArguments.html
symbols:
  - Camera.main
  - Light.type
  - Transform.position
  - GameObject.CreatePrimitive
---

# Scenes in Unity

Never write `.unity` or `.prefab` files as text. Use `engine_scene_edit`.

For more than one or two edits, open the editor first with `engine_editor_open`. Each edit then takes a moment. Without it, every edit starts Unity in batch mode, which can take a minute.

## Edits

- Paths look like `Level/Enemies/Enemy[1]`. The index appears when siblings share a name.
- `type` for `add` is `GameObject`, a primitive (`Cube`, `Sphere`, `Capsule`, `Cylinder`, `Plane`, `Quad`), or component names separated by commas: `"Rigidbody, BoxCollider"`.
- Properties are `Component.property`: `"Transform.position": "0, 1, 0"`, `"Rigidbody.mass": 2`, `"Light.type": "Directional"`, `"Light.color": "#FFE9C4"`.
- Rotations are Euler angles in degrees: `"Transform.eulerAngles": "50, -30, 0"`.
- Refer to assets by path: `"MeshRenderer.sharedMaterial": "Assets/Materials/Wood.mat"`. Never use `.material` outside play mode, because it leaks a copy into the scene.
- `attach_script` takes a `.cs` path. New scripts must compile first, so run `engine_script_validate` before.
- `connect` links a `UnityEvent`: signal `Button.onClick`, method `Menu.StartGame`.

A new scene is empty. Add a camera (`"Camera, AudioListener"`, `GameObject.tag` set to `MainCamera`) and a directional light. Then add the scene to the build with `engine_project_configure` and the key `buildScenes`.

## Checking

1. `engine_script_validate`
2. `engine_game_run`, then `run_status` until the bridge is connected
3. `engine_live_screenshot`, and look at the picture
4. `engine_live_input`, or `engine_live_get` on the state that should have changed
5. `unity_play_control` with `stop`. Changes made in play mode are lost.
