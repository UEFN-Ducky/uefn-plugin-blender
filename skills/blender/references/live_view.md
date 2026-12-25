---
description: "Show the person your Blender work live (Watch in 3D): call blender_live_view first, share one item name when several agents build one model, and load the watcher in every headless blender -b run, background script or job runner"
keywords: "headless, background, blender -b, --factory-startup, --python, watch, live view, preview, sandbox, job runner, several agents, team, multi agent, same model, cursor"
metadata:
  label: "Live view"
---

# Live view: the person always sees the build

The **Watch in 3D** button above the chat opens a look-only 3D view of your scene. New parts build themselves on screen, reshaped parts morph, moved parts glide. Always show it: call `blender_live_view(item="Hypercar")` before the first modeling step.

The view's title is the `item`. A cursor with your chat's name goes to the part you are on, and the status line says the part's name. So name every object when you create it. In a call that edits existing objects, use their names (`bpy.data.objects["wheel_FL"]`): your cursor goes there while the call runs.

The **Blender** tab (its button in the title bar, or Settings → Installed → Blender) shows every build at once, headless ones included, with the parts and the saved `.blend`, `.glb` and `.fbx` files. Save your work as real files in your sandbox's `work` folder (up to three folders deep): they show up there, and the person opens them in Blender with one press.

## Open Blender

Nothing else to do. The view updates after every `blender_execute_blender_code` call, never in the middle of one, so make one part per call.

## Several agents on one model

Every agent calls `blender_live_view` with the **same `item`**. The person sees everybody's parts in one scene, each part glowing in its agent's color. The answer lists the others in `same_item_agents`; empty means nobody else used that name yet.

1. **Split first.** One agent owns each part. Write down which parts each agent makes, the shared origin, the units and the sizes where parts meet.
2. **Build each part at its final place**, not at the origin: the view joins the scenes as they are.
3. **Object names are unique over the whole team** (`seat_L`, never `Cube`). Two runs with the same name in the same place, or with the same shape, count as one part, and the newest version shows.
4. **All in the open Blender, or all headless.** The view shows one or the other. In the open Blender calls run one after another, so short calls let the others work. Headless agents work at the same time: that is faster for big models.
5. Headless: each agent has its own script and its own `.blend`, and never saves over another agent's file. One agent appends all the files into the final scene at the end.
6. One agent running several scripts at once gets a cursor per script, named after the script: call it `front_wheel.py`, not `job2.py`.

## Headless runs

The view cannot see a Blender you start yourself unless the watcher is the **first** `--python`. It only reads the scene.

```powershell
blender -b --factory-startup --python "$env:LOCALAPPDATA\UEFN-Ducky\blender_live\uefn_ducky_live.py" --python build.py -- args
```

- In a Python job runner: `os.path.expandvars(r"%LOCALAPPDATA%\UEFN-Ducky\blender_live\uefn_ducky_live.py")`, on Linux and macOS `~/.cache/UEFN-Ducky/blender_live/uefn_ducky_live.py` (or under `$LOCALAPPDATA` when it is set).
- Expand the path where Blender runs: a sandbox has its own `LOCALAPPDATA`, and `blender_live_view` puts the file into this chat's.
- Call `bpy.context.view_layer.update()` after each finished part. A script that only uses `bpy.data` tells Blender nothing until it saves, renders or ends, so without it everything appears at once at the end.

## Check it

Call `blender_live_view` within three minutes of a headless run. `headless_seen: true` means the person can see it. `false`: the watcher was not loaded. Look for `[uefn-ducky] live view:` in Blender's output, and check that the watcher comes before your script and that the path was expanded.
