"""What Blender's scene looks like right now, for the live 3D view in the app window.

Two sources, both read by assets/startup/uefn_ducky_live.py inside Blender:

- ``snapshot``: the open Blender, asked over the add-on's socket between the agent's calls.
- ``feed``: a headless run (``blender -b`` in a terminal or a chat's sandbox), which writes
  its scene to a folder as it builds. ``together`` puts the runs of several agents who build
  the same item into one scene, and says who made which part.

The view names what it already has, so it only ever receives new geometry and textures. Of a
headless scene it gets the list of parts once and then only what changed (``lean``), and asks for
the shapes and pictures itself, many in one compressed reply (``shapes``).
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
import zlib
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
PACK = 6 * 1024 * 1024  # bytes of shapes and pictures in one reply of ``shapes``, before they are compressed
MAX_KNOWN = 20_000
TIMEOUT_S = 8.0
SCRIPT_NAME = "uefn_ducky_live.py"
OPEN_HISTORY = "open"  # in the plugin's folder: what the open Blender built, for the time-lapse
FEED_PARTS = ("UEFN-Ducky", "blender_live")
TOOL = "Blender"  # what made a part, as the view shows it; the other one is "Bob"
# A run that wrote nothing for this long was killed: it never says it is done.
QUIET_S = 180.0
MAX_RUNS = 12  # of one chat, side by side
_RECENT_S = 3600.0
_STALE_S = 600.0
_KEEP_S = 90.0  # what was read for a view is forgotten this long after its last question
_KEEP_SCENES = 4  # of one crew: a view that missed some changes still gets only the difference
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


def _cuts(key: str, about: dict[str, Any], size: int) -> list[tuple[str, int, int]]:
    """(name, start, length) of each array in the data of a mesh or picture."""
    if about.get("file"):
        cuts = [("data", size)]
    elif key.startswith("img:"):
        cuts = [("rgba", about["w"] * about["h"] * 4)]
    elif "layers" in about:
        cuts = [("pos", about["verts"] * 12), ("nor", about["verts"] * 8), ("idx", about["tris"] * 12)]
        cuts += [(f"layer{n}", about["verts"] * row["width"] * (2 if row["half"] else 4)) for n, row in enumerate(about["layers"])]
    else:  # a run that started before the plugin's update
        cuts = [("pos", about["verts"] * 12), ("nor", about["verts"] * 4), ("idx", about["tris"] * 12),
                ("uvs", about["verts"] * 8 if about["uv"] else 0)]
    out, at = [], 0
    for name, length in cuts:
        if at + length > size:
            raise ValueError("The Blender snapshot is cut short")
        out.append((name, at, length))
        at += length
    return out


def _for_view(key: str, about: dict[str, Any], body: memoryview) -> dict[str, Any]:
    """One mesh or picture as the view gets it: its arrays cut out and base64'd."""
    out = {k: v for k, v in about.items() if k not in ("at", "size", "uv")}
    for name, at, length in _cuts(key, about, len(body)):
        out[name] = base64.b64encode(body[at:at + length]).decode("ascii")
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


def _files(base: Path) -> list[tuple[float, str, tuple[int, int]]]:
    """(last write, file, what ``_head`` tells versions apart by) of every run in a folder, newest first.
    One listing: asking each of a team's thousand files on its own took most of a look (Dec 26 2026)."""
    out = []
    try:
        with os.scandir(base / "runs") as rows:
            for row in rows:
                if row.name.endswith(".json"):
                    at = row.stat()
                    out.append((at.st_mtime, row.path, (at.st_mtime_ns, at.st_size)))
    except OSError:
        pass
    return sorted(out, reverse=True)


def newest_run(base: Path) -> tuple[Path, float] | None:
    files = _files(base)
    return (Path(files[0][1]), files[0][0]) if files else None


def bases(now: float | None = None, within: float = _RECENT_S) -> dict[str, Path]:
    """chat id -> where its headless runs write, for the chats that used a sandbox or built lately. A run
    in an ordinary terminal names its chat (``DUCKY_CHAT``) and writes to ``chats/<chat>``; of several
    places the one written to last counts."""
    now = time.time() if now is None else now
    out = {chat: feed_dir(local) for chat, local in sandboxes(sandbox_roots(), now, within).items()}
    named = [(chat, base / "chats" / chat) for chat, base in out.items()]
    try:
        named += [(folder.name, folder) for folder in (feed_dir() / "chats").iterdir()]
    except OSError:
        pass
    for chat, folder in named:
        run = newest_run(folder)
        if not run or now - run[1] >= within:
            continue
        other = newest_run(out[chat]) if chat in out else None
        if other is None or run[1] > other[1]:
            out[chat] = folder
    return out


