---
name: sbox-development
description: Develop s&box games through the running editor. Covers the edit loop, components, scenes, the editor's own tools and common C# mistakes.
version: 1.0.0
engine: sbox
tags: [csharp, scene, component, verification]
sources:
  - title: s&box documentation
    url: https://sbox.game/dev/doc
  - title: Agent instructions of the installed version (sbox-cli --skill)
    url: https://sbox.game/dev/doc
symbols:
  - Component.OnUpdate
  - Component.OnFixedUpdate
  - GameObject.Clone
  - Component.WorldPosition
  - Rigidbody
---

# s&box

s&box changes often. Look up names with `engine_api_lookup`, which reads the documentation files of the installed version. Do not write code for the older entity-based API (`ModelEntity`, `Pawn`, `Client`). It no longer exists.

## Loop

1. `engine_editor_open`, and wait until `engine_script_validate` answers.
2. Edit C# in `Code/`. The editor compiles when a file is saved and applies the change to the running game.
3. `engine_script_validate`, then `sbox_console` with `minimumLevel` `Warn`.
4. `engine_game_run`, `engine_live_screenshot`, then `sbox_call` with `play_stop`.

## Scenes

Do not edit `.scene` and `.prefab` files as text while the editor is open. Use the editor's tools:

1. `sbox_tools` with the toolset `scene` or `component` shows the schemas.
2. `sbox_call` with `find_game_objects`, `create_game_object`, `add_component` or `set_component`.
3. `get_component_type` lists the exact property names. Call it before you set any.
4. `save_scene` at the end. Changes stay in the editor until then.

Vectors are written `"x,y,z"`, colors `"r,g,b,a"`. Units are inches, X is forward and Z is up.

## Code

```csharp
public sealed class Mover : Component
{
	[Property] public float Speed { get; set; } = 200f;

	protected override void OnUpdate()
	{
		WorldPosition += WorldRotation.Forward * Speed * Time.Delta;
	}
}
```

- `[Property]` shows a value in the inspector, so the user can tune it.
- Physics belongs in `OnFixedUpdate`.
- Code runs in a sandbox: `System.IO`, reflection and processes are not allowed. Use `FileSystem.Data`.
- `Editor/` code can use everything, but it is not part of the game.
- For tests from outside, `engine_live_eval` runs C# in the editor. It has no undo.
