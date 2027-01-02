---
description: "Find mistakes before a long animation render: a grey clay film of every frame with Workbench, one real picture per second, a contact sheet to read them all at once, and a time estimate (tested bpy for Blender 5.2, headless)"
metadata:
  label: "Cheap checks before a long render"
---

# Cheap checks before a long render

Two passes find nearly everything a full render would show, for a few percent of its time:

1. **Clay film:** every frame, all grey, Workbench. Nothing hides in the dark or behind a texture, so you see sliding feet, popping hands, parts going through each other and camera jumps. 72 frames of a small scene took 4 seconds.
2. **One picture per second:** real materials, light, fog and lens. Shows the wrong time of day, blown windows, flat fog, missing textures.

Fix the clay film until it is clean, then do the second pass. Only then the long render.

```python
import bpy, os
import numpy as np

def clay_pass(folder, width=640):
    s = bpy.context.scene; r = s.render
    keep = (r.engine, r.resolution_x, r.resolution_y, r.filepath, r.use_compositing)
    r.resolution_x, r.resolution_y = width, round(width * keep[2] / keep[1] / 2) * 2
    r.engine = "BLENDER_WORKBENCH"; r.use_compositing = False
    sh = s.display.shading
    sh.light = "STUDIO"; sh.color_type = "SINGLE"; sh.single_color = (0.6, 0.6, 0.6)
    sh.show_cavity = True; sh.show_shadows = True
    r.filepath = os.path.join(folder, "clay_")
    bpy.ops.render.render(animation=True)
    r.engine, r.resolution_x, r.resolution_y, r.filepath, r.use_compositing = keep

def one_per_second(folder, percent=50):
    s = bpy.context.scene; r = s.render
    keep = (s.frame_step, r.resolution_percentage, r.filepath)
    s.frame_step = max(1, round(r.fps / r.fps_base)); r.resolution_percentage = percent
    r.filepath = os.path.join(folder, "look_")
    bpy.ops.render.render(animation=True)
    s.frame_step, r.resolution_percentage, r.filepath = keep

def contact_sheet(folder, prefix, out, columns=6, every=1):
    """All pictures in one, in reading order, at half size. PNG files of one size."""
    names = sorted(n for n in os.listdir(folder) if n.startswith(prefix) and n.endswith(".png"))[::every]
    tiles = []
    for n in names:
        im = bpy.data.images.load(os.path.join(folder, n)); w, h = im.size
        px = np.empty(w * h * 4, np.float32); im.pixels.foreach_get(px)
        tiles.append(px.reshape(h, w, 4)[::2, ::2]); bpy.data.images.remove(im)
    h, w = tiles[0].shape[:2]; rows = -(-len(tiles) // columns)
    sheet = np.zeros((rows * h, columns * w, 4), np.float32); sheet[..., 3] = 1
    for i, t in enumerate(tiles):
        y = (rows - 1 - i // columns) * h; x = (i % columns) * w   # Blender rows start at the bottom
        sheet[y:y + h, x:x + w] = t
    im = bpy.data.images.new("sheet", columns * w, rows * h); im.pixels.foreach_set(sheet.ravel())
    im.filepath_raw = out; im.file_format = "PNG"; im.save(); bpy.data.images.remove(im)
```

Use `scene.render.image_settings.file_format = "PNG"` and a full path for `folder`, in an empty folder per round, or old pictures end up on the sheet.

## Read them

- Open the sheet with `view_image`. At most about 12 to 18 tiles per sheet, else you can't see a hand. `every=6` takes each sixth clay frame.
- Where something moves fast or touches something, open neighbouring frames one by one: a pop lasts one or two frames and falls between tiles.
- Write down frame numbers, fix, and run only that range again (`scene.frame_start`, `frame_end`).

## Before you press go

- Render the heaviest frame once at the final settings and time it. Frames × seconds is your estimate: tell the person.
- Simulations baked, textures found (`bpy.ops.file.report_missing_files()`), final resolution and samples set back.
- Numbered pictures, not a video file. To share the work, give each machine its own `frame_start` and `frame_end`.
- `scene.render.use_persistent_data = True` keeps a still set loaded between Cycles frames, if memory allows.

Blender stops with a shader error "out of memory" on the first Eevee picture? That is a memory limit on the terminal or sandbox, not your scene: Eevee alone can need more than 1 GB. Start it with more memory (`sandbox_launch`, `memory_mb`).
