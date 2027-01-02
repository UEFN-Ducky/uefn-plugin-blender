---
description: "Hand-held camera shake in bpy that leaves your keyed camera move untouched: slow sway plus fast tremor as noise on the delta channels, with amounts for tripod, calm hand, walking, running and car (tested for Blender 5.2)"
metadata:
  label: "Hand-held camera shake"
---

# Hand-held camera shake

Key the move you want first. Then add the hand on the camera's **delta** channels: the keyed path stays clean, and you can change or remove the shake at any time.

```python
import bpy, math

def handheld(cam, degrees=0.35, metres=0.006, hz=1.2, seed=0):
    from bpy_extras import anim_utils
    s = bpy.context.scene
    fps = s.render.fps / s.render.fps_base
    size = {"delta_rotation_euler": math.radians(degrees), "delta_location": metres}
    for path in size:
        cam.keyframe_insert(path, frame=s.frame_start)
    ad = cam.animation_data
    for fc in anim_utils.action_get_channelbag_for_slot(ad.action, ad.action_slot).fcurves:
        if fc.data_path not in size:
            continue
        for octave, (speed, share) in enumerate(((1, 1.0), (4, 0.25))):   # slow sway + fast tremor
            m = fc.modifiers.new("NOISE")
            m.scale = fps / (hz * speed)
            m.strength = 2 * size[fc.data_path] * share
            m.phase = seed + fc.array_index * 17.3 + octave * 91.7 + (50 if "loc" in fc.data_path else 0)
```

Run it once per camera: a second call adds more noise on top. The camera must use Euler rotation (`rotation_mode = "XYZ"`).

| Who holds it | degrees | metres | hz |
|---|---|---|---|
| Tripod touched by wind | 0.05 | 0 | 0.5 |
| Calm hand, standing | 0.35 | 0.006 | 1.2 |
| Walking | 0.8 | 0.02 | 1.8 |
| Running, scared | 2.0 | 0.05 | 2.6 |
| Fixed in a car | 0.2 | 0.004 | 6 |

Starting points by eye; with the calm hand the test camera strayed 0.28° at most. A longer lens magnifies the turn: halve `degrees` from 50 mm up.

- **Walking is more than noise.** Add a small up-and-down on each step, in time with the feet, when the viewer hears or sees the steps.
- People correct late: let the camera arrive a few frames after the thing it follows, overshoot a little and settle.
- Height tells who films: eye 1.6 to 1.7 m, phone at the chest 1.3 to 1.4 m, lying in bed 0.5 to 0.8 m.
- Turn on motion blur, and check the clay film (`rendering` → `cheap-checks`): shake hides nothing there.
- Found footage with whip pans and dropouts: `analog-found-footage-horror` → `found-footage-camera`.
