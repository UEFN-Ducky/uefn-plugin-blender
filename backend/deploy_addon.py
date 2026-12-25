"""Deploy the vendored official Blender MCP add-on into Blender 5.1+ user folders.

Layout written per Blender version root (``%APPDATA%/Blender Foundation/Blender/5.1``):

    extensions/user_default/mcp/         ← assets/mcp (GPL, untouched)
    scripts/startup/uefn_ducky_blender_mcp.py  ← enables online access + add-on

Older Blender versions are skipped: the add-on needs 5.1 (see blender_manifest.toml).

Socket is locked to localhost:9876 — no user-facing host/port.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

PLUGIN_ID = "blender"
ADDON_ID = "mcp"
MIN_BLENDER = "5.1"
STARTUP_NAME = "uefn_ducky_blender_mcp.py"
STAMP_NAME = "uefn_ducky_blender_mcp.stamp"
LIVE_NAME = "uefn_ducky_live.py"  # shows headless runs in the app's live view
_LEGACY_ADDON = "blendermcp"
_LEGACY_STARTUP = "uefn_ducky_blendermcp.py"
LOCKED_HOST = "localhost"
LOCKED_PORT = 9876
_SKIP_LAUNCH_FLAGS = ("--background", "-b", "--python", "--command", "--factory-startup")


def plugin_root() -> Path:
    """Installed plugin root (AppData) or repo package root during develop."""
    try:
        try:
            from backend.plugin_api import appdata_uefn_plugins_dir
        except ImportError:  # app older than backend.plugin_api
            from backend.uefn_plugins.store import appdata_uefn_plugins_dir

        installed = appdata_uefn_plugins_dir() / PLUGIN_ID
        if (installed / "assets" / ADDON_ID).is_dir():
            return installed
    except Exception:
        pass
    return Path(__file__).resolve().parents[1]


def blender_user_roots() -> list[Path]:
    """All Blender Foundation/<version> user config roots on this machine."""
    roots: list[Path] = []
    candidates: list[Path] = []
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA") or ""
        if appdata:
            candidates.append(Path(appdata) / "Blender Foundation" / "Blender")
    elif sys.platform == "darwin":
        candidates.append(Path.home() / "Library" / "Application Support" / "Blender")
    else:
        candidates.append(Path.home() / ".config" / "blender")

    for base in candidates:
        if not base.is_dir():
            continue
        for child in sorted(base.iterdir()):
            if child.is_dir() and not child.name.startswith("."):
                roots.append(child)
    return roots


def _version_ok(root: Path) -> bool:
    try:
        major, minor = (int(x) for x in root.name.split(".")[:2])
    except ValueError:
        return False
    need_major, need_minor = (int(x) for x in MIN_BLENDER.split("."))
    return (major, minor) >= (need_major, need_minor)


def _copy_tree(src: Path, dest: Path) -> None:
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest)


def needs_upgrade_warning(roots: list[Path] | None = None) -> str:
    """Loud warning when no Blender >= 5.1 user folder exists."""
    versions = list(roots) if roots is not None else blender_user_roots()
    if any(_version_ok(p) for p in versions):
        return ""
    old = [p.name for p in versions]
    if old:
        return (
            f"WARNING: Blender {', '.join(old)} found — this plugin needs Blender "
            f"{MIN_BLENDER}+. 4.x cannot run the official MCP add-on. Install 5.1 "
            "from blender.org, open it once — applies on next start."
        )
    return (
        f"WARNING: this plugin needs Blender {MIN_BLENDER}+. Install it from blender.org, "
        "open it once — applies on next start."
    )


def _remove_legacy(ver_root: Path) -> None:
    """Old community add-on listened on the same port — take it off disk."""
    shutil.rmtree(ver_root / "scripts" / "addons" / _LEGACY_ADDON, ignore_errors=True)
    try:
        (ver_root / "scripts" / "startup" / _LEGACY_STARTUP).unlink()
    except OSError:
        pass


def _legacy_present(ver_root: Path) -> bool:
    return (ver_root / "scripts" / "addons" / _LEGACY_ADDON).exists() or (
        ver_root / "scripts" / "startup" / _LEGACY_STARTUP
    ).exists()


def source_stamp(root: Path) -> str:
    addon = root / "assets" / ADDON_ID / "blender_manifest.toml"
    h = hashlib.sha256()
    for path in (addon, *(root / "assets" / "startup" / name for name in (STARTUP_NAME, LIVE_NAME))):
        h.update(path.read_bytes() if path.is_file() else b"")
    return h.hexdigest()[:16]


def _stamp_path(ver_root: Path) -> Path:
    return ver_root / "scripts" / "startup" / STAMP_NAME


def deploy_current(ver_root: Path, stamp: str) -> bool:
    addon = ver_root / "extensions" / "user_default" / ADDON_ID / "blender_manifest.toml"
    startup = ver_root / "scripts" / "startup" / STARTUP_NAME
    try:
        return addon.is_file() and startup.is_file() and _stamp_path(ver_root).read_text(encoding="utf-8") == stamp
    except OSError:
        return False


def port_open(host: str = LOCKED_HOST, port: int = LOCKED_PORT, timeout: float = 0.3) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect((host, port))
        return True
    except OSError:
        return False
    finally:
        try:
            sock.close()
        except OSError:
            pass


def wait_port(host: str = LOCKED_HOST, port: int = LOCKED_PORT, timeout: float = 15.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if port_open(host, port):
            return True
        time.sleep(0.4)
    return False


def is_plain_gui_launch(cmdline: str) -> bool:
    """True when Blender was opened as a normal GUI with no file — safe to relaunch."""
    if not cmdline or not cmdline.strip():
        return False
    try:
        import shlex

        parts = shlex.split(cmdline, posix=os.name != "nt")
    except ValueError:
        parts = cmdline.split()
    args = parts[1:] if parts else []
    for raw in args:
        low = raw.lower()
        if low in _SKIP_LAUNCH_FLAGS or low.startswith("--python") or low.startswith("--command"):
            return False
        if low.endswith(".blend") or low.endswith(".blend1"):
            return False
    return True


def _win_no_window_kwargs() -> dict[str, Any]:
    """Keep console helpers (powershell/taskkill) from flashing a window."""
    if sys.platform != "win32":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        "startupinfo": si,
    }


def _win_exe_running(exe_name: str) -> bool:
    """True when *exe_name* is in the process list. True on snapshot failure so CIM still runs."""
    if sys.platform != "win32":
        return False
    import ctypes
    from ctypes import wintypes

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", ctypes.c_wchar * 260),
        ]

    kernel32 = ctypes.windll.kernel32
    snap = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    if snap in (-1, ctypes.c_void_p(-1).value):
        return True
    want = exe_name.lower()
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            if entry.szExeFile.lower() == want:
                return True
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
        return False
    finally:
        kernel32.CloseHandle(snap)


def _win_blender_procs() -> list[dict[str, Any]]:
    # ponytail: skip CIM when no blender.exe (every Ducky boot). CIM still needed for CommandLine.
    if not _win_exe_running("blender.exe"):
        return []
    r = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-WindowStyle",
            "Hidden",
            "-Command",
            "Get-CimInstance Win32_Process -Filter \"Name='blender.exe'\" "
            "| Select-Object ProcessId,ExecutablePath,CommandLine,"
            "@{n='Age';e={[int]((Get-Date) - $_.CreationDate).TotalSeconds}} | ConvertTo-Json -Compress",
        ],
        capture_output=True,
        text=True,
        timeout=8,
        **_win_no_window_kwargs(),
    )
    text = (r.stdout or "").strip()
    if not text:
        return []
    import json

    data = json.loads(text)
    rows = data if isinstance(data, list) else [data]
    out: list[dict[str, Any]] = []
    for row in rows:
        pid = int(row.get("ProcessId") or 0)
        if not pid:
            continue
        out.append(
            {
                "pid": pid,
                "exe": str(row.get("ExecutablePath") or ""),
                "cmd": str(row.get("CommandLine") or ""),
                "age": float(row.get("Age") or 0),
            }
        )
    return out


def _linux_blender_procs(proc: Path = Path("/proc")) -> list[dict[str, Any]]:
    """Blender processes from /proc (comm ``blender``), same rows as the Windows list."""
    import shlex

    try:
        uptime = float((proc / "uptime").read_text().split()[0])
        tick = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
        entries = list(proc.iterdir())
    except (OSError, ValueError):
        return []
    out: list[dict[str, Any]] = []
    for d in entries:
        if not d.name.isdigit():
            continue
        try:
            if (d / "comm").read_text().strip() != "blender":
                continue
            argv = [a.decode("utf-8", "replace") for a in (d / "cmdline").read_bytes().split(b"\0") if a]
            # Field 22 of stat is the start time in clock ticks after boot (after the "(comm)" field).
            start = int((d / "stat").read_text().rsplit(")", 1)[1].split()[19]) / tick
            try:
                exe = os.readlink(d / "exe")
            except OSError:
                exe = argv[0] if argv else ""
        except (OSError, ValueError, IndexError):
            continue
        out.append({"pid": int(d.name), "exe": exe, "cmd": shlex.join(argv), "age": max(0.0, uptime - start)})
    return out


def list_blender_processes() -> list[dict[str, Any]]:
    if sys.platform == "win32":
        try:
            return _win_blender_procs()
        except Exception:
            return []
    if sys.platform.startswith("linux"):
        return _linux_blender_procs()
    if sys.platform == "darwin":
        try:
            return _mac_blender_procs()
        except Exception:
            return []
    return []


def _etime_s(text: str) -> float:
    """``ps`` elapsed time ``[[dd-]hh:]mm:ss`` in seconds."""
    days, _, clock = text.strip().rpartition("-")
    secs = 0
    for part in clock.split(":"):
        secs = secs * 60 + int(part)
    return float(secs + int(days or 0) * 86400)


def _mac_blender_procs(ps_out: str | None = None) -> list[dict[str, Any]]:
    """macOS: Blender processes from ``ps`` (exe ``…/Blender.app/Contents/MacOS/Blender``)."""
    import re
    import shlex

    if ps_out is None:
        ps_out = subprocess.run(["ps", "-axww", "-o", "pid=,etime=,command="], capture_output=True,
                                text=True, timeout=8).stdout or ""
    out: list[dict[str, Any]] = []
    for line in ps_out.splitlines():
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        m = re.match(r"(.*?\.app/Contents/MacOS/Blender)(?=\s|$)", parts[2])
        if not m:
            continue
        exe = m.group(1)  # the bundle path may hold spaces: quote it so the launch rules see one argv[0]
        out.append({"pid": int(parts[0]), "exe": exe, "cmd": shlex.quote(exe) + parts[2][len(exe):],
                    "age": _etime_s(parts[1])})
    return out


def _pid_alive(pid: int) -> bool:
    if sys.platform == "win32":
        r = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
            capture_output=True,
            text=True,
            timeout=10,
            **_win_no_window_kwargs(),
        )
        return str(pid) in (r.stdout or "")
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _terminate(pid: int, grace: float = 5.0) -> None:
    """Close Blender politely, then force it. A crashed Blender ignores the polite close
    (Oct 17 2026: it stayed alive holding the add-on's port, so every restart stayed offline)."""
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(pid)],
            capture_output=True,
            timeout=10,
            **_win_no_window_kwargs(),
        )
    else:
        os.kill(pid, 15)
    deadline = time.time() + grace
    while time.time() < deadline:
        if not _pid_alive(pid):
            return
        time.sleep(0.5)
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/F", "/T"],
            capture_output=True,
            timeout=10,
            **_win_no_window_kwargs(),
        )
    else:
        os.kill(pid, 9)


