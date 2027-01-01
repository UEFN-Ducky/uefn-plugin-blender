"""Blender — Store desktop plugin. Talks to the official Blender Lab MCP add-on.

The add-on (assets/mcp, GPL, vendored untouched) exposes exactly one request
type: ``execute`` Python code that assigns a dict to ``result``. Every tool here
is sugar over that call. Ducky is the MCP server and the LLM client — no
second MCP server, no uvx.
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from .connection import DEFAULT_HOST, DEFAULT_PORT, execute
from . import crew, history, live_view, studio
from .deploy_addon import MIN_BLENDER, blender_user_roots, ensure_live, installed_blender_exe, needs_upgrade_warning, plugin_root, run_headless

log = logging.getLogger("uefn.plugin.blender")
PLUGIN_ID = "blender"


def _host_port() -> tuple[str, int]:
    # Locked. Settings used to expose host/port and people broke the socket.
    return DEFAULT_HOST, DEFAULT_PORT


def _socket_live() -> tuple[bool, str]:
    """Cheap TCP probe for the Connections menu — no code execution."""
    import socket

    host, port = _host_port()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(0.3)
    try:
        sock.connect((host, port))
        return True, f"Connected · {host}:{port}"
    except OSError:
        warn = needs_upgrade_warning()
        if warn:
            return False, f"Offline · needs Blender {MIN_BLENDER}+ ({host}:{port})"
        return False, f"Offline · open Blender {MIN_BLENDER}+ ({host}:{port})"
    finally:
        try:
            sock.close()
        except OSError:
            pass


def _execute(code: str, *, strict_json: bool = True) -> dict[str, Any]:
    host, port = _host_port()
    return execute(code, host=host, port=port, strict_json=strict_json)


def _calling_chat() -> str:
    try:
        try:
            from backend.plugin_api import _resolve_ask_user_conv_id
        except ImportError:  # app older than backend.plugin_api
            from backend.tools.panel.panel_ui import _resolve_ask_user_conv_id

        return _resolve_ask_user_conv_id() or ""
    except Exception:
        return ""


_folder = ""  # the plugin's own data folder, set by register
_crew: dict[str, dict[str, Any]] = {}  # chat -> who works in the open Blender, for the Blender tab
_CREW_S = 600.0


def _open_agents() -> list[dict[str, Any]]:
    """The agents in the open Blender lately, the last one first."""
    now = time.time()
    rows = [{**r, "id": c} for c, r in list(_crew.items()) if now - r["at"] < _CREW_S]
    return sorted(rows, key=lambda r: r["at"], reverse=True)


def _named_in(code: str, names: list[str] | None) -> list[str]:
    """The scene's objects a script names: the parts it is about to work on."""
    quoted = {a or b for a, b in re.findall(r'"([^"\n]+)"|\'([^\'\n]+)\'', code)}
    return [n for n in names or [] if n in quoted][:8]


def _announce(phase: str, summary: str = "", *, chat: str | None = None, source: str = "open",
              parts: list[str] | None = None, live: bool = True, show: bool = False) -> None:
    """Tell the app window which chat is using Blender (ui/boot.js shows the live view button).
    ``show``: the person asked for the button again after closing it.
    ``start`` / ``done`` / ``error`` surround a call that changes the scene; ``look`` only reads.
    ``source``: the ``open`` Blender, or a ``headless`` run (``live``: it still goes on).
    ``parts``: the objects the call works on."""
    try:
        chat = _calling_chat() if chat is None else chat
        name = studio.chat_title(chat) if chat else ""
        lead = crew.lead_of(chat)
        if phase != "look":
            _crew[chat] = {"name": name, "running": phase == "start", "parts": parts or [], "lead": lead, "at": time.time()}
        try:
            from backend.plugin_api import push_ui_event
        except ImportError:  # app older than backend.plugin_api
            from frontend.ui_web.agent_modes import push_ui_event

        push_ui_event({
            "type": "blender_activity",
            "plugin_id": PLUGIN_ID,
            "conv_id": chat,
            "name": name,
            "item": crew.item_of(_folder, chat) if _folder else "",
            "lead": lead,
            "watchers": crew.watchers(_folder, chat)[1:] if _folder else [],
            "parts": parts or [],
            "live": live,
            "show": show,
            "phase": phase,
            "source": source,
            "summary": summary,
            "at": int(time.time() * 1000),
        })
    except Exception:  # the view is a bonus; it never fails a tool
        log.debug("blender activity push failed", exc_info=True)


