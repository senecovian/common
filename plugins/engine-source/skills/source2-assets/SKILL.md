---
name: source2-assets
description: Work on Source 2 workshop addons for Counter-Strike 2, Dota 2 or Half-Life Alyx. Covers addon folders, the resource compiler and what cannot be automated.
version: 1.0.0
engine: source2
tags: [addon, workshop, materials]
sources:
  - title: Counter-Strike 2 Workshop Tools
    url: https://developer.valvesoftware.com/wiki/Counter-Strike_2_Workshop_Tools
  - title: Resourcecompiler (Source 2)
    url: https://developer.valvesoftware.com/wiki/Resourcecompiler
---

# Source 2 addons

- Sources live in `content/<mod>_addons/<addon>`. The compiler writes files ending in `_c` to `game/<mod>_addons/<addon>`. Never edit the compiled ones.
- Compile with `engine_assets_import`. Name the files you changed, because a full compile is slow.
- Maps (`.vmap`) are binary. Only the user can edit them in Hammer. Prepare materials, models, sounds and scripts, and tell the user where to place them.
- Text sources that can be edited: `.vmat`, `.vmdl`, `.vsndevts`, `.vdata`, Panorama `.xml`, `.css` and `.js`.
- Most text sources start with a KV3 header line. Keep it exactly as it is.
- Images for materials can be `.png` or `.tga`, with a power-of-two size.
- Publishing happens in the workshop tools under the user's Steam account.