STARTING_S = 90.0


def installed_blender_exe(bases: list[Path] | None = None) -> str:
    """The newest installed Blender >= MIN_BLENDER (``Blender Foundation/Blender 5.2/blender.exe``;
    macOS: ``/Applications/Blender*.app``)."""
    if sys.platform == "darwin":
        return _mac_blender_exe(bases)
    if bases is None and sys.platform.startswith("linux"):
        # ponytail: PATH only (distro package, Flatpak/Snap wrapper or a symlink to a blender.org
        # tarball); its version is checked by the add-on, which needs MIN_BLENDER to bind.
        return shutil.which("blender") or ""
    if bases is None:
        bases = [
            Path(os.environ[key]) / "Blender Foundation"
            for key in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA")
            if os.environ.get(key)
        ]
        if os.environ.get("LOCALAPPDATA"):
            bases.append(Path(os.environ["LOCALAPPDATA"]) / "Programs" / "Blender Foundation")
    found: list[tuple[tuple[int, int], str]] = []
    for base in bases:
        try:
            children = list(base.iterdir())
        except OSError:
            continue
        for child in children:
            exe = child / "blender.exe"
            ver = child.name.rsplit(" ", 1)[-1]
            if exe.is_file() and _version_ok(Path(ver)):
                major, minor = (int(x) for x in ver.split(".")[:2])
                found.append(((major, minor), str(exe)))
    return max(found)[1] if found else ""


