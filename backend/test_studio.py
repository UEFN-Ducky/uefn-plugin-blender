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
