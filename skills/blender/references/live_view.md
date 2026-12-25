---
description: "Show the person your Blender work live (Watch in 3D): call blender_live_view first, and load the watcher in every headless blender -b run, background script or job runner"
keywords: "headless, background, blender -b, --factory-startup, --python, watch, live view, preview, sandbox, job runner"
metadata:
  label: "Live view"
---

# Live view: the person always sees the build

The **Watch in 3D** button above the chat opens a look-only 3D view of your scene. New parts build themselves on screen, reshaped parts morph, moved parts glide. Always show it: call `blender_live_view` before the first modeling step.

The **Blender** tab (its button in the title bar, or Settings → Installed → Blender) shows every build at once, headless ones included, with the parts and the saved `.blend`, `.glb` and `.fbx` files. Save your work as real files in your sandbox's `work` folder (up to three folders deep): they show up there, and the person opens them in Blender with one press.

## Open Blender

Nothing else to do. The view updates after every `blender_execute_blender_code` call, never in the middle of one, so make one part per call.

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
