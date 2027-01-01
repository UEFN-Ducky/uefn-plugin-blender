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
import re
import struct
import sys
import time
import types
import zlib
from pathlib import Path

import bpy
import numpy as np

SOLID = {"MESH", "CURVE", "SURFACE", "FONT", "META"}
MAX_OBJECTS = 20_000
MAX_TRIS = 60_000_000  # of one mesh: more than graphics cards draw smoothly
MAX_PIXELS = 8192
MAX_FILE = 128 * 1024 * 1024


def _view():
    """Counts scene changes, so asking again about a scene nobody touched costs nothing."""
    view = sys.modules.get("_ducky_live_view")
    if view is not None:
        return view
    view = types.ModuleType("_ducky_live_view")
    view.rev, view.images, view.keys, view.run = 0, {}, {}, "%d-%d" % (time.time() * 1000, os.getpid())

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
        self.blobs, self.materials, self.objects, self.lamps = {}, {}, [], []
        self.needs = {}  # material -> the UV maps and attributes its nodes read
        packed, shown = {}, set()
        for inst in dg.object_instances:
            ob = inst.object
            if not inst.show_self or ob.type not in SOLID | {"LIGHT"} or ob.data is None:
                continue
            if not (inst.parent or ob).original.visible_get():  # hidden with the eye icon
                continue
            if ob.type == "LIGHT":
                self.lamps.append(_lamp(ob, inst.matrix_world))
                continue
            if len(self.objects) >= max_objects:
                self.skipped += 1
                continue
            names = [self.material(s.material) if s.material else None for s in ob.material_slots]
            layers = tuple(sorted(set().union(*(self.needs[n] for n in names if n))))
            # Objects without modifiers share their evaluated data, and so do instances.
            ptr = (ob.data.as_pointer(), layers)
            if ptr not in packed:
                if inst.is_instance and ob.type == "MESH":
                    packed[ptr] = self.mesh(ob.data, layers)
                else:
                    me = ob.to_mesh()
                    try:
                        packed[ptr] = self.mesh(me, layers) if me else None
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
        self.world = self.surroundings(bpy.context.scene.world)

    def surroundings(self, world):
        """The world's nodes, as a material's: the view draws the background and its light with them."""
        if world is None:
            return None
        if not (getattr(world, "use_nodes", True) and world.node_tree):
            return {"color": list(world.color)}
        graph = _Graph(self, world.node_tree)
        return {"color": list(world.color), "graph": {"nodes": graph.nodes, "surface": graph.surface}, "images": sorted(graph.images)}

    def head(self) -> dict:
        look = bpy.context.scene.view_settings
        return {
            "view": {"transform": look.view_transform, "look": look.look, "exposure": look.exposure, "gamma": look.gamma},
            "file": os.path.basename(bpy.data.filepath), "scene": bpy.context.scene.name,
            "lamps": self.lamps, "world": self.world, "rays": _rays(bpy.context.scene.eevee),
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
        """Sends a texture at full size: its own file when a browser can read that, else a PNG."""
        w, h = img.size
        if not w or not h or img.channels not in (1, 3, 4):
            return None
        view = _view()
        state = (img.name, w, h, img.filepath, view.images.get(img.name, 0))
        srgb = img.colorspace_settings.name.lower().startswith("srgb")
        key, raw = view.keys.get(state), None
        wide = img.is_float  # more than a screen shows: the light of a sky or a studio
        if key is None:
            raw = _halves(img)[0] if wide else _image_file(img)
            # A file is named by what is in it, so every run finds the one an earlier run wrote.
            key = "img:%s" % (hashlib.blake2b(raw, digest_size=12).hexdigest() if raw else "%s|%s|%dx%d|%s|%d" % (view.run, *state))
            key += "|srgb" if srgb else ""
            view.keys[state] = key
        if self._has(key):
            return key
        if wide:
            raw, w, h = _halves(img)
        else:
            raw = raw or _image_file(img) or _png(img)
        self._put(key, {"w": w, "h": h, "srgb": srgb and not wide, "file": True, "half": wide}, [np.frombuffer(raw, dtype=np.uint8)])
        return key

    def material(self, mat) -> str:
        name = mat.name
        if name in self.materials:
            return name
        out = {
            "color": list(mat.diffuse_color)[:3], "metal": mat.metallic, "rough": mat.roughness, "alpha": 1.0,
            "blend": mat.surface_render_method == "BLENDED", "cull": mat.use_backface_culling,
        }
        self.materials[name], self.needs[name] = out, set()
        if mat.node_tree:
            graph = _Graph(self, mat.node_tree)
            self.needs[name] = graph.needs
            out["graph"] = {"nodes": graph.nodes, "surface": graph.surface}
            out["images"] = sorted(graph.images)
            shader = graph.nodes[graph.surface["n"]] if graph.surface else {}
            base = next((i for i in shader.get("i", ()) if i["k"] in {"Base Color", "Color"}), {})
            if base.get("v"):
                out["color"] = base["v"][:3]
        return name

    def mesh(self, me, needs):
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
        layers, datas = _layers(me, needs, co, vert)
        digest = hashlib.blake2b(b"3" + json.dumps(layers).encode(), digest_size=10)
        for a in (co, tris, slot, vert, nor, *datas):
            digest.update(a.tobytes())
        key = "mesh:" + digest.hexdigest()
        if self._has(key):
            return key

        # One point per distinct (vertex, normal, layers) instead of one per face corner.
        q = np.zeros((len(nor), 4), dtype=np.int16)
        q[:, :3] = np.rint(np.nan_to_num(nor).clip(-1, 1) * 32767)
        whole = np.zeros((len(co), 4), dtype=np.int16)
        whole[vert] = q
        if not datas and np.array_equal(whole[vert], q):  # smooth all over, as a sculpt: no sorting of millions
            pos, normal, index = co, whole, vert[tris]
        else:
            ident = vert.astype(np.uint64) * np.uint64(0x9E3779B97F4A7C15)
            for a in (q, *datas):
                cols = np.ascontiguousarray(a).view(np.uint32).reshape(len(a), -1)
                for c in range(cols.shape[1]):
                    ident = (ident ^ cols[:, c]) * np.uint64(0xC2B2AE3D27D4EB4F)
                    ident ^= ident >> np.uint64(29)
            _, first, back = np.unique(ident, return_index=True, return_inverse=True)
            pos, normal, index = co[vert[first]], q[first], back.reshape(-1)[tris]
            datas = [a[first] for a in datas]

        small = count > self.max_tris
        if small:
            # A dense sculpt: merge points on a fine grid. Good enough to look at, cheap to send.
            low = pos.min(axis=0)
            cell = max(float((pos.max(axis=0) - low).max()) / 512.0, 1e-9)
            g = ((pos - low) / cell).astype(np.uint64)
            _, first, back = np.unique(
                (g[:, 0] << np.uint64(40)) | (g[:, 1] << np.uint64(20)) | g[:, 2], return_index=True, return_inverse=True)
            pos, normal, index = pos[first], normal[first], back.reshape(-1)[index]
            datas = [a[first] for a in datas]
            keep = (index[:, 0] != index[:, 1]) & (index[:, 1] != index[:, 2]) & (index[:, 0] != index[:, 2])
            index, slot = index[keep], slot[keep]

        order = np.argsort(slot, kind="stable")
        index, slot = index[order], slot[order]
        cuts = (np.flatnonzero(np.diff(slot)) + 1).tolist()
        self._put(key, {
            "verts": len(pos), "tris": len(index), "layers": layers, "simplified": small,
            "groups": [[a * 3, (b - a) * 3, int(slot[a])] for a, b in zip([0, *cuts], [*cuts, len(slot)]) if b > a],
        }, [pos.astype(np.float32), normal, index.astype(np.uint32), *datas])
        return key


_READERS = {  # attribute type -> (property, kind, width)
    "FLOAT": ("value", np.float32, 1), "INT": ("value", np.int32, 1), "BOOLEAN": ("value", bool, 1),
    "FLOAT_VECTOR": ("vector", np.float32, 3), "FLOAT2": ("vector", np.float32, 2),
    "FLOAT_COLOR": ("color", np.float32, 4), "BYTE_COLOR": ("color", np.float32, 4),
}


def _layers(me, needs, co, vert):
    """What the materials read per face corner: (descriptions, arrays)."""
    layers, datas, at = [], [], {}
    for kind, name in needs:
        if kind == "uv":
            found = me.uv_layers.get(name) if name else None
            found = found or next((u for u in me.uv_layers if u.active_render), None)
            read = lambda f=found: _read(f.uv, "vector", np.float32, 2)  # noqa: E731
        elif kind == "gen":
            found = me
        else:
            found = me.attributes.get(name) if name else None
            if not name and me.color_attributes and me.color_attributes.render_color_index >= 0:
                found = me.color_attributes[me.color_attributes.render_color_index]
            if found is not None and (found.data_type not in _READERS or found.domain not in {"POINT", "CORNER", "FACE"}):
                found = None
            read = lambda f=found: _attribute(me, f, vert)  # noqa: E731
        if found is None:
            continue
        same = (kind, "" if found is me else found.name)
        if same in at:
            layers[at[same]]["names"].append([kind, name])
            continue
        if kind == "gen":
            low, high = co.min(axis=0), co.max(axis=0)
            data = ((co - low) / np.maximum(high - low, 1e-9))[vert].astype(np.float32)
        else:
            data = read()
        at[same] = len(layers)
        layers.append({"names": [[kind, name]], "width": data.shape[1], "half": data.dtype == np.float16})
        datas.append(data)
    return layers, datas


def _attribute(me, attr, vert):
    prop, kind, width = _READERS[attr.data_type]
    data = _read(attr.data, prop, kind, width).reshape(-1, width).astype(np.float32)
    if attr.domain == "POINT":
        data = data[vert]
    elif attr.domain == "FACE":
        data = data[np.repeat(np.arange(len(me.polygons)), _read(me.polygons, "loop_total", np.int32))]
    out = np.ones((len(data), 4), dtype=np.float16)
    out[:, :3] = data if width == 1 else 0
    if width > 1:
        out[:, :width] = data
    return out


def _image_file(img):
    """The bytes of a picture file as they are, when nothing was painted over it."""
    if img.is_dirty or img.source != "FILE" or max(img.size) > MAX_PIXELS:
        return None
    try:
        raw = bytes(img.packed_file.data) if img.packed_file else Path(bpy.path.abspath(img.filepath, library=img.library)).read_bytes()
    except (OSError, ValueError):
        return None
    known = raw[:3] == b"\xff\xd8\xff" or raw[:8] == b"\x89PNG\r\n\x1a\n" or (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP")
    return raw if known and len(raw) <= MAX_FILE else None


def _lamp(ob, matrix) -> dict:
    """One lamp as the view draws it. ``power``: watts, or a sun's strength, times its color."""
    lamp = ob.data
    power = lamp.energy * 2.0 ** getattr(lamp, "exposure", 0.0)
    color = list(lamp.color)
    if getattr(lamp, "use_temperature", False):
        color = [a * b for a, b in zip(color, lamp.temperature_color)]
    if getattr(lamp, "use_nodes", False) and lamp.node_tree:
        node = next((n for n in lamp.node_tree.nodes if n.type == "EMISSION"), None)
        if node:
            power *= node.inputs["Strength"].default_value
            color = [a * b for a, b in zip(color, node.inputs["Color"].default_value)]
    out = {
        "id": ob.name, "type": lamp.type, "power": [round(power * c, 6) for c in color],
        "matrix": [round(v, 6) for col in matrix.col for v in col],
        "diffuse": lamp.diffuse_factor, "shine": lamp.specular_factor, "shadow": lamp.use_shadow,
        "even": getattr(lamp, "normalize", True),
    }
    if lamp.type != "SUN":  # EEVEE fades a lamp out by here: the square of the distance
        weakest = max(getattr(bpy.context.scene.eevee, "light_threshold", 0.01), 1e-6)
        out["reach"] = (lamp.cutoff_distance ** 2 if getattr(lamp, "use_custom_distance", False)
                        else round(max(map(abs, out["power"])) * max(lamp.diffuse_factor, lamp.specular_factor) / 100 / weakest, 4))
    if lamp.type == "AREA":
        square = lamp.shape in {"SQUARE", "DISK"}
        out.update(round=lamp.shape in {"DISK", "ELLIPSE"}, size=[lamp.size, lamp.size if square else lamp.size_y])
    elif lamp.type == "SUN":
        out["angle"] = lamp.angle
    else:
        out["radius"] = lamp.shadow_soft_size
        if lamp.type == "SPOT":
            out.update(cone=lamp.spot_size, blend=lamp.spot_blend)
    return out


def _rays(eevee):
    """How EEVEE traces reflections in this scene, or None when that is off."""
    if not getattr(eevee, "use_raytracing", False):
        return None
    return {"thick": round(getattr(getattr(eevee, "ray_tracing_options", None), "screen_trace_thickness", 0.2), 4)}


def _halves(img):
    """(half floats, width, height) of a picture with real light values, at most 2048 wide."""
    w, h = img.size
    a = np.empty(w * h * img.channels, dtype=np.float32)
    img.pixels.foreach_get(a)
    a = a.reshape(h, w, img.channels)
    step = -(-max(w, h) // 2048)
    if step > 1:
        h, w = h // step, w // step
        a = a[:h * step, :w * step].reshape(h, step, w, step, -1).mean(axis=(1, 3))
    out = np.ones((h, w, 4), dtype=np.float16)
    out[..., :3] = np.nan_to_num(a[..., :3] if a.shape[2] >= 3 else a[..., :1]).clip(0, 65000)
    if a.shape[2] == 4:
        out[..., 3] = a[..., 3]
    return out.tobytes(), w, h


def _png(img) -> bytes:
    w, h = img.size
    a = np.empty(w * h * img.channels, dtype=np.float32)
    img.pixels.foreach_get(a)
    a = a.reshape(h, w, img.channels)
    step = -(-max(w, h) // MAX_PIXELS)
    if step > 1:  # averaged, so fine patterns turn soft instead of into noise
        h, w = h // step, w // step
        a = a[:h * step, :w * step].reshape(h, step, w, step, -1).mean(axis=(1, 3))
    if a.shape[2] == 1:
        a = np.repeat(a, 3, axis=2)
    a = (np.nan_to_num(a[::-1]).clip(0, 1) * 255 + 0.5).astype(np.uint8)
    rows = np.zeros((h, 1 + w * a.shape[2]), dtype=np.uint8)
    rows[:, 1:] = a.reshape(h, -1)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6 if a.shape[2] == 4 else 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows.tobytes(), 1)) + chunk(b"IEND", b""))


_SETTINGS = (
    "operation", "blend_type", "data_type", "factor_mode", "clamp_factor", "clamp_result", "interpolation_type", "clamp",
    "use_clamp", "vector_type", "mode", "uv_map", "space", "projection", "projection_blend", "extension",
    "interpolation", "invert", "noise_dimensions", "noise_type", "normalize", "voronoi_dimensions", "feature", "distance",
    "wave_type", "bands_direction", "rings_direction", "wave_profile", "gradient_type", "turbulence_depth", "offset",
    "offset_frequency", "squash", "squash_frequency", "layer_name", "attribute_name", "attribute_type", "rotation_type",
    "clamp_type", "direction_type", "axis",
)
_ON_GENERATED = {"TEX_NOISE", "TEX_VORONOI", "TEX_WAVE", "TEX_CHECKER", "TEX_GRADIENT", "TEX_BRICK", "TEX_MAGIC", "TEX_WHITE_NOISE"}


class _Graph:
    """A material's nodes as plain data, for the view to turn into a shader. Groups, reroutes and
    muted nodes are resolved here. ``nodes``: {"t": type, "p": settings, "i": inputs}, each after
    the ones it reads. An input is {"n": node, "s": output, "t": type} or {"v": value, "t": type};
    a None value is Blender's own default (the surface normal, the texture coordinates)."""

    def __init__(self, capture, tree) -> None:
        self.capture, self.nodes, self.done, self.needs, self.images = capture, [], {}, set(), set()
        out = tree.get_output_node("EEVEE")
        self.surface = self.source(out.inputs["Surface"], ()) if out else None

    def source(self, socket, inside):
        link = next((k for k in socket.links if k.is_valid and not k.is_muted), None) if socket.is_linked else None
        found = self.output(link.from_node, link.from_socket, inside) if link else None
        if found or socket.type == "SHADER":
            return found
        value = getattr(socket, "default_value", None)
        if socket.type == "VECTOR" and socket.hide_value or isinstance(value, (str, bpy.types.ID)):
            value = None
        elif value is not None:
            value = [round(v, 6) for v in value] if hasattr(value, "__len__") else float(value)
        return {"v": value, "t": socket.type}

    def output(self, node, socket, inside):
        if node.type == "REROUTE":
            return self.source(node.inputs[0], inside)
        if node.mute:
            link = next((k for k in node.internal_links if k.to_socket == socket), None)
            return self.source(link.from_socket, inside) if link else None
        if node.type == "GROUP":
            ends = [n for n in node.node_tree.nodes if n.type == "GROUP_OUTPUT"] if node.node_tree else []
            end = next((n for n in ends if n.is_active_output), ends[0] if ends else None)
            inner = next((s for s in end.inputs if s.identifier == socket.identifier), None) if end else None
            return self.source(inner, (*inside, node)) if inner else None
        if node.type == "GROUP_INPUT":
            outer = next((s for s in inside[-1].inputs if s.identifier == socket.identifier), None) if inside else None
            return self.source(outer, inside[:-1]) if outer else None
        if node.type == "TEX_COORD" and socket.name in {"UV", "Generated"}:
            self.needs.add(("uv" if socket.name == "UV" else "gen", ""))
        key = (*(n.name for n in inside), node.name)
        if key not in self.done:
            self.done[key] = self.node(node, inside)
        return {"n": self.done[key], "s": socket.name, "t": socket.type}

    def node(self, node, inside) -> int:
        inputs = [{"k": s.name, **(self.source(s, inside) or {"v": None, "t": s.type})}
                  for s in node.inputs if s.enabled and not s.is_unavailable]
        p = {}
        for name in _SETTINGS:
            value = getattr(node, name, None)
            if value is not None:
                p[name] = value if isinstance(value, (str, bool, int, float)) else list(value)
        kind = node.type
        bare = not any(i["k"] == "Vector" and "n" in i for i in inputs)
        if kind in {"TEX_IMAGE", "TEX_ENVIRONMENT"}:
            key = self.capture.image(node.image) if node.image else None
            if key:
                p["image"] = key
                self.images.add(key)
            if bare and kind == "TEX_IMAGE":
                self.needs.add(("uv", ""))
        elif kind in {"UVMAP", "NORMAL_MAP", "TANGENT"}:
            self.needs.add(("uv", node.uv_map))
        elif kind == "ATTRIBUTE":
            self.needs.add(("attr", node.attribute_name))
        elif kind == "VERTEX_COLOR":
            self.needs.add(("attr", node.layer_name))
        elif kind in _ON_GENERATED and bare:
            self.needs.add(("gen", ""))
        elif kind in {"VALUE", "RGB"}:
            value = node.outputs[0].default_value
            p["value"] = list(value) if kind == "RGB" else value
        elif kind == "VALTORGB":
            ramp = node.color_ramp
            p["ramp"] = [[e.position, *e.color] for e in ramp.elements]
            p["ramp_mode"], p["ramp_colors"] = ramp.interpolation, ramp.color_mode
        elif kind in {"CURVE_RGB", "CURVE_VEC", "CURVE_FLOAT"}:
            curves = node.mapping
            curves.initialize()
            low = -1.0 if kind == "CURVE_VEC" else 0.0
            p["low"] = low
            p["curves"] = [[round(curves.evaluate(c, low + (1 - low) * i / 32), 5) for i in range(33)] for c in curves.curves]
        self.nodes.append({"t": kind, "p": p, "i": inputs})
        return len(self.nodes) - 1


def _pack(about: dict, raw: list) -> bytes:
    text = json.dumps(about).encode()
    return struct.pack("<I", len(text)) + text + b"".join(raw)


# ---------------------------------------------------------------- the open Blender


def snapshot_to_file(path, known, since, budget, max_objects=MAX_OBJECTS, max_tris=MAX_TRIS, history="") -> dict:
    """Writes what the view lacks to ``path``. A file, because the add-on answers on a
    non-blocking socket that cuts big replies off. ``history``: the folder that keeps it for the time-lapse."""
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
    if history:
        try:
            _keep(Path(history), shot)
        except OSError as exc:  # a full disk never costs the person the live view
            print("[uefn-ducky] time-lapse:", exc)
    return {"same": False, "rev": rev}


def _keep(base: Path, shot) -> None:
    view = _view()
    log = getattr(view, "log", None)
    if log is None:
        for folder in (base / "blobs", base / "runs"):
            folder.mkdir(parents=True, exist_ok=True)
        _tidy(base)
        log = view.log = _Log(base / "runs" / (view.run + ".log"))
    for key, (about, raw) in shot.blobs.items():
        (base / "blobs" / blob_name(key)).write_bytes(_pack(about, raw))
    log.add(shot)


# ------------------------------------------------------------------ the time-lapse

KEEP_S = 3 * 24 * 3600
KEEP_BYTES = 3 * 1024 * 1024 * 1024


def _tidy(base: Path) -> None:
    files = sorted(((p.stat().st_mtime, p.stat().st_size, p) for d in (base / "blobs", base / "runs") for p in d.iterdir()), reverse=True)
    total = 0
    for at, size, path in files:
        total += size
        if time.time() - at > KEEP_S or total > KEEP_BYTES:
            path.unlink(missing_ok=True)


def _tidy_left(chats: Path) -> None:
    """Chats that build no more never tidy their own folder."""
    try:
        for folder in chats.iterdir():
            if time.time() - (folder / "runs").stat().st_mtime > KEEP_S:
                _tidy(folder)
    except OSError:  # another run tidies the same folder: nothing left to do
        pass


class _Log:
    """One line per look that changed something: what is new or different since the last one, and what
    is gone. backend/history.py makes the time-lapse of it."""

    def __init__(self, path: Path) -> None:
        self.path, self.objects, self.materials = path, {}, {}

    def add(self, shot) -> None:
        objects = {o["id"]: o for o in shot.objects}
        line = {
            "set": [o for i, o in objects.items() if self.objects.get(i) != o],
            "gone": [i for i in self.objects if i not in objects],
            "materials": {n: m for n, m in shot.materials.items() if self.materials.get(n) != m},
        }
        if not any(line.values()):
            return
        with open(self.path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"at": time.time(), **line}) + "\n")
        self.objects, self.materials = objects, dict(shot.materials)


# ----------------------------------------------------------------- a headless run


def feed_dir() -> Path:
    # Same place as backend/live_view.py feed_dir(); a sandbox has its own LOCALAPPDATA.
    # An ordinary terminal is every chat's: DUCKY_CHAT says whose run this is.
    base = Path(os.environ.get("LOCALAPPDATA") or str(Path.home() / ".cache")) / "UEFN-Ducky" / "blender_live"
    chat = os.environ.get("DUCKY_CHAT", "").strip()
    return base / "chats" / chat if re.fullmatch(r"[A-Za-z0-9_-]{1,80}", chat) else base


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
        self.log = _Log(self.runs / (_view().run + ".log"))
        _tidy(self.base)
        if self.base.parent.name == "chats":
            _tidy_left(self.base.parent)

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
                self.log.add(shot)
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
