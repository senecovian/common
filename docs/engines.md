# Engine support

Common states what each integration can do and does not offer the rest as a tool. `common capabilities <engine>` and the project settings show the same data with the mechanism and the limits of each operation. The engine plugin is the source of truth. This table is a summary.

| Operation | Godot | Unity | Unreal | O3DE | Source | Source 2 | s&box |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Inspect project (`engine_project_inspect`) | yes | yes | yes | yes | yes | yes | yes |
| Change project settings (`engine_project_configure`) | yes | partly | partly | partly | no | no | partly |
| Open engine editor (`engine_editor_open`) | partly | yes | yes | yes | partly | partly | yes |
| Run game (`engine_game_run`) | yes | partly | partly | partly | partly | partly | partly |
| Build or package (`engine_project_build`) | partly | yes | yes | yes | partly | yes | no |
| Import or compile assets (`engine_assets_import`) | yes | yes | yes | yes | yes | yes | yes |
| Check scripts (`engine_script_validate`) | yes | yes | partly | partly | no | no | yes |
| Read scene (`engine_scene_read`) | yes | yes | yes | partly | yes | no | yes |
| Edit scene (`engine_scene_edit`) | yes | yes | partly | partly | partly | no | no |
| Run game tests (`engine_tests_run`) | partly | partly | yes | partly | no | no | no |
| Look up engine API (`engine_api_lookup`) | yes | yes | partly | partly | partly | no | yes |
| Run script in engine (`engine_script_exec`) | partly | no | yes | yes | no | no | yes |
| Live object tree (`engine_live_tree`) | yes | yes | yes | partly | no | no | yes |
| Read live object (`engine_live_get`) | yes | yes | yes | partly | no | no | yes |
| Change live object (`engine_live_set`) | yes | yes | yes | partly | no | no | partly |
| Call live method (`engine_live_call`) | yes | yes | yes | no | no | no | no |
| Screenshot game (`engine_live_screenshot`) | yes | yes | partly | no | no | no | yes |
| Send game input (`engine_live_input`) | yes | partly | no | no | no | no | no |
| Live performance (`engine_live_metrics`) | yes | partly | partly | no | no | no | yes |
| Evaluate in game (`engine_live_eval`) | yes | no | yes | yes | no | no | yes |

## State of the integrations

| Engine | Checked against |
| --- | --- |
| Godot 4 | Official documentation and class reference. Not yet run with an engine. |
| Unity 6 | Official documentation. Not yet run with an engine. |
| Unreal Engine 5 | Official documentation. Not yet run with an engine. |
| O3DE | Official documentation. Not yet run with an engine. |
| Source | Valve Developer Community and file formats. Not yet run with an engine. |
| Source 2 | Valve's workshop tools command line. Not yet run with an engine. |
| s&box | The skill files and API documentation that the installed version ships. Not yet run with an engine. |

## Why the levels differ

- **Godot** has a headless mode and a scripting language that compiles at run time, so nearly everything works without a window.
- **Unity** runs editor code in batch mode, but only one process may open a project. Common uses the bridge while the editor is open and batch mode otherwise.
- **Unreal** and **O3DE** are controlled through editor Python. A standalone game reports only its log.
- **Source** and **Source 2** have no public interface for live inspection. Common works with their files, compilers and console.
- **s&box** has its own command line for agents, which Common uses instead of a second bridge.

## Licenses

Common does not contain or redistribute any engine. You accept the license of an engine when you install it. Only the Unity integration puts files into a project: an editor-only package (Apache-2.0) that Git ignores and that builds leave out. The other engines load Common's scripts from the plugin folder. Games never need Common.

## Add an engine

An engine is a plugin with an `engines` entry. See [plugin-sdk.md](plugin-sdk.md#engines). Operations that a plugin does not implement are shown as unsupported.
