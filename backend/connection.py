"""TCP client for the official Blender Lab MCP add-on (projects.blender.org/lab/blender_mcp).

Wire format (see assets/mcp/mcp_to_blender_server.py):

    request:  {"type": "execute", "code": "...", "strict_json": bool, "token": "..."}\\0
    response: {"status": "ok"|"error", "result": {...}, "stdout": "", "stderr": ""}\\0

One connection per request — the add-on closes the socket after replying.
The executed code must assign a dict to ``result``.

``token`` is the shared secret in ``TOKEN_FILE``: Ducky's startup script in Blender
(assets/startup/uefn_ducky_blender_mcp.py) refuses requests without it.
"""

from __future__ import annotations

import json
import os
import secrets
import socket
import tempfile
import time
from pathlib import Path
from typing import Any

DEFAULT_HOST = "localhost"
DEFAULT_PORT = 9876
CONNECT_TIMEOUT_S = 3.0
# Long: renders / bakes return via the add-on's deferred path (up to 1h there).
RESPONSE_TIMEOUT_S = 600.0
_RECV = 65536
# How often a long wait looks for Blender's crash report.
_CRASH_POLL_S = 5.0
# Same path as the startup script's _token_file(); keep the two in step.
# Linux/macOS: ~/.cache, never the shared /tmp (another user could read or plant the token there).
TOKEN_FILE = Path(
    os.environ.get("LOCALAPPDATA") or (tempfile.gettempdir() if os.name == "nt" else str(Path.home() / ".cache"))
) / "UEFN-Ducky" / "blender_mcp.token"


def auth_token(path: Path | None = None) -> str:
    """The shared Blender socket token, created on first use (whichever side runs first)."""
    path = path or TOKEN_FILE
    try:
        got = path.read_text(encoding="utf-8").strip()
        if got:
            return got
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_hex(32)
    try:
        if os.name != "nt":  # owner-only: the token lets a caller run code in Blender
            os.chmod(path.parent, 0o700)
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as fh:
                fh.write(token)
            return token
        with open(path, "x", encoding="utf-8") as fh:
            fh.write(token)
    except FileExistsError:
        return path.read_text(encoding="utf-8").strip()
    return token


class BlenderError(RuntimeError):
    """The add-on ran the code and reported ``status: error``."""


def pack_request(code: str, strict_json: bool, token: str = "") -> bytes:
    req: dict[str, Any] = {"type": "execute", "code": code, "strict_json": strict_json}
    if token:
        req["token"] = token
    return (json.dumps(req) + "\0").encode("utf-8")


def unpack_response(data: bytes) -> dict[str, Any]:
    text = data.split(b"\0", 1)[0].decode("utf-8")
    obj = json.loads(text)
    return obj if isinstance(obj, dict) else {"status": "error", "message": f"bad frame: {obj!r}"}


def crash_report_since(started: float, path: str = "") -> str:
    """The top of ``blender.crash.txt`` when Blender wrote it after ``started``, else ""."""
    path = path or os.path.join(tempfile.gettempdir(), "blender.crash.txt")
    try:
        if os.path.getmtime(path) < started:
            return ""
        with open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read()
    except OSError:
        return ""
    lines = [ln.strip() for ln in text.splitlines()]
    code = next((ln for ln in lines if ln.startswith("ExceptionCode")), "")
    frames = [ln.split(":", 2)[-1].strip() for ln in lines if ln.startswith("blender.exe") and "::" in ln][:3]
    return " / ".join(x for x in [code, *frames] if x) or "see blender.crash.txt"


def execute(
    code: str,
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    strict_json: bool = True,
    timeout: float = RESPONSE_TIMEOUT_S,
    token: str | None = None,
) -> dict[str, Any]:
    """Run ``code`` in Blender. Returns the full envelope; raises on socket/exec error."""
    try:
        sock = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT_S)
    except OSError as exc:
        raise ConnectionError(
            f"No open Blender on {host}:{port}, and none is needed: build headless (blender -b, the command from "
            "blender_live_view). Only when the person asked for the open Blender: blender_status(open_blender=true)."
        ) from exc
    started = time.time()
    try:
        sock.sendall(pack_request(code, strict_json, auth_token() if token is None else token))
        sock.settimeout(min(timeout, _CRASH_POLL_S))
        buf = bytearray()
        while b"\0" not in buf:
            try:
                chunk = sock.recv(_RECV)
            except socket.timeout as exc:
                # Oct 17 2026: Blender crashed inside the call and the agent waited the full
                # 600 s for an answer that could never come.
                crash = crash_report_since(started)
                if crash:
                    raise ConnectionError(
                        f"Blender crashed while running this code ({crash}). Anything not saved in a "
                        ".blend is gone; blender_status(open_blender=true) starts Blender again. Save with "
                        "bpy.ops.wm.save_as_mainfile(filepath=..., copy=True) before exporting, and "
                        "never write a new scene with bpy.data.libraries.write."
                    ) from exc
                if time.time() - started >= timeout:
                    raise TimeoutError(f"Blender did not answer within {timeout:.0f}s") from exc
                continue
            if not chunk:
                break
            buf.extend(chunk)
    finally:
        sock.close()
    if not buf:
        raise ConnectionError("Blender closed the connection without a response")
    resp = unpack_response(bytes(buf))
    if resp.get("status") != "ok":
        raise BlenderError(str(resp.get("message") or "Unknown error from Blender"))
    return resp


def _self_check() -> None:
    import threading

    assert pack_request("result = {}", True).endswith(b"\0")
    assert unpack_response(b'{"status":"ok","result":{"a":1}}\0junk')["result"] == {"a": 1}

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    port = srv.getsockname()[1]
    seen: list[dict[str, Any]] = []

    def _serve() -> None:
        conn, _ = srv.accept()
        with conn:
            buf = b""
            while b"\0" not in buf:
                buf += conn.recv(4096)
            seen.append(json.loads(buf.split(b"\0", 1)[0]))
            conn.sendall(b'{"status":"ok","result":{"ping":true},"stdout":"hi\\n"}\0')

    threading.Thread(target=_serve, daemon=True).start()
    out = execute("result = {'ping': True}", host="127.0.0.1", port=port, token="t")
    assert out["result"] == {"ping": True} and out["stdout"] == "hi\n"
    assert seen[0] == {"type": "execute", "code": "result = {'ping': True}", "strict_json": True, "token": "t"}
    srv.close()

    try:
        execute("x", host="127.0.0.1", port=1)
        raise AssertionError("expected ConnectionError")
    except ConnectionError:
        pass
    print("connection.py self-check ok")


if __name__ == "__main__":
    _self_check()
