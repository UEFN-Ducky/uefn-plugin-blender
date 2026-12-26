"""The Blender tab in a real (headless) browser: the shipped page in a sandboxed iframe like the
app's, with a stand-in for the app's side of the bridge."""

from __future__ import annotations

import functools
import http.server
import json
import threading
import time
from pathlib import Path

import pytest
from test_live_view_ui import ROOT, cube_snapshot

VARS = {"bg": "#15161a", "card": "#1e2026", "fg": "#eee", "fg-dim": "#aab", "muted": "#778", "border": "#333845",
        "border-focus": "#6af", "accent": "#6af", "green": "#4c8", "radius-sm": "8px", "tab-active": "#2a2d36"}
KIT = "for (const [k, v] of Object.entries(%s)) document.documentElement.style.setProperty('--' + k, v);" % json.dumps(VARS)
HOST = """<!doctype html><style>html,body{margin:0;height:100%}iframe{border:0;width:100vw;height:100vh;display:block}</style>
<iframe id="f" sandbox="allow-scripts" src="/plugin-ui/blender/ui/index.html"></iframe><script>
window.calls = []; window.replies = {}; window.confirmed = true;
addEventListener("message", async (e) => {
  const d = e.data; if (!d || d.channel !== "uefn-plugin-ui" || !d.id) return;
  let result = {};
  if (d.method === "plugin.call") {
    window.calls.push([d.params.method, d.params.params]);
    const r = window.replies[d.params.method];
    result = typeof r === "function" ? r(d.params.params) : r || {ok: true};
  } else if (d.method === "ui.confirm") { window.calls.push(["confirm", d.params]); result = {confirmed: window.confirmed}; }
  e.source.postMessage({channel: d.channel, id: d.id, ok: true, result}, "*");
});
window.push = (event) => document.getElementById("f").contentWindow.postMessage({channel: "uefn-plugin-ui", event}, "*");
</script>"""


class Handler(http.server.SimpleHTTPRequestHandler):
    kit = KIT

    def do_GET(self) -> None:
        if self.path.startswith("/plugin-ui/blender/"):
            self.path = self.path.removeprefix("/plugin-ui/blender")
            return super().do_GET()
        body, kind = {"/": (HOST, "text/html"), "/plugin-ui/_kit/ducky.js": (self.kit, "text/javascript")}.get(self.path, ("", "text/plain"))
        self.send_response(200 if body else 404)
        self.send_header("Content-Type", kind + "; charset=utf-8")
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args: object) -> None:
        return


def studio_state(**more) -> dict:
    now = int(time.time() * 1000)
    return {"ok": True, "online": False, "detail": "", "runs": [], "files": [
        {"path": "C:\\out\\car <1>.blend", "name": "car <1>.blend", "kind": "blend", "size": 5_000_000, "at": now, "chat": "c1"},
        {"path": "C:\\out\\car.fbx", "name": "car.fbx", "kind": "fbx", "size": 900, "at": now, "chat": "c1"}], **more}


def run_row(chat: str = "c1", **more) -> dict:
    return {"chat": chat, "title": f"Car {chat}", "script": "car.py", "at": int(time.time() * 1000), "parts": 2,
            "running": True, "pid": 41, **more}


@pytest.fixture()
def tab():
    sync_api = pytest.importorskip("playwright.sync_api")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_api.sync_playwright() as pw:
            try:
                browser = pw.chromium.launch(channel="msedge", args=["--enable-unsafe-swiftshader"])
            except sync_api.Error:
                pytest.skip("no Microsoft Edge")
            errors: list[str] = []

            def open_tab(state: dict, snap: dict | None = None):
                page = browser.new_page(viewport={"width": 1200, "height": 760})
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.route("**/plugin-ui/blender/ui/index.html", lambda r: (page.evaluate(
                    """([s, snap]) => { window.replies.studio = () => window.state || s;
                    window.replies.live_view = (p) => !snap ? {ok: false, offline: true, error: "Blender isn't open"}
                      : p.since === snap.rev ? {ok: true, same: true, rev: snap.rev} : snap; }""", [state, snap]), r.continue_()))
                page.goto(f"http://127.0.0.1:{server.server_address[1]}/")
                frame = page.frame_locator("#f")
                frame.locator("#builds [data-key]").first.wait_for()
                return page, frame

            yield open_tab
            assert errors == []
            browser.close()
    finally:
        server.shutdown()


def _calls(page, name: str) -> list:
    return [c[1] for c in page.evaluate("window.calls") if c[0] == name]


def test_a_running_build_opens_by_itself_with_its_parts(tab) -> None:
    page, f = tab(studio_state(runs=[run_row(), run_row("c2", running=False)]), cube_snapshot(objects=3))
    f.locator("#parts [data-key='Cube2']").wait_for()
    asked = _calls(page, "live_view")[0]
    assert (asked["source"], asked["chat"]) == ("headless", "c1")
    assert f.locator("#title").inner_text() == "Car c1" and "Building" in f.locator("#status").inner_text()
    assert f.locator("#builds [data-key]").count() == 3 and f.locator("#stage canvas").count() == 1
    assert f.locator("#parts-title").inner_text().lower() == "parts · 3"
    f.locator("#parts [data-key='Cube2']").click()  # flies there and builds it again

    # The person's own pick stays, even when another run is live.
    f.locator("#builds [data-key='run:c2']").click()
    page.wait_for_timeout(3500)
    assert f.locator("#title").inner_text() == "Car c2" and f.locator("#stop").is_hidden()
    assert _calls(page, "live_view")[-1]["chat"] == "c2" and f.locator("#stage canvas").count() == 1