def _labels(base: Path) -> dict[str, str]:
    """Which model each of a chat's Bob projects is a part of, as the Bob plugin wrote it down: a build
    takes milliseconds there, so times can't tell parts of one model from two models."""
    try:
        rows = json.loads((base / "labels.json").read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in rows.items()}
    except (OSError, ValueError, AttributeError):
        return {}


def bob_runs(base: Path) -> list[tuple[float, str, tuple[int, int], str]]:
    """``_files`` and the project of each, for Bob's runs that belong to the same model as the newest."""
    labels, out, label = _labels(base), [], ""
    for at, file, stamp in _files(base):
        try:
            script = brief(Path(file))["script"]
        except (OSError, ValueError):  # being replaced this instant: the next look has it
            continue
        his = labels.get(script, script).casefold()
        label = label if out else his
        if his == label:
            out.append((at, file, stamp, script))
    return out


def side_by_side(base: Path, tool: str = TOOL) -> list[tuple[Path, float, float, tuple[int, int]]]:
    """(file, start, last write, version) of the runs that make up a chat's scene now.
    Bob: the last run of each project that is part of the same model as the newest.
    Blender: the newest run and those that went on at the same time: one agent building parts in
    parallel. A run that ended before those began is an old version."""
    if tool == "Bob":
        last: dict[str, tuple[float, str, tuple[int, int]]] = {}
        for at, file, stamp, script in bob_runs(base):
            last.setdefault(script, (at, file, stamp))
        files = list(last.values())[:MAX_RUNS]
    else:
        files = _files(base)[:MAX_RUNS]
    out: list[tuple[Path, float, float, tuple[int, int]]] = []
    for at, file, stamp in files:
        if tool != "Bob" and out and at <= min(r[1] for r in out):
            break
        path = Path(file)
        first = path.stem.partition("-")[0]
        out.append((path, int(first) / 1000 if first.isdigit() else at, at, stamp))
    return out


class _Head(dict[str, Any]):
    """What a run's file says, and when that was written."""

    stamp: tuple[int, int] = (0, 0)
    _paints: dict[str, tuple[str, dict[str, Any]]] | None = None

    def paints(self) -> dict[str, tuple[str, dict[str, Any]]]:
        """name -> (what it says, the material): equal ones say the same."""
        if self._paints is None:
            self._paints = {name: (hashlib.blake2b(json.dumps(m, sort_keys=True).encode(), digest_size=12).hexdigest(), m)
                            for name, m in self["materials"].items()}
        return self._paints


def _head(path: Path, stamp: tuple[int, int]) -> _Head:
    """A run's file, read again only when it changed."""
    kept = _Seen.heads.get(str(path))
    if kept and kept[0] == stamp:
        return kept[1]
    for again in (True, True, False):
        try:
            head = _Head(json.loads(path.read_text(encoding="utf-8")))
            head.stamp = stamp
            _Seen.heads[str(path)] = (stamp, head)
            return head
        except (OSError, ValueError):  # Blender is replacing it this instant
            if not again:
                raise
            time.sleep(0.01)
    raise AssertionError


def brief(path: Path) -> dict[str, Any]:
    """What a list says about a run: ``script``, how many ``parts``, whether it is ``done``. The list is
    asked for every few seconds with a team's whole day in it, so only changed files are read."""
    at = path.stat()
    stamp = (at.st_mtime_ns, at.st_size)
    kept = _Seen.briefs.get(str(path))
    if kept is None or kept[0] != stamp:
        head = json.loads(path.read_text(encoding="utf-8"))
        kept = (stamp, {"script": str(head.get("script") or ""), "parts": len(head.get("objects") or []), "done": bool(head.get("done"))})
        _Seen.briefs[str(path)] = kept
        _Seen.touch()
    return kept[1]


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


