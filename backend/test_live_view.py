"""The live view: read-only, each mesh sent once, headless runs found by chat, never raises."""

from __future__ import annotations

import base64
import importlib.util
import json
import os
import struct
import subprocess
import sys
import threading
import time
import zlib
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / "assets" / "startup" / "uefn_ducky_live.py"


def _load(name: str):
    spec = importlib.util.spec_from_file_location(f"blender_{name}", HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


lv = _load("live_view")


def _file(head: dict, body: bytes) -> bytes:
    raw = json.dumps(head).encode()
    return struct.pack("<I", len(raw)) + raw + body


def test_unpack_cuts_each_array_out() -> None:
    body = bytes(range(12)) + b"norm" + b"i" * 12 + b"u" * 8 + b"RGBA"
    head = {"blobs": {"mesh:a": {"verts": 1, "tris": 1, "uv": True, "at": 0, "size": 36},
                      "img:a": {"w": 1, "h": 1, "at": 36, "size": 4}}}
    out = lv.unpack(_file(head, body))
    mesh = out["meshes"]["mesh:a"]
    assert base64.b64decode(mesh["pos"]) == bytes(range(12))
    assert base64.b64decode(mesh["nor"]) == b"norm" and base64.b64decode(mesh["uvs"]) == b"u" * 8
    assert base64.b64decode(out["images"]["img:a"]["rgba"]) == b"RGBA"
    with pytest.raises(ValueError):
        lv.unpack(_file(head, body[:-1]))


def test_unpack_gives_the_layers_and_picture_files_as_they_are() -> None:
    body = b"p" * 12 + b"n" * 8 + b"i" * 12 + b"u" * 8 + b"c" * 8 + b"\x89PNG"
    layers = [{"names": [["uv", ""]], "width": 2, "half": False}, {"names": [["attr", "Col"]], "width": 4, "half": True}]
    out = lv.unpack(_file({"blobs": {"mesh:a": {"verts": 1, "tris": 1, "layers": layers, "at": 0, "size": 48},
                                     "img:a": {"w": 9, "h": 9, "file": True, "at": 48, "size": 4}}}, body))
    mesh = out["meshes"]["mesh:a"]
    assert [base64.b64decode(mesh[k]) for k in ("nor", "layer0", "layer1")] == [b"n" * 8, b"u" * 8, b"c" * 8]
    assert base64.b64decode(out["images"]["img:a"]["data"]) == b"\x89PNG"


def test_a_big_mesh_is_announced_and_fetched_in_pieces(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(lv, "PIECE", 10)
    body = bytes(range(32))
    about = {"verts": 1, "tris": 1, "layers": [], "at": 0, "size": 32}
    out = lv.unpack(_file({"blobs": {"mesh:a": about}}, body), tmp_path / "big")
    assert out["meshes"]["mesh:a"] == {"verts": 1, "tris": 1, "layers": [], "size": 32, "later": True}
    got = b""
    while len(got) < 32:
        got += base64.b64decode(lv.piece([tmp_path / "none", tmp_path / "big"], "mesh:a", len(got))["data"])
    assert got == body
    assert lv.piece([tmp_path / "big"], "../../x")["ok"] is False
    # A headless run keeps its own files: the same answer from there.
    _run(tmp_path, f"{int(time.time() * 1000)}-1", {"tub": "t"}, at=time.time())
    (tmp_path / "blobs" / lv._blob_name("mesh:t")).write_bytes(_file({k: v for k, v in about.items() if k not in ("at", "size")}, body))
    assert lv.feed(tmp_path)["meshes"]["mesh:t"]["later"] and lv.piece([tmp_path / "blobs"], "mesh:t", 30)["data"] == base64.b64encode(body[30:]).decode()


def test_the_look_is_made_once_and_never_waited_for(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    script, exe, runs = tmp_path / "live_look.py", tmp_path / "blender.exe", []
    script.write_text("1")
    exe.write_text("1")
    gate = threading.Event()

    def run(command, **_kw):
        gate.wait(5)
        runs.append(command)
        for path in command[-6:-4]:
            Path(path).write_bytes(_file({"w": 1}, b"data"))
        return subprocess.CompletedProcess(command, 0, "LOOK_OK", "")

    monkeypatch.setattr(lv.subprocess, "run", run)
    want = {"transform": "AgX", "look": "None", "exposure": 0.5, "gamma": 1.0, "light": "../x"}
    look = lambda **more: lv.look(script, str(exe), tmp_path / "look", {**want, **more})  # noqa: E731
    assert look() == look() == {"ok": True, "pending": True}
    gate.set()
    for _ in range(100):
        if not look().get("pending"):
            break
        time.sleep(0.02)
    out = look()
    assert base64.b64decode(out["light"]["data"]) == b"data" and out["colors"]["w"] == 1
    assert len(runs) == 1 and runs[0][-7:-6] == ["studio"] and runs[0][-4:] == ["AgX", "None", "0.5", "1.0"], "only Blender's own lights"
    assert look(light="night").get("pending"), "another light is another look"
    assert lv.look(script, "", tmp_path, want)["ok"] is False


@pytest.mark.parametrize("exc, flag", [(TimeoutError("slow"), "busy"), (ConnectionError("closed"), "offline")])
def test_busy_and_closed_blender_are_answers_not_errors(tmp_path: Path, exc: Exception, flag: str) -> None:
    def run(_code: str) -> dict:
        raise exc

    out = lv.snapshot(run, SCRIPT, str(tmp_path))
    assert out["ok"] is False and out[flag] is True
    assert lv.snapshot(lambda _c: {"same": True, "rev": "1:2"}, SCRIPT, str(tmp_path))["same"] is True  # lock is free again


def test_a_blender_traceback_is_cut_to_its_last_line(tmp_path: Path) -> None:
    def run(_code: str) -> dict:
        raise RuntimeError("Traceback\n  File x\nKeyError: 'a'")

    assert lv.snapshot(run, SCRIPT, str(tmp_path))["error"] == "KeyError: 'a'"


def test_keys_from_the_window_cannot_break_out_of_the_code() -> None:
    known, since = ["\"]')\nimport os #", "@PATH@"], "\"; 1/0 #"
    code = lv.snapshot_code(SCRIPT, "C:\\a b\\x.snap", known, since)
    call = next(ln for ln in code.splitlines() if ln.startswith("result"))
    seen: list = []
    live = type("Live", (), {"snapshot_to_file": staticmethod(lambda *a, history: seen.extend([*a, history]))})
    exec(call, {"json": json, "live": live})
    assert seen == ["C:\\a b\\x.snap", known, since, lv.BUDGET, str(Path("C:\\a b\\x.snap").parent / "open")]


def _sandbox(root: Path, chat: str, age: float = 0.0) -> Path:
    local = root / chat / "appdata" / "Local"
    local.mkdir(parents=True)
    used = root / chat / ".last_used"
    used.write_text("0")
    os.utime(used, (time.time() - age,) * 2)
    return local


def test_sandboxes_in_use_get_the_watcher(tmp_path: Path) -> None:
    fresh = _sandbox(tmp_path / "a", "chat-1")
    _sandbox(tmp_path / "b", "chat-2", age=7200)
    found = lv.sandboxes([tmp_path / "a", tmp_path / "b", tmp_path / "missing"])
    assert found == {"chat-1": fresh}
    placed = Path(lv.place_script(SCRIPT, lv.feed_dir(fresh)))
    assert placed == fresh / "UEFN-Ducky" / "blender_live" / "uefn_ducky_live.py" and placed.read_bytes() == SCRIPT.read_bytes()
    before = placed.stat().st_mtime_ns
    lv.place_script(SCRIPT, lv.feed_dir(fresh))
    assert placed.stat().st_mtime_ns == before, "an up-to-date copy is left alone"


def test_a_chats_runs_count_where_it_built_last(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "own"))
    monkeypatch.setattr(lv, "sandbox_roots", lambda: [tmp_path / "boxes"])
    box, now = lv.feed_dir(_sandbox(tmp_path / "boxes", "a")), time.time()
    terminal = lv.feed_dir() / "chats"
    assert lv.bases() == {"a": box}
    _run(terminal / "a", "1-1", {"tub": "t"}, at=now - 60)
    _run(terminal / "b", "1-2", {"seat": "s"}, at=now - 60)
    _run(terminal / "old", "1-3", {"belt": "b"}, at=now - 7200)
    assert lv.bases() == {"a": terminal / "a", "b": terminal / "b"}
    _run(box, "1-4", {"tub": "t"}, at=now - 30)
    assert lv.bases()["a"] == box
    _run(box / "chats" / "a", "1-5", {"tub": "t"}, at=now)  # DUCKY_CHAT set inside the sandbox
    assert lv.bases()["a"] == box / "chats" / "a"


def test_a_folder_without_runs_is_an_answer(tmp_path: Path) -> None:
    assert lv.feed(tmp_path)["ok"] is False


def _run(base: Path, stem: str, parts: dict[str, str], *, at: float, script: str = "", color: float = 0.5, done: bool = False, rev: int = 1) -> None:
    """A headless run as uefn_ducky_live.py writes it: parts are name -> shape, each at its own place."""
    (base / "runs").mkdir(parents=True, exist_ok=True)
    (base / "blobs").mkdir(exist_ok=True)
    for mesh in parts.values():
        about = json.dumps({"verts": 1, "tris": 1, "uv": False, "groups": []}).encode()
        name = lv.hashlib.blake2b(f"mesh:{mesh}".encode(), digest_size=16).hexdigest()
        (base / "blobs" / f"{name}.bin").write_bytes(struct.pack("<I", len(about)) + about + bytes(28))
    objects = [{"id": n, "mesh": f"mesh:{m}", "materials": ["Paint"], "matrix": [n], "wire": False} for n, m in parts.items()]
    path = base / "runs" / f"{stem}.json"
    path.write_text(json.dumps({"rev": rev, "done": done, "objects": objects, "script": script, "materials": {"Paint": {"color": [color] * 3}}}))
    os.utime(path, (at, at))


def test_agents_on_one_item_become_one_scene(tmp_path: Path) -> None:
    now = time.time()
    start = lambda ago: f"{int((now - ago) * 1000)}-1"  # noqa: E731
    _run(tmp_path / "a", start(50), {"tub": "t1", "seat": "s1"}, at=now - 5, color=0.1)
    # The second agent loaded the first one's tub, changed the seat and added a wheel.
    _run(tmp_path / "b", start(20), {"tub": "t1", "seat": "s2", "wheel": "w"}, at=now - 1, color=0.9, done=True)
    crew = [{"chat": "a", "name": "Body", "base": tmp_path / "a"}, {"chat": "b", "name": "Wheels", "base": tmp_path / "b"}]
    out = lv.together(crew)
    assert {o["id"]: (o["mesh"], o["by"]) for o in out["objects"]} == {
        "tub": ("mesh:t1", "a#0"), "seat": ("mesh:s2", "b#0"), "wheel": ("mesh:w", "b#0")}
    assert set(out["meshes"]) == {"mesh:t1", "mesh:s2", "mesh:w"}, "geometry comes from every agent's folder"
    assert [(a["name"], a["running"]) for a in out["agents"]] == [("Wheels", False), ("Body", True)] and out["running"]
    again = lv.together(crew, list(out["meshes"]), out["rev"])
    assert again["same"] and len(again["agents"]) == 2
    # Same name, other shape, other place: two parts. Their paints differ too.
    _run(tmp_path / "a", start(50), {"Cube": "c1"}, at=now, color=0.1)
    head = json.loads((tmp_path / "b" / "runs" / f"{start(20)}.json").read_text())
    head["objects"] = [{**head["objects"][0], "id": "Cube", "mesh": "mesh:w", "matrix": ["elsewhere"]}]
    (tmp_path / "b" / "runs" / f"{start(20)}.json").write_text(json.dumps(head))
    out = lv.together(crew)
    assert sorted(o["id"] for o in out["objects"]) == ["Cube", "Cube (2)"]
    paints = [out["materials"][o["materials"][0]]["color"][0] for o in sorted(out["objects"], key=lambda o: o["by"])]
    assert paints == [0.1, 0.9]
    # A teammate's run that opened no file yet holds Blender's own cube, right through the model.
    path = tmp_path / "b" / "runs" / f"{start(20)}.json"
    cube = {**head["objects"][0], "materials": ["Material"], "matrix": [float(n % 5 == 0) for n in range(16)]}
    path.write_text(json.dumps({**head, "objects": [cube], "materials": {"Material": {"color": [1, 1, 1]}}}))
    assert [(o["id"], o["by"]) for o in lv.together(crew)["objects"]] == [("Cube", "a#0")]


def test_a_lean_view_gets_the_list_once_and_then_only_what_changed(tmp_path: Path) -> None:
    # Dec 26 2026: with 80 agents every small reply held the whole list again, 904 MB until the scene was there.
    lv._Seen.forget(now=True)
    now = time.time()
    stem = lambda ago: f"{int((now - ago) * 1000)}-1"  # noqa: E731
    _run(tmp_path / "a", stem(50), {"tub": "t", "seat": "s1", "jig": "j"}, at=now - 5)
    _run(tmp_path / "b", stem(40), {"wheel": "w"}, at=now - 4, color=0.9)
    crew = [{"chat": "a", "name": "Body", "base": tmp_path / "a"}, {"chat": "b", "name": "Wheels", "base": tmp_path / "b"}]
    first = lv.together(crew, lean=True)
    assert first["lean"] and "from" not in first and first["meshes"] == first["images"] == {} and first["pending"] == 0
    assert {o["id"] for o in first["objects"]} == {"tub", "seat", "jig", "wheel"} and set(first["materials"]) == {"Paint", "Paint@a#0"}
    assert lv.together(crew, since=first["rev"], lean=True)["same"]
    # One agent goes on: its seat has another shape, its jig is gone, its paint another color.
    _run(tmp_path / "a", stem(50), {"tub": "t", "seat": "s2"}, at=now - 1, color=0.2, rev=2)
    then = lv.together(crew, since=first["rev"], lean=True)
    assert then["from"] == first["rev"] and "objects" not in then and then["gone"] == ["jig"]
    names = {o["id"]: o for o in first["objects"]}
    for name in then["gone"]:
        del names[name]
    names.update({o["id"]: o for o in then["set"]})
    paints = {**first["materials"], **then["materials"]}
    for name in then["unused"]:
        del paints[name]
    whole = lv.together(crew, lean=True)
    assert {o["id"]: o for o in whole["objects"]} == names and whole["materials"] == paints, "both ways end at the same scene"
    # A view from long ago, or of another app start, gets all of it.
    assert "objects" in lv.together(crew, since="unknown", lean=True)
    # Every app before this one asks the old way, with the shapes in the reply.
    assert set(lv.together(crew)["meshes"]) == {"mesh:t", "mesh:s2", "mesh:w"}


def test_shapes_come_many_in_one_reply_and_say_what_is_left_and_gone(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    lv._Seen.forget(now=True)
    _run(tmp_path, f"{int(time.time() * 1000)}-1", {"tub": "t", "seat": "s", "wheel": "w"}, at=time.time())
    crew = [{"chat": "", "name": "", "base": tmp_path}]
    about = {"verts": 1, "tris": 1, "groups": [], "layers": [{"names": [["attr", "Dirt"]], "width": 3, "half": True}]}
    body = b"p" * 12 + b"n" * 8 + b"i" * 12 + b"c" * 6
    (tmp_path / "blobs" / lv._blob_name("mesh:s")).write_bytes(_file(about, body))
    lv.together(crew, lean=True)
    out = lv.shapes(crew, ["mesh:s", "mesh:t", "mesh:nobody", "../../x"])
    raw = zlib.decompress(base64.b64decode(out["pack"]))
    assert [r["key"] for r in out["rows"]] == ["mesh:s", "mesh:t"] and out["gone"] == ["mesh:nobody", "../../x"] and out["left"] == []
    cut = lambda row, name: raw[row["at"][name][0]:sum(row["at"][name])]  # noqa: E731
    seat, tub = out["rows"]
    assert [cut(seat, n) for n in ("pos", "nor", "idx", "layer0")] == [b"p" * 12, b"n" * 8, b"i" * 12, b"c" * 6]
    assert cut(tub, "pos") == bytes(12) and seat["layers"] == about["layers"]
    assert all(start % 4 == 0 for r in out["rows"] for start, _n in r["at"].values()), "the browser reads them in place"
    # A full reply leaves the rest for the next question; one too big for any is fetched in pieces.
    monkeypatch.setattr(lv, "PACK", 40)
    out = lv.shapes(crew, ["mesh:s", "mesh:t", "mesh:w"])
    assert [r["key"] for r in out["rows"]] == ["mesh:s"] and out["left"] == ["mesh:t", "mesh:w"]
    monkeypatch.setattr(lv, "PIECE", 10)
    (row,) = lv.shapes(crew, ["mesh:s"])["rows"]
    assert row["later"] and row["size"] == len(body) and "at" not in row


def _lamp(name: str = "Key", power: float = 400.0, at: tuple = (1.0, 2.0, 3.0)) -> dict:
    return {"id": name, "type": "POINT", "power": [power] * 3, "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, *at, 1]}


def test_the_scene_is_lit_by_the_newest_run_that_lit_it() -> None:
    starter = _lamp("Light", 1000.0, (4.076245, 1.005454, 5.903862))
    gray = {"color": [0.05] * 3, "graph": {"nodes": [{"t": "BACKGROUND"}]}}
    sky = {"color": [0.05] * 3, "graph": {"nodes": [{"t": "TEX_SKY"}, {"t": "BACKGROUND"}]}}
    assert lv.lighting([{"lamps": [starter], "world": gray}, {}])["lamps"] == [], "Blender's own lamp and gray are nobody's light"
    studio = {"lamps": [starter, _lamp()], "world": gray, "rays": {"thick": 0.2}, "view": {"exposure": 1}}
    out = lv.lighting([{"lamps": [starter], "world": gray}, studio, {"lamps": [_lamp("Old")]}])
    assert [x["id"] for x in out["lamps"]] == ["Key"] and out["world"] == gray and out["rays"] and out["view"] == {"exposure": 1}
    assert lv.lighting([{"lamps": [], "world": sky}])["world"] == sky, "a world alone lights it too"
    assert [x["id"] for x in lv.lighting([{"lamps": [{**starter, "power": [900.0] * 3}]}])["lamps"]] == ["Light"], "touched: somebody's"


def test_a_crews_scene_brings_its_light_and_the_worlds_picture(tmp_path: Path) -> None:
    _run(tmp_path, f"{int(time.time() * 1000)}-1", {"tub": "t"}, at=time.time())
    (path,) = (tmp_path / "runs").glob("*.json")
    world = {"color": [0, 0, 0], "graph": {"nodes": [{}, {}]}, "images": ["img:sky"]}
    path.write_text(json.dumps({**json.loads(path.read_text()), "lamps": [_lamp()], "world": world, "rays": None}))
    about = json.dumps({"w": 1, "h": 1, "srgb": False, "file": True, "half": True}).encode()
    (tmp_path / "blobs" / lv._blob_name("img:sky")).write_bytes(struct.pack("<I", len(about)) + about + bytes(8))
    out = lv.feed(tmp_path)
    assert out["lamps"][0]["id"] == "Key" and out["world"] == world and out["images"]["img:sky"]["half"]


def test_one_agents_parallel_runs_show_together_and_old_ones_do_not(tmp_path: Path) -> None:
    now = time.time()
    _run(tmp_path, f"{int((now - 900) * 1000)}-1", {"old": "o"}, at=now - 600, script="old.py", done=True)
    _run(tmp_path, f"{int((now - 60) * 1000)}-2", {"door": "d"}, at=now - 20, script="door.py", done=True)
    _run(tmp_path, f"{int((now - 50) * 1000)}-3", {"hood": "h"}, at=now - 1, script="hood.py")
    out = lv.feed(tmp_path)
    assert sorted(o["id"] for o in out["objects"]) == ["door", "hood"]
    assert sorted((a["name"], a["running"]) for a in out["agents"]) == [("door", False), ("hood", True)]


def test_sub_agents_are_listed_under_the_agent_that_leads_them(tmp_path: Path) -> None:
    now = time.time()
    _run(tmp_path / "lead", f"{int((now - 50) * 1000)}-1", {"tub": "t"}, at=now - 1)
    _run(tmp_path / "sub", f"{int((now - 40) * 1000)}-2", {"seat": "s"}, at=now - 2, script="seat.py")
    _run(tmp_path / "sub", f"{int((now - 40) * 1000)}-3", {"belt": "b"}, at=now - 3, script="belt.py")
    boss = {"id": "boss", "name": "Boss", "lead": None}
    out = lv.together([
        {"chat": "lead", "name": "Body", "base": tmp_path / "lead", "lead": dict(boss)},
        {"chat": "sub", "name": "Interior", "base": tmp_path / "sub", "lead": {"id": "lead", "name": "Body", "lead": dict(boss)}}])
    rows = {a["name"]: a["lead"] for a in out["agents"]}
    assert rows["Body"]["id"] == "boss"
    # The runs side by side are Interior's own, and Interior works for the row Body builds under.
    assert rows["seat"]["id"] == rows["belt"]["id"] == "sub" and rows["seat"]["lead"]["id"] == "lead#0"


class _Api:
    def __init__(self, folder: Path) -> None:
        self.folder, self.tools, self.rpcs, self.probe = folder, {}, {}, None

    def tool(self, name: str = "", **_kw):
        return lambda fn: self.tools.setdefault(name, fn)

    def register_panel_rpc(self, name: str, fn) -> None:
        self.rpcs[name] = fn

    def connection(self, fn, **_kw) -> None:
        self.probe = fn

    def local_dir(self, _name: str = "") -> str:
        return str(self.folder)

    def log(self, _msg: str) -> None:
        pass


def test_the_plugin_announces_calls_and_headless_runs_by_chat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    spec = importlib.util.spec_from_file_location(
        "blender_plugin_under_test", HERE / "__init__.py", submodule_search_locations=[str(HERE)])
    plugin = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, plugin)
    spec.loader.exec_module(plugin)
    pushed: list[dict] = []
    host = type(sys)("backend.plugin_api")
    host.push_ui_event, host._resolve_ask_user_conv_id = pushed.append, lambda: "chat-9"
    teams = {"team": {"is_group": True, "leader_conv_id": "boss"}, "sub-team": {"is_group": True, "leader_conv_id": "chat-5", "parent_conv_id": "team"},
             "boss": {"parent_conv_id": "team"}, "chat-5": {"parent_conv_id": "sub-team"}, "chat-6": {"parent_conv_id": "sub-team"}}
    host.load_conversation_meta = lambda chat: type("Meta", (), {"title": f"Title {chat}", **teams.get(chat, {})})()
    monkeypatch.setitem(sys.modules, "backend.plugin_api", host)
    monkeypatch.setattr(plugin, "ensure_live", lambda **_kw: {})
    monkeypatch.setattr(plugin, "plugin_root", lambda: HERE.parent)
    monkeypatch.setattr(plugin, "_socket_live", lambda: (False, "Offline"))
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "own"))
    monkeypatch.setattr(plugin.live_view, "sandbox_roots", lambda: [tmp_path / "boxes"])
    api = _Api(tmp_path)
    plugin.register(api)

    # A call that changes the scene, then one that fails.
    monkeypatch.setattr(plugin, "_execute", lambda code, **_kw: {"result": {"names": []}})
    api.tools["blender_execute_blender_code"]("result = {}")
    monkeypatch.setattr(plugin, "_execute", lambda code, **_kw: 1 / 0)
    assert "Error" in api.tools["blender_execute_blender_code"]("boom")
    assert [e["phase"] for e in pushed] == ["start", "done", "start", "error"]
    assert {(e["type"], e["plugin_id"], e["conv_id"], e["source"]) for e in pushed} == {
        ("blender_activity", "blender", "chat-9", "open")}

    # The cursor goes to the parts a script names, and to the ones it adds.
    pushed.clear()
    scenes = iter([["tub", "seat"], ["tub", "seat", "wheel"]])
    monkeypatch.setattr(plugin, "_execute", lambda code, **_kw: {"result": {"names": next(scenes) if "o.name for" in code else []}})
    api.tools["blender_execute_blender_code"]("bpy.data.objects['tub'].scale.x = 2")
    assert [(e["phase"], e["parts"]) for e in pushed] == [("start", []), ("start", ["tub"]), ("done", ["tub", "wheel"])]
    assert pushed[0]["name"] == "Title chat-9"
    assert [(a["id"], a["running"]) for a in api.rpcs["studio"]()["agents"]] == [("chat-9", False)]

    # A headless run in another chat's sandbox: found by the connection check, once per change.
    pushed.clear()
    base = lv.feed_dir(_sandbox(tmp_path / "boxes", "chat-1"))
    api.probe()
    assert (base / "uefn_ducky_live.py").is_file() and not pushed
    (base / "runs").mkdir()
    head = {"rev": 1, "done": True, "objects": [], "materials": {}, "pending": 0, "script": "car.py"}
    (base / "runs" / "1-2.json").write_text(json.dumps(head))
    api.probe()
    api.probe()
    assert [(e["conv_id"], e["source"], e["phase"]) for e in pushed] == [("chat-1", "headless", "look")]
    # The window finds it by asking, with no connection check at all.
    assert [r["chat"] for r in api.rpcs["live_runs"]()["runs"]] == ["chat-1"]
    # The agents' tool: shows the button in the asking chat and says whether its run is seen.
    pushed.clear()
    told = json.loads(api.tools["blender_live_view"]())
    assert told["headless_seen"] is False and "uefn_ducky_live.py" in told["headless"]
    host._resolve_ask_user_conv_id = lambda: "chat-1"
    assert json.loads(api.tools["blender_live_view"]())["headless_seen"] is True
    assert [(e["conv_id"], e["source"]) for e in pushed] == [("chat-9", "open"), ("chat-1", "headless")]
    out = api.rpcs["live_view"](known=[], since="", source="headless", chat="chat-1")
    assert out["ok"] and out["script"] == "car.py" and out["running"] is False
    assert api.rpcs["live_view"](source="headless", chat="../x")["ok"] is False, "only a chat's own sandbox"
    assert out["name"] == "Title chat-1"

    # Two chats that name the same item watch the same build, also the one that runs nothing itself.
    json.loads(api.tools["blender_live_view"](item=" Hypercar "))
    host._resolve_ask_user_conv_id = lambda: "chat-3"
    assert api.rpcs["live_view"](source="headless", chat="chat-3")["ok"] is False
    told = json.loads(api.tools["blender_live_view"](item="hypercar"))
    assert told["same_item_agents"] == ["Title chat-1"] and told["headless_seen"] is False
    assert (pushed[-1]["source"], pushed[-1]["item"]) == ("headless", "hypercar")
    assert {r["chat"] for r in api.rpcs["live_runs"]()["runs"]} == {"chat-1", "chat-3"}
    shared = api.rpcs["live_view"](source="headless", chat="chat-3")
    assert shared["ok"] and shared["name"] == "hypercar" and [a["id"] for a in shared["agents"]] == ["chat-1#0"]
    assert api.rpcs["live_source"](chat="chat-3") == {"ok": True, "source": "headless", "name": "Title chat-3", "item": "hypercar"}

    # A team shares a view with no item at all; the lead and the groups' tabs can watch it too.
    for chat in ("chat-5", "chat-6"):
        _run(lv.feed_dir(_sandbox(tmp_path / "boxes", chat)), f"{int(time.time() * 1000)}-7", {f"part {chat}": chat}, at=time.time())
    assert {r["chat"] for r in api.rpcs["live_runs"]()["runs"]} >= {"chat-5", "chat-6", "sub-team", "team", "boss"}
    for chat in ("boss", "team", "chat-6"):
        seen = api.rpcs["live_view"](source="headless", chat=chat)
        assert {o["id"] for o in seen["objects"]} == {"part chat-5", "part chat-6"}, chat
    leads = {a["id"]: a["lead"]["id"] for a in seen["agents"]}
    assert leads == {"chat-5#0": "boss", "chat-6#0": "chat-5#0"}
    # In the Blender tab the team is one build, and so are two chats of one item.
    rows = {frozenset(r["chats"]): r for r in api.rpcs["studio"]()["runs"]}
    assert set(rows) == {frozenset({"chat-1"}), frozenset({"chat-5", "chat-6"})}
    team = rows[frozenset({"chat-5", "chat-6"})]
    assert (team["title"], team["agents"], team["live"], team["parts"], team["running"]) == ("Title boss", 2, 2, 2, True)
    assert (rows[frozenset({"chat-1"})]["title"], rows[frozenset({"chat-1"})]["item"]) == ("Title chat-1", "Hypercar")
    lean = api.rpcs["live_view"](source="headless", chat="chat-6", lean=True)
    assert lean["lean"] and [r["key"] for r in api.rpcs["live_shapes"](keys=[lean["objects"][0]["mesh"]], chat="chat-6")["rows"]] == [lean["objects"][0]["mesh"]]

    # A run in an ordinary terminal says whose it is, and is that chat's: no sandbox needed.
    host._resolve_ask_user_conv_id = lambda: "chat-7"
    told = json.loads(api.tools["blender_live_view"]())
    assert "DUCKY_CHAT='chat-7'" in told["headless"] and told["headless_seen"] is False
    _run(lv.feed_dir() / "chats" / "chat-7", f"{int(time.time() * 1000)}-8", {"lapel": "l"}, at=time.time(), script="suit.py")
    assert json.loads(api.tools["blender_live_view"]())["headless_seen"] is True
    assert "chat-7" in {r["chat"] for r in api.rpcs["live_runs"]()["runs"]}
    assert [o["id"] for o in api.rpcs["live_view"](source="headless", chat="chat-7")["objects"]] == ["lapel"]
    host._resolve_ask_user_conv_id = lambda: "chat-3"

    # A closed button comes back only when the person asked for it.
    assert not any(e["show"] for e in pushed)
    json.loads(api.tools["blender_live_view"](show=True))
    assert pushed[-1]["show"] and pushed[-1]["conv_id"] == "chat-3"


# Everything below runs in a Blender of its own (background, factory settings): never the
# person's open one.
def _blender() -> str:
    exe = _load("deploy_addon").installed_blender_exe()
    if not exe:
        pytest.skip("no Blender 5.1+ installed")
    return exe


_OPEN_BLENDER = r'''
import importlib.util, os, sys, tempfile, traceback
from pathlib import Path
import bpy
try:
    spec = importlib.util.spec_from_file_location("lv", sys.argv[-2])
    lv = importlib.util.module_from_spec(spec); spec.loader.exec_module(lv)
    folder = tempfile.mkdtemp()

    def run(code):
        ns = {"result": {}}
        exec(code, ns)
        return ns["result"]

    def shot(known=(), since=""):
        out = lv.snapshot(run, Path(sys.argv[-1]), folder, list(known), since)
        assert out["ok"], out
        return out

    def names():
        return {k: sorted(x.name for x in getattr(bpy.data, k)) for k in ("objects", "meshes", "materials", "images")}

    bpy.ops.object.select_all(action="SELECT"); bpy.ops.object.delete()
    bpy.ops.mesh.primitive_cube_add(size=2, location=(1, 2, 3))
    cube = bpy.context.object
    mat = bpy.data.materials.new("Red"); mat.use_nodes = True
    mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.8, 0.1, 0.05, 1)
    cube.data.materials.append(mat)
    before = names()
    first = shot()
    assert names() == before, "the snapshot must leave nothing behind"
    (obj,), (mesh,) = first["objects"], first["meshes"].values()
    assert obj["id"] == "Cube" and obj["matrix"][12:15] == [1, 2, 3]
    assert mesh["tris"] == 12 and mesh["verts"] == 24, mesh["verts"]
    assert abs(first["materials"]["Red"]["color"][0] - 0.8) < 1e-5

    assert shot(first["meshes"], first["rev"])["same"], "nothing changed"

    cube.location.x = 9; bpy.context.view_layer.update()
    moved = shot(first["meshes"], first["rev"])
    assert not moved["same"] and not moved["meshes"] and moved["objects"][0]["matrix"][12] == 9

    cube.modifiers.new("Sub", "SUBSURF").levels = 2
    assert next(iter(shot(first["meshes"])["meshes"].values()))["tris"] == 192, "modifiers count"
    cube.modifiers.clear()

    # A textured plane, a text object, 50 copies of one mesh, a wire cutter, a hidden object.
    img = bpy.data.images.new("Tex", 1024, 1024); img.generated_color = (0, 1, 0, 1)
    bpy.ops.mesh.primitive_plane_add(); plane = bpy.context.object
    tex = bpy.data.materials.new("Tex"); tex.use_nodes = True
    node = tex.node_tree.nodes.new("ShaderNodeTexImage"); node.image = img
    tex.node_tree.links.new(node.outputs[0], tex.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
    plane.data.materials.append(tex)
    bpy.ops.object.text_add()
    for i in range(50):
        copy = bpy.data.objects.new("Copy", cube.data); copy.location = (i, 9, 0)
        bpy.context.collection.objects.link(copy)
    cutter = bpy.data.objects.new("Cutter", cube.data); cutter.display_type = "WIRE"
    bpy.context.collection.objects.link(cutter)
    hidden = bpy.data.objects.new("Hidden", cube.data); bpy.context.collection.objects.link(hidden); hidden.hide_set(True)
    full = shot()
    ids = [o["id"] for o in full["objects"]]
    assert len(ids) == len(set(ids)) == 54 and "Hidden" not in ids, sorted(ids)
    assert len(full["meshes"]) == 3, "copies share one mesh"
    (picture,) = full["images"].values()
    assert picture["w"] == 1024 and picture["srgb"] and lv.base64.b64decode(picture["data"])[:4] == b"\x89PNG", "full size"
    assert full["view"]["transform"] == bpy.context.scene.view_settings.view_transform
    names_of = lambda m: [n for layer in m["layers"] for n in layer["names"]]
    used = {o["id"]: full["meshes"][o["mesh"]] for o in full["objects"]}
    assert names_of(used["Plane"]) == [["uv", ""]] and not names_of(used["Cube"]), "only the layers its nodes read"
    graph = full["materials"]["Tex"]["graph"]
    base = next(i for i in graph["nodes"][graph["surface"]["n"]]["i"] if i["k"] == "Base Color")
    assert graph["nodes"][base["n"]]["t"] == "TEX_IMAGE" and full["materials"]["Tex"]["images"] == [graph["nodes"][base["n"]]["p"]["image"]]

    # The scene's own light: a lamp of each kind, and a world of nodes with real light values.
    assert not full["lamps"] and full["world"] is None, "nobody lit it yet"
    for kind in ("AREA", "SPOT", "SUN", "POINT"):
        lamp = bpy.data.lights.new(kind, kind); lamp.energy, lamp.color = 50, (1, 0.5, 0.25)
        ob = bpy.data.objects.new(kind, lamp); ob.location = (0, 0, 4); bpy.context.collection.objects.link(ob)
    bpy.data.lights["AREA"].shape, bpy.data.lights["AREA"].size, bpy.data.lights["AREA"].size_y = "RECTANGLE", 3, 1
    dark = bpy.data.objects.new("Off", lamp); bpy.context.collection.objects.link(dark); dark.hide_set(True)
    sky = bpy.data.images.new("Sky", 8, 4, float_buffer=True); sky.pixels[:] = [7.0] * (8 * 4 * 4)
    world = bpy.data.worlds.new("W"); world.use_nodes = True; bpy.context.scene.world = world
    env = world.node_tree.nodes.new("ShaderNodeTexEnvironment"); env.image = sky
    ground = next(n for n in world.node_tree.nodes if n.type == "BACKGROUND")
    world.node_tree.links.new(env.outputs[0], ground.inputs["Color"]); bpy.context.scene.eevee.use_raytracing = True
    bpy.context.view_layer.update()
    lit = shot(); lamps = {x["id"]: x for x in lit["lamps"]}
    assert set(lamps) == {"AREA", "SPOT", "SUN", "POINT"}, lamps
    assert lamps["AREA"]["size"] == [3, 1] and lamps["AREA"]["power"] == [50, 25, 12.5] and lamps["AREA"]["matrix"][14] == 4
    assert abs(lamps["AREA"]["reach"] - 50) < 1e-3 and "reach" not in lamps["SUN"] and lamps["SPOT"]["cone"] and lit["rays"]["thick"] > 0
    (key,) = lit["world"]["images"]
    assert [n["t"] for n in lit["world"]["graph"]["nodes"]] == ["TEX_ENVIRONMENT", "BACKGROUND"] and lit["images"][key]["half"]
    import numpy as np
    assert np.frombuffer(lv.base64.b64decode(lit["images"][key]["data"]), dtype=np.float16)[0] == 7, "brighter than a screen"

    # A node inside a group, behind a reroute, with a muted node in between.
    group = bpy.data.node_groups.new("G", "ShaderNodeTree")
    group.interface.new_socket("In", in_out="INPUT", socket_type="NodeSocketFloat"); group.interface.new_socket("Out", in_out="OUTPUT", socket_type="NodeSocketFloat")
    gin, gout, math = group.nodes.new("NodeGroupInput"), group.nodes.new("NodeGroupOutput"), group.nodes.new("ShaderNodeMath")
    math.operation = "MULTIPLY"; math.inputs[1].default_value = 3
    group.links.new(gin.outputs[0], math.inputs[0]); group.links.new(math.outputs[0], gout.inputs[0])
    t = mat.node_tree; g = t.nodes.new("ShaderNodeGroup"); g.node_tree = group; g.inputs[0].default_value = 0.2
    way, off = t.nodes.new("NodeReroute"), t.nodes.new("ShaderNodeMath"); off.mute = True
    t.links.new(g.outputs[0], way.inputs[0]); t.links.new(way.outputs[0], off.inputs[0]); t.links.new(off.outputs[0], t.nodes["Principled BSDF"].inputs["Roughness"])
    bpy.context.view_layer.update()
    graph = shot()["materials"]["Red"]["graph"]
    rough = next(i for i in graph["nodes"][graph["surface"]["n"]]["i"] if i["k"] == "Roughness")
    inner = graph["nodes"][rough["n"]]
    assert [n["t"] for n in graph["nodes"]] == ["MATH", "BSDF_PRINCIPLED"] and inner["p"]["operation"] == "MULTIPLY"
    assert [round(i["v"], 3) for i in inner["i"][:2]] == [0.2, 3.0]
    assert next(o for o in full["objects"] if o["id"] == "Cutter")["wire"]

    # Edit mode, a mesh over the triangle cap, and a reply over the byte budget.
    bpy.context.view_layer.objects.active = cube; cube.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT"); assert shot()["objects"]; bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.mesh.primitive_grid_add(x_subdivisions=700, y_subdivisions=700)
    known = set()
    for _ in range(20):
        part = shot(known); known |= set(part["meshes"]) | set(part["images"])
        if not part["pending"]:
            break
    lv.BUDGET = 1 << 30
    live = next(m for n, m in sys.modules.items() if n.startswith("_ducky_live_") and hasattr(m, "snapshot_to_file"))
    live.snapshot_to_file(os.path.join(folder, "x"), [], "", 1 << 40, max_tris=400000)
    big = [m for m in lv.unpack(Path(folder, "x").read_bytes())["meshes"].values() if m["simplified"]]; os.remove(os.path.join(folder, "x"))
    assert big and 0 < big[0]["tris"] < 700 * 700 * 1.2 and not part["pending"]
    lv.BUDGET = 0
    part = shot(); assert part["pending"] and len(part["meshes"]) + len(part["images"]) == 1, "one at a time when over budget"
    assert sorted(os.listdir(folder)) == ["big", "open"], "snapshot files are cleaned up; the big mesh waits to be fetched"
    import json
    (log,) = Path(folder, "open", "runs").iterdir()
    steps = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert [o["id"] for o in steps[0]["set"]] == ["Cube"] and steps[1]["set"][0]["matrix"][12] == 9 and not steps[1]["materials"]
    assert Path(folder, "open", "blobs", lv._blob_name(steps[0]["set"][0]["mesh"])).is_file(), "kept for the time-lapse"
    print("LIVE_VIEW_OK")
except BaseException:
    traceback.print_exc()
'''


def test_in_an_open_blender(tmp_path: Path) -> None:
    exe = _blender()
    script = tmp_path / "check.py"
    script.write_text(_OPEN_BLENDER, encoding="utf-8")
    run = subprocess.run(
        [exe, "--background", "--factory-startup", "--python", str(script), "--", str(HERE / "live_view.py"), str(SCRIPT)],
        capture_output=True, text=True, timeout=180,
    )
    assert "LIVE_VIEW_OK" in run.stdout, run.stdout[-3000:] + run.stderr[-3000:]


# How agents write headless jobs: plain data calls, no operators until the save.
_JOB = r'''
import bpy, os, sys, time
for ob in list(bpy.data.objects):
    bpy.data.objects.remove(ob)
for i in range(4):
    me = bpy.data.meshes.new("M%d" % i)
    me.from_pydata([(0, 0, i), (1, 0, i), (0, 1, i)], [], [(0, 1, 2)])
    bpy.context.scene.collection.objects.link(bpy.data.objects.new("Part%d" % i, me))
    if i < 3:
        bpy.context.view_layer.update()
        print("STEP", i, flush=True)
        while not os.path.exists(os.path.join(sys.argv[-1], "go%d" % i)):
            time.sleep(0.02)
        time.sleep(0.75)
# The last part never gets an update of its own: the run just ends.
'''


def test_a_headless_run_is_watched_while_it_builds(tmp_path: Path) -> None:
    exe = _blender()
    job = tmp_path / "car.py"
    job.write_text(_JOB, encoding="utf-8")
    local = tmp_path / "Local"
    base = lv.feed_dir(local)
    watcher = lv.place_script(SCRIPT, base)
    run = subprocess.Popen(
        [exe, "-b", "--factory-startup", "--python", watcher, "--python", str(job), "--", str(tmp_path)],
        env={**os.environ, "LOCALAPPDATA": str(local)}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        known: list[str] = []
        since = ""
        for i in range(3):
            line = ""
            while not line.startswith(f"STEP {i}"):
                line = run.stdout.readline()
                assert line or run.poll() is None, "Blender ended early"
            out = lv.feed(base, known, since)
            assert out["ok"] and out["running"] and out["script"] == "car.py", out
            assert [o["id"] for o in out["objects"]] == [f"Part{n}" for n in range(i + 1)], "seen while it still builds"
            assert len(out["meshes"]) == 1, "only the new part is sent"
            known += out["meshes"]
            since = out["rev"]
            assert lv.feed(base, known, since)["same"]
            (tmp_path / f"go{i}").touch()
        out_text, _ = run.communicate(timeout=60)
    finally:
        run.kill()
    last = lv.feed(base, known, since)
    assert len(last["objects"]) == 4 and last["running"] is False, (last, out_text[-2000:])
    # Every step is kept with its time, for the time-lapse.
    (log,) = (base / "runs").glob("*.log")
    steps = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
    assert [o["id"] for s in steps for o in s["set"]] == [f"Part{n}" for n in range(4)]
    assert steps[0]["at"] < steps[-1]["at"] and not any(s["gone"] for s in steps)
