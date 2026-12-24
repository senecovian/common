---
name: godot-gdscript
description: Write or fix GDScript for Godot 4. Covers typing, node access, signals, physics movement, resources and the usual mistakes carried over from Godot 3.
version: 1.0.0
engine: godot
engineVersions: ">=4.2 <5"
tags: [gdscript, scripting, physics]
sources:
  - title: GDScript reference
    url: https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_basics.html
  - title: GDScript style guide
    url: https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_styleguide.html
  - title: Upgrading from Godot 3 to Godot 4
    url: https://docs.godotengine.org/en/stable/tutorials/migrating/upgrading_to_godot_4.html
symbols:
  - CharacterBody3D.move_and_slide
  - CharacterBody2D.velocity
  - CharacterBody3D.is_on_floor
  - Node.create_tween
  - Input.get_vector
  - SceneTree.change_scene_to_file
  - PackedScene.instantiate
  - Object.connect
  - Node.process_mode
  - ResourceLoader.load_threaded_request
---

# GDScript in Godot 4

## Check before you trust memory

Much published GDScript is for Godot 3 and does not run. Look up unfamiliar names with `engine_api_lookup`, and run `engine_script_validate` after each edit.

| Godot 3 | Godot 4 |
|---|---|
| `KinematicBody`, `KinematicBody2D` | `CharacterBody3D`, `CharacterBody2D` |
| `velocity = move_and_slide(velocity, up)` | set `velocity`, then call `move_and_slide()` without arguments |
| `Spatial`, `translation` | `Node3D`, `position` |
| `scene.instance()` | `scene.instantiate()` |
| `yield(x, "signal")` | `await x.signal` |
| `export var`, `onready var`, `tool` | `@export var`, `@onready var`, `@tool` |
| `connect("pressed", self, "_on_pressed")` | `pressed.connect(_on_pressed)` |
| `Tween` node | `create_tween()` |
| `change_scene(path)` | `change_scene_to_file(path)` |
| `rand_range(a, b)` | `randf_range(a, b)` |
| `File.new()` | `FileAccess.open(path, mode)` |

## Structure

- Type everything: `var speed: float = 5.0`, `func hit(amount: int) -> void:`. Types turn silent errors into parse errors.
- Tune through `@export` so the user can change values in the editor without code.
- Send information up with signals and down with method calls. A child should not know its parent's path.
- Reach nodes with `@onready var label: Label = %ScoreLabel` and a unique name, not with long paths.
- Use an autoload only for state that outlives scenes, such as save data or settings.
- Keep shared data in custom `Resource` classes.

## Movement

Physics code belongs in `_physics_process`. `move_and_slide` already applies the time step to `velocity`, so multiply accelerations by `delta` and never the velocity itself.

```gdscript
extends CharacterBody3D

@export var speed: float = 5.0
@export var jump_velocity: float = 4.5

func _physics_process(delta: float) -> void:
	if not is_on_floor():
		velocity += get_gravity() * delta
	elif Input.is_action_just_pressed("jump"):
		velocity.y = jump_velocity
	var input := Input.get_vector("move_left", "move_right", "move_forward", "move_back")
	var direction := (transform.basis * Vector3(input.x, 0.0, input.y)).normalized()
	velocity.x = direction.x * speed
	velocity.z = direction.z * speed
	move_and_slide()
```

`get_gravity()` on bodies exists since 4.3. In 4.2, read `physics/3d/default_gravity` from `ProjectSettings`.

The input actions must exist. Check `inputActions` in `engine_project_inspect`.

## Mistakes to avoid

- Changing the physics state inside a physics callback: use `set_deferred("disabled", true)` or `call_deferred`.
- Using a node after `await` without checking `is_instance_valid(self)` when it can be freed meanwhile.
- 2D has Y pointing down, so up is negative. 3D faces -Z.
- `==` on floats: use `is_equal_approx`.
- Loading large resources during play with `load`: use `ResourceLoader.load_threaded_request`.
- Indenting with spaces in a file that uses tabs. Godot's default is tabs, and mixing them is a parse error.
