"""The Blender tab: every Blender building right now, and the files it saved.

Actions take only what this module listed itself: a path or a process id from the page is
looked up in a fresh list, never used as given.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from . import deploy_addon, live_view

DAY_S = 24 * 3600.0
KINDS = {".blend", ".glb", ".gltf", ".fbx", ".obj", ".usd", ".usdc", ".usdz", ".stl"}
SKIP = {"node_modules", "site-packages", "__pycache__", "venv", "pylibs", "ext", "target", "dist"}
MAX_FILES = 200
MAX_FOLDERS = 200  # per sandbox
_RESCAN_S = 20.0


class _Files:
    """The last list, answered at once. Looking through every chat's sandbox took 19 s on a
    busy PC (Dec 25 2026), so it happens on a thread that ends with the look."""

    rows: list[dict[str, Any]] = []
    at = 0.0  # 0: never looked
    lock = threading.Lock()


def saves_dir() -> Path:
    return Path.home() / "Documents" / "UEFN Ducky Blender"


_META: dict[str, tuple[float, dict[str, str]]] = {}
_META_S = 20.0  # the live view asks about every agent more than once a second


def chat_meta(chat: str) -> dict[str, str]:
    """A chat's title, the group it sits in and, for a group, its lead."""
    at, row = _META.get(chat, (0.0, {}))
    if row and time.monotonic() - at < _META_S:
        return row
    row = {"title": "", "group": "", "lead": "", "is_group": ""}
    try:
        from backend.plugin_api import load_conversation_meta

        meta = load_conversation_meta(chat)
        row = {
            "title": str(getattr(meta, "title", "") or ""), "group": str(getattr(meta, "parent_conv_id", "") or ""),
            "lead": str(getattr(meta, "leader_conv_id", "") or ""), "is_group": "1" if getattr(meta, "is_group", False) else "",
        }
    except Exception:  # an app without it: no names and no teams
        pass
    _META[chat] = (time.monotonic(), row)
    return row


def chat_title(chat: str) -> str:
    return chat_meta(chat)["title"]


def runs(now: float | None = None) -> list[dict[str, Any]]:
    """The newest headless run of each chat (and of the person's own terminals), newest first."""
    now = time.time() if now is None else now
    out: list[dict[str, Any]] = []
    boxes: dict[str, Path | None] = {"": None, **live_view.sandboxes(live_view.sandbox_roots(), now, DAY_S)}
    for chat, local in boxes.items():
        found = live_view.newest_run(live_view.feed_dir(local))
        if not found or now - found[1] > DAY_S:
            continue
        try:
            head = json.loads(found[0].read_text(encoding="utf-8"))
        except (OSError, ValueError):  # being replaced this instant: the next look has it
            continue
        out.append({
            "chat": chat, "title": (chat_title(chat) or "A chat") if chat else "Your terminal",
            "script": str(head.get("script") or ""), "at": int(found[1] * 1000), "parts": len(head.get("objects") or []),
            "running": not head.get("done") and now - found[1] < live_view.QUIET_S,
            "pid": int(found[0].stem.rpartition("-")[2] or 0),
        })
    return sorted(out, key=lambda r: r["at"], reverse=True)


def _found(root: Path, chat: str, out: dict[str, dict[str, Any]], depth: int = 3) -> None:
    seen = 0
    for folder, names, found in os.walk(root):
        seen += 1
        if ".git" in names or ".git" in found:  # a checkout: its models came with the code
            names[:] = []
            continue
        level = len(Path(folder).relative_to(root).parts)
        names[:] = [] if level >= depth or seen > MAX_FOLDERS else [n for n in names if n.lower() not in SKIP and not n.startswith(".")]
        for name in found:
            if os.path.splitext(name)[1].lower() in KINDS:
                _add(Path(folder) / name, chat, out)


def _add(path: Path, chat: str, out: dict[str, dict[str, Any]]) -> None:
    try:
        st = path.stat()
    except OSError:
        return
    out[os.path.normcase(str(path))] = {
        "path": str(path), "name": path.name, "kind": path.suffix.lower().lstrip("."), "size": st.st_size,
        "at": int(st.st_mtime * 1000), "chat": chat,
    }


def files() -> list[dict[str, Any]] | None:
    """The models of the last look, newest first (None: still looking for the first time).
    Never waits; an old list starts a new look."""
    if time.monotonic() - _Files.at > _RESCAN_S or not _Files.at:
        if _Files.lock.acquire(blocking=False):
            threading.Thread(target=_look, daemon=True, name="blender-files").start()
    return _Files.rows if _Files.at else None