def _live_script() -> Path:
    return plugin_root() / "assets" / "startup" / live_view.SCRIPT_NAME


_seen_runs: dict[str, float] = {}


def _find_headless_runs() -> None:
    """Announces chats whose headless Blender wrote something new, and puts the watcher into
    the sandboxes in use. Asked by the window while a chat works: a few stat calls."""
    script = _live_script()
    for local in (None, *live_view.sandboxes(live_view.sandbox_roots()).values()):
        try:
            live_view.place_script(script, live_view.feed_dir(local))
        except OSError:
            continue
    feeds = {"": live_view.feed_dir(), **live_view.bases()}
    for chat, base in feeds.items():
        run = live_view.newest_run(base)
        if run and time.time() - run[1] < live_view.QUIET_S and run[1] > _seen_runs.get(chat, 0.0):
            _seen_runs[chat] = run[1]
            _announce("look", chat=chat, source="headless")
    for chat in [c for c in _seen_runs if c not in feeds]:
        del _seen_runs[chat]


_FASTER_HINT = (
    "Look-ups (real sizes, reference facts, bpy docs, what your own scripts and files hold): send quick-helpers with the "
    "Agent tool when your start rules name them, up to three at once, one question each. They only read. Building: independent "
    "parts as parallel headless runs, or one sub-agent per big part. The person sees all of them in the 3D view, helpers too. "
    "Read skill_read_subskill('blender', 'live_view') before you split the work."
)

_DEFAULT_HINT = (
    "Work headless, always: blender -b in a terminal or your sandbox. Never open Blender and never use the person's open one, "
    "unless the person asked for that in their own words."
)

# %LOCALAPPDATA% differs inside a chat's sandbox: agents expand it in their own shell.
# DUCKY_CHAT: an ordinary terminal is not tied to a chat, so the run itself has to say whose it is.
_HEADLESS_HINT = (
    "The person can only watch your headless run live when you set DUCKY_CHAT and "
    "load the watcher first: $env:DUCKY_CHAT='@CHAT@'; blender -b --python \"$env:LOCALAPPDATA\\UEFN-Ducky\\blender_live\\uefn_ducky_live.py\" "
    "--python your_script.py (also with --factory-startup). In a long script call "
    "bpy.context.view_layer.update() after each part so it shows up right then."
    if os.name == "nt" else
    "The person can only watch your headless run live when you set DUCKY_CHAT and load the watcher first: "
    "DUCKY_CHAT='@CHAT@' blender -b --python \"${LOCALAPPDATA:-$HOME/.cache}/UEFN-Ducky/blender_live/uefn_ducky_live.py\" "
    "--python your_script.py. In a long script call bpy.context.view_layer.update() after each part."
)


def _headless_hint(chat: str) -> str:
    return _HEADLESS_HINT.replace("@CHAT@", chat)


def _dumps(obj: Any) -> str:
    return json.dumps(obj, indent=2, default=str)


def _scene_object_names() -> list[str] | None:
    """Every object name in the file, or None if Blender could not be asked."""
    try:
        resp = _execute("import bpy\nresult = {'names': [o.name for o in bpy.data.objects]}")
        return [str(n) for n in resp["result"]["names"]]
    except Exception:
        return None


def _delete_objects_code(names: list[str]) -> str:
    lines = ["import bpy"]
    for name in names:
        dumped = json.dumps(name)
        lines.append(f"o = bpy.data.objects.get({dumped})")
        lines.append("if o is not None:")
        lines.append("    bpy.data.objects.remove(o, do_unlink=True)")
    lines.append("result = {'ok': True}")
    return "\n".join(lines)


