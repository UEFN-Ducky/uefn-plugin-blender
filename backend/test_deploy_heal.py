"""Deploy stamp + locked socket + untitled-relaunch rules. No Blender required."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend import _host_port  # noqa: E402
from backend.connection import DEFAULT_HOST, DEFAULT_PORT  # noqa: E402
from backend.deploy_addon import deploy_addon, is_plain_gui_launch, source_stamp  # noqa: E402


def test_host_port_are_locked() -> None:
    assert _host_port() == (DEFAULT_HOST, DEFAULT_PORT) == ("localhost", 9876)


def test_plugin_json_has_no_host_port_settings() -> None:
    spec = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
    contrib = spec.get("contributes") or {}
    settings = json.dumps([contrib["settings.tabs"], contrib["settings.sections"]]).lower()
    assert "host" not in settings and "port" not in settings.replace("export", "")
    blob = json.dumps(contrib)
    assert '"id": "host"' not in blob
    assert '"id": "port"' not in blob


def test_win_no_window_kwargs_hides_console() -> None:
    from backend.deploy_addon import _win_no_window_kwargs

    kw = _win_no_window_kwargs()
    if sys.platform == "win32":
        import subprocess

        assert kw.get("creationflags") == getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        assert kw.get("startupinfo") is not None
    else:
        assert kw == {}


def test_plain_gui_launch_rules() -> None:
    exe = r'"C:\Program Files\Blender Foundation\Blender 5.2\blender.exe"'
    assert is_plain_gui_launch(exe)
    assert not is_plain_gui_launch(exe + " C:\\isle.blend")
    assert not is_plain_gui_launch(exe + " --background")
    assert not is_plain_gui_launch(exe + " --python C:\\x.py")
    assert not is_plain_gui_launch("")


def test_second_deploy_is_unchanged() -> None:
    import tempfile

    stamp = source_stamp(ROOT)
    with tempfile.TemporaryDirectory() as tmp:
        ver = Path(tmp) / "5.2"
        ver.mkdir()
        first = deploy_addon(root=ROOT, roots=[ver])
        assert first["ok"] is True, first
        assert stamp
        second = deploy_addon(root=ROOT, roots=[ver])
        assert str(ver) in (second.get("unchanged") or []), second


def test_the_newest_installed_blender_is_found() -> None:
    import tempfile

    from backend.deploy_addon import installed_blender_exe

    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp) / "Blender Foundation"
        for name in ("Blender 4.5", "Blender 5.1", "Blender 5.2", "Blender 5.3"):
            (base / name).mkdir(parents=True)
            if name != "Blender 5.3":
                (base / name / "blender.exe").write_text("", encoding="utf-8")
        assert installed_blender_exe([base]) == str(base / "Blender 5.2" / "blender.exe")
        assert installed_blender_exe([Path(tmp) / "nothing"]) == ""


def test_no_blender_running_starts_one(monkeypatch) -> None:
    from backend import deploy_addon as da

    started: list[list[str]] = []
    monkeypatch.setattr(da, "list_blender_processes", lambda: [])
    monkeypatch.setattr(da, "installed_blender_exe", lambda: "C:/B/Blender 5.2/blender.exe")
    monkeypatch.setattr(da.subprocess, "Popen", lambda cmd, **kw: started.append(cmd))
    out = da.relaunch_plain_gui_blender()
    assert out["started"] is True and started == [["C:/B/Blender 5.2/blender.exe"]]

    monkeypatch.setattr(da, "list_blender_processes", lambda: [{"pid": 1, "cmd": '"C:/B/blender.exe" C:/isle.blend'}])
    started.clear()
    out = da.relaunch_plain_gui_blender()
    assert out["relaunched"] is False and started == []


def test_ducky_starting_never_opens_or_restarts_blender(monkeypatch) -> None:
    """Oct 18 2026: every Ducky launch opened Blender (the startup heal started one)."""
    import inspect

    import backend
    from backend import deploy_addon as da

    started: list[list[str]] = []
    monkeypatch.setattr(da, "deploy_addon", lambda **kw: {"ok": True})
    monkeypatch.setattr(da, "port_open", lambda *a, **kw: False)
    monkeypatch.setattr(da, "list_blender_processes", lambda: [])
    monkeypatch.setattr(da, "installed_blender_exe", lambda: "C:/B/Blender 5.2/blender.exe")
    monkeypatch.setattr(da.subprocess, "Popen", lambda cmd, **kw: started.append(cmd))
    monkeypatch.setattr(da, "_terminate", lambda pid, grace=5.0: started.append(["kill", str(pid)]))
    out = da.ensure_live(start=False)
    assert out["online"] is False and out["relaunch"] is None and started == []
    # An untitled Blender without the add-on is left alone at start-up too.
    monkeypatch.setattr(da, "list_blender_processes", lambda: [{"pid": 7, "cmd": '"C:/B/blender.exe"', "age": 999}])
    assert da.ensure_live(start=False)["relaunch"] is None and started == []
    # The startup hook asks for a deploy only.
    assert "ensure_live(start=False)" in inspect.getsource(backend.register)


def test_agents_open_blender_only_when_told_to(monkeypatch, tmp_path) -> None:
    """Dec 25 2026: agents opened Blender for every job; the default is headless."""
    import json

    import backend

    tools: dict = {}

    class Api:
        connection = None
        tool = staticmethod(lambda name="", **_kw: lambda fn: tools.setdefault(name, fn))
        register_panel_rpc = staticmethod(lambda *_a: None)
        local_dir = staticmethod(lambda _name="": str(tmp_path))
        log = staticmethod(lambda _msg: None)

    def nobody(*_a, **_kw):
        raise ConnectionError("no open Blender")

    asked: list[bool] = []
    monkeypatch.setattr(backend, "ensure_live", lambda start=True, **_kw: asked.append(start) or {"ok": True})
    monkeypatch.setattr(backend, "_find_headless_runs", lambda: None)
    monkeypatch.setattr(backend, "_execute", nobody)
    monkeypatch.setattr(backend, "installed_blender_exe", lambda: "C:/B/blender.exe")
    monkeypatch.setattr(backend, "run_headless", lambda code: {"doc": "IDENT" not in code})
    monkeypatch.setattr(backend.threading.Thread, "start", lambda self: None)
    backend.register(Api())
    told = json.loads(tools["blender_status"]())
    tools["blender_redeploy_addon"]()
    assert asked == [False, False]
    assert told["connected"] is False and told["blender_exe"] == "C:/B/blender.exe" and "headless" in told["hint"]
    tools["blender_status"](open_blender=True)
    assert asked[-1] is True
    # Looking up bpy needs no open Blender either.
    assert json.loads(tools["blender_get_python_api_docs"]("bpy.types.Mesh")) == {"doc": True}


def _mac_app(base: Path, name: str, version: str) -> Path:
    import plistlib

    exe = base / name / "Contents" / "MacOS" / "Blender"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"\xcf\xfa\xed\xfe")
    with open(base / name / "Contents" / "Info.plist", "wb") as fh:
        plistlib.dump({"CFBundleShortVersionString": version}, fh)
    return exe


def test_mac_finds_the_newest_blender_app(monkeypatch, tmp_path) -> None:
    from backend import deploy_addon as da

    monkeypatch.setattr(da.sys, "platform", "darwin")
    _mac_app(tmp_path, "Blender 4.5.app", "4.5.3")
    newest = _mac_app(tmp_path, "Blender.app", "5.2.0")
    _mac_app(tmp_path, "Blender 5.1.app", "5.1.1")
    assert da.installed_blender_exe([tmp_path]) == str(newest)
    assert da.installed_blender_exe([tmp_path / "nothing"]) == ""


def test_mac_addons_go_to_application_support(monkeypatch, tmp_path) -> None:
    from backend import deploy_addon as da

    monkeypatch.setattr(da.sys, "platform", "darwin")
    monkeypatch.setattr(da.Path, "home", classmethod(lambda cls: tmp_path))
    (tmp_path / "Library" / "Application Support" / "Blender" / "5.2").mkdir(parents=True)
    roots = da.blender_user_roots()
    assert roots == [tmp_path / "Library" / "Application Support" / "Blender" / "5.2"]
    out = deploy_addon(root=ROOT, roots=roots)
    assert out["ok"] is True, out
    assert (roots[0] / "extensions" / "user_default" / "mcp" / "blender_manifest.toml").is_file()


def test_mac_process_list_from_ps(monkeypatch) -> None:
    """macOS: Blender rows from ps, so an open Blender is restarted, never a second one started."""
    from backend import deploy_addon as da

    ps = ("  101 01:02:03 /Applications/Blender.app/Contents/MacOS/Blender\n"
          "  102    00:05 /Applications/My Apps/Blender.app/Contents/MacOS/Blender /Users/me/isle.blend\n"
          "  103 2-00:00:01 /usr/bin/python3 blender_helper.py\n")
    rows = da._mac_blender_procs(ps)
    assert [r["pid"] for r in rows] == [101, 102]
    assert rows[0]["exe"] == "/Applications/Blender.app/Contents/MacOS/Blender" and rows[0]["age"] == 3723.0
    assert rows[1]["exe"] == "/Applications/My Apps/Blender.app/Contents/MacOS/Blender"
    assert is_plain_gui_launch(rows[0]["cmd"]) and not is_plain_gui_launch(rows[1]["cmd"])
    assert da._etime_s("2-00:00:01") == 172801.0
    monkeypatch.setattr(da.sys, "platform", "darwin")
    monkeypatch.setattr(da, "_mac_blender_procs", lambda: rows)
    assert da.list_blender_processes() == rows


if __name__ == "__main__":
    test_host_port_are_locked()
    test_plugin_json_has_no_host_port_settings()
    test_win_no_window_kwargs_hides_console()
    test_plain_gui_launch_rules()
    test_second_deploy_is_unchanged()
    print("test_deploy_heal.py ok")
