---
name: unreal-editor
description: Build Unreal levels and assets with Common's scene tools and editor Python, and check them in the viewport. Read before creating levels, materials or data assets in Unreal.
version: 1.0.0
engine: unreal
engineVersions: ">=5.1 <6"
tags: [level, python, assets, verification]
sources:
  - title: Scripting the Unreal Editor using Python
    url: https://dev.epicgames.com/documentation/unreal-engine/scripting-the-unreal-editor-using-python
  - title: Unreal Python API
    url: https://dev.epicgames.com/documentation/unreal-engine/python-api/
---

# Levels and assets in Unreal

Open the editor first with `engine_editor_open`. Without it, each scene edit starts Unreal without a window, which takes a minute or more.

## Scene edits

- Units are centimeters, X is forward and Z is up. A person is about 180 high.
- Targets are the labels from the World Outliner.
- `type` is a Python class name (`StaticMeshActor`, `PointLight`, `DirectionalLight`, `SkyAtmosphere`, `PlayerStart`) or a Blueprint path (`/Game/Blueprints/BP_Door`).
- `instance` places an asset: `"source": "/Engine/BasicShapes/Cube"`.
- `location`, `rotation` (pitch, yaw, roll) and `scale` work on every actor. Other properties use Python names on a component: `"PointLightComponent.intensity": 5000`.

A new level is empty and black. Add `DirectionalLight`, `SkyLight`, `SkyAtmosphere`, `ExponentialHeightFog`, a floor and a `PlayerStart`.

## Editor Python

Use `engine_script_exec` for everything else. Assign the answer to `result`.

```python
tools = unreal.AssetToolsHelpers.get_asset_tools()
material = tools.create_asset("M_Wood", "/Game/Materials", unreal.Material, unreal.MaterialFactoryNew())
color = unreal.MaterialEditingLibrary.create_material_expression(material, unreal.MaterialExpressionConstant3Vector, -300, 0)
color.set_editor_property("constant", unreal.LinearColor(0.35, 0.2, 0.1, 1.0))
unreal.MaterialEditingLibrary.connect_material_property(color, "", unreal.MaterialProperty.MP_BASE_COLOR)
unreal.MaterialEditingLibrary.recompile_material(material)
unreal.EditorAssetLibrary.save_asset("/Game/Materials/M_Wood")
result = material.get_path_name()
```

- Never create or change `.uasset` and `.umap` files as text.
- Move and rename assets with `unreal.EditorAssetLibrary.rename_asset`, not in the file system. References break otherwise.
- Save what you create. Assets in memory are lost when the editor closes.

## Checking

1. `engine_script_validate` for C++ projects
2. `unreal_play_control` with `start`
3. `engine_live_screenshot`, then `engine_live_tree` and `engine_live_get` for state
4. `run_logs` with the filter `Error`
5. `unreal_play_control` with `stop`