def _is_twin(row: dict[str, Any], o: dict[str, Any], run: dict[str, Any]) -> bool:
    """Two parts of one name are one part: never when two tools made them. Bob's parts mostly stand at
    the middle of the scene, so there the place says nothing, but the project does."""
    if row["tool"] != run["tool"]:
        return False
    shape, place = row["mesh"] == o["mesh"], row["matrix"] == o["matrix"]
    return row["_script"] == run["script"] or (shape and place) if run["tool"] == "Bob" else shape or place


def _merge(runs: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, Any], dict[str, Path]]:
    """One scene from several (newest first). A part two runs hold under one name (``_is_twin``) is one
    part: the newest version, credited to whoever had that shape first. Different parts that share a
    name are all kept. Equal materials are one material. Also says whose folder has each shape and
    picture."""
    kept: dict[str, list[dict[str, Any]]] = {}
    materials: dict[str, Any] = {}
    same: dict[str, str] = {}  # what a material says -> its name in the scene
    where: dict[str, Path] = {}
    for run in runs:
        names = {}
        for name, (stamp, material) in run["head"].paints().items():
            if stamp not in same:
                same[stamp] = name if name not in materials else f"{name}@{run['id']}"
                materials[same[stamp]] = material
                for key in _pictures(material):
                    where.setdefault(key, run["base"])
            names[name] = same[stamp]
        for o in run["head"]["objects"]:
            if run["tool"] == "Blender" and is_starter(o):
                continue
            rows = kept.setdefault(o["id"], [])
            twin = next((k for k in rows if _is_twin(k, o, run)), None)
            if twin is None:
                rows.append({**o, "materials": [names.get(n) for n in o["materials"]], "by": run["id"], "tool": run["tool"],
                             "_start": run["start"], "_script": run["script"]})
                where.setdefault(o["mesh"], run["base"])
            elif twin["mesh"] == o["mesh"] and run["start"] < twin["_start"]:
                twin.update(by=run["id"], _start=run["start"])
    objects = []
    for name, rows in kept.items():
        for n, row in enumerate(sorted(rows, key=lambda r: r["by"])):
            del row["_start"], row["_script"]
            objects.append({**row, "id": name if n == 0 else f"{name} ({n + 1})"})
    return objects, materials, where


def _pictures(material: dict[str, Any]) -> list[str]:
    return material.get("images", [material["image"]] if "image" in material else [])


class _Scene:
    """The runs of a crew merged, as they were at one moment."""

    def __init__(self, stamp: tuple[Any, ...], rev: str, runs: list[dict[str, Any]], before: _Scene | None) -> None:
        self.stamp, self.rev = stamp, rev
        rows, self.materials, self.where = _merge(runs)
        # A part that is as it was stays the very same row: the difference between two scenes is quick to tell.
        old = before.objects if before else {}
        self.objects = {o["id"]: old[o["id"]] if old.get(o["id"]) == o else o for o in rows}
        # How a picture is developed ("view") means nothing to the other tool's viewer.
        heads = [r["head"] if r["tool"] == TOOL else {k: v for k, v in r["head"].items() if k != "view"} for r in runs]
        head = {k: v for k, v in heads[0].items() if k in ("file", "scene", "skipped", "script", "view")}
        if view := next((h["view"] for h in heads if h.get("view")), None):
            head["view"] = view
        light = lighting(heads)
        self.head = {**head, **{k: v for k, v in light.items() if v is not None}}
        if "lamps" in self.head:
            self.head = {**self.head, "world": None, **lighting([self.head])}
        for key in _pictures(self.head.get("world") or {}):
            for run in runs:
                if key in _pictures(run["head"].get("world") or {}):
                    self.where.setdefault(key, run["base"])

    def since(self, old: _Scene | None) -> dict[str, Any]:
        """The scene for a view: all of it, or what is different from ``old``, which the view has."""
        if old is None:
            return {**self.head, "objects": list(self.objects.values()), "materials": self.materials}
        return {
            **self.head, "from": old.rev,
            "set": [o for i, o in self.objects.items() if old.objects.get(i) is not o], "gone": [i for i in old.objects if i not in self.objects],
            "materials": {n: m for n, m in self.materials.items() if old.materials.get(n) != m},
            "unused": [n for n in old.materials if n not in self.materials],
        }


