---
name: source-modding
description: Set up a Source engine mod and its content folders. Covers gameinfo.txt, materials, models, sounds, and what a mod may legally ship.
version: 1.0.0
engine: source
tags: [mod, materials, models]
sources:
  - title: Gameinfo.txt
    url: https://developer.valvesoftware.com/wiki/Gameinfo.txt
  - title: Material
    url: https://developer.valvesoftware.com/wiki/Material
  - title: Source SDK 2013
    url: https://github.com/ValveSoftware/source-sdk-2013
---

# Source mods

## Folders

| Folder | Content |
|---|---|
| `mapsrc/` | `.vmf` sources. Compiled maps go to `maps/`. |
| `materialsrc/` | `.tga` with a power-of-two size. `vtex` writes `.vtf` to `materials/`. |
| `modelsrc/` | `.qc` and `.smd` or `.dmx`. `studiomdl` writes to `models/`. |
| `materials/` | `.vmt` text files that describe each surface |
| `scripts/` | Sound scripts, weapon scripts and VScript in `scripts/vscripts/` |
| `cfg/` | Console settings |

A simple material, `materials/walls/plaster.vmt`:

```
"LightmappedGeneric"
{
	"$basetexture" "walls/plaster"
	"$surfaceprop" "plaster"
}
```

Use `LightmappedGeneric` for brushes and `VertexLitGeneric` for models. The wrong one shows up black or not at all.

## Rules

- Search paths in `gameinfo.txt` apply from top to bottom, and the first match wins.
- Players need the base app that `SteamAppId` names.
- The Source SDK license allows free mods only. Tell the user before they plan to sell the mod.
- Do not ship files from other Valve games. Refer to them through search paths when the player owns the game.
