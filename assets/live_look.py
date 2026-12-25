"""Asks Blender itself how a picture looks: its Material Preview light and its color conversion.

Run in a Blender of its own (backend/live_view.py ``look``):
``blender -b --factory-startup --python live_look.py -- <light> <light file> <colors file> <transform> <look> <exposure> <gamma>``

The light file holds the studio light as half floats. The colors file holds a cube of what the
screen shows for a scene color, so any view transform Blender has comes out right.
"""

import json
import os
import struct
import sys
import tempfile
from pathlib import Path

import bpy
import numpy as np

SIZE = 48
LOW, HIGH = -12.0, 8.0  # the cube covers 2^LOW .. 2^HIGH, in even steps of brightness
SUN = 10.0  # EEVEE's sun threshold


def write(path, about, data):
    head = json.dumps(about).encode()
    tmp = Path(path + ".tmp%d" % os.getpid())
    tmp.write_bytes(struct.pack("<I", len(head)) + head + data)
    os.replace(tmp, path)


def light(name, path):
    lights = {s.name: s.path for s in bpy.context.preferences.studio_lights if s.type == "WORLD"}
    img = bpy.data.images.load(lights.get(name + ".exr") or next(iter(lights.values())))
    w, h = img.size
    a = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(a)
    a = a.reshape(h, w, 4)
    # Like EEVEE: what is brighter than SUN becomes a lamp of its own, so it can cast a shadow.
    most = np.maximum(a[..., :3].max(axis=2, keepdims=True), 1e-9)
    kept = a[..., :3] * np.minimum(1.0, SUN / most)
    up = (np.arange(h) + 0.5) / h * np.pi - np.pi / 2
    around = np.pi - (np.arange(w) + 0.5) / w * 2 * np.pi
    extra = (a[..., :3] - kept) * (np.cos(up)[:, None, None] * (np.pi / h) * (2 * np.pi / w))
    about = {"w": w, "h": h}
    if extra.sum() > 1e-4:
        amount = extra.sum(axis=2)
        way = np.array([(amount * np.cos(up)[:, None] * np.cos(around)).sum(), (amount * np.cos(up)[:, None] * np.sin(around)).sum(),
                        (amount * np.sin(up)[:, None]).sum()])
        about["sun"] = {"from": (way / np.linalg.norm(way)).tolist(), "color": extra.sum(axis=(0, 1)).tolist()}
    a[..., :3] = kept
    # The soft light EEVEE keeps of it: its average, and how it leans along x, y and z.
    part = np.cos(up)[:, None] * (np.pi / h) * (2 * np.pi / w)
    ways = [np.cos(up)[:, None] * np.cos(around), np.cos(up)[:, None] * np.sin(around), np.repeat(np.sin(up)[:, None], w, axis=1)]
    total = lambda f: (kept * (part * f)[..., None]).sum(axis=(0, 1))  # noqa: E731
    # Measured on a white ball: EEVEE leans two thirds as much as the exact answer (total / 2).
    about["soft"] = [(total(1.0) / 4).tolist(), *((total(f) / 3).tolist() for f in ways)]
    write(path, about, a.clip(0, 65000).astype(np.float16).tobytes())


def colors(path, transform, look, exposure, gamma):
    n, scene = SIZE, bpy.context.scene
    steps = np.exp2(LOW + (HIGH - LOW) * np.arange(n) / (n - 1)) - 2.0 ** LOW
    a = np.ones((n, n * n, 4), dtype=np.float32)  # one row of n tiles (blue), each red across, green up
    a[..., 0] = np.tile(steps, n)[None, :]
    a[..., 1] = steps[:, None]
    a[..., 2] = np.repeat(steps, n)[None, :]
    img = bpy.data.images.new("cube", n * n, n, float_buffer=True)
    img.pixels.foreach_set(a.ravel())
    view = scene.view_settings
    view.view_transform = transform
    view.look = look
    view.exposure, view.gamma = float(exposure), float(gamma)
    render = scene.render
    render.dither_intensity = 0
    render.image_settings.file_format, render.image_settings.color_depth = "PNG", "16"
    render.image_settings.color_mode = "RGB"
    with tempfile.TemporaryDirectory() as folder:
        shown = os.path.join(folder, "cube.png")
        img.save_render(shown, scene=scene)
        back = bpy.data.images.load(shown)
        back.colorspace_settings.name = "Non-Color"
        out = np.empty(n * n * n * back.channels, dtype=np.float32)
        back.pixels.foreach_get(out)
        out = out.reshape(n, n * n, back.channels)[..., :3]
        bpy.data.images.remove(back)
    cube = np.ones((n, n, n, 4), dtype=np.float16)  # blue, green, red
    cube[..., :3] = out.reshape(n, n, n, 3).transpose(1, 0, 2, 3)
    write(path, {"size": n, "low": LOW, "high": HIGH}, cube.tobytes())


if __name__ == "__main__":
    args = sys.argv[sys.argv.index("--") + 1:]
    if not os.path.exists(args[1]):
        light(*args[:2])
    if not os.path.exists(args[2]):
        colors(*args[2:])
    print("LOOK_OK")
