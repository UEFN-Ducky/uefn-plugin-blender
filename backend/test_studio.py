"""The Blender tab's backend: lists runs and files, and acts only on what it listed itself."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent


@pytest.fixture()
def studio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    spec = importlib.util.spec_from_file_location(
        "blender_plugin_studio", HERE / "__init__.py", submodule_search_locations=[str(HERE)])
    plugin = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, plugin)
    spec.loader.exec_module(plugin)
    mod = plugin.studio
    monkeypatch.setattr(mod.live_view, "sandbox_roots", lambda: [tmp_path / "boxes"])
    monkeypatch.setattr(mod.deploy_addon, "blender_user_roots", lambda: [tmp_path / "5.2"])
    monkeypatch.setattr(mod, "saves_dir", lambda: tmp_path / "saves")
    monkeypatch.setattr(mod, "chat_title", lambda chat: "Hypercar")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "own"))
    started: list = []
    monkeypatch.setattr(mod.subprocess, "Popen", lambda args, **_kw: started.append(args))
    mod.started = started
    return mod


def _run(tmp_path: Path, chat: str, pid: int, *, done: bool, age: float = 0.0) -> Path:
    box = tmp_path / "boxes" / chat
    runs = box / "appdata" / "Local" / "UEFN-Ducky" / "blender_live" / "runs"
    runs.mkdir(parents=True, exist_ok=True)
    (box / "work").mkdir(exist_ok=True)
    (box / ".last_used").write_text("0")
    path = runs / f"1700000000000-{pid}.json"
    path.write_text(json.dumps({"rev": 1, "done": done, "script": "car.py", "objects": [{}, {}], "materials": {}}))
    os.utime(path, (time.time() - age,) * 2)
    return box


def test_runs_name_their_chat_and_say_whether_they_still_build(studio, tmp_path: Path) -> None:
    _run(tmp_path, "c1", 41, done=False)
    _run(tmp_path, "c2", 42, done=True, age=60)
    _run(tmp_path, "c3", 43, done=False, age=4000)  # killed long ago: it never said done
    _run(tmp_path, "c4", 44, done=True, age=90000)  # yesterday's
    assert [(r["chat"], r["title"], r["script"], r["parts"], r["running"], r["pid"]) for r in studio.runs()] == [
        ("c1", "Hypercar", "car.py", 2, True, 41), ("c2", "Hypercar", "car.py", 2, False, 42),
        ("c3", "Hypercar", "car.py", 2, False, 43)]


def test_the_team_holds_who_works_on_the_item_before_a_first_part(studio, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    crew = sys.modules["blender_plugin_studio.crew"]
    chats = {"g": ("Hypercar team", "", "lead", "1"), "lead": ("Hypercar", "g", "", ""), "engine": ("Engine", "g", "", ""),
             "other": ("Website", "", "", ""), "old": ("Old car", "", "", ""), "idle": ("Seats", "g", "", "")}
    monkeypatch.setattr(studio, "chat_meta", lambda c: dict(zip(("title", "group", "lead", "is_group"), chats.get(c, ("", "", "", "")), strict=True)))
    monkeypatch.setattr(studio, "chat_title", lambda c: chats[c][0])
    crew.set_item(str(tmp_path), "lead", "Hypercar")
    crew.set_item(str(tmp_path), "old", "Hypercar")  # same name, days ago
    rows = crew.team(str(tmp_path), "lead", ["engine", "other", "g"], ["lead", "idle"])
    # Not the group, a chat of another job or one from days ago.
    assert sorted((r["name"], r["active"], (r["lead"] or {}).get("id")) for r in rows if r["id"] != "lead") == [("Engine", True, "lead"), ("Seats", False, "lead")]
    assert rows[0]["id"] == "lead" and rows[0]["lead"] is None and len(rows) == 3
    # A member that watches sees its lead too.
    assert {r["id"] for r in crew.team(str(tmp_path), "engine", ["engine"])} == {"engine", "lead"}
    assert crew.team(str(tmp_path), "", ["engine"]) == []


def test_a_build_has_one_title_whoever_built_last_and_every_lead_can_watch(studio, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    crew, folder = sys.modules["blender_plugin_studio.crew"], str(tmp_path)
    chats = {"team": ("Hypercar team", "", "boss", "1"), "boss": ("Boss", "team", "", ""),
             "inside": ("Interior team", "team", "seats", "1"), "seats": ("Seats", "inside", "", ""), "belts": ("Belts", "inside", "", "")}
    monkeypatch.setattr(studio, "chat_meta", lambda c: dict(zip(("title", "group", "lead", "is_group"), chats.get(c, ("", "", "", "")), strict=True)))
    monkeypatch.setattr(studio, "chat_title", lambda c: chats[c][0])
    runs = [{"chat": c, "title": c, "at": 1, "parts": 1, "running": False} for c in ("boss", "seats", "belts")]
    for title in ("Boss", "Hypercar"):
        for last in range(3):
            (row,) = crew.builds(folder, runs[last:] + runs[:last])
            assert (row["title"], row["agents"]) == (title, 3)
        crew.set_item(folder, "seats", "Hypercar")
    assert set(crew.watchers(folder, "belts")) == {"belts", "inside", "team", "seats", "boss"}


def test_the_time_lapse_joins_the_runs_of_a_team(studio, tmp_path: Path) -> None:
    def part(name: str, mesh: str, x: int = 0) -> dict:
        return {"id": name, "mesh": f"mesh:{mesh}", "materials": ["Paint"], "matrix": [x], "wire": False}

    def paint(red: float) -> dict:
        return {"Paint": {"color": [red, 0, 0]}}

    lead, seat = tmp_path / "lead", tmp_path / "seat"
    for base in (lead, seat):
        (base / "runs").mkdir(parents=True)
        (base / "blobs").mkdir()
    about = json.dumps({"verts": 1, "tris": 1, "layers": [], "groups": []}).encode()
    for base, name in ((lead, "t1"), (lead, "t2"), (lead, "j"), (seat, "s")):
        (base / "blobs" / studio.live_view._blob_name(f"mesh:{name}")).write_bytes(len(about).to_bytes(4, "little") + about + bytes(32))
    # A run from before the log: only its last scene. Then one that starts over, reshapes and repaints.
    (lead / "runs" / "1000-1.json").write_text(json.dumps({"at": 10, "objects": [part("tub", "t1")], "materials": paint(0.1)}))
    lines = [{"at": 20, "set": [part("tub", "t1")], "gone": [], "materials": paint(0.1)},
             {"at": 21, "set": [part("tub", "t2"), part("jig", "j")], "gone": [], "materials": {}},
             {"at": 22, "set": [], "gone": ["jig"], "materials": paint(0.9)}]
    (lead / "runs" / "2000-1.log").write_text("\n".join(map(json.dumps, lines)) + '\n{"at": 23, "se')
    (seat / "runs" / "2500-1.log").write_text(json.dumps({"at": 21.5, "set": [part("tub", "t1"), part("seat", "s"), part("belt", "tidied away")], "gone": [], "materials": paint(0.1)}))
    out = sys.modules["blender_plugin_studio.history"].history([{"chat": "a", "base": lead}, {"chat": "b", "base": seat}])
    seen = [(e["at"], e["by"], [(o["id"], o["mesh"]) for o in e["set"]], e["gone"]) for e in out["events"]]
    assert seen[:2] == [(10, "a", [("tub", "mesh:t1")], []), (21, "a", [("tub", "mesh:t2"), ("jig", "mesh:j")], [])], "starting over is no step"
    assert ("seat", "mesh:s") in seen[2][2] and seen[2][1] == "b"
    assert seen[3][0] == 22 and seen[3][3] == ["jig"] and [i for i, _m in seen[3][2]] == ["tub"], "repainted"
    first, last = out["events"][0]["set"][0], out["events"][3]["set"][0]
    assert [out["materials"][o["materials"][0]]["color"][0] for o in (first, last)] == [0.1, 0.9], "each paint at its time"
    assert set(out["blobs"]) == {"mesh:t1", "mesh:t2", "mesh:j", "mesh:s"} and out["blobs"]["mesh:s"]["size"] == 32
    assert not any(o["id"] == "belt" for e in out["events"] for o in e["set"])


def test_files_come_from_sandboxes_recent_files_and_own_saves(studio, tmp_path: Path) -> None:
    work = _run(tmp_path, "c1", 41, done=True) / "work"
    for name in ("out/car.blend", "out/car.fbx", "notes.txt", ".venv/lib/x.blend", "node_modules/y.glb", "repo/.git/HEAD", "repo/kit.fbx"):
        (work / name).parent.mkdir(parents=True, exist_ok=True)
        (work / name).write_bytes(b"x")
    mine = tmp_path / "mine.blend"
    mine.write_bytes(b"x")
    (tmp_path / "5.2" / "config").mkdir(parents=True)
    (tmp_path / "5.2" / "config" / "recent-files.txt").write_text(f"{mine}\n{tmp_path / 'gone.blend'}\n", encoding="utf-8")
    path, code = studio.save_code()
    Path(path).write_bytes(b"x")
    assert json.dumps(path) in code and "copy=True" in code
    assert sorted(f["name"] for f in studio.scan_files()) == sorted(["car.blend", "car.fbx", "mine.blend", Path(path).name])


def test_the_file_list_never_waits_for_the_look(studio, monkeypatch: pytest.MonkeyPatch) -> None:
    go, looks = threading.Event(), []
    monkeypatch.setattr(studio, "scan_files", lambda: looks.append(1) or go.wait(5) and [{"name": "car.blend"}])
    assert studio.files() is None and studio.files() is None
    go.set()
    deadline = time.time() + 5
    while studio.files() is None and time.time() < deadline:
        time.sleep(0.01)
    assert studio.files() == [{"name": "car.blend"}] and looks == [1]


def test_only_listed_files_open(studio, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(studio.deploy_addon, "installed_blender_exe", lambda: "blender.exe")
    work = _run(tmp_path, "c1", 41, done=True) / "work"
    (work / "car.blend").write_bytes(b"x")
    (work / "car.fbx").write_bytes(b"x")
    outside = tmp_path / "secret.blend"
    outside.write_bytes(b"x")
    studio._Files.rows = studio.scan_files()
    assert studio.open_file(str(work / "car.blend"))["ok"] and studio.started == [["blender.exe", str(work / "car.blend")]]
    assert not studio.open_file(str(outside))["ok"] and not studio.show_file(str(outside))["ok"]
    assert not studio.open_file(str(work / "car.fbx"))["ok"]
    assert len(studio.started) == 1
    assert studio.show_file(str(work / "car.fbx"))["ok"]


def test_stop_ends_only_the_listed_headless_run(studio, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    ended: list[int] = []
    monkeypatch.setattr(studio.deploy_addon, "_terminate", lambda pid, grace=5.0: ended.append(pid))
    procs = [{"pid": 41, "cmd": '"C:\\B\\blender.exe" -b --python car.py'}, {"pid": 42, "cmd": '"C:\\B\\blender.exe"'}]
    monkeypatch.setattr(studio.deploy_addon, "list_blender_processes", lambda: procs)
    _run(tmp_path, "c1", 41, done=False)
    _run(tmp_path, "c2", 42, done=False)  # its id now belongs to the person's open Blender
    assert not studio.stop_run("c2", 42)["ok"] and not studio.stop_run("c2", 41)["ok"] and not studio.stop_run("c1", 7)["ok"]
    assert studio.stop_run("c1", 41)["ok"] and ended == [41]


def test_start_never_touches_an_open_blender(studio, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(studio.deploy_addon, "port_open", lambda: False)
    monkeypatch.setattr(studio.deploy_addon, "installed_blender_exe", lambda: "blender.exe")
    monkeypatch.setattr(studio.deploy_addon, "list_blender_processes", lambda: [{"pid": 1, "cmd": "blender.exe"}])
    assert not studio.start_blender()["ok"] and studio.started == []
    monkeypatch.setattr(studio.deploy_addon, "list_blender_processes", lambda: [{"pid": 1, "cmd": "blender.exe -b x.py"}])
    assert studio.start_blender()["ok"] and studio.started == [["blender.exe"]]
