"""What Blender's scene looks like right now, for the live 3D view in the app window.

Two sources, both read by assets/startup/uefn_ducky_live.py inside Blender:

- ``snapshot``: the open Blender, asked over the add-on's socket between the agent's calls.
- ``feed``: a headless run (``blender -b`` in a terminal or a chat's sandbox), which writes
  its scene to a folder as it builds. ``together`` puts the runs of several agents who build
  the same item into one scene, and says who made which part.

The view names what it already has, so it only ever receives new geometry and textures.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import struct
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

# Bytes of new geometry and textures per reply; the rest comes with the next one. The window reads
# a reply between two pictures, so a big one makes the view stutter; but the open Blender goes over
# its whole scene for each reply, while a headless run's files are just read.
BUDGET = 4 * 1024 * 1024
FEED_BUDGET = 1024 * 1024
# A mesh or picture bigger than this is only announced; the view fetches it with ``piece``.
PIECE = 2 * 1024 * 1024
MAX_KNOWN = 20_000
TIMEOUT_S = 8.0
SCRIPT_NAME = "uefn_ducky_live.py"
OPEN_HISTORY = "open"  # in the plugin's folder: what the open Blender built, for the time-lapse
FEED_PARTS = ("UEFN-Ducky", "blender_live")
# A run that wrote nothing for this long was killed: it never says it is done.
QUIET_S = 180.0
MAX_RUNS = 12  # of one chat, side by side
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
result = live.snapshot_to_file(@PATH@, json.loads(@KNOWN@), @SINCE@, @BUDGET@, history=@HISTORY@)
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
        .replace("@HISTORY@", json.dumps(str(Path(path).parent / OPEN_HISTORY)))
        .replace("@SINCE@", json.dumps(str(since or "")))
        .replace("@KNOWN@", json.dumps(json.dumps(keys)))
    )


def _split(raw: bytes) -> tuple[dict[str, Any], memoryview]:
    size = struct.unpack_from("<I", raw)[0]
    return json.loads(raw[4:4 + size]), memoryview(raw)[4 + size:]


def _blob_name(key: str) -> str:
    """Same as uefn_ducky_live.py ``blob_name``."""
    return hashlib.blake2b(key.encode(), digest_size=16).hexdigest() + ".bin"


def _open_blob(path: Path) -> tuple[dict[str, Any], int, int]:
    """(description, where the data starts, how long it is) without reading the data."""
    with open(path, "rb") as fh:
        head = struct.unpack("<I", fh.read(4))[0]
        return json.loads(fh.read(head)), 4 + head, path.stat().st_size - 4 - head


def piece(folders: list[Path], key: str, at: int = 0) -> dict[str, Any]:
    """The next bytes of a mesh or picture the view was told about, from ``at`` on."""
    for folder in folders:
        try:
            path = folder / _blob_name(str(key))
            _about, start, size = _open_blob(path)
            with open(path, "rb") as fh:
                fh.seek(start + max(0, int(at)))
                return {"ok": True, "size": size, "data": base64.b64encode(fh.read(PIECE)).decode("ascii")}
        except (OSError, ValueError, struct.error):
            continue
    return {"ok": False, "error": "That part is gone"}


def _announced(about: dict[str, Any], size: int) -> dict[str, Any]:
    return {**{k: v for k, v in about.items() if k not in ("at", "uv")}, "size": size, "later": True}


def _for_view(key: str, about: dict[str, Any], body: memoryview) -> dict[str, Any]:
    """One mesh or picture as the view gets it: its arrays cut out and base64'd."""
    out = {k: v for k, v in about.items() if k not in ("at", "size", "uv")}
    if about.get("file"):
        cuts = [("data", len(body))]
    elif key.startswith("img:"):
        cuts = [("rgba", about["w"] * about["h"] * 4)]
    elif "layers" in about:
        cuts = [("pos", about["verts"] * 12), ("nor", about["verts"] * 8), ("idx", about["tris"] * 12)]
        cuts += [(f"layer{n}", about["verts"] * row["width"] * (2 if row["half"] else 4)) for n, row in enumerate(about["layers"])]
    else:  # a run that started before the plugin's update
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
    if "lamps" in head:
        head = {**head, "world": None, **lighting([head])}
    return {
        "ok": True, "same": False, "ms": 0, **{k: v for k, v in head.items() if k != "blobs"},
        "meshes": {k: v for k, v in blobs.items() if k.startswith("mesh:")},
        "images": {k: v for k, v in blobs.items() if k.startswith("img:")},
    }


def unpack(raw: bytes, big: Path | None = None) -> dict[str, Any]:
    """``big``: the folder that keeps what is too large for one reply, for ``piece``."""
    head, body = _split(raw)
    blobs = {}
    for key, about in head["blobs"].items():
        part = body[about["at"]:about["at"] + about["size"]]
        if big is None or len(part) <= PIECE or not ("layers" in about or about.get("file")):
            blobs[key] = _for_view(key, about, part)
            continue
        big.mkdir(parents=True, exist_ok=True)
        text = json.dumps(about).encode()
        with open(big / _blob_name(key), "wb") as fh:
            fh.writelines((struct.pack("<I", len(text)), text, part))
        blobs[key] = _announced(about, len(part))
    return _reply(head, blobs)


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
        big = Path(folder) / "big"
        for old in big.glob("*.bin"):
            if time.time() - old.stat().st_mtime > _RECENT_S:
                old.unlink(missing_ok=True)
        answer = run(snapshot_code(script, str(path), known, since))
        if answer.get("same"):
            return {"ok": True, "same": True, "rev": answer.get("rev")}
        return unpack(path.read_bytes(), big)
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


