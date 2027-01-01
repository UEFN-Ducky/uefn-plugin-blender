---
description: "Show the person your Blender work live (Watch in 3D): call blender_live_view first, share one item name when several agents build one model, and load the watcher in every headless blender -b run, background script or job runner"
keywords: "check picture, render without a window, screenshot headless, quick helper, quick-helper, helpers, look up, speed up, headless, background, blender -b, --factory-startup, --python, watch, live view, preview, sandbox, job runner, several agents, sub-agents, subagent, parallel, fastest, team, multi agent, /blender watch, same model, cursor, notes, comment, feedback on the 3D view"
metadata:
  label: "Live view"
---

# Live view: the person always sees the build

The **Watch in 3D** button above the chat opens a look-only 3D view of your scene. New parts build themselves on screen, reshaped parts morph, moved parts glide. Always show it: call `blender_live_view(item="Hypercar")` before the first modeling step.

The view's title is the `item`. A cursor with your chat's name goes to the part you are on, and the status line says the part's name. So name every object when you create it.

A time-lapse button plays the whole build from the first part to now, by everyone on the item. It is made from your runs: finished parts under stable names, one after the other, give a good one.

The button stays above your chat until the person closes it. They bring it back with `/blender watch` in the chat box, or ask you: `blender_live_view(show=true)`. Use `show=true` only when they ask, also when `/blender watch` reaches you as a message. The camera is theirs too: nothing you build moves it. They see markers and a list of who works on what, with a Go button per agent. Teammates are in that list, with a cursor, from the moment they start, before their first part; quick helpers stand under the agent that sent them.

The **Blender** tab (its button in the title bar, or Settings → Installed → Blender) shows every build at once, headless ones included, with the parts and the saved `.blend`, `.glb` and `.fbx` files. Save your work as real files in your sandbox's `work` folder (up to three folders deep): they show up there, and the person opens them in Blender with one press.

Materials show as in Blender: node textures, image textures at full size, normal and bump maps, coat, glass and emission. So give a part its real material as soon as it is built.

The scene's own light shows too, as in Blender's Rendered view with EEVEE: every lamp with its soft shadows, the world's nodes or picture as background and reflections, and the floor. Raytraced reflections show when `scene.eevee.use_raytracing` is on. A scene nobody lit is shown in Blender's Material Preview light. So for a model worth looking at, add a floor, two or three area lamps and a world early (skill `lighting`), in one script of the team only: the newest run with lamps lights the view. A `TEX_SKY` node does not show; use a picture or gradient nodes.

## Notes from the person

In the view the person clicks a part, writes a note, adds pictures or files, and sends one or more notes to an agent. You get one message, "My notes on the 3D view": each note names the part, who made it, the spot in Blender coordinates, a picture of what they saw with the spot circled, and the files they attached.

1. Open every picture and file first (`view_image` for pictures).
2. Fix the named part itself, under the **same object name**, so the person sees it change on screen.
3. You lead other agents? Decide per note: do small fixes yourself, and give a note about someone's part to the agent who made it, or to a new sub-agent when that one is gone. Pass on the words, the spot and the file paths. A walled sandbox can't open another chat's files: put a copy in it.
4. Answer per note number what you changed.

## Headless is the default, always

Every job runs headless ("Headless runs" below), alone or in a team. Never open Blender and never use the person's open one, unless they asked for that in their own words. Then the view updates after every `blender_execute_blender_code` call, never in the middle of one, so make one part per call, and name the objects you edit in the code: your cursor goes to them.

## Quick helpers: never look things up alone

When your start rules say "Quick helpers", you have a `quick-helper` (your `Agent` tool). It only reads: files, skills, Blender docs, web pages. It can't run Blender, build or look at the scene.

- **Before you model, send up to three in one message**, one question each. Good ones: "Real sizes of a V10 engine block, heads and intake, in mm, with sources", "Which functions in `work/tools/kit.py` make bolts and pipes? Name, arguments, line", "How does bpy 5.x make a bevel with custom profile points? Exact property names".
- Send them again whenever a part needs facts you don't have, for the next parts while the current one renders in the background.
- One file, or one bpy name (`blender_get_python_api_docs`): look yourself, that is faster.
- Building is never a helper's job: that is a parallel run or a sub-agent (below). A sub-agent sends its own helpers.
- **The person says "quick helpers"?** They mean these, in your own chat: never a new team or group. Send them for every look-up of the job. Is the work itself building? Say in one line that quick helpers only read, build it yourself in parallel runs, and ask with `ducky_ask_user` before you start more agents.
- Call only these "quick helpers" when you talk to the person. A chat of its own is an "agent".
- How to ask well: `skill_read_subskill("ducky", "quick_helpers")`.

## Several agents on one model

### Pick the fastest way

Count the parts that can be made without waiting for each other, then take the first row that fits:

| The job | Do it like this |
|---|---|
| 1 to 3 simple parts | Alone, one headless script per part. A helper costs more time than it saves |
| Many parts you can already describe exactly (sizes, position, style) | **Alone, in parallel:** one script per part, up to 4 headless runs at once. Fastest and cheapest: no second agent has to read anything |
| Big parts that each need their own looking, judging and fixing (body, interior, engine) | **One sub-agent per part**, at most as many as there are such parts |
| Several such areas that are big themselves | **Agents with their own sub-agents:** one lead per area, each lead splits its area by this same table |