class _Seen:
    """What the views looked at lately. Forgotten ``_KEEP_S`` after the last question, so an app
    nobody watches Blender in keeps nothing."""

    lock = threading.RLock()
    heads: dict[str, tuple[tuple[int, int], _Head]] = {}
    scenes: dict[tuple[str, ...], list[_Scene]] = {}  # the folders of a crew -> its last scenes, newest first
    blobs: dict[str, tuple[int, set[str]]] = {}  # folder -> the names in it, as of its last change
    briefs: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
    at = 0.0
    timer: threading.Timer | None = None

    @classmethod
    def touch(cls) -> None:
        with cls.lock:
            cls.at = time.monotonic()
            if cls.timer is None:
                cls.wait(_KEEP_S)

    @classmethod
    def wait(cls, seconds: float) -> None:
        cls.timer = threading.Timer(seconds, cls.forget)
        cls.timer.daemon = True
        cls.timer.start()

    @classmethod
    def forget(cls, now: bool = False) -> None:
        with cls.lock:
            left = _KEEP_S - (time.monotonic() - cls.at)
            if left > 0 and not now:
                return cls.wait(left)
            cls.timer = None
            cls.heads.clear()
            cls.scenes.clear()
            cls.blobs.clear()
            cls.briefs.clear()


def feed(base: Path, known: list[str] | None = None, since: str = "") -> dict[str, Any]:
    """What one chat builds in headless Blender now. Never raises."""
    return together([{"chat": "", "name": "", "base": base}], known, since)