def _sidecar_for_execute(before: list[str] | None, after: list[str] | None) -> dict[str, Any] | None:
    # No snapshot → no sidecar. A missing "before" would make every object look
    # added and Revert would wipe the scene.
    if before is None or after is None:
        return None
    before_set, after_set = set(before), set(after)
    added = [n for n in after if n not in before_set]
    removed = [n for n in before if n not in after_set]
    if not added and not removed:
        return None
    # Create (or rename Cube → SM_Chair / join temps) is undoable: delete what appeared.
    # Only a pure delete has no inverse.
    if added:
        ident = added[0]
        return {
            "program": PLUGIN_ID,
            "kind": "object",
            "facet": "exists",
            "slot": f"blender://object/{ident}/exists",
            "targets": [{"kind": "object", "id": n, "label": n, "path": n} for n in added],
            "before": {"names": before},
            "inverse": [{"command": "blender_execute_blender_code", "params": {"code": _delete_objects_code(added)}}],
            "created": [{"kind": "object", "id": n, "label": n, "path": n} for n in added],
            "revertable": "auto",
            "reason": "",
            "summary": f"added {', '.join(added[:4])}" + ("…" if len(added) > 4 else ""),
        }
    ident = removed[0]
    return {
        "program": PLUGIN_ID,
        "kind": "object",
        "facet": "exists",
        "slot": f"blender://object/{ident}/exists",
        "targets": [{"kind": "object", "id": ident, "label": ident, "path": ident}],
        "before": {"names": before},
        "inverse": [],
        "created": [],
        "revertable": "manual",
        "reason": "Blender objects were removed; Ducky cannot recreate them",
        "summary": "changed scene objects",
    }


_SCENE_INFO_CODE = """
import bpy
sc = bpy.context.scene
result = {
    "blender": bpy.app.version_string,
    "file": bpy.data.filepath,
    "scene": sc.name,
    "frame": sc.frame_current,
    "mode": bpy.context.mode,
    "active": bpy.context.view_layer.objects.active.name if bpy.context.view_layer.objects.active else None,
    "selected": [o.name for o in bpy.context.selected_objects],
    "collections": [c.name for c in bpy.data.collections],
    "materials": [m.name for m in bpy.data.materials],
    "object_count": len(bpy.data.objects),
    "objects": [
        {
            "name": o.name,
            "type": o.type,
            "collection": o.users_collection[0].name if o.users_collection else None,
            "location": [round(v, 3) for v in o.location],
            "dimensions": [round(v, 3) for v in o.dimensions],
            "verts": len(o.data.vertices) if o.type == "MESH" else None,
        }
        for o in bpy.data.objects
    ],
}
"""

_OBJECT_INFO_CODE = """
import bpy
ob = bpy.data.objects.get(NAME)
if ob is None:
    raise KeyError("no object " + repr(NAME) + "; have " + repr(sorted(o.name for o in bpy.data.objects)))
info = {
    "name": ob.name, "type": ob.type, "data": ob.data.name if ob.data else None,
    "collections": [c.name for c in ob.users_collection],
    "parent": ob.parent.name if ob.parent else None,
    "location": list(ob.location), "rotation_euler": list(ob.rotation_euler), "scale": list(ob.scale),
    "dimensions": list(ob.dimensions),
    "visible": ob.visible_get(),
    "modifiers": [{"name": m.name, "type": m.type, "show_render": m.show_render} for m in ob.modifiers],
    "materials": [s.material.name if s.material else None for s in ob.material_slots],
}
if ob.type == "MESH":
    me = ob.data
    info["mesh"] = {"verts": len(me.vertices), "edges": len(me.edges), "faces": len(me.polygons),
                    "tris": sum(len(p.vertices) - 2 for p in me.polygons),
                    "uv_layers": [u.name for u in me.uv_layers], "users": me.users}
result = info
"""

_SCREENSHOT_CODE = """
import bpy
path = PATH
wm = bpy.context.window_manager
hit = None
for w in wm.windows:
    for a in w.screen.areas:
        if a.type == 'VIEW_3D':
            hit = (w, a)
            break
    if hit:
        break
if hit is None:
    raise RuntimeError("No 3D Viewport is open in Blender (background mode has no viewport)")
w, a = hit
region = next(r for r in a.regions if r.type == 'WINDOW')
with bpy.context.temp_override(window=w, area=a, region=region):
    bpy.ops.screen.screenshot_area(filepath=path)
img = bpy.data.images.load(path)
width, height = img.size
if max(width, height) > MAX_SIZE:
    s = MAX_SIZE / max(width, height)
    img.scale(int(width * s), int(height * s))
    img.file_format = 'PNG'
    img.save()
    width, height = img.size
bpy.data.images.remove(img)
result = {"width": width, "height": height}
"""

