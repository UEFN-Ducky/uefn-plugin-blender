"""The live view button and viewer in a real (headless) browser: a stand-in for the app's chat
page, its push bus and its plugin host, with ui/boot.js and ui/viewer.min.js as shipped."""

from __future__ import annotations

import base64
import functools
import http.server
import importlib.util
import json
import os
import re
import struct
import sys
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
BRAND = json.loads((ROOT / "scripts" / "viewer" / "brand.json").read_text(encoding="utf-8"))
BOOT_BRAND = re.compile(r"var BRAND = (\{.*?\n  \});", re.S)

# Another plugin with its own copy of the view, on the same page.
OTHER = {**BRAND, "id": "other", "label": "Other", "global": "__duckyOtherView", "event": "other_activity", "store": "uefn-ducky-other-live",
         "notes": "uefn-ducky-other-notes", "team": "uefn-ducky-other-team", "command": "other", "app": False, "watch": "Watch Other in 3D",
         "space": "in metres, Z up"}

PAGE = """<!doctype html><meta charset="utf-8"><style>
:root{--bg:#15161a;--card:#1e2026;--card-hover:#262932;--bg-hover:#2a2d36;--fg:#eee;--fg-dim:#aab;--muted:#778;
--border:#333845;--border-light:#445;--border-focus:#6af;--accent:#6af;--green:#4c8;--radius:12px;--radius-sm:8px;
--font-ui:system-ui;--shadow-md:0 4px 12px #0006;--shadow-lg:0 12px 32px #0008}
body{margin:0;background:var(--bg);color:var(--fg);font:14px system-ui}
.editor-group{position:absolute;inset:0;display:flex;flex-direction:column}
.chat-pane-root{flex:1;display:flex;flex-direction:column}.chat-pane-root--hidden{display:none}
.log{flex:1}.chat-pane-input-area{padding:0 24px 24px}.chat-pane-textarea{width:100%;height:80px;box-sizing:border-box}
</style><div class="editor-group is-focused"><div class="editor-tab is-active" data-tab-id="chat:c1">Chat</div>
<div class="chat-pane-root"><div class="log"></div><div class="chat-pane-input-area"><div id="t" class="chat-pane-textarea" role="textbox" contenteditable="true"></div></div></div></div>
<script>
window.__pushes = []; window.__calls = [];
window.__uefnPanelPush = (e) => window.__pushes.push(e.type);
window.__reply = () => ({ok: false, offline: true, error: "Blender isn't open"});
window.__duckyPluginHost = {forPlugin: () => ({call: async (m, p) => {
  if (m === 'live_team') return {ok: true, team: (window.__team || (() => []))(p)};
  if (m === 'live_history') return window.__history || {ok: false};
  window.__calls.push([m, p]); return window.__reply(p); }})};
window.activity = (phase, conv = "c1", extra = {}) => window.__uefnPanelPush(
  {type: "blender_activity", plugin_id: "blender", conv_id: conv, phase, summary: "", at: Date.now(), ...extra});
</script><script src="/ui/boot.js?t=1"></script>"""

# A real pointer lock moves the PC's own mouse to the top left, even from a headless browser.
FAKE_POINTER_LOCK = """(() => { let locked = null;
  const set = (el) => { locked = el; setTimeout(() => document.dispatchEvent(new Event("pointerlockchange")), 0); };
  Object.defineProperty(Document.prototype, "pointerLockElement", {configurable: true, get: () => locked});
  Element.prototype.requestPointerLock = function () { set(this); return Promise.resolve(); };
  Document.prototype.exitPointerLock = () => set(null);
  const capture = Element.prototype.setPointerCapture;
  Element.prototype.setPointerCapture = function (id) {  // a browser refuses this while the pointer is locked
    if (locked) throw new DOMException("InvalidStateError", "InvalidStateError");
    return capture.call(this, id); }; })()"""


