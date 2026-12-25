"""What Blender's scene looks like right now, for the live 3D view in the app window.

Two sources, both read by assets/startup/uefn_ducky_live.py inside Blender:

- ``snapshot``: the open Blender, asked over the add-on's socket between the agent's calls.
- ``feed``: a headless run (``blender -b`` in a terminal or a chat's sandbox), which writes
  its scene to a folder as it builds.

The view names what it already has, so it only ever receives new geometry and textures.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

# Bytes of new geometry and textures per reply; the rest comes with the next one.
BUDGET = 4 * 1024 * 1024
MAX_KNOWN = 20_000
TIMEOUT_S = 8.0
SCRIPT_NAME = "uefn_ducky_live.py"
FEED_PARTS = ("UEFN-Ducky", "blender_live")
# A run that wrote nothing for this long was killed: it never says it is done.
QUIET_S = 180.0
_RECENT_S = 3600.0
_STALE_S = 600.0
_ONE_AT_A_TIME = threading.Lock()

_CALL = """
import importlib.util, json, sys
name = @NAME@
live = sys.modules.get(name)
if live is None:
    spec = importlib.util.spec_from_file_location(name, @SCRIPT@)
    live = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(live)
    sys.modules[name] = live
result = live.snapshot_to_file(@PATH@, json.loads(@KNOWN@), @SINCE@, @BUDGET@)
"""


def snapshot_code(script: Path, path: str, known: list[str] | None = None, since: str = "") -> str:
    keys = [str(k) for k in (known or [])][:MAX_KNOWN]
    # The name carries the file's hash: an updated plugin loads its new code into an open Blender.
    stamp = hashlib.sha256(script.read_bytes()).hexdigest()[:12]
    return (
        _CALL.replace("@NAME@", json.dumps(f"_ducky_live_{stamp}"))
        .replace("@SCRIPT@", json.dumps(str(script)))
        .replace("@PATH@", json.dumps(path))
        .replace("@BUDGET@", str(int(BUDGET)))
        .replace("@SINCE@", json.dumps(str(since or "")))
        .replace("@KNOWN@", json.dumps(json.dumps(keys)))
    )


def _split(raw: bytes) -> tuple[dict[str, Any], memoryview]:
    size = struct.unpack_from("<I", raw)[0]
    return json.loads(raw[4:4 + size]), memoryview(raw)[4 + size:]


def _for_view(key: str, about: dict[str, Any], body: memoryview) -> dict[str, Any]:
    """One mesh or picture as the view gets it: its arrays cut out and base64'd."""
    out = {k: v for k, v in about.items() if k not in ("at", "size", "uv")}
    if key.startswith("img:"):
        cuts = [("rgba", about["w"] * about["h"] * 4)]
    else:
        cuts = [("pos", about["verts"] * 12), ("nor", about["verts"] * 4), ("idx", about["tris"] * 12),
                ("uvs", about["verts"] * 8 if about["uv"] else 0)]
    at = 0
    for name, length in cuts:
        if at + length > len(body):
            raise ValueError("The Blender snapshot is cut short")
        out[name] = base64.b64encode(body[at:at + length]).decode("ascii")
        at += length
    return out


def _reply(head: dict[str, Any], blobs: dict[str, dict[str, Any]]) -> dict[str, Any]:
    return {
        "ok": True, "same": False, "ms": 0, **{k: v for k, v in head.items() if k != "blobs"},
        "meshes": {k: v for k, v in blobs.items() if k.startswith("mesh:")},
        "images": {k: v for k, v in blobs.items() if k.startswith("img:")},
    }


def unpack(raw: bytes) -> dict[str, Any]:
    head, body = _split(raw)
    return _reply(head, {k: _for_view(k, b, body[b["at"]:b["at"] + b["size"]]) for k, b in head["blobs"].items()})


