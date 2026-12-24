---
name: source-maps
description: Build and compile maps for the Source engine as VMF files. Covers units, brushes, entities, outputs, lighting and leaks.
version: 1.0.0
engine: source
tags: [map, level, vmf, hammer]
sources:
  - title: Valve Map Format
    url: https://developer.valvesoftware.com/wiki/VMF_(Valve_Map_Format)
  - title: Dimensions (Half-Life 2 and Counter-Strike)
    url: https://developer.valvesoftware.com/wiki/Dimensions
  - title: Leak
    url: https://developer.valvesoftware.com/wiki/Leak
symbols:
  - info_player_start
  - light_environment
  - logic_relay
  - trigger_multiple
---

# Source maps

Edit `.vmf` files with `engine_scene_edit` and compile them with `engine_assets_import`. Close the map in Hammer first, because Hammer overwrites the file when it saves.

## Units

- 1 unit is about 1.9 cm. A player is 32 wide and 72 high, and 36 high when crouched.
- Doors are 48 to 56 wide and 108 high. Walls are 8 or 16 thick. A step can be at most 18 high. A jump reaches 21, and a crouch jump about 56.
- Keep brushes on a grid of 8 or larger. X is east, Y is north, Z is up.

## Edits

```json
{ "op": "add", "type": "solid", "properties": { "mins": "0 0 0", "maxs": "256 16 128", "material": "BRICK/BRICKWALL001A" } }
{ "op": "add", "type": "trigger_multiple", "name": "door_trigger", "properties": { "mins": "0 0 0", "maxs": "128 128 96", "material": "TOOLS/TOOLSTRIGGER", "spawnflags": "1" } }
{ "op": "connect", "target": "door_trigger", "signal": "OnStartTouch", "receiver": "door_1", "method": "Open", "properties": { "delay": 0 } }
```

An entity with `mins` and `maxs` becomes a brush entity. Look up classes, inputs and outputs with `engine_api_lookup`.

## Every map needs

1. A closed shell of world brushes. An entity that can see the void is a leak: visibility and light then fail. Entities such as `func_detail` do not seal a map.
2. `info_player_start`, or `info_player_deathmatch` for multiplayer, 1 unit above the floor.
3. Light. Outdoors, use `light_environment` and brushes with `TOOLS/TOOLSSKYBOX`. Indoors, use `light` with `_light` as `"255 220 180 300"` (red, green, blue, brightness).

## Performance

Turn small or complex brushes into `func_detail`, so that they do not cut the visibility tree. Cover faces that no one sees with `TOOLS/TOOLSNODRAW`.