def _mac_blender_exe(bases: list[Path] | None = None) -> str:
    """Newest ``Blender*.app`` >= MIN_BLENDER in /Applications or ~/Applications (version from Info.plist)."""
    import plistlib

    found: list[tuple[tuple[int, int], str]] = []
    for base in bases if bases is not None else [Path("/Applications"), Path.home() / "Applications"]:
        try:
            apps = sorted(base.glob("Blender*.app"))
        except OSError:
            continue
        for app in apps:
            exe = app / "Contents" / "MacOS" / "Blender"
            try:
                with open(app / "Contents" / "Info.plist", "rb") as fh:
                    ver = str(plistlib.load(fh).get("CFBundleShortVersionString") or "")
                major, minor = (int(x) for x in ver.split(".")[:2])
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
            if exe.is_file() and _version_ok(Path(f"{major}.{minor}")):
                found.append(((major, minor), str(exe)))
    return max(found)[1] if found else ""


def run_headless(code: str, timeout: float = 240.0) -> dict[str, Any]:
    """``result`` of ``code``, from a Blender without a window that ends right after."""
    exe = installed_blender_exe()
    if not exe:
        raise RuntimeError(f"Blender {MIN_BLENDER} or newer isn't installed")
    mark = "UEFN_DUCKY_RESULT "
    script = f"{code}\nimport json\nprint({mark!r} + json.dumps(result, default=str), flush=True)\n"
    r = subprocess.run(
        [exe, "-b", "--factory-startup", "--python-exit-code", "1", "--python-expr", script],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, **_win_no_window_kwargs(),
    )
    for line in r.stdout.splitlines():
        if line.startswith(mark):
            return json.loads(line[len(mark):])
    said = [ln.strip() for ln in (r.stderr + "\n" + r.stdout).splitlines() if "Error:" in ln]
    raise RuntimeError(said[0] if said else f"Blender ended with code {r.returncode}")


