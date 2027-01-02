---
name: blender
description: "Control Blender 5.1+ via UEFN-Ducky and the official Blender Lab MCP add-on — model anything with bpy (hard surface, faces, characters, organic, props, env), rig/skin/animate, cloth & hair, UVs/materials/baking, scene analysis (polycount, material users, datablock renames), screenshot verify loops, import/export to UEFN"
license: MIT
metadata:
  label: Blender
  version: 14
  author: UEFN-Ducky
  copyright: Copyright 2026 Mindful Path Company, LLC
  allow_redistribute: true
  managed_by: uefn-ducky
  source_plugin_id: blender
---

# Blender — director (model in Blender via MCP)

You drive Blender **5.1+** through the **blender** Store plugin (`blender_*` on the shared `uefn-ducky` MCP), which ships the **official Blender Lab MCP add-on**. Ducky is the MCP server and the LLM client — never spawn `uvx blender-mcp` or a second Blender MCP server.

## Always headless (HARD)

**Do all Blender work headless (`blender -b`), 100% of the time, in every job. Never open Blender, never work in the person's open one, never ask them to open it.** They watch in the 3D view (Watch in 3D), not in a Blender window. An open Blender is theirs: seeing it connected is no reason to use it.

The only exception: the person asks for it in their own words ("open Blender", "in my open Blender", "the scene I have open"). Then `blender_status(open_blender=true)` and `blender_execute_blender_code`, for that job only. A saved result they can open themselves is not a reason either: the Blender tab opens the `.blend` with one press.

**Reading the recipes in these skills:** many name the tools of the open Blender. Headless, they mean:

| The page says | You do |
|---|---|
| `blender_execute_blender_code`, "execute" | Put that code in your script and run it headless. No `result` needed: `print()` what you want to know |
| `blender_get_viewport_screenshot`, "screenshot" | Render a small picture from your script and open it with `view_image` (`live_view`, "See your work") |
| `blender_get_scene_info`, `blender_get_object_info` | `print()` names, `dimensions` and counts from `bpy.data` in your script |
| the 3D Viewport, `space.shading`, `region_3d`, `bpy.ops.view3d.*`, `screen` | There is no window: use a camera and render settings |
| state that stays between calls | Save the `.blend` at the end of a script, open it at the start of the next: `blender -b part.blend --python <watcher> --python next_step.py` |

**Blender-only work does NOT need the UEFN editor.** Do not wait for Fortnite.

**Path choice:** modeling can be Blender **or** UEFN. If unclear, ask once. Export-to-UEFN is a later step.

## Blender or Bob (when the **bob** plugin is installed)

The **bob** plugin builds solid parts from short scripts in milliseconds (`bob_*` tools, `skill_read_subskill("bob", "bob_or_blender")`). Which tool fits the job:

<!-- tool-choice:start -->
| Job | Tool |
|---|---|
| Solid parts, props, buildings, variants, quick pictures | **Bob** |
| Sculpting, cloth, simulation, hand edits | **Blender** |
| Mixed models (solid body, sculpted or simulated bits) | **Both**, with the same item name |
<!-- tool-choice:end -->

With the plugin setting `tool_choice` on `ask` (the default), ask the person **once per job** through `ducky_ask_user`, your own suggestion first ("Crate with panels: Bob (suggested), Blender or both?"). The answer holds for the whole job and the whole team: never one question per part or per agent. No question when the person named a tool, when only one of the two plugins is installed, or when `tool_choice` is `bob`, `blender` or `best` (you choose by the table). Both: the same `item` in `bob_live_view` and `blender_live_view`, then `bob_to_blender`.

**SaaS generation:** Install Store plugin **meshy** (`meshy_*`) or **studio3d** (`studio3d_*`). Then import / clean / export here. Those plugins are **not** part of this one. Free Poly Haven / Sketchfab downloads: `urllib` in your script, then `import_assets`.

## Prerequisites