# ---------------------------------------------------------------------- light and colors

_LOOKS: dict[str, dict[str, Any]] = {}  # light and colors file -> {at, error} of the Blender that makes it
LOOK_TIMEOUT_S = 120
LIGHTS = ("studio", "forest", "city", "courtyard", "interior", "night", "sunrise", "sunset")  # Blender's own


def look(script: Path, exe: str, folder: Path, view: dict[str, Any] | None = None) -> dict[str, Any]:
    """Blender's preview light and its color conversion for these view settings, as files a small
    Blender run makes once per PC. Never waits: ``pending`` while that run goes on."""
    if not exe:
        return {"ok": False, "error": "Blender isn't installed"}
    view = view or {}
    settings = [str(view.get("transform") or "AgX")[:80], str(view.get("look") or "None")[:80],
                repr(float(view.get("exposure") or 0.0)), repr(float(view.get("gamma") or 1.0))]
    stamp = hashlib.sha256(script.read_bytes() + f"{exe}|{os.path.getmtime(exe)}".encode()).hexdigest()[:12]
    lamp = view.get("light") if view.get("light") in LIGHTS else LIGHTS[0]
    light = folder / f"{lamp}-{stamp}.bin"
    colors = folder / f"colors-{hashlib.sha256('|'.join([stamp, *settings]).encode()).hexdigest()[:16]}.bin"
    if light.is_file() and colors.is_file():
        out: dict[str, Any] = {"ok": True}
        for name, path in (("light", light), ("colors", colors)):
            about, body = _split(path.read_bytes())
            out[name] = {**about, "data": base64.b64encode(body).decode("ascii")}
        return out
    job = _LOOKS.setdefault(f"{light}|{colors}", {})
    if not job:
        folder.mkdir(parents=True, exist_ok=True)
        job["at"] = time.time()
        threading.Thread(target=_make_look, args=(job, [
            exe, "--background", "--factory-startup", "--python", str(script), "--", lamp, str(light), str(colors), *settings]),
            daemon=True, name="blender-look").start()
    return {"ok": False, "error": job["error"]} if "error" in job else {"ok": True, "pending": True}


def _make_look(job: dict[str, Any], command: list[str]) -> None:
    try:
        done = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=LOOK_TIMEOUT_S,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if "LOOK_OK" not in done.stdout:
            job["error"] = (done.stderr.strip().splitlines() or ["Blender didn't answer"])[-1]
    except (OSError, subprocess.SubprocessError) as exc:
        job["error"] = str(exc)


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


def side_by_side(base: Path) -> list[tuple[Path, float, float]]:
    """(file, start, last write) of the newest run and of the runs that went on at the same time:
    one agent building parts in parallel. A run that ended before those began is an old version."""
    rows = []
    try:
        for path in (base / "runs").glob("*.json"):
            at = path.stat().st_mtime
            first = path.stem.partition("-")[0]
            rows.append((path, int(first) / 1000 if first.isdigit() else at, at))
    except OSError:
        pass
    rows.sort(key=lambda r: r[2], reverse=True)
    out = rows[:1]
    for row in rows[1:MAX_RUNS]:
        if row[2] <= min(r[1] for r in out):
            break
        out.append(row)
    return out


def _head(path: Path) -> dict[str, Any]:
    for again in (True, True, False):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):  # Blender is replacing it this instant
            if not again:
                raise
            time.sleep(0.01)
    raise AssertionError