def relaunch_plain_gui_blender() -> dict[str, Any]:
    """Restart untitled Blender GUIs so the startup script can bind :9876, or start one when
    no Blender runs at all (Oct 17 2026: after a PC restart an agent asked for a model and
    could only report "Blender is not open").

    Saved .blend / --background / --python sessions are left alone (unsaved edits).
    """
    running = list_blender_processes()
    procs = [p for p in running if is_plain_gui_launch(str(p.get("cmd") or ""))]
    # A Blender that started moments ago is still loading its add-ons: restarting it again
    # (Oct 17 2026: each status call killed the one the last call had just started) never ends.
    if any(float(p.get("age") or 0) < STARTING_S for p in procs):
        return {"relaunched": False, "starting": True, "reason": "Blender is still starting"}
    if not procs:
        if running:
            return {"relaunched": False, "reason": "Blender is open with a file; open a new window there"}
        exe = installed_blender_exe()
        if not exe:
            return {"relaunched": False, "reason": f"no Blender {MIN_BLENDER}+ installed"}
        subprocess.Popen([exe], close_fds=True)
        return {"relaunched": True, "started": True, "exe": exe}
    exe = str(procs[0].get("exe") or "").strip()
    if not exe:
        return {"relaunched": False, "reason": "no blender.exe path"}
    killed = [int(p["pid"]) for p in procs]
    for pid in killed:
        try:
            _terminate(pid)
        except OSError:
            pass
    time.sleep(0.8)
    subprocess.Popen([exe], close_fds=True)
    return {"relaunched": True, "exe": exe, "killed": killed}


def deploy_addon(*, root: Path | None = None, roots: list[Path] | None = None) -> dict[str, Any]:
    """Copy add-on + startup enabler into every Blender >= 5.1 user version dir found."""
    root = root or plugin_root()
    addon_src = root / "assets" / ADDON_ID
    startup_src = root / "assets" / "startup" / STARTUP_NAME
    if not (addon_src / "blender_manifest.toml").is_file():
        return {"ok": False, "error": f"add-on missing at {addon_src}", "deployed": []}
    if not startup_src.is_file():
        return {"ok": False, "error": f"startup script missing at {startup_src}", "deployed": []}

    versions = list(roots) if roots is not None else blender_user_roots()
    if not versions:
        warn = needs_upgrade_warning([])
        return {
            "ok": False,
            "error": warn,
            "requires_blender": f"{MIN_BLENDER}+",
            "warning": warn,
            "deployed": [],
        }

    stamp = source_stamp(root)
    deployed: list[str] = []
    skipped: list[str] = []
    unchanged: list[str] = []
    errors: list[str] = []
    for ver_root in versions:
        _remove_legacy(ver_root)
        if not _version_ok(ver_root):
            skipped.append(f"{ver_root.name} (needs Blender {MIN_BLENDER}+)")
            continue
        if deploy_current(ver_root, stamp) and not _legacy_present(ver_root):
            unchanged.append(str(ver_root))
            deployed.append(str(ver_root))
            continue
        try:
            ext_dir = ver_root / "extensions" / "user_default"
            startup_dir = ver_root / "scripts" / "startup"
            ext_dir.mkdir(parents=True, exist_ok=True)
            startup_dir.mkdir(parents=True, exist_ok=True)
            _copy_tree(addon_src, ext_dir / ADDON_ID)
            shutil.copy2(startup_src, startup_dir / STARTUP_NAME)
            shutil.copy2(startup_src.with_name(LIVE_NAME), startup_dir / LIVE_NAME)
            _stamp_path(ver_root).write_text(stamp, encoding="utf-8")
            deployed.append(str(ver_root))
        except OSError as exc:
            errors.append(f"{ver_root}: {exc}")

    warning = needs_upgrade_warning(versions)
    return {
        "ok": bool(deployed) and not errors,
        "requires_blender": f"{MIN_BLENDER}+",
        "deployed": deployed,
        "unchanged": unchanged,
        "skipped": skipped,
        "errors": errors,
        "warning": warning,
        "host": LOCKED_HOST,
        "port": LOCKED_PORT,
    }