def cube_snapshot(rev: str = "1:1", x: float = 0.0, objects: int = 1) -> dict:
    b64 = lambda raw: base64.b64encode(raw).decode()  # noqa: E731
    pos, nor, idx = b"", b"", b""
    for face in range(6):
        axis, sign = face // 2, 1 if face % 2 else -1
        for u, v in ((-1, -1), (1, -1), (1, 1), (-1, 1))[::sign]:  # counterclockwise from outside
            p = [0, 0, 0]
            p[axis], p[(axis + 1) % 3], p[(axis + 2) % 3] = sign, u, v
            pos += struct.pack("<3f", *p)
            n = [0, 0, 0, 0]
            n[axis] = 127 * sign
            nor += struct.pack("4b", *n)
        idx += struct.pack("<6I", *(face * 4 + i for i in (0, 1, 2, 0, 2, 3)))
    mesh = {"verts": 24, "tris": 12, "simplified": False, "groups": [[0, 36, 0]],
            "pos": b64(pos), "nor": b64(nor), "idx": b64(idx), "uvs": ""}
    return {
        "ok": True, "same": False, "rev": rev, "file": "", "scene": "Scene", "pending": 0, "skipped": 0, "ms": 2,
        "objects": [{"id": f"Cube{i}", "mesh": "mesh:cube", "materials": ["Red"], "wire": False,
                     "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x + i * 3, 0, 0, 1]} for i in range(objects)],
        "materials": {"Red": {"color": [0.8, 0.02, 0.02], "metal": 0, "rough": 0.5, "alpha": 1}},
        "meshes": {"mesh:cube": mesh}, "images": {},
    }


class _Handler(http.server.SimpleHTTPRequestHandler):
    rpc = None  # a test that needs the plugin's own answers puts a (method, params) function here

    def do_POST(self) -> None:
        method, params = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        body = json.dumps(_Handler.rpc(method, params)).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path.startswith("/other/boot.js"):
            text = (ROOT / "ui" / "boot.js").read_text(encoding="utf-8")
            body, kind = BOOT_BRAND.sub(lambda _m: f"var BRAND = {json.dumps(OTHER)};", text, count=1).encode(), "text/javascript"
        elif self.path.startswith("/other/viewer.min.js"):
            text = (ROOT / "ui" / "viewer.min.js").read_text(encoding="utf-8")
            body, kind = text.replace(BRAND["global"], OTHER["global"]).encode(), "text/javascript"
        elif self.path != "/":
            return super().do_GET()
        else:
            body, kind = PAGE.encode(), "text/html"
        self.send_response(200)
        self.send_header("Content-Type", f"{kind}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        return


@pytest.fixture()
def page():
    sync_api = pytest.importorskip("playwright.sync_api")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(_Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_api.sync_playwright() as pw:
            try:
                browser = pw.chromium.launch(channel="msedge", args=["--enable-unsafe-swiftshader"])
            except sync_api.Error:
                pytest.skip("no Microsoft Edge")
            tab = browser.new_page(viewport={"width": 1100, "height": 800})
            tab.add_init_script(FAKE_POINTER_LOCK)
            errors: list[str] = []
            tab.on("pageerror", lambda e: errors.append(str(e)))
            tab.goto(f"http://127.0.0.1:{server.server_address[1]}/")
            # Hands the test the view boot.js makes, to read the camera.
            tab.evaluate("""() => { let lib; Object.defineProperty(window, "__duckyBlenderView", {configurable: true,
                get: () => lib, set: (v) => { const make = v.createView;
                lib = {createView: (...a) => { const view = window.__view = make(...a), apply = view.apply;
                  // How many effects each snapshot starts, read at once: a slow PC finishes them before a later look.
                  view.apply = (s) => { apply(s); (window.__started ||= []).push(view.stats().building); };
                  return view; }}; }}); }""")
            yield tab
            assert errors == []
            browser.close()
    finally:
        server.shutdown()


def _open(page, snap: dict) -> None:
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", snap)
    page.evaluate("activity('done')")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects > 0")


def _drawn(page) -> None:
    """The first picture is there. A browser without a graphics card takes seconds for its light."""
    page.wait_for_function("window.__view.stats().drawn", timeout=60000)
    page.wait_for_timeout(300)


def _camera(page) -> list[float]:
    page.wait_for_timeout(120)
    return page.evaluate("[...window.__view.stats().camera, ...window.__view.stats().rotation]")


def test_the_button_shows_only_while_blender_is_used_and_sits_above_the_chat_box(page) -> None:
    assert page.locator(".dbl-root").count() == 0
    page.evaluate("activity('done', 'c1', {at: Date.now() - 3600e3})")
    assert page.locator(".dbl-root").count() == 0, "an hour-old call from the backlog shows nothing"
    page.evaluate("activity('start')")
    pill, box = page.locator(".dbl-pill"), page.locator(".chat-pane-input-area")
    pill.wait_for()
    assert "is-running" in pill.get_attribute("class")
    p, b = pill.bounding_box(), box.bounding_box()
    assert p["y"] + p["height"] <= b["y"] and p["x"] + p["width"] <= b["x"] + b["width"]
    page.evaluate("activity('done')")
    assert "is-running" not in pill.get_attribute("class")
    assert page.evaluate("window.__pushes.length") == 3, "every push still reaches the app"
    assert page.evaluate("window.__calls.length") == 0, "a closed view asks Blender for nothing"
    page.evaluate("document.querySelector('.chat-pane-root').classList.add('chat-pane-root--hidden')")
    pill.wait_for(state="hidden")


def test_it_opens_shows_the_scene_and_follows_changes(page) -> None:
    _open(page, cube_snapshot())
    assert page.locator(".dbl-panel").is_visible() and page.locator(".dbl-pill").is_hidden()
    assert page.evaluate("window.__started") == [0], "it opens on the model as it is now"
    page.wait_for_function("window.__view.stats().building === 0")
    _drawn(page)
    # The red cube is really on the canvas.
    shot = page.locator(".dbl-stage").screenshot()
    red = page.evaluate("""async (b64) => { const i = new Image(); i.src = "data:image/png;base64," + b64; await i.decode();
        const c = new OffscreenCanvas(i.width, i.height).getContext("2d"); c.drawImage(i, 0, 0);
        const d = c.getImageData(0, 0, i.width, i.height).data; let n = 0;
        for (let k = 0; k < d.length; k += 4) if (d[k] > d[k + 1] * 1.4 && d[k] > d[k + 2] * 1.4) n++;
        return n / (i.width * i.height); }""", base64.b64encode(shot).decode())
    assert red > 0.03, red
    after = cube_snapshot("1:2", objects=3)
    after["meshes"] = {}  # the view already has that mesh
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", after)
    page.evaluate("activity('done', 'c1', {summary: 'added Cube1'})")
    page.wait_for_function("window.__view.stats().objects === 3")
    assert page.evaluate("window.__calls.at(-1)[1].known.includes('mesh:cube')")
    assert page.locator(".dbl-status").inner_text() == "Added Cube1"
    assert page.evaluate("window.__started") == [0, 2], "only the new parts build"
    page.wait_for_function("window.__view.stats().building === 0")


def test_moved_reshaped_and_deleted_parts_play_and_settle(page) -> None:
    _open(page, cube_snapshot(objects=3))
    page.wait_for_function("window.__view.stats().building === 0")
    after = cube_snapshot("1:3", x=0.5, objects=2)
    after["meshes"]["mesh:new"] = after["meshes"].pop("mesh:cube")
    after["objects"][0]["mesh"] = "mesh:new"
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", after)
    page.evaluate("activity('done')")
    page.wait_for_function("window.__view.stats().objects === 2")
    assert page.evaluate("window.__started") == [0, 3], "one reshapes, one glides, one dissolves"
    page.wait_for_function("window.__view.stats().building === 0")
    assert sorted(page.evaluate("window.__view.known()")) == ["mesh:cube", "mesh:new"]
    assert page.evaluate("window.__view.replay(), window.__view.stats().building") == 2
    page.wait_for_function("window.__view.stats().building === 0")


def test_a_headless_run_is_read_by_chat_and_never_waits_for_the_open_blender(page) -> None:
    snap = {**cube_snapshot("run:1"), "running": True, "script": "car.py"}
    page.evaluate("""s => { window.__reply = (p) => p.source !== "headless" ? {ok: false, offline: true} :
        p.since === s.rev ? {ok: true, same: true, rev: s.rev, running: false} : s; }""", snap)
    page.evaluate("activity('start', 'other')")  # another chat keeps the open Blender busy
    page.evaluate("activity('look', 'c1', {source: 'headless'})")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects === 1")
    first = page.evaluate("window.__calls[0][1]")
    assert (first["source"], first["chat"]) == ("headless", "c1")
    page.wait_for_function("document.querySelector('.dbl-status').textContent === 'Built by car.py'")
    page.evaluate("activity('look', 'c1')")  # a blender_status call: the view stays on the run
    page.wait_for_timeout(1500)
    assert page.evaluate("window.__calls.at(-1)[1].source") == "headless"


def test_every_agent_has_a_named_cursor_on_its_own_part(page) -> None:
    snap = {**cube_snapshot("run:1", objects=2), "running": True, "script": "car.py", "name": "Hypercar",
            "agents": [{"id": "a", "name": "Body ducky", "running": True}, {"id": "b", "name": "Wheel ducky", "running": True}]}
    snap["objects"][0]["by"], snap["objects"][1]["by"] = "a", "b"
    page.evaluate("s => { window.__snap = s; window.__reply = (p) => p.since === s.rev ? {...window.__snap, same: true, objects: undefined} : s; }", snap)
    page.evaluate("activity('look', 'c1', {source: 'headless'})")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().cursors.length === 2")
    page.wait_for_function("window.__view.stats().building === 0")
    page.wait_for_timeout(300)
    assert {c["name"]: c["part"] for c in page.evaluate("window.__view.stats().cursors")} == {"Body ducky": "Cube0", "Wheel ducky": "Cube1"}
    assert page.locator(".dbl-cursor:visible").count() == 2, "they stay on their parts while the agents go on"
    assert page.locator(".dbl-title").inner_text() == "Hypercar"
    assert page.locator(".dbl-status").inner_text() == "2 agents: Cube0, Cube1"
    before = page.locator(".dbl-cursor").first.get_attribute("style")
    page.wait_for_timeout(1500)
    assert page.locator(".dbl-cursor").first.get_attribute("style") != before, "it moves over the part"
    tags = page.locator(".dbl-cursor span")
    assert tags.nth(0).evaluate("n => n.style.background") != tags.nth(1).evaluate("n => n.style.background")
    # The run ended and the agents think about the next one: the cursors rest on their parts.
    page.evaluate("window.__snap = {...window.__snap, running: false, agents: window.__snap.agents.map(a => ({...a, running: false}))}")
    page.wait_for_timeout(4500)
    assert page.locator(".dbl-cursor:visible").count() == 2
    rest = page.locator(".dbl-cursor").first.get_attribute("style")
    page.wait_for_timeout(1500)
    assert page.locator(".dbl-cursor").first.get_attribute("style") == rest, "at rest nothing moves"
    # The next run starts over with an empty scene, then makes another part.
    page.evaluate("""() => { const s = window.__snap = structuredClone(window.__snap); s.rev = 'run:2'; s.running = true;
        s.agents[0].running = true; s.was = s.objects; s.objects = []; window.__reply = (p) => p.since === window.__snap.rev ? {...window.__snap, same: true} : window.__snap; }""")
    page.wait_for_function("window.__view.stats().objects === 0")
    page.wait_for_timeout(300)
    assert page.locator(".dbl-cursor:visible").count() == 2, "they wait where they were"
    page.evaluate("""() => { const s = window.__snap = structuredClone(window.__snap); s.rev = 'run:3';
        s.objects = [{...s.was[1], id: 'door', by: 'a'}]; }""")
    page.wait_for_function("window.__view.stats().cursors.find(c => c.id === 'a').part === 'door'")


def test_a_scene_it_cannot_draw_never_stops_the_view(page) -> None:
    _open(page, cube_snapshot())
    broken = cube_snapshot("1:2", objects=2)
    broken["materials"] = None
    page.evaluate("s => { window.__reply = () => s; }", broken)
    page.evaluate("activity('done')")
    page.wait_for_timeout(1000)
    page.evaluate("s => { window.__reply = () => s; }", cube_snapshot("1:3", objects=3))
    page.wait_for_function("window.__view.stats().objects === 3", timeout=15000)


def _team(page) -> None:
    snap = {**cube_snapshot("run:1", objects=2), "running": True, "name": "Hypercar", "agents": [
        {"id": "s", "name": "Seat <b>ducky", "running": True, "lead": {"id": "a", "name": "Interior ducky", "lead": None}},
        {"id": "w", "name": "Wheel ducky", "running": False, "lead": None}]}
    snap["objects"][0]["by"], snap["objects"][1]["by"] = "s", "w"
    snap["objects"][1]["matrix"][12] = 40
    page.evaluate("s => { window.__snap = s; window.__reply = (p) => p.since === window.__snap.rev ? {...window.__snap, same: true} : window.__snap; }", snap)
    page.evaluate("activity('look', 'c1', {source: 'headless'})")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects === 2")


def test_the_list_shows_sub_agents_under_their_lead_and_go_takes_the_person_there(page) -> None:
    _team(page)
    rows = page.locator(".dbl-agent")
    assert rows.locator("b").all_inner_texts() == ["Interior ducky", "Seat <b>ducky", "Wheel ducky"]
    assert rows.locator("small").all_inner_texts() == ["Leads 1 agent", "Working on Cube0", "Made 1 part"]
    left = [rows.nth(i).locator("i").bounding_box()["x"] for i in range(3)]
    assert left[1] > left[0] == left[2]
    assert rows.nth(0).locator(".dbl-go").is_hidden(), "nothing to go to"
    before = _camera(page)
    rows.nth(2).locator(".dbl-go").click()
    assert _camera(page)[0] > before[0] + 5, "right at the wheel"
    page.click(".dbl-agents__head")
    assert rows.first.is_hidden()


def test_agents_without_a_part_and_quick_helpers_are_in_the_view_from_the_start(page) -> None:
    page.evaluate("""() => {
      window.running = ['a', 'e', 'elsewhere'];
      window.helpers = {e: [{id: 'h1', task: 'V10 <b>sizes', state: 'working', now: {tool: 'web_search'}}, {id: 'h2', task: 'Bolt kit', state: 'done'}],
        elsewhere: [{id: 'h3', task: 'Not this build', state: 'working'}]};
      window.pywebview = {api: {list_running_agents: async () => window.running, list_helpers: async () => window.helpers}};
      const lead = {id: 'a', name: 'Hypercar ducky', lead: null};
      window.__team = (p) => [{id: 'a', name: 'Hypercar ducky', lead: null}, {id: 'e', name: 'Engine', lead}, {id: 'i', name: 'Interior', lead}]
        .map(t => ({...t, active: p.running.includes(t.id)})); }""")
    snap = {**cube_snapshot("run:1"), "running": False, "name": "Hypercar", "agents": [{"id": "a#0", "name": "Hypercar ducky", "running": False, "lead": None}]}
    snap["objects"][0]["by"] = "a#0"
    page.evaluate("s => { window.__snap = s; window.__reply = (p) => p.since === window.__snap.rev ? {...window.__snap, same: true} : window.__snap; }", snap)
    page.evaluate("activity('look', 'c1', {source: 'headless'})")
    page.click(".dbl-pill")
    rows = page.locator(".dbl-agent")
    page.wait_for_function("document.querySelectorAll('.dbl-agent').length === 5", timeout=8000)
    assert rows.locator("b").all_inner_texts() == ["Hypercar ducky", "Engine", "V10 <b>sizes", "Bolt kit", "Interior"]
    assert rows.locator("small").all_inner_texts() == [
        "Working · made 1 part", "Getting started", "Quick helper · Searching the web", "Quick helper · Done", "Waiting"]
    assert page.locator(".dbl-agents__head span").first.inner_text() == "Agents · 2 working · 1 helper"
    assert page.locator(".dbl-status").inner_text() == "2 agents working"
    # Engine and its helper have no part: their cursors stand at their lead's, one below the other.
    page.wait_for_function("window.__view.stats().building === 0")
    page.wait_for_timeout(1500)
    spots = {n: page.locator(".dbl-cursor:visible", has_text=n).bounding_box() for n in ("Hypercar", "Engine", "V10")}
    assert spots["Hypercar"]["y"] < spots["Engine"]["y"] < spots["V10"]["y"] and page.locator(".dbl-cursor:visible").count() == 3
    page.locator(".dbl-stage").screenshot(path=os.environ["SHOT"]) if os.environ.get("SHOT") else None
    # Its first run shows a part: one row still, now with a cursor of its own.
    page.evaluate("""() => { const s = window.__snap = structuredClone(window.__snap); s.rev = 'run:2'; s.meshes = {};
        s.agents.push({id: 'e#0', name: 'Engine', running: true, lead: {id: 'a#0', name: 'Hypercar ducky', lead: null}});
        s.objects.push({...s.objects[0], id: 'block', by: 'e#0', matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 4,0,0,1]}); }""")
    page.wait_for_function("window.__view.stats().cursors.some(c => c.name === 'Engine' && c.part === 'block')")
    assert rows.count() == 5 and rows.locator("small").nth(1).inner_text() == "Working on block"
    # The helpers' turn is over.
    page.evaluate("window.helpers = {}")
    page.wait_for_function("document.querySelectorAll('.dbl-agent').length === 3", timeout=8000)
    assert page.locator(".dbl-cursor.is-helper").count() == 0


def test_the_time_lapse_plays_and_scrubs_from_the_first_part_to_now(page) -> None:
    snap = cube_snapshot(objects=4)
    _open(page, snap)
    page.wait_for_function("window.__view.stats().building === 0")
    paint = {f"Red@{i}": snap["materials"]["Red"] for i in range(4)}
    parts = [{**o, "materials": [f"Red@{i}"]} for i, o in enumerate(snap["objects"])]
    start = 1_700_000_000
    page.evaluate("h => { window.__history = h; }", {"ok": True, "materials": paint, "blobs": {}, "events": [
        {"at": start, "by": "c1", "set": [{**parts[0], "matrix": [*parts[0]["matrix"][:14], 9, 1]}], "gone": []},
        {"at": start + 5, "by": "c1", "set": [{**parts[0], "id": "scrap"}, parts[1]], "gone": []},
        {"at": start + 4000, "by": "c1", "set": [parts[0], parts[2], parts[3]], "gone": ["scrap"]}]})
    before = _camera(page)
    # The line is there without pressing anything, and dragging it is enough to go back.
    assert page.locator(".dbl-time input").is_visible() and page.locator(".dbl-time output").inner_text() == "Now"
    assert page.locator(".dbl-endtime").is_hidden()
    page.locator(".dbl-time input").evaluate("n => { n.value = 0; n.dispatchEvent(new Event('input')); }")
    page.wait_for_function("window.__view.stats().objects === 0")
    page.click(".dbl-endtime")
    page.wait_for_function("window.__view.stats().objects === 4 && window.__view.stats().building === 0")
    page.click(".dbl-replay")
    page.wait_for_function("window.__view.stats().time.playing && window.__view.stats().objects < 4")
    page.wait_for_function("window.__view.stats().time.playing === false", timeout=15000)
    state = _state(page)
    assert state["time"]["steps"] == 5, "what the model has no more is left out"
    assert state["time"]["total"] < 7, "an hour of thinking is a short pause"
    assert state["objects"] == 4 and page.locator(".dbl-time output").inner_text() == "Now · 4 parts"
    line = page.locator(".dbl-time input")

    def drag(to: int) -> None:
        line.evaluate("(n, v) => { n.value = v; n.dispatchEvent(new Event('input')); }", to)

    drag(500)
    assert _state(page)["objects"] == 2 and _state(page)["building"] <= 4
    drag(0)
    assert _state(page)["objects"] == 0 and page.locator(".dbl-time output").inner_text() == "Start · 0 parts"
    # A new part arrives meanwhile: the past stays on screen until the person is back at now.
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", {**cube_snapshot("1:9", objects=5), "meshes": {}})
    page.evaluate("activity('done')")
    page.wait_for_timeout(1200)
    assert _state(page)["objects"] == 0
    page.locator(".dbl-time").screenshot(path=os.environ["SHOT"].replace("team", "time")) if os.environ.get("SHOT") else None
    page.click(".dbl-endtime")
    page.wait_for_function("window.__view.stats().objects === 5")
    assert page.locator(".dbl-time output").inner_text() == "Now" and _camera(page) == before, "it never moves the person"
    # Nothing recorded: the line stays and says so, and the button plays the old replay.
    page.evaluate("window.__history = null")
    page.wait_for_function("window.__view.stats().building === 0")
    page.click(".dbl-replay")
    page.wait_for_function("window.__view.stats().building === 5")
    assert page.locator(".dbl-time output").inner_text() == "Nothing recorded yet" and page.locator(".dbl-time").is_visible()


def test_the_camera_never_moves_by_itself_and_a_marker_points_to_work_out_of_sight(page) -> None:
    _team(page)
    page.wait_for_timeout(300)
    before = _camera(page)
    page.evaluate("""() => { const s = structuredClone(window.__snap); s.rev = 'run:2'; s.meshes = {};
        s.objects.push({...s.objects[0], id: 'far_wheel', by: 's', matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, -900,0,0,1]}); window.__snap = s; }""")
    page.wait_for_function("window.__view.stats().objects === 3")
    marker = page.locator(".dbl-marker:visible")
    marker.filter(has_text="far_wheel").wait_for()
    page.wait_for_timeout(1500)
    assert _camera(page) == before, "new parts, big or far, never move the person"
    m, s = marker.bounding_box(), page.locator(".dbl-stage").bounding_box()
    assert s["x"] <= m["x"] < s["x"] + 60 and m["y"] >= s["y"], "at the left border: the part is on the left"
    marker.click()
    assert _camera(page)[0] < -800
    page.wait_for_function("window.__view.stats().cursors[0].away === false")


def test_the_button_stays_with_its_chat_until_closed_and_the_command_brings_it_back(page) -> None:
    page.evaluate("activity('done')")
    pill, box = page.locator(".dbl-pill"), page.locator("#t")
    pill.wait_for()
    page.reload()
    pill.wait_for()  # the app was restarted
    page.evaluate("document.querySelector('.editor-tab').dataset.tabId = 'chat:other'")
    pill.wait_for(state="hidden")  # never over a chat that has nothing to do with Blender
    page.evaluate("document.querySelector('.editor-tab').dataset.tabId = 'chat:c1'")
    pill.wait_for()
    page.click(".dbl-off")
    page.evaluate("activity('start')")
    page.wait_for_timeout(400)
    assert pill.is_hidden(), "closed is closed, also when the agent goes on"
    page.evaluate("""() => { window.sent = []; const t = document.getElementById('t');
        t.addEventListener('input', () => { window.draft = t.textContent; });
        t.addEventListener('keydown', (e) => { if (e.key === 'Enter') window.sent.push(t.textContent); }); }""")
    box.fill("/blender watch")
    box.press("Enter")
    page.locator(".dbl-panel").wait_for()
    assert box.inner_text() == "" and page.evaluate("[window.draft, window.sent]") == ["", []], "the agent never gets the command"
    page.click(".dbl-close")
    page.click(".dbl-off")
    # "/blender" picked from the menu of the chat box is a chip.
    box.evaluate("""n => { n.innerHTML = '<span contenteditable="false" data-md="[/Blender](skill:blender)"><i>B</i><i>Blender</i></span>\\u00a0watch'; }""")
    box.press("Enter")
    page.locator(".dbl-panel").wait_for()
    assert box.inner_text() == "" and page.evaluate("window.sent") == []
    box.fill("/blender make a car")
    box.press("Enter")
    assert page.evaluate("window.sent") == ["/blender make a car"]
    box.fill("/blender close")
    box.press("Enter")
    page.locator(".dbl-panel").wait_for(state="hidden")
    assert pill.is_hidden()


def test_the_agent_brings_a_closed_button_back_when_the_person_asks(page) -> None:
    page.evaluate("activity('done')")
    page.click(".dbl-off")
    page.evaluate("activity('look')")
    page.evaluate("activity('look', 'c1', {show: true, replayed: true})")
    page.wait_for_timeout(400)
    assert page.locator(".dbl-pill").is_hidden(), "nothing the agent does, now or before, opens it on its own"
    page.evaluate("activity('look', 'c1', {show: true})")
    page.locator(".dbl-pill").wait_for()


def test_an_error_in_the_view_stays_in_the_view_and_the_button_is_still_there(page) -> None:
    # Dec 25 2026: one error nobody caught, and the app turned the whole plugin off. The fixture finds those.
    _open(page, cube_snapshot())
    _drawn(page)
    page.evaluate("""() => { window.kept = Element.prototype.releasePointerCapture;
        Element.prototype.releasePointerCapture = () => { throw new Error('a press goes wrong'); }; }""")
    _click_middle(page)
    page.wait_for_timeout(200)
    page.evaluate("() => { Element.prototype.releasePointerCapture = window.kept; }")
    assert page.locator(".dbl-stage canvas").count() == 1, "a press that fails costs only the press"
    page.evaluate("""() => { window.draw = WebGL2RenderingContext.prototype.drawElements;
        WebGL2RenderingContext.prototype.drawElements = () => { throw new Error('nothing draws'); }; }""")
    page.keyboard.press("f")
    page.locator(".dbl-note", has_text="The 3D view stopped").wait_for()
    assert page.locator(".dbl-stage canvas").count() == 0
    page.evaluate("() => { WebGL2RenderingContext.prototype.drawElements = window.draw; }")
    page.click(".dbl-close")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view.stats().objects === 1")
    assert page.locator(".dbl-note").is_hidden()


def test_the_cursor_goes_to_the_part_during_a_call_in_the_open_blender(page) -> None:
    _open(page, cube_snapshot(objects=3))
    page.wait_for_function("window.__view.stats().building === 0")
    page.evaluate("activity('start', 'c1', {name: 'Car ducky', parts: ['Cube1']})")
    page.wait_for_function("window.__view.stats().cursors[0]?.part === 'Cube1'")
    assert page.locator(".dbl-title").inner_text() == "Car ducky"
    assert page.locator(".dbl-status").inner_text() == "Working on Cube1"


def test_blenders_own_starting_cube_is_not_shown_as_the_build(page) -> None:
    snap = cube_snapshot()
    snap["objects"][0].update(id="Cube", materials=["Material"])
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", snap)
    page.evaluate("activity('done')")
    page.click(".dbl-pill")
    page.wait_for_function("document.querySelector('.dbl-note').textContent === 'Waiting for the first part'")
    assert page.evaluate("window.__view.stats().objects") == 0


def test_the_loading_text_leaves_with_the_first_part(page) -> None:
    snap = {**cube_snapshot(), "pending": 3}
    page.evaluate("s => { window.__reply = () => s; }", snap)
    page.evaluate("activity('done')")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects === 1")
    page.locator(".dbl-note").wait_for(state="hidden")


def test_a_working_chat_finds_its_headless_run_with_no_push_at_all(page) -> None:
    page.evaluate("window.__reply = () => ({ok: true, runs: [{chat: 'c1', at: Date.now()}]})")
    page.wait_for_timeout(6500)
    assert page.evaluate("window.__calls.length") == 0, "an idle chat never wakes the plugin"
    page.evaluate("document.querySelector('.chat-pane-root').classList.add('chat-pane-root--running')")
    page.locator(".dbl-pill.is-running").wait_for(timeout=9000)
    assert page.evaluate("window.__calls[0][0]") == "live_runs"


def test_flying_moves_the_camera_and_nothing_else(page) -> None:
    _open(page, cube_snapshot())
    stage = page.locator(".dbl-stage").bounding_box()
    cx, cy = stage["x"] + stage["width"] / 2, stage["y"] + stage["height"] / 2
    start = _camera(page)
    page.mouse.move(cx, cy)
    page.mouse.down(button="right")
    page.mouse.move(cx + 80, cy + 20, steps=4)
    looked = _camera(page)
    assert looked[:3] == start[:3] and looked[4] != start[4], "right drag only turns"
    page.keyboard.down("w")
    page.wait_for_timeout(250)
    page.keyboard.up("w")
    flown = _camera(page)
    assert flown[:3] != looked[:3]
    assert _camera(page) == flown, "it stops when the key is let go"
    page.mouse.wheel(0, -100)
    page.wait_for_function("document.querySelector('.dbl-speed').textContent !== '1x'")
    assert _camera(page) == flown, "wheel with the right button held sets the speed"
    page.mouse.up(button="right")
    page.keyboard.press("e")
    page.mouse.wheel(0, -100)
    assert _camera(page) != flown
    page.keyboard.press("f")
    assert _camera(page)[:3] == pytest.approx(start[:3], abs=1e-3), "F shows everything again"
    assert page.locator("#t").inner_text() == "", "flying never types into the chat"
    assert {c[0] for c in page.evaluate("window.__calls")} == {"live_view", "live_look"}, "the view can only read"


def test_the_pointer_is_gone_while_flying_and_back_where_it_was_pressed(page) -> None:
    _open(page, cube_snapshot())
    stage = page.locator(".dbl-stage").bounding_box()
    page.mouse.move(stage["x"] + 200, stage["y"] + 200)
    page.mouse.down(button="right")
    # A browser puts a really locked pointer back where it was: asking for the lock is all there is to check.
    page.wait_for_function("document.pointerLockElement === document.querySelector('.dbl-stage canvas')")
    assert page.locator(".dbl-stage canvas").evaluate("n => n.style.cursor") == "none"
    page.mouse.move(stage["x"] + 260, stage["y"] + 220, steps=3)
    assert page.locator(".dbl-stage canvas").evaluate("n => n.style.cursor") == "none"
    page.mouse.up(button="right")
    page.wait_for_function("document.pointerLockElement === null")
    assert page.locator(".dbl-stage canvas").evaluate("n => n.style.cursor") == "default"
    page.mouse.click(stage["x"] + 200, stage["y"] + 200, button="right")  # let go before the lock is there
    page.wait_for_timeout(500)
    assert page.evaluate("document.pointerLockElement === null")


def test_a_press_right_after_flying_works_while_the_browser_still_holds_the_pointer(page) -> None:
    # Dec 25 2026: setPointerCapture threw InvalidStateError on a locked pointer, and the app turned the plugin off.
    _app(page)
    _open(page, cube_snapshot())
    # Asked twice, a browser still lets go once: a second end must not cut the next flight.
    page.evaluate("""() => { const exit = document.exitPointerLock.bind(document); let going = 0;
        document.exitPointerLock = () => { going ||= setTimeout(() => { going = 0; exit(); }, 400); }; }""")
    stage = page.locator(".dbl-stage").bounding_box()
    held = "document.pointerLockElement === document.querySelector('.dbl-stage canvas')"
    page.mouse.move(stage["x"] + stage["width"] / 2, stage["y"] + stage["height"] / 2)
    page.mouse.down(button="right")
    page.wait_for_function(held)
    page.mouse.up(button="right")
    assert page.evaluate(held), "the browser is still at it"
    page.mouse.down()
    page.mouse.up()
    page.locator(".dbl-notebox").wait_for()
    assert _state(page)["lit"] == "Cube0"
    page.wait_for_function("document.pointerLockElement === null")
    # The next flight goes on when the end of the last one comes late.
    page.mouse.down(button="right")
    page.wait_for_function(held)
    page.mouse.up(button="right")
    page.mouse.down(button="right")
    page.wait_for_timeout(700)
    before = _camera(page)
    page.mouse.move(stage["x"] + stage["width"] / 2 + 60, stage["y"] + stage["height"] / 2, steps=3)
    assert _camera(page) != before and page.locator(".dbl-stage canvas").evaluate("n => n.style.cursor") == "none"
    page.mouse.up(button="right")
    page.wait_for_function("document.pointerLockElement === null")
    assert page.locator(".dbl-stage canvas").evaluate("n => n.style.cursor") == "default"


def test_no_question_while_a_step_runs_and_closed_blender_is_said(page) -> None:
    page.evaluate("activity('start')")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view")
    page.wait_for_timeout(900)
    assert page.evaluate("window.__calls.length") == 0
    page.evaluate("activity('error')")
    page.wait_for_function("document.querySelector('.dbl-note').textContent === \"Blender isn't open\"")
    page.keyboard.press("Escape")
    page.locator(".dbl-panel").wait_for(state="hidden")
    assert page.locator("canvas").count() == 0


def test_agents_at_work_are_never_told_as_a_closed_blender_and_their_run_shows_up(page) -> None:
    # Jan 1 2027: a team built 75 pieces while its lead's view said "Blender isn't open".
    page.evaluate("""() => { window.pywebview = {api: {list_running_agents: async () => ["c2"], list_helpers: async () => ({})}};
        window.__team = () => [{id: "c1", name: "Lead", active: false, lead: null}, {id: "c2", name: "Seat", active: true, lead: null}]; }""")
    page.evaluate("activity('look')")
    page.click(".dbl-pill")
    page.wait_for_function("document.querySelector('.dbl-note').textContent.startsWith('The agents are working')")
    assert "isn't open" not in page.locator(".dbl-panel").inner_text()
    # The lead itself is idle; the open view still finds the team's run.
    snap = {**cube_snapshot("run:1"), "running": True, "script": "suit.py"}
    page.evaluate("""s => { window.__reply = (p) => p.source === undefined ? {ok: true, runs: [{chat: "c1", at: Date.now(), name: "", item: ""}]} :
        p.source !== "headless" ? {ok: false, offline: true} : p.since === s.rev ? {ok: true, same: true, rev: s.rev, running: true} : s; }""", snap)
    page.wait_for_function("window.__view && window.__view.stats().objects === 1", timeout=20000)
    page.locator(".dbl-note").wait_for(state="hidden")


def _app(page) -> None:
    """The two calls of the app a note needs."""
    page.evaluate("""() => { window.saved = []; window.sent = []; window.answer = {run_id: 'r1'};
        window.pywebview = {api: {save_chat_file: async (...a) => { window.saved.push(a); return {ok: true, path: 'C:/chat/' + a[1]}; },
          send_message: async (...a) => { window.sent.push(a); return window.answer; }}}; }""")


def _click_middle(page, dx: float = 0, dy: float = 0) -> None:
    b = page.locator(".dbl-stage").bounding_box()
    page.mouse.click(b["x"] + b["width"] / 2 + dx, b["y"] + b["height"] / 2 + dy)


def _state(page) -> dict:
    return page.evaluate("window.__view.stats()")


def test_a_click_lights_a_part_and_its_note_goes_to_the_agent_with_files(page) -> None:
    _app(page)
    _open(page, cube_snapshot())
    page.wait_for_function("window.__view.stats().building === 0")
    before = _camera(page)
    _click_middle(page)
    box = page.locator(".dbl-notebox")
    box.wait_for()
    assert _state(page)["lit"] == "Cube0" and box.locator("b").inner_text() == "Cube0"
    assert page.locator(".dbl-send").is_hidden(), "nothing written yet"
    page.keyboard.press("v")
    assert box.locator("textarea").input_value() == "", "selecting keeps the keys on the view"
    box.locator("textarea").fill("make it <b>wider</b>")
    page.locator(".dbl-send").wait_for()
    box.locator("input[type=file]").set_input_files([{"name": "ref.png", "mimeType": "image/png", "buffer": b"png"}, {"name": "old.blend", "mimeType": "", "buffer": b"blend"}])
    box.locator(".dbl-file", has_text="old.blend").wait_for()
    assert box.locator(".dbl-file span").all_inner_texts() == ["Your view", "ref.png", "old.blend"]
    box.locator("textarea").press("Enter")
    assert box.is_hidden() and _state(page)["lit"] == "" and page.locator(".dbl-pin:visible").inner_text() == "1"
    assert _camera(page) == before, "notes never move the person"
    page.click(".dbl-go-send")
    page.locator(".dbl-said").wait_for()
    assert page.locator(".dbl-said").inner_text() == "Sent to the chat"
    assert [(a[0], a[1]) for a in page.evaluate("window.saved")] == [("c1", "view.jpg"), ("c1", "ref.png"), ("c1", "old.blend")]
    assert base64.b64decode(page.evaluate("window.saved[2][2]").split(",")[1]) == b"blend"
    [(chat, text, mode, *_rest)] = page.evaluate("window.sent")
    assert (chat, mode) == ("c1", "agent")
    assert "1. Part `Cube0`" in text and "make it <b>wider</b>" in text
    assert "- What I saw, my spot circled: C:/chat/view.jpg" in text and "- Attached: C:/chat/old.blend" in text
    assert _state(page)["notes"] == 0 and page.locator(".dbl-send").is_hidden()
    assert page.locator("#t").inner_text() == ""


def test_the_picture_with_a_note_shows_the_lit_part_and_the_spot(page) -> None:
    _app(page)
    _open(page, cube_snapshot())
    page.wait_for_function("window.__view.stats().building === 0")
    _drawn(page)
    _click_middle(page)
    size = page.evaluate("""async () => { const i = document.querySelector('.dbl-file img'); await i.decode();
        const c = new OffscreenCanvas(i.naturalWidth, i.naturalHeight).getContext('2d'); c.drawImage(i, 0, 0);
        const d = c.getImageData(0, 0, i.naturalWidth, i.naturalHeight).data, seen = new Set();
        for (let k = 0; k < d.length; k += 40) seen.add((d[k] >> 5) + ',' + (d[k + 1] >> 5) + ',' + (d[k + 2] >> 5));
        return [i.naturalWidth, seen.size]; }""")
    assert size[0] > 300 and size[1] > 4, "a real picture, not one flat color"


def test_several_notes_stay_on_their_parts_and_go_to_the_agent_the_person_picks(page) -> None:
    _app(page)
    _team(page)
    page.wait_for_function("window.__view.stats().building === 0")
    page.locator(".dbl-agent").nth(1).locator(".dbl-go").click()
    page.click(".dbl-tool-comment")
    _click_middle(page)
    page.keyboard.type("wasd: softer seat")  # the box has the keys at once: typing never flies
    assert _state(page)["open"] == "Cube0"
    page.locator(".dbl-agent").nth(2).locator(".dbl-go").click()
    first = page.locator(".dbl-pin").first
    page.wait_for_timeout(200)
    assert first.is_hidden(), "its part is out of sight"
    _click_middle(page)
    page.keyboard.type("darker rim")
    page.keyboard.press("Enter")
    b = page.locator(".dbl-stage").bounding_box()
    page.mouse.click(b["x"] + 12, b["y"] + 40)  # next to the model: a note on the whole of it
    page.keyboard.type("lower it")
    page.keyboard.press("Enter")
    assert page.locator(".dbl-count").inner_text() == "3 notes"
    page.click(".dbl-count")
    rows = page.locator(".dbl-list .dbl-pick")
    assert [r.split("\n")[0] for r in rows.all_inner_texts()] == ["1. wasd: softer seat", "2. darker rim", "3. lower it"]
    rows.nth(0).click()
    page.wait_for_timeout(200)
    assert first.is_visible() and _state(page)["open"] == "Cube0", "the list takes the person to the note"
    page.keyboard.press("Escape")
    assert page.locator(".dbl-panel").is_visible() and page.locator(".dbl-notebox").is_hidden(), "Escape closes the note only"
    page.click(".dbl-to")
    assert page.evaluate("""() => { const bar = document.querySelector('.dbl-bottom'), pin = document.querySelector('.dbl-pin');
        return Boolean(pin.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING); }"""), "menus cover the pins"
    assert [r.split("\n")[0] for r in rows.all_inner_texts()] == ["Hypercar", "Interior ducky", "Seat <b>ducky", "Wheel ducky"]
    rows.nth(1).click()
    page.evaluate("window.answer = {queued: true}")
    page.click(".dbl-go-send")
    page.locator(".dbl-said", has_text="Interior ducky is busy and takes it next").wait_for()
    [sent] = page.evaluate("window.sent")
    assert sent[0] == "a" and "of Hypercar" not in sent[1]
    assert "Part `Cube0`, made by Seat <b>ducky" in sent[1] and "3. The whole model" in sent[1]


def test_the_hand_never_selects_a_drag_never_clicks_and_unsent_notes_are_kept(page) -> None:
    _app(page)
    _open(page, cube_snapshot())
    page.wait_for_function("window.__view.stats().building === 0")
    page.keyboard.press("h")
    assert page.locator(".dbl-tool-hand").get_attribute("aria-pressed") == "true"
    _click_middle(page)
    assert _state(page)["open"] == ""
    page.keyboard.press("v")
    b = page.locator(".dbl-stage").bounding_box()
    before = _camera(page)
    page.mouse.move(b["x"] + b["width"] / 2, b["y"] + b["height"] / 2)
    page.mouse.down()
    page.mouse.move(b["x"] + b["width"] / 2 + 30, b["y"] + b["height"] / 2, steps=5)
    page.mouse.up()
    assert _state(page)["open"] == "" and _camera(page) != before
    page.keyboard.press("f")
    page.wait_for_timeout(120)
    _click_middle(page)
    page.keyboard.press("Escape")
    assert _state(page)["notes"] == 0, "an empty note leaves nothing behind"
    _click_middle(page)
    page.locator(".dbl-notebox textarea").fill("keep me")
    page.click(".dbl-close")
    page.click(".dbl-pill")
    page.locator(".dbl-send").wait_for()
    page.evaluate("window.answer = {run_id: '', error: 'no such chat'}")
    page.click(".dbl-go-send")
    page.locator(".dbl-said", has_text="Not sent: no such chat").wait_for()
    assert page.locator(".dbl-count").inner_text() == "1 note", "a failed send loses nothing"
    page.click(".dbl-count")
    page.locator(".dbl-list .dbl-ghost").click()
    assert _state(page)["notes"] == 0 and page.locator(".dbl-send").is_hidden()


def test_a_mesh_too_big_for_one_reply_comes_in_pieces(page) -> None:
    snap = cube_snapshot(objects=2)
    mesh = snap["meshes"].pop("mesh:cube")
    raw = b"".join([base64.b64decode(mesh["pos"]), b"".join(struct.pack("<4h", *(c * 258 for c in struct.unpack_from("4b", base64.b64decode(mesh["nor"]), i * 4))) for i in range(24)),
                    base64.b64decode(mesh["idx"])])
    snap["meshes"]["mesh:cube"] = {"verts": 24, "tris": 12, "layers": [], "groups": [[0, 36, 0]], "size": len(raw), "later": True}
    page.evaluate("""([s, raw]) => { window.__calls = []; window.__duckyPluginHost = {forPlugin: () => ({call: async (m, p) => { window.__calls.push([m, p]);
        if (m === 'live_piece') { await new Promise(r => setTimeout(r, 60)); return {ok: true, data: btoa(atob(raw).slice(p.at, p.at + 100))}; }
        return m !== 'live_view' ? {ok: false} : p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }})}; }""", [snap, base64.b64encode(raw).decode()])
    page.evaluate("activity('done')")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().coming === 1")
    page.locator(".dbl-note", has_text="Loading a big model").wait_for()
    page.wait_for_function("window.__view.stats().objects === 2 && window.__view.stats().coming === 0")
    assert [c[1]["at"] for c in page.evaluate("window.__calls") if c[0] == "live_piece"] == list(range(0, len(raw), 100))
    assert page.evaluate("window.__view.parts()") == [{"id": "Cube0", "tris": 12}, {"id": "Cube1", "tris": 12}]


def _graph_snapshot() -> dict:
    """One cube whose color and roughness come from nodes, with one node no view knows."""
    v = lambda k, value, t="VALUE": {"k": k, "v": value, "t": t}  # noqa: E731
    n = lambda k, node, out, t="VALUE": {"k": k, "n": node, "s": out, "t": t}  # noqa: E731
    nodes = [
        {"t": "TEX_COORD", "p": {}, "i": []},
        {"t": "TEX_CHECKER", "p": {}, "i": [n("Vector", 0, "Object", "VECTOR"), v("Color1", [0, 0.8, 0, 1], "RGBA"), v("Color2", [0, 0.8, 0, 1], "RGBA"), v("Scale", 2.0)]},
        {"t": "TEX_NOISE", "p": {"noise_dimensions": "3D", "normalize": True}, "i": [n("Vector", 0, "Object", "VECTOR"), v("Scale", 3.0), v("Detail", 2.0)]},
        {"t": "NEW_IN_BLENDER_9", "p": {}, "i": [n("Value", 2, "Factor")]},
        {"t": "BSDF_PRINCIPLED", "p": {}, "i": [n("Base Color", 1, "Color", "RGBA"), n("Roughness", 3, "Value"), v("Coat Weight", 1.0), v("Coat Roughness", 0.1), v("Coat IOR", 1.5)]}]
    snap = cube_snapshot()
    snap["materials"]["Red"].update(graph={"nodes": nodes, "surface": {"n": 4, "s": "BSDF", "t": "SHADER"}}, images=[], blend=False, cull=False)
    snap["view"] = {"transform": "AgX", "look": "None", "exposure": 0, "gamma": 1}
    return snap


def test_blenders_nodes_become_the_shader_and_the_light_can_be_picked(page) -> None:
    snap = _graph_snapshot()
    page.evaluate("""s => { window.asked = []; window.__duckyPluginHost = {forPlugin: () => ({call: async (m, p) => {
        if (m === 'live_look') { window.asked.push(p.view); return window.asked.length < 2 ? {ok: true, pending: true} : {ok: false, error: 'x'}; }
        return p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }})}; }""", snap)
    page.evaluate("activity('done')")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().exact === 1 && window.__view.stats().building === 0", timeout=60000)
    _drawn(page)
    page.wait_for_timeout(500)
    assert page.evaluate("window.__view.unknown()") == {"Red": ["NEW_IN_BLENDER_9"]}
    shot = base64.b64encode(page.locator(".dbl-stage").screenshot()).decode()
    green = page.evaluate("""async (b64) => { const i = new Image(); i.src = "data:image/png;base64," + b64; await i.decode();
        const c = new OffscreenCanvas(i.width, i.height).getContext("2d"); c.drawImage(i, 0, 0);
        const d = c.getImageData(0, 0, i.width, i.height).data; let n = 0;
        for (let k = 0; k < d.length; k += 4) if (d[k + 1] > d[k] * 1.3 && d[k + 1] > d[k + 2] * 1.3) n++;
        return n / (i.width * i.height); }""", shot)
    assert green > 0.01, green  # the checker's color, not the plain red of the material
    page.wait_for_function("window.asked.length === 2")
    assert page.evaluate("window.asked[0]") == {**snap["view"], "light": "studio"}, "it asks again until Blender made it"
    page.click(".dbl-lamp")
    page.locator(".dbl-lights button", has_text="Sunset").click()
    page.wait_for_function("window.asked.at(-1).light === 'sunset'")
    assert page.locator(".dbl-lights").is_hidden()


def _middle(page, spot: str = "c.width / 2, c.height / 2") -> list[int]:
    """The color on the canvas at a spot (red, green, blue)."""
    shot = base64.b64encode(page.locator(".dbl-stage canvas").screenshot()).decode()
    return page.evaluate("""async ([b64, spot]) => { const i = new Image(); i.src = "data:image/png;base64," + b64; await i.decode();
        const c = new OffscreenCanvas(i.width, i.height), g = c.getContext("2d"); g.drawImage(i, 0, 0);
        const [x, y] = new Function("c", "return [" + spot + "]")(c); return [...g.getImageData(x, y, 1, 1).data].slice(0, 3); }""", [shot, spot])


def test_the_scenes_own_lamps_and_world_light_it(page) -> None:
    snap = _graph_snapshot()
    world = {"color": [0, 0, 0], "images": [], "graph": {"surface": {"n": 1, "s": "Background", "t": "SHADER"}, "nodes": [
        {"t": "TEX_COORD", "p": {}, "i": []},
        {"t": "BACKGROUND", "p": {}, "i": [{"k": "Color", "v": [0, 0, 0.5, 1], "t": "RGBA"}, {"k": "Strength", "v": 1.0, "t": "VALUE"}]}]}}
    lamp = {"id": "Key", "type": "AREA", "power": [4000, 4000, 4000], "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 6, 1], "round": False,
            "size": [3, 3], "diffuse": 1, "shine": 1, "shadow": True, "even": True, "reach": 4000}
    snap |= {"lamps": [lamp], "world": world, "rays": {"thick": 0.2}}
    _open(page, snap)
    page.wait_for_function("window.__view.stats().exact === 1 && window.__view.stats().owed === 0 && window.__view.stats().light === 'scene'", timeout=60000)
    page.evaluate("window.__view.camera([0, 5, 0.01], [0, 0, 0])")
    page.wait_for_timeout(1500)
    lit, back = _middle(page), _middle(page, "3, 3")
    assert back[2] > 90 and max(back[:2]) < back[2] / 2, back  # the world's blue instead of the gray grid
    assert lit[1] > 150, lit
    page.evaluate("s => { s.rev = '1:2'; s.lamps[0].power = [1, 1, 1]; window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", snap)
    page.evaluate("activity('done')")
    page.wait_for_timeout(3000)
    assert _middle(page)[1] < lit[1] - 40, "the lamp was turned down"
    page.click(".dbl-lamp")
    row = page.locator(".dbl-lights button", has_text="Scene")
    assert row.get_attribute("aria-checked") == "true"
    page.locator(".dbl-lights button", has_text="Studio").click()
    page.wait_for_function("window.__view.stats().light === 'studio'")
    for _ in range(40):  # Blender's own light isn't there: the plain one is made only now
        page.wait_for_timeout(500)
        corner = _middle(page, "3, 3")
        if max(corner) - min(corner) < 25:
            break
    assert max(corner) - min(corner) < 25, f"gray again: {corner}"
    page.click(".dbl-lamp")
    row.click()
    page.wait_for_function("window.__view.stats().light === 'scene'")


def test_a_view_nobody_sees_gives_its_memory_back_and_returns_to_the_same_place(page) -> None:
    _open(page, cube_snapshot())
    page.click(".dbl-lamp")
    assert page.locator(".dbl-lights button", has_text="Scene").count() == 1 and page.locator(".dbl-lights button", has_text="Scene").is_hidden(), "no light of its own"
    page.click(".dbl-lamp")
    page.focus(".dbl-stage canvas")
    page.keyboard.down("w")
    page.wait_for_timeout(300)
    page.keyboard.up("w")
    before = _camera(page)
    pane = "document.querySelector('.chat-pane-root').classList"
    page.evaluate(f"{pane}.add('chat-pane-root--hidden')")
    page.wait_for_timeout(2200)  # it looks every 1.5 seconds, and must have seen that nobody is there
    assert page.locator(".dbl-stage canvas").count() == 1, "a short look at another chat costs nothing"
    page.evaluate("() => { const now = Date.now; Date.now = () => now() + 31000; }")
    page.wait_for_function("!document.querySelector('.dbl-stage canvas')")
    asked = page.evaluate("window.__calls.length")
    page.wait_for_timeout(1500)
    assert page.evaluate("window.__calls.length") == asked, "and it asks for nothing"
    page.evaluate(f"{pane}.remove('chat-pane-root--hidden')")
    page.wait_for_function("document.querySelector('.dbl-stage canvas') && window.__view.stats().objects === 1")
    assert _camera(page) == pytest.approx(before, abs=1e-6)


def _plugin():
    """backend/live_view.py itself, without the plugin around it."""
    spec = importlib.util.spec_from_file_location("blender_live_view_for_ui", ROOT / "backend" / "live_view.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _big_team(lv, folder: Path, agents: int, parts: int) -> list[dict]:
    """Runs as they are on disk: every agent a row of cubes, painted by a color layer of half floats. Two still build."""
    cube = cube_snapshot()["meshes"]["mesh:cube"]
    pos, nor, idx = (base64.b64decode(cube[k]) for k in ("pos", "nor", "idx"))
    about = json.dumps({"verts": 24, "tris": 12, "groups": [[0, 36, 0]], "layers": [{"names": [["attr", "Dirt"]], "width": 4, "half": True}]}).encode()
    body = pos + struct.pack("<96h", *(v * 258 for v in struct.unpack("96b", nor))) + idx + struct.pack("<4e", 0.02, 0.5, 0.02, 1) * 24
    paint = {"color": [1, 1, 1], "metal": 0, "rough": 0.9, "alpha": 1, "images": [], "blend": False, "cull": False, "graph": {
        "surface": {"n": 1, "s": "BSDF", "t": "SHADER"}, "nodes": [
            {"t": "ATTRIBUTE", "p": {"attribute_name": "Dirt"}, "i": []},
            {"t": "BSDF_PRINCIPLED", "p": {}, "i": [{"k": "Base Color", "n": 0, "s": "Color", "t": "RGBA"}, {"k": "Roughness", "v": 0.9, "t": "VALUE"}]}]}}
    crew, now = [], time.time()
    for a in range(agents):
        base = folder / f"a{a}"
        (base / "runs").mkdir(parents=True)
        (base / "blobs").mkdir()
        (base / "blobs" / lv._blob_name(f"mesh:cube{a}")).write_bytes(struct.pack("<I", len(about)) + about + body)
        path = base / "runs" / f"{int((now - 60) * 1000)}-{a}.json"
        path.write_text(json.dumps({"rev": 1, "done": a > 1, "script": "kit.py", "materials": {"Paint": paint}, "objects": [
            {"id": f"p{a}_{n}", "mesh": f"mesh:cube{a}", "materials": ["Paint"], "wire": False,
             "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, n * 3, a * 3, 0, 1]} for n in range(parts)]}))
        os.utime(path, (now - a,) * 2)
        crew.append({"chat": f"a{a}", "name": f"Ducky {a}", "base": base, "lead": {"id": "boss", "name": "Boss", "lead": None}})
    return crew


def test_a_team_of_twenty_is_one_quick_scene_in_its_real_colors(page, tmp_path) -> None:
    # Dec 26 2026, 80 agents: minutes to load, everything white, a name tag on every part, and from zero with every opening.
    lv = _plugin()
    crew = _big_team(lv, tmp_path, 20, 25)
    _Handler.rpc = lambda m, p: lv.together(crew, p.get("known"), p["since"], p["lean"]) if m == "live_view" else lv.shapes(crew, p["keys"])
    page.evaluate("""() => { window.__duckyPluginHost = {forPlugin: () => ({call: async (m, p) => { window.__calls.push([m, p]);
        return m === 'live_view' || m === 'live_shapes' ? (await fetch('/rpc', {method: 'POST', body: JSON.stringify([m, p])})).json() : {ok: false}; }})}; }""")
    page.evaluate("activity('look', 'c1', {source: 'headless'})")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects === 500 && window.__view.stats().coming === 0")
    _drawn(page)
    # Who works is in the list, with a cursor; everybody else is one line.
    rows, rest = page.locator(".dbl-agent"), page.locator(".dbl-rest")
    assert rows.locator("b").all_inner_texts() == ["Boss", "Ducky 0", "Ducky 1"] and rest.inner_text() == "▸ 18 not working now"
    assert len(page.evaluate("window.__view.stats().cursors")) == 2
    rest.click()
    assert rows.count() == 21
    rest.click()
    # Its colors are the ones of the layer: green, not the white of numbers read wrong.
    page.wait_for_function("window.__view.stats().exact === 1", timeout=60000)
    page.evaluate("window.__view.camera([36, 6, -29.9], [36, 0, -30])")
    page.wait_for_timeout(1500)
    color = _middle(page)
    assert color[1] > color[0] * 1.3 and color[1] > color[2] * 1.3, color
    # At rest all parts are drawn together, and it looks the same.
    page.wait_for_function("window.__view.stats().together === 500", timeout=60000)
    page.wait_for_timeout(1500)
    assert page.evaluate("window.__view.stats().pages") < 20 and _middle(page) == pytest.approx(color, abs=12)
    # One agent moves one part: that is all that is sent, and only that part leaves the others.
    (path,) = (tmp_path / "a0" / "runs").glob("*.json")
    head = json.loads(path.read_text())
    head["rev"], head["objects"][3]["matrix"][14] = 2, 4
    path.write_text(json.dumps(head))
    page.wait_for_function("window.__view.stats().together === 499")
    page.wait_for_function("window.__view.stats().building === 0")
    assert page.evaluate("window.__view.stats().objects") == 500 and page.evaluate("window.__started.at(-1)") == 1
    asked = [c for c in page.evaluate("window.__calls") if c[0] == "live_view"]
    assert asked[0][1]["since"] == "" and all(c[1]["since"] and "known" not in c[1] for c in asked[1:]), "the whole list goes over once"
    assert len([c for c in page.evaluate("window.__calls") if c[0] == "live_shapes"]) == 1, "many shapes in one reply"
    # Closed and opened again it is there at once: nothing is fetched a second time, and nothing builds itself again.
    page.click(".dbl-close")
    page.evaluate("() => { window.__calls.length = window.__started.length = 0; window.__view = null; }")
    page.click(".dbl-pill")
    page.wait_for_function("window.__view && window.__view.stats().objects === 500")
    assert page.evaluate("window.__started") == [0] and "live_shapes" not in [c[0] for c in page.evaluate("window.__calls")]


def _prefs(page, **prefs) -> None:
    page.evaluate("""p => { const call = window.__duckyPluginHost.forPlugin().call;
        window.__duckyPluginHost = {forPlugin: () => ({call, prefs: {get: () => p}})}; }""", prefs)


def test_the_button_setting_hides_it(page) -> None:
    _prefs(page, live_button=False)
    page.evaluate("activity('start')")
    assert page.locator(".dbl-pill").is_hidden()


def test_it_opens_by_itself_when_asked_to_and_stays_closed_once_closed(page) -> None:
    _prefs(page, live_auto_open=True)
    page.focus("#t")
    page.evaluate("activity('start')")
    page.wait_for_function("window.__view")
    assert page.evaluate("document.activeElement.id") == "t", "typing goes on"
    page.click(".dbl-close")
    page.evaluate("activity('done')")
    page.evaluate("activity('start')")
    assert page.locator(".dbl-panel").is_hidden() and page.locator(".dbl-pill").is_visible()


def _studio_snapshot(*more: dict) -> dict:
    """The cube with real detail, on a floor 60 times its size, and plain parts beside it."""
    snap = cube_snapshot("1:9", objects=2)
    mesh = snap["meshes"]["mesh:cube"]
    idx = base64.b64decode(mesh["idx"])
    snap["meshes"]["mesh:model"] = {**mesh, "tris": 12 * 20, "idx": base64.b64encode(idx * 20).decode(), "groups": [[0, 36 * 20, 0]]}
    snap["objects"][0]["mesh"] = "mesh:model"
    snap["objects"][1]["matrix"] = [60, 0, 0, 0, 0, 60, 0, 0, 0, 0, 0.01, 0, 0, 0, -1, 1]
    snap["objects"] += [{**snap["objects"][1], **row} for row in more]
    return snap


def _away(page) -> float:
    return sum(v * v for v in _camera(page)[:3]) ** 0.5


def test_a_big_plain_studio_around_the_model_does_not_shrink_it(page) -> None:
    _open(page, _studio_snapshot())
    assert _away(page) < 10, "the floor alone would put it 100 away"


def test_plain_parts_beside_a_detailed_one_are_the_model_too(page) -> None:
    """A street: one round lamp, and a bench of boxes on the same floor."""
    _open(page, _studio_snapshot({"id": "Bench", "matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 24, 0, 0, 1]}))
    assert 20 < _away(page) < 60, "back far enough for both, not for the floor"


def test_bigger_and_unload(page) -> None:
    _open(page, cube_snapshot())
    small = page.locator(".dbl-panel").bounding_box()
    page.click(".dbl-grow")
    assert page.locator(".dbl-panel").bounding_box()["height"] > small["height"]
    page.keyboard.press("Escape")
    assert page.locator(".dbl-panel").bounding_box()["height"] == small["height"]
    page.evaluate("window.__duckyPluginBootCleanups.blender()")
    assert page.locator(".dbl-root").count() == 0
    page.evaluate("activity('done')")
    assert page.locator(".dbl-root").count() == 0


def _two(page) -> None:
    """Both plugins have a button over the chat."""
    page.add_script_tag(url="/other/boot.js?t=1")
    page.evaluate("""() => { window.asked = [];
        window.__duckyPluginHost = {forPlugin: (id) => ({call: async (m, p) => { window.asked.push([id, m, p]);
          return m === 'live_view' ? window.__reply(p) : {ok: false}; }})};
        window.other = (phase, extra = {}) => window.__uefnPanelPush({type: 'other_activity', plugin_id: 'other', conv_id: 'c1', phase, summary: '', at: Date.now(), ...extra}); }""")
    page.evaluate("s => { window.__reply = (p) => p.since === s.rev ? {ok: true, same: true, rev: s.rev} : s; }", cube_snapshot())
    page.evaluate("activity('done'), other('start')")
    page.locator(".dbl-dock[data-brand=other]").wait_for()
    page.wait_for_timeout(600)


def test_two_plugins_have_their_buttons_side_by_side(page) -> None:
    page.evaluate("activity('done')")
    mine, theirs = page.locator(".dbl-dock[data-brand=blender]"), page.locator(".dbl-dock[data-brand=other]")
    mine.wait_for()
    alone = mine.bounding_box()
    _two(page)
    a, b = mine.bounding_box(), theirs.bounding_box()
    assert a == alone, "Blender's button stays where it was"
    assert b["x"] + b["width"] <= a["x"] and b["y"] == a["y"]
    assert mine.inner_text() == "Watch in 3D" and theirs.inner_text() == "Watch Other in 3D"
    assert "is-running" in theirs.locator(".dbl-pill").get_attribute("class") and "is-running" not in mine.locator(".dbl-pill").get_attribute("class")
    page.evaluate("other('done')")
    assert "is-running" not in theirs.locator(".dbl-pill").get_attribute("class")
    page.set_viewport_size({"width": 340, "height": 800})  # a narrow chat has no room for two in a row
    page.wait_for_timeout(600)
    a, b = mine.bounding_box(), theirs.bounding_box()
    assert b["y"] + b["height"] <= a["y"] and b["x"] >= 0 and a["x"] >= 0
    page.set_viewport_size({"width": 1100, "height": 800})
    theirs.locator(".dbl-off").click()
    page.wait_for_timeout(400)
    assert theirs.is_hidden() and mine.is_visible()
    assert page.evaluate("[Object.values(JSON.parse(localStorage['uefn-ducky-blender-live']))[0].closed, Object.values(JSON.parse(localStorage['uefn-ducky-other-live']))[0].closed]") == [False, True]


def test_each_command_opens_only_its_own_view(page) -> None:
    _two(page)
    box = page.locator("#t")
    mine, theirs = page.get_by_label("Blender live view"), page.get_by_label("Other live view")
    box.fill("/other watch")
    box.press("Enter")
    theirs.wait_for()
    theirs.locator("canvas").wait_for()
    page.wait_for_timeout(600)
    assert mine.is_hidden() and page.locator("canvas").count() == 1 and page.evaluate("window.__view") is None, "the other plugin's own 3D view"
    assert page.locator(".dbl-dock:visible").count() == 0, "no button lies over the open view"
    asked = [c for c in page.evaluate("window.asked") if c[1] == "live_view"]
    assert {c[0] for c in asked} == {"other"} and {(c[2]["source"], c[2]["chat"]) for c in asked} == {("headless", "c1")}, "it has no open program to ask"
    # The other command takes its place, and the unload of one leaves the other alone.
    box.fill("/blender watch")
    box.press("Enter")
    mine.wait_for()
    page.wait_for_function("window.__view && window.__view.stats().objects === 1")
    assert theirs.is_hidden() and page.locator("canvas").count() == 1
    page.evaluate("window.__duckyPluginBootCleanups.other()")
    assert page.locator(".dbl-root").count() == 1 and mine.is_visible()
    assert page.evaluate("[typeof window.__duckyOtherView, typeof window.__duckyBlenderView]") == ["undefined", "object"]
    page.evaluate("activity('done')")
    assert page.evaluate("window.__pushes.at(-1)") == "blender_activity", "every push still reaches the app"


def test_a_part_says_which_tool_made_it(page) -> None:
    snap = cube_snapshot(objects=2)
    snap["objects"][1]["tool"] = "Bob"
    _open(page, snap)
    assert page.evaluate("window.__view.parts()") == [{"id": "Cube0", "tris": 12}, {"id": "Cube1", "tris": 12, "tool": "Bob"}]


def test_the_scripts_have_the_brand_of_the_bundle() -> None:
    assert json.loads(BOOT_BRAND.search((ROOT / "ui" / "boot.js").read_text(encoding="utf-8"))[1]) == BRAND
    tab = re.search(r"var BRAND = \{(.*?)\};", (ROOT / "ui" / "studio.js").read_text(encoding="utf-8"))[1]
    assert dict(re.findall(r'(\w+): "([^"]*)"', tab)) == {k: BRAND[k] for k in ("global", "notes", "team")}
    assert BRAND["global"] in (ROOT / "ui" / "viewer.min.js").read_text(encoding="utf-8")


def test_manifest_loads_the_boot_script() -> None:
    boots = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))["contributes"]["shell.boot"]
    assert [b["entry"] for b in boots] == ["ui/boot.js"] and (ROOT / "ui" / "viewer.min.js").is_file()