1. Plugin **blender** installed + enabled (copies the add-on into Blender's user extensions).
2. Blender **5.1+** installed. It does not have to be open: `blender_status` answers `connected: false` in a normal job. `blender_exe` in its answer is the program to run.

Never uv / GitHub / zip installs. Never tell anyone to tick MCP, allow online access, or type a port.

## Tools

| Tool | Use |
|------|-----|
| `blender_live_view` | **First call of every Blender job.** Pass `item`, the same one for every agent on that model. Shows the person the Watch in 3D button; returns the headless command and whether your headless run is really seen |
| `blender_status` | Where Blender is installed (`blender_exe`), the headless command, whether the person has Blender open. `open_blender=true` opens it: only when they asked |
| `blender_get_python_api_docs` | Live bpy docs, no open Blender needed: `bpy.ops.mesh.primitive_cube_add`, `bpy.types.Mesh`; trailing `*` discovers (`bpy.ops.mesh.primitive_*`). **Call before inventing an operator or property.** |

Only for work in the open Blender the person asked for:

| Tool | Use |
|------|-----|
| `blender_get_scene_info` | **All** objects (name, type, collection, location, dimensions, verts), collections, materials, mode, selection |
| `blender_get_object_info` | One object: transform, modifiers (with `show_render`), materials, mesh/tri counts, UV layers |
| `blender_get_viewport_screenshot` | Viewport PNG |
| `blender_execute_blender_code` | Run Python in the open Blender — the only mutator |

### Save before export (HARD, headless too)

Save the `.blend` with `bpy.ops.wm.save_as_mainfile(filepath=...)` first, then export FBX/GLB. Never write a new scene with `bpy.data.libraries.write` (Blender 5.2 crashes in it and the unsaved model is lost).

### Execute contract (open Blender only)

- `import bpy` yourself; assign a **JSON-friendly dict** to `result` (`result = {"name": ob.name, "verts": len(me.vertices)}`). Not a dict → error. Non-serializable values fall back to `repr` — prefer `.name` over the datablock.
- `print()` returns as `stdout`; exceptions return as the error. No `sys.exit`, `wm.quit_blender`, factory resets (sandboxed).
- **Inspect, then mutate.** First call reads (`bpy.data.*` → `result`), second call changes. Never guess object names — read them.
- **One named object per mutating call.** Primitive add, rename to `SM_*`/`SK_*`, material, modifier, and join are separate calls (save `.blend` before destructive ops). Never a whole chair/prop in one script — the ledger records one revertable row per call; Revert deletes what that call added.
- Renders / bakes may take minutes; wait for the response, never re-issue.
- **Save before export (HARD).** Save the `.blend` with `bpy.ops.wm.save_as_mainfile(filepath=..., copy=True)` first, then export FBX/GLB in a separate call. Never write a new scene with `bpy.data.libraries.write` (Blender 5.2 crashes in it and the unsaved model is lost). If a call says Blender crashed, rebuild from the last saved `.blend`.

## Always show your work live (HARD)

1. **Call `blender_live_view(item="<what you build>")` first**, in every Blender job, before you model anything. The item ("Hypercar") is the title of the view.
2. Tell the person once, in one line: "Press **Watch in 3D** above the chat to watch."
3. Work headless, and never without the watcher below: without it the person sees nothing.
4. **Several agents on one model: every agent passes the same `item`.** The person then sees all parts in one view, with a named cursor per agent. **Four or more independent parts? Read `live_view`, "Several agents on one model", before you start:** it says when parallel runs, sub-agents (one part each, then they end) or a team is fastest, and the rules for sharing a model.
5. **Give every object its real name when you create it** (`wheel_FL`, never `Cube.003`): the view shows the name of the part you are on, and your cursor goes to it.
6. **Use quick helpers for every look-up** when your start rules name them: before you model, send up to three `quick-helper`s in one message (real sizes, bpy facts, what your own scripts hold) and build from their answers. They only read, never build. The person sees them in the view, under your name (`live_view`, "Quick helpers").

While you use Blender, a **Watch in 3D** button floats above the chat box: it opens a fly-around view of your scene where each new, moved or reshaped part builds itself on screen.

**The headless command.** The view sees your run (in a terminal or a sandbox) only when the watcher loads first. Always pass it before your script; it only reads the scene. `DUCKY_CHAT` says which chat the run belongs to (`blender_live_view` gives the command with your id): without it, a run in a terminal shows up in no chat.

```powershell
$env:DUCKY_CHAT = "<your chat id>"
blender -b --factory-startup --python "$env:LOCALAPPDATA\UEFN-Ducky\blender_live\uefn_ducky_live.py" --python build.py
```

Linux and macOS: `"${LOCALAPPDATA:-$HOME/.cache}/UEFN-Ducky/blender_live/uefn_ducky_live.py"`. `blender_live_view` puts the file there. A job runner or wrapper of your own needs the same extra `--python` and `DUCKY_CHAT`; one shared by a team can use the lead's id. After the first run call `blender_live_view` again: `headless_seen` must be true, else fix the command before going on. In a long script call `bpy.context.view_layer.update()` after each finished part, so the person sees it appear instead of everything at the end.

## Core loop (every asset)

1. `blender_live_view(item=...)`: the button and the headless command
2. Plan → load the right pack or blender subskill below
3. One script per part: build it, `bpy.context.view_layer.update()` after each finished object, print sizes and counts, save the `.blend`, render a small check picture
4. `view_image` on that picture → compare → fix the script → run it again
5. Ship: `skill_read_subskill("blender", "uefn_export")` (static) or `skill_read_subskill("blender", "skeletal_export")` (rigged)

Never invent scene state: print it.

**Reference photo attached:** fill `skill_read_subskill("blender", "reference_analysis_template")` before mutating, then `reference_match`. Match camera before micro-detail.

## Quality bar (every asset)

1. **Intent first:** one line on what the player sees, from how far, and the budget class (`prop-artist` → `intent-first`, `asset-optimization` → `budgets-by-class`).
2. **Blockout at real scale**, then detail. Print `ob.dimensions`, never judge by eye.
3. **A check picture after every run** that changes the shape, then a short critique: silhouette, proportions, floating parts, shading on hard edges, default grey slots. Fix the worst one. At most 3-5 passes per stage.
4. **Multi-angle before done:** front, side, back and ¾, plus wire and per-island colour (`qa-review` → `turntable-and-views`). Match a reference by silhouette IoU ≥ 0.85 (`qa-review` → `silhouette-iou`).
5. **QA score before export:** `qa-review` → `bpy-qa-score` (budget, n-gons, normals, doubles, UVs, influences, pivot, names). Errors block export; then `export-pipeline` → `export-verify` re-imports the file.

## Route — task → pack → subskill → first call

`skill_read_subskill("<pack>", "<subskill>")`. "First call" is the first thing to do; `execute` means your headless script (see "Always headless").

| Task | Pack → subskill | First call |
|---|---|---|
| photoreal / hyperrealistic scene or film | `realistic-style` → `photoreal-workflow`, `real-sources` | reference pictures |
| weapon, sci-fi crate, panels | `hard-surface` → `midpoly-stack`, `detail-kits` | `blender_get_object_info` (dims) |
| buildings, kits, stairs, pipes, cables | `procedural-modeling` → `generators` | execute |
| scatter, GN graph as JSON | `geometry-nodes` → `gn-json-graphs` | execute |
| clutter that settles | `set-dressing` → `physics-drop`; `physics-sim` → `rigid-body-drop` | execute |
| pivots, origin, weld parts | `scene-assembly` → `origin-and-weld` | `blender_get_scene_info` |
| headless sculpt (inflate, smooth, detail) | `sculpting` → `sculpt-chain` | execute |
| match a creature to a drawing | `creature-artist` → `ref-compare` | `blender_get_viewport_screenshot` |
| retopo + topology report | `retopology` → `retopo-methods-and-report` | execute |
| seams, texel density, pack, lightmap UV2 | `uv-workflow` → `uv-seams-texel-pack` | execute |
| PBR presets, value lint | `blender-materials` → `pbr-presets-and-lint` | execute |
| edge wear, dirt, wet, snow | `blender-materials` → `pbr-wear-layers` | execute |
| wire a downloaded texture set | `texture-workflow` → `texture-set-wiring` | execute |
| bake normal / AO / curvature / ID with a cage | `texture-workflow` → `bake-maps-cage` | `blender_get_object_info` (UVs) |
| pack ORM | `compositing` → `orm-pack-compositor` | execute |
| hand-painted AO + curvature in albedo | `hand-painted-style` → `ao-curvature-into-albedo` | execute |
| studio / product light for look-dev | `lighting` → `lookdev-light-presets` | execute |
| AgX vs PBR Neutral review | `lookdev` → `review-transforms` | execute |
| preview / final / product render | `rendering` → `render-quality-presets` | execute |
| long animation render | `rendering` → `cheap-checks` | execute |
| looks like a video game: lens, grain, hand-held | `compositing` → `lens-look`; `camera-cinematography` → `handheld` | execute |
| rig check, weights, influences | `rigging` → `rig-check-and-weights` | `blender_get_object_info` |
| visemes, L/R face keys | `rigging` → `visemes-and-face-split` | execute |
| clean, loop-check game clips | `blender-animation` → `game-clip-cleanup` | execute |
| mocap / BVH retarget | `blender-animation` → `retarget-mocap` | execute |
| cloth fabric presets | `cloth-sim` → `fabric-physical-presets` | execute |
| hair export budgets | `hair-groom` → `groom-export-budgets` | `blender_get_object_info` |
| tri / material / texture budget | `asset-optimization` → `budgets-by-class` | `blender_get_scene_info` |
| LOD chain | `lod-pipeline` → `lod-chain-recipe` | execute |
| UCX collision hulls | `collision-proxy` → `ucx-hull-recipe`, `engine-naming` | execute |
| QA score, views, turntable | `qa-review` → `bpy-qa-score`, `turntable-and-views` | execute |
| 3D print check | `qa-review` → `print3d-check` | execute |
| choose a format, verify export | `export-pipeline` → `format-matrix`, `export-verify` | save `.blend`, then execute |
| Unreal / Unity / Godot settings | `unreal-export` → `fbx_settings`; `unity-export` → `unity-fbx-settings`; `godot-export` → `godot-gltf-settings` | save `.blend`, then execute |
| UEFN static / rigged | `blender` → `uefn_export` / `skeletal_export` | save `.blend`, then execute |

## Scene analysis prompts (out of the box)

These are the official Lab demos — each is one read-only execute, `result` carries the answer:

- **Rename datablocks to match objects** — `for o in bpy.data.objects: if o.data and o.data.users == 1: o.data.name = o.name`; report `renamed: [...]`. Skip shared data (`users > 1`).
- **Material users** — `{m.name: [o.name for o in bpy.data.objects if any(s.material is m for s in o.material_slots)] for m in bpy.data.materials}`; also `m.users` for orphan detection.
- **Highest polycount (linked, render-visible)** — iterate `bpy.context.scene.objects` only (not `bpy.data.objects`), require `o.type == 'MESH'`, use `o.evaluated_get(depsgraph).data` from `bpy.context.evaluated_depsgraph_get()` so Solidify/Subdivision/Array count; sort by `sum(len(p.vertices) - 2 for p in polygons)`. State whether modifiers were included.
- **Document a Geometry Nodes tree** — read `ng.nodes` (`type`, `label`, `inputs/outputs` links via `ng.links`), write findings into `bpy.data.texts.new("GN_Notes")`, add `NodeFrame` nodes with `label` and parent related nodes to them. Details: `skill_read_subskill("geometry-nodes")`.
- **Pre-export audit** — `skill_read_subskill("qa-review")`: manifold, single-user materials named `MAT_*`, `SM_`/`SK_` names, no absolute texture paths (`bpy.path.abspath`, `image.filepath.startswith("//")`).

## Route — blender pack subskills (`skill_read_subskill("blender", "<id>")`)

Ducky bpy + UEFN ship. Load `core` (this file) for the execute contract.

### Core
| Id | When |
|----|------|
| `bpy_fundamentals` | bpy data/context/ops model, modes, selection, bmesh, safe scripting |
| `live_view` | Showing the person your work live, quick helpers, several agents on one model, sharing files with sub-agents, headless `blender -b` runs, check pictures without a window, job runners, when nothing shows |
| `scene_organization` | Naming `COL_`/`SM_`/`SK_`/`MAT_`, collections, units, orphan purge |
| `verify_loop` | Screenshot compare discipline, shading modes, turntables |
| `topology_fundamentals` | Poles, edge flow, n-gons, density — why shading/deform fails |
| `scale_library` | Real-world sizes in meters + Fortnite-scale notes |
| `modifiers` | Bevel, Boolean, Mirror, Subdiv, Array, Smooth by Angle, stack order |
| `mesh_cleanup` | Normals, non-manifold, doubles, degenerate, audit script |
| `blockout` | Proportion pass at real-world scale before detail |
| `organic_forms` | Soft volumes, subdivision silhouettes, proportional editing (bpy, no brushes) |
| `sculpt_brushes` | Headless sculpt strokes, masks, mesh filters |
| `trim_sheets` | Shared atlas / trim UVs bpy |
| `polycount_budgets` | Triangle budgets by asset class |
| `style_routing` | Engine/phase/style matrix for specialist packs |
| `reference_match` | Photo → analyze → build → compare |
| `reference_analysis_template` | Fill before MCP when a reference image is attached |
| `import_assets` | Import FBX/glTF/OBJ/USD, fix scale/axes, clean AI meshes |
| `skeletal_export` | Rigged/animated FBX → UEFN |
| `uefn_export` | Static FBX/glTF → UEFN (not generic Unreal — that is pack `unreal-export`) |
| `connection` | The person asked for work in their open Blender and it does not connect |

## Route — specialist packs (`skill_read_subskill("<pack-id>")`)

Omit subskill id to list refs. `core` is that pack's SKILL.md. Folded bpy recipes are `bpy-*` stems. **UEFN export always** `skill_read_subskill("blender", "uefn_export")`.

### Disciplines
| Pack | When |
|------|------|
| `hard-surface` | Sci-fi, weapons, industrial, kitbash, mid-poly + weighted normals |
| `prop-artist` | Everyday / hero props, kitbash, furniture |
| `vehicle-artist` | Cars, ships, mechs, movable parts + pivots |
| `environment-artist` | Modular kits, grid math, pivots, trim sheets |
| `vegetation-artist` | Trees, plants, foliage cards, scatter |
| `character-artist` | Anatomy, clothing, facial topology, hands/feet |
| `creature-artist` | Monsters, quadrupeds, wings/tails |
| `character-archetypes` | Races/roles (elf, mecha, knight, …) |

### Pipeline
| Pack | When |
|------|------|
| `sculpting` | Massing beyond box modeling |
| `retopology` | Game-ready quads over sculpt/AI mesh |
| `uv-workflow` | Seams, unwrap, texel density, packing |
| `blender-materials` | Principled PBR / stylized shading (`materials` is a different Store plugin) |
| `texture-workflow` | High→low bake, atlases |
| `hair-groom` | Hair cards, Curves hair |
| `cloth-sim` | Cloth sim as fold generator |
| `lookdev` | Studio lights / viewport so screenshots read form |
| `geometry-nodes` | Procedural arrays / scatter / generators |
| `procedural-modeling` | Rocks, roads, cables, buildings (procedural) |
| `lighting` | Mood, cinematic lighting |
| `camera-cinematography` | Lenses, framing, camera moves |
| `rendering` | Final renders, passes |
| `compositing` | Grade, beauty stack |
| `vfx-fx` | Smoke, fire, particles |
| `physics-sim` | Rigid/soft body, destruction |
| `rigging` | Bones, IK, weights, shape keys |
| `blender-animation` | Keyframes, NLA, cycles (`animation` is a different Store plugin) |
| `scene-assembly` | Large scene layout, linking |
| `set-dressing` | Prop placement, narrative clutter |
| `archviz` | Interiors/exteriors |
| `asset-optimization` | Polycount, cleanup |
| `lod-pipeline` | LOD chain |
| `collision-proxy` | UCX / convex colliders |
| `export-pipeline` | Generic FBX/glTF/USD |
| `unreal-export` | Generic Unreal FBX/UCX (UEFN still uses `uefn_export`) |
| `unity-export` | Unity GLB/FBX |
| `godot-export` | Godot glTF |
| `qa-review` | Audit + checklist before export |

### Style / world / genre (compact)

Load `skill_read_subskill("blender", "style_routing")` for the full matrix. Signals:

- Horror: `horror-style`, `psx-horror-style`, `cosmic-eldritch-horror`, `body-horror-style`, `analog-found-footage-horror`, `liminal-space-style`, `folk-horror-style`, `mascot-puppet-horror`, `dream-weirdcore-style`, `indie-horror-aesthetics`
- Look: `lowpoly-style`, `anime-style`, `manga-style`, `cartoon-style`, `comic-book-style`, `voxel-style`, `isometric-style`, `stylized-style`, `realistic-style`, `pixel-art-style`, `hd-2d-style`, `hand-painted-style`, `painterly-style`, `stop-motion-craft-style`, `chibi-style`, `noir-style`, `minimalist-style`, `vector-style`, `frutiger-aero-style`, `retro-8bit-style`, `retro-16bit-style`
- Mood/world: `cozy-wholesome-mood`, `dark-gritty-mood`, `dream-surreal-mood`, `neon-retrofuturism`, `brutalist-mood`, `fantasy-worlds`, `sci-fi-punk-worlds`, `historical-worlds`, `apocalypse-worlds`, `biome-worlds`, `visual-console-eras`
- Genre: `genre-action-combat`, `genre-shooter`, `genre-rpg`, `genre-survival`, `genre-stealth`, `genre-puzzle-platformer`, `genre-metroidvania-roguelike`, `genre-soulslike`, `genre-strategy-sim`, `genre-racing-sports`, `genre-narrative-vn`, `genre-card-party-idle`, `genre-open-world-sandbox`

## Don'ts

- Don't open Blender, and don't work in the person's open one, unless they asked for it in their own words.
- Don't wipe the scene without user confirmation.
- Don't tell users to install uv, clone blender-mcp from GitHub, or add a Blender MCP server to their IDE — Ducky is the server.
- Don't invent `bpy.ops.*` names — `blender_get_python_api_docs` first.
- Don't return Blender datablocks in `result` — return names/numbers.
- Don't ship raw AI/Studio meshes for deforming characters — retopo first.
- Don't mix Studio API setup into this plugin — use **studio3d**.
- Don't load Store packs `animation` or `materials` for Blender work — those are other plugins; use `blender-animation` and `blender-materials`.