def _heal_lock_path() -> Path:
    return Path(os.environ.get("TEMP") or os.environ.get("TMP") or "/tmp") / "uefn-ducky-blender-heal.lock"


def _try_heal_lock(timeout: float = 20.0) -> bool:
    path = _heal_lock_path()
    try:
        if path.is_file() and (time.time() - path.stat().st_mtime) < timeout:
            return False
        path.write_text(str(os.getpid()), encoding="utf-8")
        return True
    except OSError:
        return True


def ensure_live(*, root: Path | None = None, roots: list[Path] | None = None, start: bool = True) -> dict[str, Any]:
    """Deploy if stale, then relaunch an untitled Blender GUI when :9876 is down.

    ``start=False`` (Ducky starting up): deploy only. Blender is never opened or restarted
    then; Oct 18 2026 every Ducky launch opened Blender. Agents work headless: only
    ``blender_status(open_blender=True)``, for a person who asked for it, opens a window."""
    deployed = deploy_addon(root=root, roots=roots)
    online = port_open()
    relaunch: dict[str, Any] | None = None
    if not online and start:
        if _try_heal_lock():
            relaunch = relaunch_plain_gui_blender()
            # A cold start loads Blender and its add-ons before :9876 opens.
            online = wait_port(timeout=40.0 if relaunch.get("relaunched") or relaunch.get("starting") else 8.0)
        else:
            relaunch = {"relaunched": False, "reason": "heal already in progress"}
            online = wait_port(timeout=40.0)
    deployed["online"] = online
    deployed["relaunch"] = relaunch
    return deployed


def _self_check() -> None:
    import tempfile

    assert isinstance(blender_user_roots(), list)
    assert is_plain_gui_launch(r'"C:\Program Files\Blender Foundation\Blender 5.2\blender.exe"')
    assert not is_plain_gui_launch(r'"C:\Blender\blender.exe" C:\isle.blend')
    assert not is_plain_gui_launch(r'"C:\Blender\blender.exe" --background')
    if sys.platform == "win32":
        kw = _win_no_window_kwargs()
        assert kw.get("creationflags")
        assert kw.get("startupinfo") is not None
    root = Path(__file__).resolve().parents[1]
    with tempfile.TemporaryDirectory() as tmp:
        new, old = Path(tmp) / "5.1", Path(tmp) / "4.2"
        new.mkdir()
        (old / "scripts" / "addons" / _LEGACY_ADDON).mkdir(parents=True)
        result = deploy_addon(root=root, roots=[new, old])
        assert result["ok"] is True, result
        assert (new / "extensions" / "user_default" / ADDON_ID / "blender_manifest.toml").is_file()
        assert (new / "scripts" / "startup" / STARTUP_NAME).is_file()
        assert _stamp_path(new).is_file()
        assert result["skipped"] == ["4.2 (needs Blender 5.1+)"], result
        assert not (old / "scripts" / "addons" / _LEGACY_ADDON).exists()
        again = deploy_addon(root=root, roots=[new, old])
        assert again["ok"] is True, again
        assert str(new) in (again.get("unchanged") or []), again
        warn_only = deploy_addon(root=root, roots=[old])
        assert "WARNING" in (warn_only.get("warning") or ""), warn_only
        assert "5.1" in warn_only["warning"]
        assert not needs_upgrade_warning([new])
    print("deploy_addon.py self-check ok")


if __name__ == "__main__":
    _self_check()