_API_DOCS_CODE = """
import bpy, importlib, inspect
ident = IDENT

def _resolve(path):
    parts = path.split(".")
    obj = importlib.import_module(parts[0])
    for p in parts[1:]:
        obj = getattr(obj, p)
    return obj

out = {"identifier": ident}
if ident.endswith("*"):
    parent, _, stem = ident[:-1].rpartition(".")
    names = dir(_resolve(parent)) if parent else ["bpy", "bmesh", "mathutils", "bpy.data", "bpy.ops", "bpy.types", "bpy.context"]
    out["matches"] = sorted(n for n in names if n.startswith(stem) and not n.startswith("_"))[:200]
else:
    obj = _resolve(ident)
    out["doc"] = (getattr(obj, "__doc__", None) or "").strip()[:4000]
    rna = None
    try:
        rna = obj.get_rna_type()
    except Exception:
        rna = getattr(obj, "bl_rna", None)
    if rna is not None:
        out["description"] = rna.description
        props = []
        for p in rna.properties:
            if p.identifier == "rna_type":
                continue
            d = {"name": p.identifier, "type": p.type, "description": p.description}
            if p.type == "ENUM":
                d["items"] = [i.identifier for i in p.enum_items][:40]
            try:
                d["default"] = list(p.default_array) if getattr(p, "is_array", False) else p.default
            except Exception:
                pass
            props.append(d)
        out["properties"] = props[:150]
        funcs = getattr(rna, "functions", None)
        if funcs:
            out["functions"] = [
                {"name": f.identifier, "description": f.description,
                 "params": [{"name": pp.identifier, "type": pp.type, "output": pp.is_output} for pp in f.parameters]}
                for f in funcs
            ][:80]
    elif callable(obj):
        try:
            out["signature"] = str(inspect.signature(obj))
        except Exception:
            pass
        members = [n for n in dir(obj) if not n.startswith("_")]
        if members:
            out["members"] = members[:200]
    else:
        out["members"] = [n for n in dir(obj) if not n.startswith("_")][:200]
result = out
"""


