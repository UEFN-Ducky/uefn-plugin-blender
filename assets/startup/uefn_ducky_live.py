"""UEFN-Ducky: shows the app's live 3D view what this Blender is building.

Runs inside Blender and only reads the scene. Two ways in, one ``capture``:

- The open Blender: backend/live_view.py loads this file over the add-on's socket and calls
  ``snapshot_to_file`` between the agent's calls.
- A headless run (``blender -b``), which no socket reaches: Blender's own events write the
  scene to ``<local app data>/UEFN-Ducky/blender_live`` as the script builds it. Blender loads
  this from ``scripts/startup``; with ``--factory-startup`` pass it as the first ``--python``.

Geometry and textures are named by a hash of their content, so each one is written once.
"""

from __future__ import annotations

import hashlib
import json
import os
import struct
import sys
import time
import types
from pathlib import Path

import bpy
import numpy as np

SOLID = {"MESH", "CURVE", "SURFACE", "FONT", "META"}
MAX_OBJECTS = 5000
MAX_TRIS = 400_000


def _view():
    """Counts scene changes, so asking again about a scene nobody touched costs nothing."""
    view = sys.modules.get("_ducky_live_view")
    if view is not None:
        return view
    view = types.ModuleType("_ducky_live_view")
    view.rev, view.images, view.run = 0, {}, "%d-%d" % (time.time() * 1000, os.getpid())

    @bpy.app.handlers.persistent
    def changed(*args):
        view.rev += 1
        for u in getattr(args[1] if len(args) > 1 else None, "updates", ()):
            if isinstance(u.id, bpy.types.Image):
                view.images[u.id.name] = view.images.get(u.id.name, 0) + 1

    h = bpy.app.handlers
    for slot in (h.depsgraph_update_post, h.frame_change_post, h.load_post, h.undo_post, h.redo_post):
        slot.append(changed)
    sys.modules["_ducky_live_view"] = view
    return view


def _read(items, attr, kind, width=1):
    a = np.empty(len(items) * width, dtype=kind)
    items.foreach_get(attr, a)
    return a.reshape(-1, width) if width > 1 else a