def _look() -> None:
    try:
        _Files.rows = scan_files()
    finally:
        _Files.at = time.monotonic()
        _Files.lock.release()


def scan_files() -> list[dict[str, Any]]:
    """Models that Blender saved or exported: in the chats' sandboxes, this tab's own folder
    and Blender's recent files."""
    out: dict[str, dict[str, Any]] = {}
    for root in deploy_addon.blender_user_roots():
        try:
            recent = (root / "config" / "recent-files.txt").read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for line in recent:
            if line.strip():
                _add(Path(line.strip()), "", out)
    if saves_dir().is_dir():
        _found(saves_dir(), "", out, depth=1)
    for chat, local in live_view.sandboxes(live_view.sandbox_roots(), None, DAY_S).items():
        _found(local.parents[1] / "work", chat, out)
    return sorted(out.values(), key=lambda r: r["at"], reverse=True)[:MAX_FILES]


def add_saved(path: str) -> None:
    """A copy this tab just saved is in the list at once."""
    new: dict[str, dict[str, Any]] = {}
    _add(Path(path), "", new)
    _Files.rows = [*new.values(), *_Files.rows]


def _listed(path: str) -> Path | None:
    want = os.path.normcase(str(path or ""))
    found = next((Path(r["path"]) for r in _Files.rows if os.path.normcase(r["path"]) == want), None)
    return found if found and found.is_file() else None


def show_file(path: str) -> dict[str, Any]:
    found = _listed(path)
    if found is None:
        return {"ok": False, "error": "That file is gone"}
    if sys.platform == "win32":
        subprocess.Popen(f'explorer /select,"{found}"')  # noqa: S602,S603 - explorer needs this exact quoting
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(found)])
    else:
        subprocess.Popen(["xdg-open", str(found.parent)])
    return {"ok": True}


def open_file(path: str) -> dict[str, Any]:
    """Opens a saved .blend in a Blender window of its own."""
    found = _listed(path)
    if found is None or found.suffix.lower() != ".blend":
        return {"ok": False, "error": "Only a .blend file from this list opens in Blender"}
    exe = deploy_addon.installed_blender_exe()
    if not exe:
        return {"ok": False, "error": f"Blender {deploy_addon.MIN_BLENDER} or newer isn't installed"}
    subprocess.Popen([exe, str(found)], close_fds=True)
    return {"ok": True}


def start_blender() -> dict[str, Any]:
    if deploy_addon.port_open():
        return {"ok": True}
    if any(not _is_headless(p) for p in deploy_addon.list_blender_processes()):
        # Never restart it here: it may hold work the person has not saved.
        return {"ok": False, "error": "Blender is open but not connected yet. If it stays like this, save your work, close Blender and press Start again"}
    exe = deploy_addon.installed_blender_exe()
    if not exe:
        return {"ok": False, "error": f"Blender {deploy_addon.MIN_BLENDER} or newer isn't installed"}
    subprocess.Popen([exe], close_fds=True)
    return {"ok": True}


def _is_headless(proc: dict[str, Any]) -> bool:
    words = str(proc.get("cmd") or "").lower().replace('"', " ").split()
    return "-b" in words or "--background" in words


def stop_run(chat: str, pid: int) -> dict[str, Any]:
    """Ends one headless run. Never the open Blender: the process must be a background one
    that this module listed as running for that chat."""
    listed = any(r["chat"] == chat and r["pid"] == pid and r["running"] for r in runs())
    if not listed or not any(p["pid"] == pid and _is_headless(p) for p in deploy_addon.list_blender_processes()):
        return {"ok": False, "error": "That run has already ended"}
    deploy_addon._terminate(pid, grace=1.0)
    return {"ok": True}


def save_code(now: float | None = None) -> tuple[str, str]:
    """(path, code) saving a copy of the open Blender's scene; the scene keeps its own file."""
    folder = saves_dir()
    folder.mkdir(parents=True, exist_ok=True)
    path = str(folder / time.strftime("scene-%Y%m%d-%H%M%S.blend", time.localtime(now)))
    return path, f"import bpy\nbpy.ops.wm.save_as_mainfile(filepath={json.dumps(path)}, copy=True)\nresult = {{'ok': True}}"
