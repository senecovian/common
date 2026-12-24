---
name: godot-export
description: Export a Godot 4 game for Windows, Linux, macOS, Android or the web. Covers export presets, export templates and the usual export errors.
version: 1.0.0
engine: godot
engineVersions: ">=4.2 <5"
tags: [export, build, release]
sources:
  - title: Exporting projects
    url: https://docs.godotengine.org/en/stable/tutorials/export/exporting_projects.html
  - title: Exporting for the web
    url: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html
---

# Exporting Godot games

`engine_project_build` exports with a preset from `export_presets.cfg`. The `target` is the preset's name.

## Create a preset

A preset can leave out options, and Godot fills in the defaults. A minimal file for Windows and the web:

```ini
[preset.0]

name="Windows"
platform="Windows Desktop"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""
export_path="build/windows/Game.exe"

[preset.0.options]

binary_format/embed_pck=true
binary_format/architecture="x86_64"

[preset.1]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""
export_path="build/web/index.html"

[preset.1.options]

variant/thread_support=false
```

Platform names must match exactly: `Windows Desktop`, `Linux` (since 4.3, before that `Linux/X11`), `macOS`, `Android`, `iOS`, `Web`.

## Export templates

Export needs templates of exactly the engine version in use. If the error says "No export template found", the user installs them in the Godot editor under Editor > Manage Export Templates. The download is about 1 GB.

## Problems

- Files that are not Godot resources, such as `.json` or `.txt`, are left out. Add them to `include_filter`.
- A web export with `variant/thread_support=true` only runs on servers that send cross-origin isolation headers. Leave it off for itch.io.
- C# projects cannot be exported to the web in Godot 4.
- Android needs a JDK, the Android SDK and a keystore, set up in the editor settings. Credentials are stored in `.godot/export_credentials.cfg` and never belong in version control.
- An unsigned Windows build shows a SmartScreen warning, and an unsigned macOS build is blocked by Gatekeeper. Tell the user before a release.
