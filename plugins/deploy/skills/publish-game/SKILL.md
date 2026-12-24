---
name: publish-game
description: Prepare, package and upload a game to itch.io or Steam. Read before any release.
version: 1.0.0
tags: [release, deploy, steam, itch]
sources:
  - title: butler manual
    url: https://itch.io/docs/butler/
  - title: Uploading to Steam
    url: https://partner.steamgames.com/doc/sdk/uploading
---

# Publishing a game

Before every release:

1. Build with configuration `release`, then start that build once and look at it. The build must run without Common.
2. Check that no test content, credentials or `.common` folder is in the build output.
3. Check that the licenses of all assets and libraries allow distribution, and that credits are complete.
4. Tell the user exactly what goes where, and let them approve the upload.

## itch.io

- butler comes from https://itch.io/docs/butler/installing.html. The user signs in with `butler login` in the terminal.
- Channel names with `windows`, `linux`, `mac` or `android` set the platform on the page. Use `html5` for web builds.
- Upload the folder and not a zip file. butler then sends only the differences.

## Steam

- The user needs a Steamworks account, an app id and depots. Common cannot create them.
- The user signs in once with `steamcmd +login <account>` in the terminal, because of Steam Guard. Never handle the password.
- Keep the app build script in `steam/app_build.vdf` with paths relative to it. Leave `setlive` empty, so the user decides on Steamworks when the build goes live.