class _Capture:
    """One look at the evaluated scene. ``blobs``: key -> (description, arrays) of what
    ``known`` does not hold yet, up to about ``budget`` bytes; ``pending`` counts the rest."""

    def __init__(self, dg, known, budget, max_objects=MAX_OBJECTS, max_tris=MAX_TRIS) -> None:
        self.known, self.budget, self.max_tris = known, budget, max_tris
        self.used = self.pending = self.skipped = 0
        self.blobs, self.materials, self.objects = {}, {}, []
        packed, shown = {}, set()
        for inst in dg.object_instances:
            ob = inst.object
            if not inst.show_self or ob.type not in SOLID or ob.data is None:
                continue
            if not (inst.parent or ob).original.visible_get():  # hidden with the eye icon
                continue
            if len(self.objects) >= max_objects:
                self.skipped += 1
                continue
            names = [self.material(s.material) if s.material else None for s in ob.material_slots]
            textured = any(n and "image" in self.materials[n] for n in names)
            # Objects without modifiers share their evaluated data, and so do instances.
            ptr = (ob.data.as_pointer(), textured)
            if ptr not in packed:
                if inst.is_instance and ob.type == "MESH":
                    packed[ptr] = self.mesh(ob.data, textured)
                else:
                    me = ob.to_mesh()
                    try:
                        packed[ptr] = self.mesh(me, textured) if me else None
                    finally:
                        ob.to_mesh_clear()
            if packed[ptr] is None:
                continue
            matrix = [round(v, 6) for col in inst.matrix_world.col for v in col]
            # Text and curves come twice: the object, then its mesh as an instance of itself.
            same = (ob.name, packed[ptr], *matrix)
            if same in shown:
                continue
            shown.add(same)
            ident = ob.name
            if inst.is_instance:
                ident += "#" + ",".join(str(i) for i in inst.persistent_id if i != 0x7FFFFFFF)
                if inst.parent:
                    ident = inst.parent.name + "/" + ident
            self.objects.append({
                "id": ident, "mesh": packed[ptr], "materials": names, "matrix": matrix,
                "wire": ob.display_type in {"WIRE", "BOUNDS"},
            })

    def head(self) -> dict:
        return {
            "file": os.path.basename(bpy.data.filepath), "scene": bpy.context.scene.name,
            "objects": self.objects, "materials": self.materials, "pending": self.pending, "skipped": self.skipped,
        }

    def _has(self, key) -> bool:
        """The view has it, or it has to wait for the next look."""
        if key in self.known or key in self.blobs:
            return True
        if self.used > self.budget:
            self.pending += 1
            return True
        return False

    def _put(self, key, about, arrays) -> None:
        raw = [a.tobytes() for a in arrays]
        self.used += sum(map(len, raw))
        self.blobs[key] = (about, raw)

    def image(self, img):
        w, h = img.size
        if not w or not h or w > 4096 or h > 4096 or img.channels not in (1, 3, 4):
            return None
        view = _view()
        key = "img:%s|%s|%dx%d|%s|%d" % (view.run, img.name, w, h, img.filepath, view.images.get(img.name, 0))
        if self._has(key):
            return key
        a = np.empty(w * h * img.channels, dtype=np.float32)
        img.pixels.foreach_get(a)
        step = max(1, -(-max(w, h) // 512))
        a = a.reshape(h, w, img.channels)[::step, ::step]
        rgba = np.ones(a.shape[:2] + (4,), dtype=np.float32)
        rgba[..., :img.channels if img.channels > 1 else 3] = a
        self._put(key, {
            "w": a.shape[1], "h": a.shape[0],
            "srgb": not img.is_float and img.colorspace_settings.name.lower().startswith("srgb"),
        }, [(rgba.clip(0, 1) * 255 + 0.5).astype(np.uint8)])
        return key

    def material(self, mat) -> str:
        name = mat.name
        if name in self.materials:
            return name
        out = {"color": list(mat.diffuse_color)[:3], "metal": mat.metallic, "rough": mat.roughness, "alpha": 1.0}
        self.materials[name] = out
        nodes = mat.node_tree.nodes if mat.node_tree else ()
        bsdf = next((n for n in nodes if n.type == "BSDF_PRINCIPLED"), None)
        glow = next((n for n in nodes if n.type == "EMISSION"), None)
        if bsdf is not None:
            def value(key, fallback):
                s = bsdf.inputs.get(key)
                return fallback if s is None or s.is_linked else s.default_value

            base = bsdf.inputs["Base Color"]
            if base.is_linked:
                img, color = _upstream(base)
                key = self.image(img) if img else None
                if key:
                    out["image"], out["color"] = key, [1.0, 1.0, 1.0]
                elif color:
                    out["color"] = color
            else:
                out["color"] = list(base.default_value)[:3]
            out["metal"] = float(value("Metallic", 0.0))
            out["rough"] = float(value("Roughness", 0.5))
            # Glass lets light through; the view shows it as see-through.
            out["alpha"] = float(value("Alpha", 1.0)) * (1.0 - 0.75 * float(value("Transmission Weight", 0.0)))
            power = float(value("Emission Strength", 0.0))
            if power > 0:
                out["glow"] = [min(c * power, 10.0) for c in list(value("Emission Color", (1, 1, 1, 1)))[:3]]
        elif glow is not None:
            out["color"] = [0.0, 0.0, 0.0]
            power = float(glow.inputs["Strength"].default_value)
            out["glow"] = [min(c * power, 10.0) for c in list(glow.inputs["Color"].default_value)[:3]]
        return name

    def mesh(self, me, textured):
        """Packs one evaluated mesh unless the view has it; returns its key."""
        me.calc_loop_triangles()
        count = len(me.loop_triangles)
        if not count:
            return None
        co = _read(me.vertices, "co", np.float32, 3)
        tris = _read(me.loop_triangles, "loops", np.int32, 3)
        slot = _read(me.loop_triangles, "material_index", np.int32)
        vert = _read(me.loops, "vertex_index", np.int32)
        nor = _read(me.corner_normals, "vector", np.float32, 3)
        layer = me.uv_layers.active if textured else None
        uv = _read(layer.uv, "vector", np.float32, 2) if layer else None
        digest = hashlib.blake2b(digest_size=10)
        for a in (co, tris, slot, vert, nor, uv):
            if a is not None:
                digest.update(a.tobytes())
        key = "mesh:" + digest.hexdigest()
        if self._has(key):
            return key

        # One point per distinct (vertex, normal, uv) instead of one per face corner.
        q = np.rint(np.nan_to_num(nor).clip(-1, 1) * 127).astype(np.int8)
        b = (q.astype(np.int16) + 128).astype(np.uint64)
        ident = (vert.astype(np.uint64) << np.uint64(24)) | (b[:, 0] << np.uint64(16)) | (b[:, 1] << np.uint64(8)) | b[:, 2]
        if uv is not None:
            bits = np.ascontiguousarray(uv).view(np.uint32).astype(np.uint64)
            mix = (bits[:, 0] << np.uint64(32)) | bits[:, 1]
            ident = ident * np.uint64(0x9E3779B97F4A7C15) ^ mix * np.uint64(0xC2B2AE3D27D4EB4F)
        _, first, back = np.unique(ident, return_index=True, return_inverse=True)
        pos, normal, index = co[vert[first]], q[first], back.reshape(-1)[tris]
        if uv is not None:
            uv = uv[first]

        small = count > self.max_tris
        if small:
            # A dense sculpt: merge points on a fine grid. Good enough to look at, cheap to send.
            low = pos.min(axis=0)
            cell = max(float((pos.max(axis=0) - low).max()) / 256.0, 1e-9)
            g = ((pos - low) / cell).astype(np.uint64)
            _, first, back = np.unique(
                (g[:, 0] << np.uint64(40)) | (g[:, 1] << np.uint64(20)) | g[:, 2], return_index=True, return_inverse=True)
            pos, normal, index = pos[first], normal[first], back.reshape(-1)[index]
            if uv is not None:
                uv = uv[first]
            keep = (index[:, 0] != index[:, 1]) & (index[:, 1] != index[:, 2]) & (index[:, 0] != index[:, 2])
            index, slot = index[keep], slot[keep]

        order = np.argsort(slot, kind="stable")
        index, slot = index[order], slot[order]
        cuts = (np.flatnonzero(np.diff(slot)) + 1).tolist()
        normal4 = np.zeros((len(normal), 4), dtype=np.int8)
        normal4[:, :3] = normal
        arrays = [pos.astype(np.float32), normal4, index.astype(np.uint32)]
        if uv is not None:
            arrays.append(uv.astype(np.float32))
        self._put(key, {
            "verts": len(pos), "tris": len(index), "uv": uv is not None, "simplified": small,
            "groups": [[a * 3, (b - a) * 3, int(slot[a])] for a, b in zip([0, *cuts], [*cuts, len(slot)]) if b > a],
        }, arrays)
        return key


def _upstream(socket):
    """The picture or plain color feeding a socket: (image, color)."""
    color, queue, seen = None, [link.from_node for link in socket.links], set()
    while queue:
        node = queue.pop(0)
        if node.name in seen:
            continue
        seen.add(node.name)
        if node.type == "TEX_IMAGE" and node.image:
            return node.image, None
        if color is None and node.type == "RGB":
            color = list(node.outputs[0].default_value)[:3]
        if color is None and node.type == "VALTORGB":
            stops = [list(e.color)[:3] for e in node.color_ramp.elements]
            color = [sum(c) / len(stops) for c in zip(*stops)]
        for s in node.inputs:
            queue.extend(link.from_node for link in s.links)
    return None, color


def _pack(about: dict, raw: list) -> bytes:
    text = json.dumps(about).encode()
    return struct.pack("<I", len(text)) + text + b"".join(raw)


# ---------------------------------------------------------------- the open Blender


def snapshot_to_file(path, known, since, budget, max_objects=MAX_OBJECTS, max_tris=MAX_TRIS) -> dict:
    """Writes what the view lacks to ``path``. A file, because the add-on answers on a
    non-blocking socket that cuts big replies off."""
    started, view = time.perf_counter(), _view()
    dg = bpy.context.evaluated_depsgraph_get()
    rev = "%s:%d" % (view.run, view.rev)
    if since == rev:
        return {"same": True, "rev": rev}
    shot = _Capture(dg, set(known), budget, max_objects, max_tris)
    blobs, body, at = {}, [], 0
    for key, (about, raw) in shot.blobs.items():
        size = sum(map(len, raw))
        blobs[key] = {**about, "at": at, "size": size}
        body += raw
        at += size
    head = {**shot.head(), "rev": rev, "blobs": blobs, "ms": round((time.perf_counter() - started) * 1000)}
    with open(path, "wb") as fh:
        fh.write(_pack(head, body))
    return {"same": False, "rev": rev}


# ----------------------------------------------------------------- a headless run


def feed_dir() -> Path:
    # Same place as backend/live_view.py feed_dir(); a sandbox has its own LOCALAPPDATA.
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / ".cache")
    return Path(base) / "UEFN-Ducky" / "blender_live"


def blob_name(key: str) -> str:
    return hashlib.blake2b(key.encode(), digest_size=16).hexdigest() + ".bin"


class _OnDisk:
    """``key in this``: an earlier look, or an earlier run, already wrote it."""

    def __init__(self, folder: Path) -> None:
        self.folder, self.seen = folder, set()

    def __contains__(self, key) -> bool:
        if key not in self.seen:
            try:
                os.utime(self.folder / blob_name(key))  # still in use: keep it
            except OSError:
                return False
            self.seen.add(key)
        return True


class _Feed:
    KEEP_S = 24 * 3600
    KEEP_BYTES = 512 * 1024 * 1024

    def __init__(self) -> None:
        self.base = feed_dir()
        self.blobs, self.runs = self.base / "blobs", self.base / "runs"
        for folder in (self.blobs, self.runs):
            folder.mkdir(parents=True, exist_ok=True)
        self.known = _OnDisk(self.blobs)
        self.last, self.cost, self.rev, self.owed, self.busy = 0.0, 0.0, 0, False, False
        self.head = {}
        scripts = [sys.argv[i + 1] for i, a in enumerate(sys.argv[:-1]) if a in ("--python", "-P")]
        self.script = os.path.basename(scripts[-1]) if scripts else ""
        self.agent = os.environ.get("DUCKY_AGENT", "").strip()[:60]  # the name on the cursor
        self._tidy()

    def _tidy(self) -> None:
        files = sorted(((p.stat().st_mtime, p.stat().st_size, p) for d in (self.blobs, self.runs) for p in d.iterdir()), reverse=True)
        total = 0
        for at, size, path in files:
            total += size
            if time.time() - at > self.KEEP_S or total > self.KEEP_BYTES:
                path.unlink(missing_ok=True)

    def look(self, dg, *, force=False, done=False) -> None:
        """Writes the scene, at most a small share of the run's own time."""
        if self.busy:
            return
        now = time.perf_counter()
        if not force and now - self.last < max(0.7, self.cost * 8):
            self.owed = True
            return
        self.busy = True
        try:
            if dg is not None:
                shot = _Capture(dg, self.known, 1 << 40)
                for key, (about, raw) in shot.blobs.items():
                    self._write(self.blobs / blob_name(key), _pack(about, raw))
                    self.known.seen.add(key)
                self.head, self.owed = shot.head(), False
            self.rev += 1
            head = {**self.head, "rev": self.rev, "script": self.script, "agent": self.agent, "done": done, "at": time.time()}
            self._write(self.runs / (_view().run + ".json"), json.dumps(head).encode())
        except Exception as exc:  # noqa: BLE001 - watching never breaks the build
            print("[uefn-ducky] live view:", exc)
        finally:
            self.busy = False
            self.last = time.perf_counter()
            self.cost = self.last - now

    @staticmethod
    def _write(path: Path, data: bytes) -> None:
        tmp = path.with_suffix(".tmp%d" % os.getpid())
        tmp.write_bytes(data)
        for _ in range(20):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:  # Windows: the app is reading it this instant
                time.sleep(0.01)
        tmp.unlink(missing_ok=True)


def _watch_headless_run() -> None:
    """Blender says when the scene changed, was saved or rendered, and when it exits. Those
    are the moments its data is whole; nothing here ever interrupts the script itself."""
    if not bpy.app.background or getattr(_view(), "feed", None):
        return
    feed = _view().feed = _Feed()
    h = bpy.app.handlers

    @h.persistent
    def updated(_scene, dg=None):
        if dg is not None and dg.mode == "VIEWPORT":
            feed.look(dg)

    @h.persistent
    def settled(*_args):
        if feed.owed:
            feed.look(bpy.context.evaluated_depsgraph_get(), force=True)

    @h.persistent
    def leaving(*_args):
        if feed.rev or feed.owed:
            dg = bpy.context.evaluated_depsgraph_get()
            feed.look(dg if feed.owed else None, force=True, done=True)

    h.depsgraph_update_post.append(updated)
    h.save_post.append(settled)
    h.render_complete.append(settled)
    if hasattr(h, "exit_pre"):
        h.exit_pre.append(leaving)


def register() -> None:
    try:
        _watch_headless_run()
    except Exception as exc:  # noqa: BLE001
        print("[uefn-ducky] live view:", exc)


def unregister() -> None:
    pass


if __name__ == "__main__":  # blender -b --python this_file.py --python job.py
    register()
