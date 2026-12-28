"""The time-lapse: how the scene of a crew came to be, from what its Blender runs left on disk.

Each run writes a line per change (assets/startup/uefn_ducky_live.py ``_Log``). A run from before
that has only its last scene, which counts as one change. Parts stay between runs: an agent's next
script starts with an empty scene, and nobody took the car apart meanwhile.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from . import live_view

MAX_STEPS = 20_000


def _lines(run: Path) -> list[dict[str, Any]]:
    """The changes of one run, oldest first. ``run``: its file without the ending."""
    log = run.with_suffix(".log")
    try:
        if log.is_file():
            out = []
            for text in log.read_text(encoding="utf-8").splitlines():
                try:
                    out.append(json.loads(text))
                except ValueError:  # the line being written this instant
                    continue
            return out
        path = run.with_suffix(".json")
        head = json.loads(path.read_text(encoding="utf-8"))
        return [{"at": head.get("at") or path.stat().st_mtime, "set": head["objects"], "gone": [], "materials": head["materials"]}]
    except (OSError, ValueError, KeyError):
        return []


def _blob(bases: list[Path], key: str) -> dict[str, Any] | None:
    for base in bases:
        try:
            about, _start, size = live_view._open_blob(base / "blobs" / live_view._blob_name(key))
        except (OSError, ValueError):
            continue
        if key.startswith("img:") and not about.get("file"):  # from before the plugin's update: raw pixels
            return None
        return {**live_view._announced(about, size), "uv": bool(about.get("uv"))}
    return None


def _name(name: str, owner: str, owners: dict[str, str]) -> str:
    n, free = 1, name
    while owners.setdefault(free, owner) != owner:
        n += 1
        free = f"{name} ({n})"
    return free


def history(crew: list[dict[str, Any]]) -> dict[str, Any]:
    """{events: [{at, by, set, gone}], materials, blobs} of the crew ({chat, base, tool} each). ``blobs``
    says what ``live_piece`` can give for each mesh and picture."""
    raw: list[tuple[float, str, str, dict[str, Any]]] = []
    materials: dict[str, Any] = {}
    owners: dict[str, str] = {}  # part -> who made it: another tool's part of that name gets a number
    for who in crew:
        runs, tool = who["base"] / "runs", who.get("tool", live_view.TOOL)
        # Bob's folder also holds the chat's other models, and no two of its projects share a part.
        own = {Path(file).stem: f"bob:{script}" for _at, file, _stamp, script in live_view.bob_runs(who["base"])} if tool == "bob" else None
        for stem in sorted({p.stem for end in ("*.log", "*.json") for p in runs.glob(end)}):
            if own is not None and stem not in own:
                continue
            owner = own[stem] if own else tool
            names: dict[str, str] = {}
            for line in _lines(runs / f"{stem}.json"):
                for name, material in line["materials"].items():
                    # A color that changes on the way is another material: both show at their time.
                    names[name] = f"{name}@{hashlib.blake2b(json.dumps(material, sort_keys=True).encode(), digest_size=5).hexdigest()}"
                    materials[names[name]] = material
                rows = [{**o, "materials": [names.get(n) for n in o["materials"]]} for o in line["set"] if tool == "bob" or not live_view.is_starter(o)]
                rows = [{**o, "id": _name(o["id"], owner, owners), "tool": tool} for o in rows]
                raw.append((line["at"], who["chat"], stem, {
                    "set": rows, "gone": [_name(i, owner, owners) for i in line["gone"]], "names": dict(names)}))
    raw.sort(key=lambda r: r[0])
    now: dict[str, tuple[str, dict[str, Any]]] = {}  # part -> the run that made it like this, and how it is
    scenes: dict[str, dict[str, dict[str, Any]]] = {}  # run -> its own parts
    events, steps = [], 0
    for at, chat, stem, line in raw:
        rows = {o["id"]: o for o in line["set"]}
        own = scenes.setdefault(stem, {})
        for ident, o in own.items():
            if ident not in rows and ident not in line["gone"]:  # a new color alone is no change of the part: it wears it from now on
                worn = [line["names"].get(n.rpartition("@")[0], n) if n else n for n in o["materials"]]
                if worn != o["materials"]:
                    rows[ident] = {**o, "materials": worn}
        new = [o for o in rows.values() if o["id"] not in now or now[o["id"]][1] != o]
        gone = [i for i in line["gone"] if i in now and now[i][0] == stem]
        own.update(rows)
        for ident in line["gone"]:
            own.pop(ident, None)
        for o in new:
            now[o["id"]] = (stem, o)
        for ident in gone:
            del now[ident]
        steps += len(new) + len(gone)
        if (new or gone) and steps <= MAX_STEPS:
            events.append({"at": at, "by": chat, "set": new, "gone": gone})
    keys = dict.fromkeys(o["mesh"] for e in events for o in e["set"])
    worn = {n for e in events for o in e["set"] for n in o["materials"] if n}
    materials = {n: m for n, m in materials.items() if n in worn}
    keys.update(dict.fromkeys(k for m in materials.values() for k in m.get("images", ())))
    bases = [who["base"] for who in crew]
    blobs = {k: about for k in keys if (about := _blob(bases, k))}
    for e in events:  # a shape that was tidied away can't be shown any more
        e["set"] = [o for o in e["set"] if o["mesh"] in blobs]
    return {"ok": True, "events": events, "materials": materials, "blobs": blobs}
