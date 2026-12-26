# Blender

**Requires Blender 5.1+.** 4.x will not connect. Control Blender for 3D modeling and export to UEFN via the official [Blender Lab MCP add-on](https://www.blender.org/lab/mcp-server/). The add-on is installed and started automatically on `localhost:9876` — open Blender 5.1+. There is no host/port setting.

Desktop plugin for [UEFN-Ducky](https://github.com/UEFN-Ducky/UEFN-Ducky) (`blender`).
Install or update from **Settings → Store** in the app — do not install from a zip by hand.

Agents build headless (`blender -b`) by default: no Blender window opens, and one the person has open is left alone. They use the open Blender only when the person asks for it.

## Live view

While an agent uses Blender, a **Watch in 3D** button floats above the chat box. It opens a look-only 3D view of the scene (right mouse + WASD to fly) where parts build themselves as the agent makes them, with a named cursor on the part each agent is working on. The whole team and its quick helpers are listed from the moment they start, and the time-lapse button plays or scrubs the build from its first part to now. Agents that pass the same `item` to `blender_live_view` share one view, and so does a team; sub-agents are listed under their lead. The camera only moves when the person moves it. The button stays until it is closed; `/blender watch` in the chat box brings it back, and so does the agent when it is asked (`blender_live_view(show=true)`). Headless runs (`blender -b`) show up too when `assets/startup/uefn_ducky_live.py` is loaded first.

The view looks like Blender's Rendered view with EEVEE when the scene has light of its own (`lamps.js`, `world.js`, `rays.js`), else like its Material Preview: node materials are turned into shaders (`scripts/viewer/shader.js`), textures come at full size, and the preview light and color conversion are Blender's own (`assets/live_look.py`, made once per PC). A node the view doesn't know passes its input on.

Big teams stay smooth: a headless scene comes as one list and after that only as what changed, its shapes and pictures come many in one compressed reply (`loader.js`), and parts at rest are drawn together (`crowd.js`). Opened again within five minutes, the scene is there at once (`shelf.js`).

A click on a part lights it up and opens a note box next to it; pictures and files can be attached. Notes stay as pins on the model until **Send notes** delivers them to the agent the person picks, each with a picture of what they saw.

The **Blender** tab (title bar button, or Settings → Installed → Blender) lists every build, headless ones included and a team as one, with the same 3D view, the parts and the files Blender saved.

`ui/viewer.min.js` is built from `scripts/viewer/` with three.js (MIT): `cd scripts/viewer && npm install && npm run build`.

## Build

```bash
py scripts/build_zip.py
```

Writes `deploy/blender-1.0.17.ducky-plugin.zip` (scripts/ and deploy/ are not packed).

## License

MIT. Copyright (c) 2026 Mindful Path Company, LLC. See [LICENSE](LICENSE).

`assets/mcp/` is the official Blender MCP add-on, vendored unmodified — GPL-3.0-or-later, Copyright Blender Authors. See [assets/mcp/LICENSE.txt](assets/mcp/LICENSE.txt). Nothing in `backend/` or `skills/` imports it; it is copied into Blender and spoken to over TCP.