- Agents and teams come from UEFN Ducky itself (`skill_read_subskill("ducky", "groups_and_lanes")`). The Blender tools only show them: a team's agents share one view by themselves, sub-agents listed under their lead.
- **One sub-agent, one part, then it ends.** Its task names: the `item`, its part names, origin, units, exact place and size, the points where it meets other parts, the style, and the file to save. It saves its `.blend`, answers with the path and the part names, and stops. Its parts stay in the view.
- **Nobody can open another agent's sandbox.** Before a sub-agent starts, copy what it needs (sizes, scripts, material kit, reference pictures, base `.blend`) into **its own** sandbox's `work` folder, or into a folder of the project everyone can read, and name that path in its task. A path into your sandbox stops it at its first step.
- Make the plan and the shared sizes **before** anyone starts, then start everyone at once. The lead builds a part too instead of waiting.
- Mirrored and repeated parts are never a task: build one, instance the rest in the final scene.
- Each Blender run needs memory: more than 4 at once on one PC is usually slower, not faster.

A cursor's name is the chat's name. Parallel runs of one agent are named after their script; set `DUCKY_AGENT` to give one a better name:

```powershell
$env:DUCKY_CHAT = "<your chat id>"
$env:DUCKY_AGENT = "Front wheel"
blender -b --factory-startup --python "$env:LOCALAPPDATA\UEFN-Ducky\blender_live\uefn_ducky_live.py" --python front_wheel.py
```

### Rules for sharing a model

Every agent calls `blender_live_view` with the **same `item`**. The person sees everybody's parts in one scene, each part glowing in its agent's color. The answer lists the others in `same_item_agents`; empty means nobody else used that name yet.

1. **Split first.** One agent owns each part. Write down which parts each agent makes, the shared origin, the units and the sizes where parts meet.
2. **Build each part at its final place**, not at the origin: the view joins the scenes as they are.
3. **Object names are unique over the whole team** (`seat_L`, never `Cube`). Two runs with the same name in the same place, or with the same shape, count as one part, and the newest version shows.
4. **Everyone headless.** The view shows headless runs or the open Blender, never both together, and headless agents work at the same time.
5. Each agent has its own script and its own `.blend`, and never saves over another agent's file. One agent appends all the files into the final scene at the end.
6. Name scripts after their part: `front_wheel.py`, not `job2.py`.

## Headless runs

The view cannot see a Blender you start yourself unless the watcher is the **first** `--python`. It only reads the scene.

```powershell
$env:DUCKY_CHAT = "<your chat id>"
blender -b --factory-startup --python "$env:LOCALAPPDATA\UEFN-Ducky\blender_live\uefn_ducky_live.py" --python build.py -- args
```

- `DUCKY_CHAT` is the chat the run belongs to; `blender_live_view` gives the command with your id. An ordinary terminal is tied to no chat, so without it the run shows up in none. A runner shared by a team can use the lead's id.
- In a Python job runner: `os.path.expandvars(r"%LOCALAPPDATA%\UEFN-Ducky\blender_live\uefn_ducky_live.py")`, on Linux and macOS `~/.cache/UEFN-Ducky/blender_live/uefn_ducky_live.py` (or under `$LOCALAPPDATA` when it is set).
- Expand the path where Blender runs: a sandbox has its own `LOCALAPPDATA`, and `blender_live_view` puts the file into this chat's.
- Call `bpy.context.view_layer.update()` after each finished part. A script that only uses `bpy.data` tells Blender nothing until it saves, renders or ends, so without it everything appears at once at the end.

## See your work

There is no window to take a screenshot of. Render a small picture at the end of your script and open it with `view_image`. Workbench takes a second and needs no lights or materials:

```python
import math
import bpy
from mathutils import Euler, Vector

def look(path, turn=45, tilt=70, size=900):
    """One check picture of everything visible. turn 0 = front, 90 = right side; tilt 90 = eye level, 0 = from above."""
    scene = bpy.context.scene
    bpy.context.view_layer.update()
    pts = [o.matrix_world @ Vector(c) for o in scene.objects if o.type in {"MESH", "CURVE", "FONT"} and not o.hide_render for c in o.bound_box]
    low, high = (Vector(f(p[i] for p in pts) for i in range(3)) for f in (min, max))
    far = max((high - low).length, 0.01)
    cam = bpy.data.objects.new("check_cam", bpy.data.cameras.new("check_cam"))
    scene.collection.objects.link(cam)
    cam.data.type, cam.data.ortho_scale, cam.data.clip_start, cam.data.clip_end = "ORTHO", far * 1.05, far * 0.01, far * 4
    cam.rotation_euler = Euler((math.radians(tilt), 0, math.radians(turn)))
    cam.location = (low + high) / 2 + cam.rotation_euler.to_matrix() @ Vector((0, 0, far * 2))
    r, before = scene.render, (scene.camera, scene.render.engine)
    scene.camera, r.engine = cam, "BLENDER_WORKBENCH"
    r.resolution_x = r.resolution_y = size
    r.resolution_percentage, r.image_settings.file_format, r.filepath = 100, "PNG", path
    shade = scene.display.shading
    shade.light, shade.color_type, shade.show_cavity = "STUDIO", "MATERIAL", True
    bpy.ops.render.render(write_still=True)
    scene.camera, r.engine = before
    bpy.data.cameras.remove(cam.data)  # takes the camera object with it

look(r"C:\full\path\to\check_front.png", turn=0, tilt=90)
look(r"C:\full\path\to\check_34.png")
```

- Save the `.blend` before the pictures, and give a full path: a relative one lands next to Blender.
- One part alone: set `hide_render` on the others. Materials and light: the same camera with `BLENDER_EEVEE`, a light and a world. A Linux machine without a display renders with `CYCLES`.
- Sizes, triangle counts, flipped faces: `print()` them. Pictures can't measure.

## Check it

Call `blender_live_view` within three minutes of a headless run. `headless_seen: true` means the person can see it. `false`: the watcher was not loaded, or `DUCKY_CHAT` was not set to this chat. Look for `[uefn-ducky] live view:` in Blender's output, and check that the watcher comes before your script and that the path was expanded.