def is_starter(o: dict[str, Any]) -> bool:
    """Blender's own starting cube, untouched: every run that opens no file has it for a moment."""
    return o["id"] == "Cube" and o["materials"] == ["Material"] and o["matrix"] == [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


def is_starter_lamp(lamp: dict[str, Any]) -> bool:
    """The lamp every new Blender scene has, untouched."""
    return lamp["id"] == "Light" and lamp["type"] == "POINT" and lamp["power"] == [1000.0] * 3 and [round(v, 2) for v in lamp["matrix"][12:15]] == [4.08, 1.01, 5.9]


def _lit(head: dict[str, Any]) -> bool:
    """Somebody lit this scene: a lamp, or a world that is more than one plain color."""
    if any(not is_starter_lamp(x) for x in head.get("lamps") or ()):
        return True
    return len(((head.get("world") or {}).get("graph") or {}).get("nodes") or ()) > 1


def lighting(heads: list[dict[str, Any]]) -> dict[str, Any]:
    """The lamps and world of the newest run that lit its scene. One run's only: two agents who both
    built the studio would light it twice."""
    lit = next((h for h in heads if _lit(h)), None)
    if lit is None:
        return {"lamps": [], "world": None, "rays": None}
    return {"lamps": [x for x in lit["lamps"] if not is_starter_lamp(x)], "world": lit.get("world"), "rays": lit.get("rays"), "view": lit.get("view")}


def _merge(runs: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """One scene from several (newest first). A part two runs hold under one name, with the same
    shape or in the same place, is one part: the newest version, credited to whoever had that shape
    first. Different parts that share a name are all kept."""
    kept: dict[str, list[dict[str, Any]]] = {}
    materials: dict[str, Any] = {}
    for run in runs:
        head, names = run["head"], {}
        for name, material in head["materials"].items():
            names[name] = name if materials.get(name, material) == material else f"{name}@{run['id']}"
            materials[names[name]] = material
        for o in head["objects"]:
            if is_starter(o):
                continue
            rows = kept.setdefault(o["id"], [])
            twin = next((k for k in rows if k["mesh"] == o["mesh"] or k["matrix"] == o["matrix"]), None)
            if twin is None:
                rows.append({**o, "materials": [names.get(n) for n in o["materials"]], "by": run["id"], "_start": run["start"]})
            elif twin["mesh"] == o["mesh"] and run["start"] < twin["_start"]:
                twin.update(by=run["id"], _start=run["start"])
    objects = []
    for name, rows in kept.items():
        for n, row in enumerate(sorted(rows, key=lambda r: r["by"])):
            del row["_start"]
            objects.append({**row, "id": name if n == 0 else f"{name} ({n + 1})"})
    return objects, materials


def feed(base: Path, known: list[str] | None = None, since: str = "") -> dict[str, Any]:
    """What one chat builds in headless Blender now. Never raises."""
    return together([{"chat": "", "name": "", "base": base}], known, since)


def together(crew: list[dict[str, Any]], known: list[str] | None = None, since: str = "") -> dict[str, Any]:
    """The headless runs of a crew ({chat, name, base, lead} each) as one scene. Never raises.
    Runs one chat has side by side are its sub-agents; ``lead`` is who the chat itself works for."""
    try:
        now, runs, bases = time.time(), [], []
        own: dict[str, str] = {}  # chat -> the id of its own row
        for who in crew:
            rows = side_by_side(who["base"])
            if rows:
                bases.append(who["base"])
            own[who["chat"]] = f"{who['chat']}#0" if len(rows) == 1 else who["chat"]
            for n, (path, start, at) in enumerate(sorted(rows, key=lambda r: r[1])):
                head = _head(path)
                script = str(head.get("script") or "")
                runs.append({
                    "id": f"{who['chat']}#{n}", "start": start, "at": at, "head": head, "stem": path.stem, "script": script,
                    "name": str(head.get("agent") or "") or (
                        script.removesuffix(".py") if len(rows) > 1 and script else who["name"] or script.removesuffix(".py")),
                    "lead": who.get("lead") if len(rows) == 1 else {
                        "id": who["chat"], "name": who["name"] or "Your terminal", "lead": who.get("lead")},
                    "running": not head.get("done") and now - at < QUIET_S,
                })
        if not runs:
            return {"ok": False, "error": "This run shows nothing yet"}
        runs.sort(key=lambda r: r["at"], reverse=True)
        rev = hashlib.blake2b("|".join(sorted(f"{r['stem']}:{r['head']['rev']}" for r in runs)).encode(), digest_size=10).hexdigest()
        for run in runs:  # a lead that builds too is one row, not two
            lead = run["lead"]
            while lead:
                lead["id"] = own.get(lead["id"], lead["id"])
                lead = lead.get("lead")
        state = {
            "rev": rev, "running": any(r["running"] for r in runs),
            "agents": [{"id": r["id"], "name": r["name"], "running": r["running"], "lead": r["lead"]} for r in runs],
        }
        if since == rev:
            return {"ok": True, "same": True, **state}
        objects, materials = _merge(runs)
        head = {k: v for k, v in runs[0]["head"].items() if k in ("file", "scene", "skipped", "script", "view")}
        head.update({k: v for k, v in lighting([r["head"] for r in runs]).items() if v is not None})
        have = set(known or [])
        want = dict.fromkeys([o["mesh"] for o in objects] + [
            key for m in [*materials.values(), head.get("world") or {}] for key in m.get("images", [m["image"]] if "image" in m else [])])
        blobs: dict[str, dict[str, Any]] = {}
        used = pending = 0
        for key in want:
            if key in have:
                continue
            if used > FEED_BUDGET:
                pending += 1
                continue
            for base in bases:
                path = base / "blobs" / _blob_name(key)
                try:
                    about, _start, size = _open_blob(path)
                    if size > PIECE and ("layers" in about or about.get("file")):
                        blobs[key] = _announced(about, size)
                    else:
                        blobs[key] = _for_view(key, *_split(path.read_bytes()))
                        used += size
                    break
                except OSError:  # another agent's, or tidied away: then it shows up with the next change
                    continue
        return {**_reply(head, blobs), "objects": objects, "materials": materials, "pending": pending, **state}
    except Exception as exc:
        return {"ok": False, "error": str(exc) or type(exc).__name__}
