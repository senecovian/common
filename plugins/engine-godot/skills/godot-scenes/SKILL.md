---
name: godot-scenes
description: Build and change Godot 4 scenes with Common's scene tools, and check them in the running game. Read before creating levels, characters or interfaces.
version: 1.0.0
engine: godot
engineVersions: ">=4.2 <5"
tags: [scene, level, ui, verification]
sources:
  - title: Scene organization
    url: https://docs.godotengine.org/en/stable/tutorials/best_practices/scene_organization.html
  - title: Size and anchors
    url: https://docs.godotengine.org/en/stable/tutorials/ui/size_and_anchors.html
symbols:
  - CollisionShape3D.shape
  - MeshInstance3D.mesh
  - WorldEnvironment.environment
  - Control.set_anchors_preset
  - Control.anchor_right
---

# Scenes in Godot 4

## Editing

Use `engine_scene_edit` instead of editing `.tscn` text. Godot loads, changes and saves the scene itself, so ids and types stay valid. If one operation fails, nothing is saved.

- `target` is a path from the scene root. The root is `.`.
- For `add` and `instance`, `target` is the parent.
- Write values in Godot's text form: `"Vector3(0, 1, 0)"`, `"Color(1, 0.5, 0, 1)"`, `"res://materials/wood.tres"`.
- Create simple resources in the value: `"Object(BoxShape3D,\"size\":Vector3(1,2,1))"`. For anything larger, write a `.tres` file and refer to it.
- Sub-properties use a colon: `"position:y"`.

```json
{
  "path": "scenes/crate.tscn",
  "create": { "type": "StaticBody3D", "name": "Crate" },
  "operations": [
    { "op": "add", "target": ".", "type": "CollisionShape3D", "name": "Shape", "properties": { "shape": "Object(BoxShape3D,\"size\":Vector3(1,1,1))" } },
    { "op": "add", "target": ".", "type": "MeshInstance3D", "name": "Mesh", "properties": { "mesh": "Object(BoxMesh,\"size\":Vector3(1,1,1))" } }
  ]
}
```

## Building blocks

- A body needs a `CollisionShape` child with a shape, or it falls through the world.
- A 3D scene shows nothing without a current `Camera3D` and light. Add a `DirectionalLight3D` and a `WorldEnvironment` with a sky.
- Make one scene per reusable thing and place it with `instance`.
- Interfaces belong under a `CanvasLayer`. Give the root `Control` full-rect anchors: `anchor_right` and `anchor_bottom` set to 1. Arrange with containers and not with positions.

## Checking

1. `engine_script_validate`
2. `engine_game_run`, then `run_status`. Read reported errors first.
3. `engine_live_screenshot`. Look at the picture: is the subject visible, lit and framed?
4. `engine_live_input` to play the change, then a second screenshot or `engine_live_get` on the state that should have changed.
5. `run_stop`