def test_a_team_is_one_build_and_its_scene_never_starts_over(tab) -> None:
    # Dec 26 2026: 80 agents were 80 rows, and every press loaded the scene they share from zero.
    team = run_row(chats=["c1", "c2", "c3"], agents=3, live=2, item="City")
    page, f = tab(studio_state(runs=[team, run_row("c9", running=False)]), cube_snapshot(objects=3))
    f.locator("#parts [data-key='Cube2']").wait_for()
    rows = f.locator("#builds [data-key]")
    assert rows.count() == 3 and rows.nth(0).locator(".row__text span").inner_text() == "City · 3 agents · 2 building · 2 parts"
    assert f.locator("#stop").is_hidden(), "nobody could tell which of them it ends"
    f.locator("#stage canvas").evaluate("n => { n.dataset.mine = 'yes'; }")
    rows.nth(0).click()
    # Another of them builds last now: still the same row and the same view.
    page.evaluate("s => { window.state = s; }", studio_state(runs=[{**team, "chat": "c2", "title": "Car c1"}]))
    page.wait_for_timeout(3500)
    assert rows.count() == 2 and rows.nth(0).get_attribute("aria-current") == "page"
    assert f.locator("#stage canvas").get_attribute("data-mine") == "yes"


def test_files_open_or_show_and_names_are_escaped(tab) -> None:
    page, f = tab(studio_state())
    assert f.locator("#files b").all_inner_texts() == ["car <1>.blend", "car.fbx"]
    f.locator("#files .dk-nav-item").nth(0).click()
    f.locator("#files .dk-nav-item").nth(1).click()
    page.wait_for_timeout(200)
    assert _calls(page, "studio_open_file") == [{"path": "C:\\out\\car <1>.blend"}]
    assert _calls(page, "studio_show_file") == [{"path": "C:\\out\\car.fbx"}]


def test_a_closed_blender_can_be_started_and_an_open_one_saved(tab) -> None:
    page, f = tab(studio_state())
    f.locator("#note .dk-empty__title", has_text="Blender isn't open").wait_for()
    page.evaluate("window.replies.studio_start = {ok: false, error: 'Blender is open but not connected yet'}")
    f.locator("#start").click()
    f.locator("#error", has_text="not connected yet").wait_for()
    page.evaluate("s => { window.state = s; window.replies.studio_save = {ok: true, path: 'C:\\\\d\\\\scene-1.blend', files: s.files}; }",
                  studio_state(online=True))
    f.locator("#save").wait_for(timeout=6000)
    f.locator("#save").click()
    f.locator("#status", has_text="Saved scene-1.blend").wait_for()


def test_stopping_a_run_asks_first(tab) -> None:
    page, f = tab(studio_state(runs=[run_row()]), cube_snapshot())
    page.evaluate("window.confirmed = false")
    f.locator("#stop").click()
    page.wait_for_timeout(200)
    assert _calls(page, "confirm") and _calls(page, "studio_stop") == []
    page.evaluate("window.confirmed = true")
    f.locator("#stop").click()
    page.wait_for_timeout(200)
    assert _calls(page, "studio_stop") == [{"chat": "c1", "pid": 41}]


def test_notes_from_the_tab_go_out_through_the_apps_own_window(tab) -> None:
    page, f = tab(studio_state(runs=[run_row(item="Hypercar")]), cube_snapshot())
    page.evaluate("""() => { window.sent = [];
        window.pywebview = {api: {save_chat_file: async (c, n) => ({ok: true, path: 'C:/chat/' + n}),
          send_message: async (...a) => { window.sent.push(a); return {run_id: 'r'}; }}}; }""")
    page.add_script_tag(path=str(ROOT / "ui" / "boot.js"))
    f.locator("#parts [data-key='Cube0']").wait_for()
    page.wait_for_timeout(1500)
    f.locator("#stage canvas").click()  # scrolls to it: the stand-in page has no layout of its own
    f.locator(".dbl-notebox textarea").fill("rounder")
    f.locator(".dbl-go-send").click()
    f.locator(".dbl-said", has_text="Sent to Car c1").wait_for()
    [sent] = page.evaluate("window.sent")
    assert sent[0] == "c1" and "of Hypercar" in sent[1] and "rounder" in sent[1] and "C:/chat/view.jpg" in sent[1]


def test_the_tab_lists_the_whole_team_with_its_helpers(tab) -> None:
    page, f = tab(studio_state(runs=[run_row(item="Hypercar")]), cube_snapshot())
    page.evaluate("""() => { window.pywebview = {api: {list_running_agents: async () => ['e'],
          list_helpers: async () => ({e: [{id: 'h', task: 'V10 sizes', state: 'working'}]})}};
        window.replies.live_team = (p) => ({ok: true, team: [{id: 'c1', name: 'Car', active: false, lead: null},
          {id: 'e', name: 'Engine', active: p.running.includes('e'), lead: {id: 'c1', name: 'Car', lead: null}}]}); }""")
    page.add_script_tag(path=str(ROOT / "ui" / "boot.js"))
    f.locator(".dbl-agent", has_text="V10 sizes").wait_for(timeout=8000)
    assert f.locator(".dbl-agent b").all_inner_texts() == ["Car", "Engine", "V10 sizes"]


def test_the_plugin_is_listed_with_a_tab_a_button_and_its_page() -> None:
    contributes = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))["contributes"]
    assert contributes["settings.tabs"][0]["ui"] == contributes["header.buttons"][0]["action"] == "panel:studio"
    assert (ROOT / contributes["ui.panels"][0]["entry"]).is_file() and Path(ROOT / "assets/icon.png").is_file()