def register(api) -> None:
    global _folder
    _folder = api.local_dir("live_view")

    def _heal() -> None:
        try:
            # Deploy only: Ducky starting never opens or restarts Blender (blender_status(open_blender=True) does).
            api.log(f"addon heal: {ensure_live(start=False)}")
        except Exception as exc:
            api.log(f"addon heal failed: {exc}")

    threading.Thread(target=_heal, daemon=True, name="uefn-blender-heal").start()

    connect = getattr(api, "connection", None)
    if callable(connect):
        def _connection():
            online, detail = _socket_live()
            try:
                _find_headless_runs()
            except Exception:
                log.debug("looking for headless Blender runs failed", exc_info=True)
            return {"online": online, "detail": detail}

        connect(_connection, label="Blender MCP")

    def _live_view(known: list[str] | None = None, since: str = "", source: str = "open", chat: str = "", lean: bool = False) -> dict[str, Any]:
        if source == "headless":
            feeds = crew.feeds(_folder, chat)
            if not feeds:
                return {"ok": False, "error": "This chat's sandbox is gone"}
            out = live_view.together(feeds, known, since, lean)
            return {**out, "name": crew.item_of(_folder, chat) or (studio.chat_title(chat) if chat else "")}
        host, port = _host_port()
        return live_view.snapshot(
            lambda code: execute(code, host=host, port=port, timeout=live_view.TIMEOUT_S)["result"],
            _live_script(), _folder, known, since,
        )

    api.register_panel_rpc("live_view", _live_view)
    api.register_panel_rpc("live_shapes", lambda keys=None, chat="": live_view.shapes(crew.feeds(_folder, chat), keys or []))

    def _live_piece(key: str, at: int = 0, source: str = "open", chat: str = "") -> dict[str, Any]:
        folders = [f["base"] / "blobs" for f in crew.feeds(_folder, chat)] if source == "headless" else [
            Path(_folder) / "big", Path(_folder) / live_view.OPEN_HISTORY / "blobs"]
        return live_view.piece(folders, key, at)

    api.register_panel_rpc("live_piece", _live_piece)
    api.register_panel_rpc("live_history", lambda source="open", chat="": history.history(
        crew.feeds(_folder, chat) if source == "headless" else [{"chat": "", "base": Path(_folder) / live_view.OPEN_HISTORY}]))
    api.register_panel_rpc("live_look", lambda view=None: live_view.look(
        plugin_root() / "assets" / "live_look.py", installed_blender_exe(), Path(_folder) / "look", view))

    def _live_runs() -> dict[str, Any]:
        """Headless runs that wrote something lately. The header's connection check can't find
        them: the app no longer calls it on its own (Dec 25 2026: the button never showed)."""
        _find_headless_runs()
        now, seen = time.time(), {}
        boxes = live_view.bases()
        for chat, base in {"": live_view.feed_dir(), **boxes}.items():
            run = live_view.newest_run(base)
            if run and now - run[1] < live_view.QUIET_S:
                for mate in crew.watchers(_folder, chat, boxes):
                    seen[mate] = max(run[1], seen.get(mate, 0.0))
        return {"ok": True, "runs": [
            {"chat": c, "at": int(at * 1000), "name": studio.chat_title(c) if c else "", "item": crew.item_of(_folder, c)}
            for c, at in seen.items()]}

    api.register_panel_rpc("live_runs", _live_runs)

    def _live_team(chat: str = "", running: list[str] | None = None) -> dict[str, Any]:
        boxes = live_view.bases()
        return {"ok": True, "team": crew.team(_folder, chat, [str(c) for c in running or []][:500], boxes)}

    api.register_panel_rpc("live_team", _live_team)

    def _built_last(chat: str) -> tuple[bool, float]:
        """Whether the chat last built headless (else in the open Blender), and when."""
        at = crew.newest(_folder, chat) if chat else 0.0
        return at > _crew.get(chat, {}).get("at", 0.0), at

    def _live_source(chat: str = "") -> dict[str, Any]:
        """What /blender watch opens for a chat."""
        _find_headless_runs()
        return {"ok": True, "source": "headless" if _built_last(chat)[0] else "open",
                "name": studio.chat_title(chat), "item": crew.item_of(_folder, chat)}

    api.register_panel_rpc("live_source", _live_source)

    def _show(chat: str, again: bool = False) -> None:
        """Puts the button above the chat, on what it built last. ``again``: also when the person closed it."""
        headless, at = _built_last(chat)
        _announce("look", chat=chat, source="headless" if headless else "open", live=time.time() - at < live_view.QUIET_S, show=again)

    def _studio() -> dict[str, Any]:
        online, detail = _socket_live()
        return {"ok": True, "online": online, "detail": detail, "agents": _open_agents(),
                "runs": crew.builds(_folder, studio.runs()), "files": studio.files()}

    def _studio_save() -> dict[str, Any]:
        path, code = studio.save_code()
        try:
            _execute(code)
        except Exception as exc:
            return {"ok": False, "error": str(exc).strip().splitlines()[-1]}
        studio.add_saved(path)
        return {"ok": True, "path": path, "files": studio.files()}

    api.register_panel_rpc("studio", _studio)
    api.register_panel_rpc("studio_save", _studio_save)
    api.register_panel_rpc("studio_start", studio.start_blender)
    api.register_panel_rpc("studio_stop", lambda chat="", pid=0: studio.stop_run(str(chat), int(pid)))
    api.register_panel_rpc("studio_show_file", lambda path="": studio.show_file(path))
    api.register_panel_rpc("studio_open_file", lambda path="": studio.open_file(path))

    @api.tool(name="blender_status", intent=r"\bblender\b")
    def blender_status(open_blender: bool = False) -> str:
        """Where Blender (5.1+) is installed, whether the person has it open, and the command for headless runs.
        Build headless (blender -b): that is the default for every job, and connected: false is fine for it.
        open_blender=True starts or restarts the Blender window. Only when the person asked to work in the open Blender."""
        _show(_calling_chat())
        host, port = _host_port()
        warning = needs_upgrade_warning()
        payload: dict[str, Any] = {
            "host": host,
            "port": port,
            "requires_blender": f"{MIN_BLENDER}+",
            "default": _DEFAULT_HINT,
            "blender_exe": installed_blender_exe(),
            "headless": _headless_hint(_calling_chat()),
        }
        try:
            _find_headless_runs()  # puts the watcher into this chat's sandbox now
        except Exception:
            log.debug("placing the headless watcher failed", exc_info=True)
        try:
            heal = ensure_live(start=open_blender)
            payload["heal"] = {
                "ok": heal.get("ok"),
                "online": heal.get("online"),
                "relaunch": heal.get("relaunch"),
            }
        except Exception as exc:
            payload["heal_error"] = str(exc)
        try:
            resp = _execute("import bpy\nresult = {'ok': True, 'blender': bpy.app.version_string, 'file': bpy.data.filepath}")
            payload.update({"connected": True, **resp["result"],
                            "hint": "The person's Blender is open. Leave it alone and build headless, unless they asked for work in it."})
        except Exception as exc:
            payload.update(
                {
                    "connected": False,
                    "detail": str(exc),
                    "hint": "No Blender window is open, and none is needed: build headless. "
                            "The person asked for the open Blender? blender_status(open_blender=true) starts it.",
                }
            )
        if warning:
            payload["warning"] = warning
        try:
            payload["blender_user_roots"] = [str(p) for p in blender_user_roots()]
        except Exception:
            pass
        return _dumps(payload)

    @api.tool(name="blender_live_view", intent=r"\b(blender|watch|live view|headless)\b")
    def blender_live_view(item: str = "", show: bool = False) -> str:
        """Show the person your Blender work live: puts the Watch in 3D button above this chat. Call it first in
        every Blender job, with item = the name of what you build ("Hypercar"). Several agents on one model pass the
        same item: the person sees all their parts in one 3D view, with a named cursor per agent. Work headless (blender -b),
        never in an open Blender unless the person asked for it. Returns the exact command, which the person can only
        watch with it, and headless_seen: whether such a run of this chat is really being shown.
        show=true brings the button back after the person closed it. Only when they ask for it, or write /blender watch."""
        chat = _calling_chat()
        item = crew.set_item(_folder, chat, item)
        _find_headless_runs()
        boxes = live_view.bases()
        mates = crew.mates(_folder, chat, boxes)[1:]
        # The chat's own runs only: a teammate's must not hide that this one's watcher is missing.
        base = boxes.get(chat) if chat else live_view.feed_dir()
        run = live_view.newest_run(base) if base else None
        seen = bool(run and time.time() - run[1] < live_view.QUIET_S)
        _show(chat, bool(show))
        return _dumps({
            "ok": True,
            "button": "Watch in 3D floats above this chat now." if show else
                      "Watch in 3D floats above this chat, unless the person closed it. Only when they ask for it: show=true brings it back.",
            "default": _DEFAULT_HINT,
            "blender_exe": installed_blender_exe(),
            "headless": _headless_hint(_calling_chat()),
            "headless_seen": seen,
            "item": item or "Not named: call again with item, so the view says what you build.",
            "same_item_agents": [studio.chat_title(c) or c for c in mates],
            "faster": _FASTER_HINT,
        })

    @api.tool(name="blender_redeploy_addon", intent=r"\bblender\b")
    def blender_redeploy_addon() -> str:
        """Re-copy the official MCP add-on into Blender 5.1+ user folders. Never opens Blender."""
        return _dumps(ensure_live(start=False))

    @api.tool(name="blender_get_scene_info", intent=r"\bblender\b")
    def blender_get_scene_info() -> str:
        """Scene summary: every object (name, type, collection, location, dimensions, verts), collections, materials, mode, selection."""
        _announce("look")
        try:
            return _dumps(_execute(_SCENE_INFO_CODE)["result"])
        except Exception as exc:
            return f"Error getting scene info: {exc}"

    @api.tool(name="blender_get_object_info", intent=r"\bblender\b")
    def blender_get_object_info(object_name: str) -> str:
        """One object in detail: transform, dimensions, collections, modifiers, materials, mesh counts, UV layers."""
        _announce("look")
        try:
            code = _OBJECT_INFO_CODE.replace("NAME", json.dumps(object_name))
            return _dumps(_execute(code)["result"])
        except Exception as exc:
            return f"Error getting object info: {exc}"

    @api.tool(name="blender_get_viewport_screenshot", intent=r"\bblender\b")
    # Any, not str: it returns [text, Image] on success, and a str annotation made the tool's
    # output check refuse every screenshot that worked (Oct 17 2026).
    def blender_get_viewport_screenshot(max_size: int = 1000) -> Any:
        """Capture the Blender 3D viewport. Returns a short JSON path payload plus the image — never base64."""
        _announce("look")
        temp_path = os.path.join(tempfile.gettempdir(), f"blender_screenshot_{os.getpid()}.png")
        try:
            code = _SCREENSHOT_CODE.replace("PATH", json.dumps(temp_path)).replace("MAX_SIZE", str(int(max_size)))
            result = _execute(code)["result"]
            if not os.path.exists(temp_path):
                return "Error: screenshot file was not created"
            raw = Path(temp_path).read_bytes()
            try:
                os.remove(temp_path)
            except OSError:
                pass
            try:
                from backend.plugin_api import save_capture_for_agents
            except ImportError:  # app older than backend.plugin_api
                from frontend.ui_web.tool_captures import save_capture_for_agents
            from mcp.server.fastmcp import Image

            saved = save_capture_for_agents(raw, prefix="blender_viewport")
            if not saved.get("ok"):
                return _dumps({
                    "ok": False,
                    "error": saved.get("error") or "Screenshot was not saved: no active chat.",
                })
            payload = {
                "ok": True,
                "format": saved.get("format", "png"),
                "bytes": saved.get("bytes", len(raw)),
                "path": saved.get("path"),
                "capture_path": saved.get("capture_path") or saved.get("path"),
                "filename": saved.get("filename"),
                "media_url": saved.get("media_url"),
                "width": result.get("width"),
                "height": result.get("height"),
                "hint": "PNG is in this chat's AppData attachments folder. Image also returned as MCP content.",
            }
            text = _dumps(payload)
            project_path = str(saved.get("path") or "")
            if project_path and Path(project_path).is_file():
                return [text, Image(path=project_path)]
            return text
        except Exception as exc:
            return f"Screenshot failed: {exc}"

    @api.tool(name="blender_execute_blender_code", intent=r"\bblender\b")
    def blender_execute_blender_code(code: str) -> str:
        """Run Python inside the person's open Blender (official MCP add-on). Only when they asked for work in the
        open Blender: every other job runs headless (blender -b, the command from blender_live_view).

        Contract: `import bpy`; assign a JSON-friendly dict to `result`; print() comes back as stdout;
        no sys.exit / quit. One named object per call (primitive, rename, material, or join) — never a whole
        asset in one script; the ledger records one revertable row per call. The person watches each call build live
        (Watch in 3D).
        """
        _announce("start")
        phase, summary, parts = "error", "", []
        try:
            before = _scene_object_names()
            parts = _named_in(code, before)
            if parts:
                _announce("start", parts=parts)
            try:
                resp = _execute(code, strict_json=False)
            except Exception as exc:
                return f"Error executing code: {exc}"
            after = _scene_object_names()
            sidecar = _sidecar_for_execute(before, after)
            if before is not None:
                parts = [*parts, *(n for n in after or [] if n not in set(before))][-200:]
            phase, summary = "done", str((sidecar or {}).get("summary") or "")
        finally:
            _announce(phase, summary, parts=parts)
        payload: dict[str, Any] = {"ok": True, "result": resp.get("result", {})}
        if resp.get("stdout"):
            payload["stdout"] = resp["stdout"]
        if resp.get("stderr"):
            payload["stderr"] = resp["stderr"]
        if sidecar:
            payload["_ducky"] = sidecar
        return _dumps(payload)

    @api.tool(name="blender_get_python_api_docs", intent=r"\bblender\b")
    def blender_get_python_api_docs(identifier: str) -> str:
        """Live bpy API docs, from a headless Blender when none is open: `bpy.ops.mesh.primitive_cube_add`, `bpy.types.Object`,
        `bmesh.ops.bevel`. End with `*` to discover names (`bpy.ops.mesh.primitive_*`). Use before inventing an operator."""
        ident = identifier.strip()
        if not ident or any(c in ident for c in " ()[]\"'\n;"):
            return "Error: pass a dotted identifier such as bpy.ops.mesh.primitive_cube_add or bpy.types.Mesh.*"
        code = _API_DOCS_CODE.replace("IDENT", json.dumps(ident))
        try:
            try:
                return _dumps(_execute(code, strict_json=False)["result"])
            except ConnectionError:  # nobody has Blender open: that is the normal case
                return _dumps(run_headless(code))
        except Exception as exc:
            return f"Error reading API docs for {ident}: {exc}"

    api.log("blender tools registered")
