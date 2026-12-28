"""Parts the Bob plugin built for the same model show in Blender's 3D view, read from its files alone."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import time
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ONE = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]


@pytest.fixture()
def crew(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    for name in [n for n in sys.modules if n.startswith("blender_mix_test")]:
        del sys.modules[name]
    spec = importlib.util.spec_from_file_location("blender_mix_test", HERE / "__init__.py", submodule_search_locations=[str(HERE)])
    plugin = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, plugin)
    spec.loader.exec_module(plugin)
    mod = plugin.crew
    host = type(sys)("backend.plugin_api")
    mod.on = {"bob"}
    host.is_plugin_enabled = lambda name: name in mod.on
    host.load_conversation_meta = lambda chat: type("Meta", (), {"title": f"Title {chat}"})()
    monkeypatch.setitem(sys.modules, "backend.plugin_api", host)
    monkeypatch.setattr(mod.live_view, "sandbox_roots", lambda: [tmp_path / "boxes"])
    mod.folder = tmp_path / "plugin_local" / "blender" / "live_view"
    mod.folder.mkdir(parents=True)
    yield mod
    mod.live_view._Seen.forget(now=True)


def write(base: Path, script: str, parts: dict[str, str], *, ago: float = 0.0, agent: str = "", view: dict | None = None) -> None:
    (base / "runs").mkdir(parents=True, exist_ok=True)
    objects = [{"id": n, "mesh": f"mesh:{m}", "materials": [], "matrix": ONE, "wire": False} for n, m in parts.items()]
    at = time.time() - ago
    path = base / "runs" / f"{int(at * 1000)}-1.json"
    path.write_text(json.dumps({"rev": 1, "done": True, "script": script, "agent": agent, "objects": objects, "materials": {}, "view": view or {}}))
    os.utime(path, (at, at))


def blender(crew, tmp_path: Path, chat: str, parts: dict[str, str], **more) -> None:
    box = tmp_path / "boxes" / chat
    box.mkdir(parents=True, exist_ok=True)
    (box / ".last_used").write_text("0")
    write(crew.live_view.feed_dir(box / "appdata" / "Local"), "seat.py", parts, **more)


def bob(tmp_path: Path, chat: str, project: str, parts: dict[str, str], item: str = "", **more) -> None:
    live = tmp_path / "plugin_local" / "bob" / "live"
    write(live / chat, project, parts, agent=chat, **more)
    for path, key, value in ((live / "items.json", chat, item), (live / chat / "labels.json", project, item or project)):
        rows = json.loads(path.read_text()) if path.exists() else {}
        path.write_text(json.dumps({**rows, **({key: value} if value else {})}))


def scene(crew, chat: str) -> dict[str, tuple[str, str]]:
    crew._FEEDS.clear()
    out = crew.live_view.together(crew.feeds(str(crew.folder), chat), lean=True)
    return {o["id"]: (o["mesh"], o["tool"]) for o in out.get("objects", [])}


def test_a_seat_by_blender_and_a_body_by_bob_are_one_car(crew, tmp_path: Path) -> None:
    folder = str(crew.folder)
    crew.set_item(folder, "b", "Hypercar")
    blender(crew, tmp_path, "b", {"seat": "s", "bolt": "y"}, ago=5, view={"transform": "AgX"})
    assert scene(crew, "b") == {"seat": ("mesh:s", "Blender"), "bolt": ("mesh:y", "Blender")}, "no Bob: as before"
    bob(tmp_path, "a", "lamp", {"lamp": "l"}, "Lamp", ago=40)
    bob(tmp_path, "a", "wheels", {"wheel": "w"}, "hypercar", ago=30)
    bob(tmp_path, "a", "body", {"body": "b", "bolt": "x"}, "hypercar", ago=1, view={"exposure": 9})
    want = {"seat": ("mesh:s", "Blender"), "body": ("mesh:b", "Bob"), "wheel": ("mesh:w", "Bob"),
            "bolt": ("mesh:x", "Bob"), "bolt (2)": ("mesh:y", "Blender")}
    assert scene(crew, "b") == want == scene(crew, "a"), "both chats, both parts of one name, no other model"
    out = crew.live_view.together(crew.feeds(folder, "b"), lean=True)
    assert out["view"] == {"transform": "AgX"}, "Blender's viewer gets no color settings of Bob"
    assert {a["name"]: a["tool"] for a in out["agents"]} == {"Title b": "Blender", "body": "Bob", "wheels": "Bob"}
    assert crew.mates(folder, "b") == ["b", "a"] and crew.item_of(folder, "a") == "hypercar"
    # /blender watch still goes by what Blender built.
    assert crew.newest(folder, "a") == max(os.stat(p).st_mtime for p in (tmp_path / "boxes").rglob("*-1.json"))
    crew.on.clear()
    assert scene(crew, "b") == {"seat": ("mesh:s", "Blender"), "bolt": ("mesh:y", "Blender")} and scene(crew, "a") == {}


def test_without_an_item_only_builds_of_the_same_time_belong_together(crew, tmp_path: Path) -> None:
    blender(crew, tmp_path, "c", {"seat": "s"})
    bob(tmp_path, "c", "mug", {"mug": "m"}, ago=5 * 3600)
    assert set(scene(crew, "c")) == {"seat"}
    bob(tmp_path, "c", "mug", {"mug": "m"}, ago=60)
    assert set(scene(crew, "c")) == {"seat", "mug"}