def _runs_of(crew: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The runs that make up a crew's scene, the one that wrote last first."""
    now, runs = time.time(), []
    own: dict[str, str] = {}  # chat -> the id of its own row
    chats: dict[str, list[tuple[Any, ...]]] = {}  # an agent may use both tools at once
    for who in crew:
        chats.setdefault(who["chat"], []).extend((who, *row) for row in side_by_side(who["base"], who.get("tool", TOOL)))
    for chat, rows in chats.items():
        own[chat] = f"{chat}#0" if len(rows) == 1 else chat
        for n, (who, path, start, at, stamp) in enumerate(sorted(rows, key=lambda r: r[2])):
            head = _head(path, stamp)
            script, agent = str(head.get("script") or ""), str(head.get("agent") or "")
            runs.append({
                "tool": who.get("tool", TOOL),
                "id": f"{chat}#{n}", "start": start, "at": at, "head": head, "stem": path.stem, "script": script, "base": who["base"],
                "name": (agent if agent != chat else "") or (
                    script.removesuffix(".py") if len(rows) > 1 and script else who["name"] or script.removesuffix(".py")),
                "lead": who.get("lead") if len(rows) == 1 else {
                    "id": who["chat"], "name": who["name"] or "Your terminal", "lead": who.get("lead")},
                "running": not head.get("done") and now - at < QUIET_S,
            })

    def row_of(lead: dict[str, Any] | None) -> dict[str, Any] | None:  # a lead that builds too is one row, not two
        return lead and {**lead, "id": own.get(lead["id"], lead["id"]), "lead": row_of(lead.get("lead"))}

    for run in runs:
        run["lead"] = row_of(run["lead"])
    return sorted(runs, key=lambda r: r["at"], reverse=True)


def together(crew: list[dict[str, Any]], known: list[str] | None = None, since: str = "", lean: bool = False) -> dict[str, Any]:
    """The headless runs of a crew ({chat, name, base, lead, tool} each) as one scene. Never raises.
    Runs one chat has side by side are its sub-agents; ``lead`` is who the chat itself works for.
    ``lean``: no shapes and pictures in the reply (the view asks ``shapes`` for them), and only what
    is different from the scene the view has (``since``) when that is still known here."""
    try:
        _Seen.touch()
        runs = _runs_of(crew)
        if not runs:
            return {"ok": False, "error": "This run shows nothing yet"}
        rev = hashlib.blake2b("|".join(sorted(f"{r['stem']}:{r['head']['rev']}" for r in runs)).encode(), digest_size=10).hexdigest()
        state = {
            "rev": rev, "running": any(r["running"] for r in runs),
            "agents": [{"id": r["id"], "name": r["name"], "running": r["running"], "lead": r["lead"], "tool": r["tool"]} for r in runs],
        }
        if since == rev:
            return {"ok": True, "same": True, **state}
        with _Seen.lock:
            past = _Seen.scenes.setdefault(tuple(str(who["base"]) for who in crew), [])
            stamp = tuple((r["id"], r["stem"], r["head"].stamp) for r in runs)
            if not past or past[0].stamp != stamp:
                past.insert(0, _Scene(stamp, rev, runs, past[0] if past else None))
                del past[_KEEP_SCENES:]
                shown, folders = {id(r["head"]) for r in runs}, {str(who["base"] / "runs") for who in crew}
                for path, (_stamp, head) in list(_Seen.heads.items()):  # an agent's last run is over: its file is not needed again
                    if id(head) not in shown and os.path.dirname(path) in folders:
                        del _Seen.heads[path]
            scene = past[0]
            old = next((s for s in past[1:] if since and s.rev == since), None)
        if lean:
            return {"ok": True, "same": False, "lean": True, "ms": 0, "pending": 0, "meshes": {}, "images": {}, **scene.since(old), **state}
        have = set(known or [])
        objects = list(scene.objects.values())
        want = dict.fromkeys([o["mesh"] for o in objects] + [
            key for m in [*scene.materials.values(), scene.head.get("world") or {}] for key in _pictures(m)])
        blobs: dict[str, dict[str, Any]] = {}
        used = pending = 0
        for key in want:
            if key in have:
                continue
            if used > FEED_BUDGET:
                pending += 1
                continue
            path = _find_blob(crew, key)
            if path is None:  # tidied away: then it shows up with the next change
                continue
            try:
                about, _start, size = _open_blob(path)
                if size > PIECE and ("layers" in about or about.get("file")):
                    blobs[key] = _announced(about, size)
                else:
                    blobs[key] = _for_view(key, *_split(path.read_bytes()))
                    used += size
            except OSError:
                continue
        return {**_reply(scene.head, blobs), "objects": objects, "materials": scene.materials, "pending": pending, **state}
    except Exception as exc:
        return {"ok": False, "error": str(exc) or type(exc).__name__}


def _find_blob(crew: list[dict[str, Any]], key: str) -> Path | None:
    """The file of a mesh or picture. The scene knows whose it is; an older one (the time-lapse) is
    looked up by name in every folder of the crew."""
    name = _blob_name(str(key))
    with _Seen.lock:
        scenes = _Seen.scenes.get(tuple(str(who["base"]) for who in crew), [])
        base = next((s.where[key] for s in scenes if key in s.where), None)
    if base is not None and (path := base / "blobs" / name).is_file():
        return path
    for who in crew:
        folder = who["base"] / "blobs"
        try:
            changed = folder.stat().st_mtime_ns
            kept = _Seen.blobs.get(str(folder))
            if kept is None or kept[0] != changed:
                kept = (changed, set(os.listdir(folder)))
                _Seen.blobs[str(folder)] = kept
        except OSError:
            continue
        if name in kept[1]:
            return folder / name
    return None


def shapes(crew: list[dict[str, Any]], keys: list[str]) -> dict[str, Any]:
    """Meshes and pictures of a crew by name, as many of ``keys`` as fit into one reply: ``rows`` say
    where each array is in ``pack`` (deflated, base64). ``left`` are for the next question, ``gone``
    are not there (any more). One too big for a reply is only announced, for ``piece``."""
    _Seen.touch()
    rows, left, gone = [], [], []
    pack, used, out = zlib.compressobj(1), 0, []
    for key in [str(k) for k in keys][:MAX_KNOWN]:
        if used >= PACK:
            left.append(key)
            continue
        path = _find_blob(crew, key)
        try:
            if path is None:
                raise OSError(key)
            about, start, size = _open_blob(path)
            if size > PIECE and ("layers" in about or about.get("file")):
                rows.append({"key": key, **_announced(about, size)})
                continue
            if used and used + size > PACK:
                left.append(key)
                continue
            body = memoryview(path.read_bytes())[start:]
            row = {"key": key, **{k: v for k, v in about.items() if k not in ("at", "size", "uv")}, "at": {}}
            for name, at, length in _cuts(key, about, len(body)):
                row["at"][name] = [used, length]
                out.append(pack.compress(body[at:at + length]))
                spare = -length % 4  # numbers of 4 bytes must start at a multiple of 4
                out.append(pack.compress(bytes(spare)))
                used += length + spare
            rows.append(row)
        except (OSError, ValueError, KeyError, struct.error):
            gone.append(key)
    out.append(pack.flush())
    return {"ok": True, "rows": rows, "left": left, "gone": gone, "size": used, "pack": base64.b64encode(b"".join(out)).decode("ascii")}