def snapshot(run: Callable[[str], dict[str, Any]], script: Path, folder: str, known: list[str] | None = None,
             since: str = "") -> dict[str, Any]:
    """The open Blender. ``run`` executes code in it and returns its ``result``. Never raises:
    ``busy`` while Blender works, ``offline`` when it's closed."""
    if not _ONE_AT_A_TIME.acquire(blocking=False):
        return {"ok": False, "busy": True, "error": "Blender is busy"}
    path = Path(folder) / f"{uuid.uuid4().hex}.snap"
    try:
        # A snapshot Blender finished after we stopped waiting is left behind: clear old ones.
        for old in Path(folder).glob("*.snap"):
            if time.time() - old.stat().st_mtime > _STALE_S:
                old.unlink(missing_ok=True)
        answer = run(snapshot_code(script, str(path), known, since))
        if answer.get("same"):
            return {"ok": True, "same": True, "rev": answer.get("rev")}
        return unpack(path.read_bytes())
    except TimeoutError:
        return {"ok": False, "busy": True, "error": "Blender is busy"}
    except ConnectionError:
        return {"ok": False, "offline": True, "error": "Blender isn't open"}
    except Exception as exc:
        # Blender errors are whole tracebacks; the last line says what went wrong.
        lines = str(exc).strip().splitlines()
        return {"ok": False, "error": lines[-1] if lines else type(exc).__name__}
    finally:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        _ONE_AT_A_TIME.release()


# ---------------------------------------------------------------------- headless runs


def feed_dir(local: Path | None = None) -> Path:
    """Where headless runs write. Same place as uefn_ducky_live.py ``feed_dir``."""
    base = local or Path(os.environ.get("LOCALAPPDATA") or str(Path.home() / ".cache"))
    return base.joinpath(*FEED_PARTS)


def sandbox_roots() -> list[Path]:
    """Where chats' sandboxes live: the app's data folder, and on Windows the walled ones in
    ProgramData (``UEFN-Ducky-<user SID>``; another user's folder just can't be listed)."""
    roots: list[Path] = []
    try:
        from backend.plugin_api import paths  # backend.sandbox.paths

        roots.append(Path(paths.root()))
    except Exception:  # an app without sandboxes
        pass
    if os.name == "nt" and os.environ.get("ProgramData"):
        roots += [p / "sandboxes" for p in Path(os.environ["ProgramData"]).glob("UEFN-Ducky-*")]
    return roots


def sandboxes(roots: list[Path], now: float | None = None, within: float = _RECENT_S) -> dict[str, Path]:
    """chat id -> its sandbox's local app data, for the sandboxes in use lately."""
    out: dict[str, Path] = {}
    now = time.time() if now is None else now
    folders: list[Path] = []
    for root in roots:
        try:
            folders += root.iterdir()
        except OSError:
            continue
    for folder in folders:
        try:
            used = max((folder / name).stat().st_mtime for name in (".last_used", "work") if (folder / name).exists())
        except (OSError, ValueError):
            continue
        local = folder / "appdata" / "Local"
        if now - used < within and local.is_dir():
            out[folder.name] = local
    return out


def place_script(script: Path, base: Path) -> str:
    """Puts the watcher where a headless Blender behind the sandbox's walls can load it."""
    target = base / SCRIPT_NAME
    want = script.read_bytes()
    try:
        if target.read_bytes() == want:
            return str(target)
    except OSError:
        pass
    base.mkdir(parents=True, exist_ok=True)
    target.write_bytes(want)
    return str(target)


def newest_run(base: Path) -> tuple[Path, float] | None:
    best: tuple[Path, float] | None = None
    try:
        for path in (base / "runs").glob("*.json"):
            at = path.stat().st_mtime
            if best is None or at > best[1]:
                best = (path, at)
    except OSError:
        return best
    return best


def feed(base: Path, known: list[str] | None = None, since: str = "") -> dict[str, Any]:
    """The newest headless run writing to ``base``. Never raises."""
    try:
        found = newest_run(base)
        if found is None:
            return {"ok": False, "error": "This run shows nothing yet"}
        path, at = found
        head = json.loads(path.read_text(encoding="utf-8"))
        rev = f"{path.stem}:{head['rev']}"
        running = not head.get("done") and time.time() - at < QUIET_S
        if since == rev:
            return {"ok": True, "same": True, "rev": rev, "running": running}
        have = set(known or [])
        want = dict.fromkeys([o["mesh"] for o in head["objects"]] + [m["image"] for m in head["materials"].values() if "image" in m])
        blobs: dict[str, dict[str, Any]] = {}
        used = pending = 0
        for key in want:
            if key in have:
                continue
            if used > BUDGET:
                pending += 1
                continue
            name = hashlib.blake2b(key.encode(), digest_size=16).hexdigest() + ".bin"
            try:
                about, body = _split((base / "blobs" / name).read_bytes())
            except OSError:  # tidied away under us: the part shows up with the next change
                continue
            blobs[key] = _for_view(key, about, body)
            used += len(body)
        return {**_reply(head, blobs), "rev": rev, "pending": pending, "running": running}
    except Exception as exc:
        return {"ok": False, "error": str(exc) or type(exc).__name__}
