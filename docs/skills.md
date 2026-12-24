# Skills

A skill teaches the AI something it cannot know from the tools alone: pitfalls, the order of steps, differences between engine versions. It is a folder with a `SKILL.md` and optional further files.

```markdown
---
name: godot-tilemaps
description: Build and change tile maps in Godot 4.
version: 1.0.0
engine: godot
engineVersions: ">=4.3 <5"
tags: [2d, level]
symbols: [TileMapLayer.set_cell, TileSet]
sources:
  - title: Using TileMaps
    url: https://docs.godotengine.org/en/stable/tutorials/2d/using_tilemaps.html
---

# Tile maps

…
```

| Field | Use |
| --- | --- |
| `name` | Lowercase letters, digits and hyphens. Same as the folder. |
| `description` | When to use it. The AI chooses by this text. |
| `version` | Semantic version of the skill |
| `engine`, `engineVersions` | Leave them out for skills that fit every engine |
| `symbols` | API names the text relies on |
| `sources` | Official pages behind the text |

## Where they come from

Plugins, the user's skill folder, and `.common/skills` in the project. A later place replaces a skill of the same name from an earlier one, so you can correct a built-in skill without changing its plugin.

Skills are independent of Common's version: install them from Git and update them with `common skill update`.

## Validation

`common skill validate <name>` looks up every name in `symbols` in the API of the installed engine and reports the missing ones. Run it after writing a skill and after an engine update. It proves that the names exist, not that the advice is right. Engines without `engine_api_lookup` cannot be checked.

The AI only sees the names and descriptions of fitting skills, and reads the text when it needs it. It can write skills itself with `skill_save`.
