"""Who builds what: the item each chat works on, so agents on one item share one live view."""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any

from . import live_view, studio

MAX_CHATS = 200
_LOCK = threading.Lock()


def _read(folder: str) -> dict[str, str]:
    try:
        rows = json.loads((Path(folder) / "items.json").read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in rows.items()}
    except (OSError, ValueError, AttributeError):
        return {}


def item_of(folder: str, chat: str) -> str:
    return _read(folder).get(chat, "") if chat else ""


def set_item(folder: str, chat: str, item: str) -> str:
    """Remembers what ``chat`` builds; an empty item keeps the last one."""
    item = " ".join(str(item or "").split())[:60]
    if not chat or not item:
        return item_of(folder, chat)
    with _LOCK:
        rows = _read(folder)
        rows.pop(chat, None)
        rows = dict([*rows.items(), (chat, item)][-MAX_CHATS:])
        path = Path(folder) / "items.json"
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(rows), encoding="utf-8")
        tmp.replace(path)
    return item


def mates(folder: str, chat: str) -> list[str]:
    """``chat`` first, then every other chat on the same item."""
    rows = _read(folder)
    item = rows.get(chat, "").casefold() if chat else ""
    return [chat, *(c for c, name in rows.items() if item and c != chat and name.casefold() == item)]


def feeds(folder: str, chat: str) -> list[dict[str, Any]]:
    """Where the headless runs of ``chat`` and its mates are, as ``live_view.together`` takes them."""
    if not chat:
        return [{"chat": "", "name": "", "base": live_view.feed_dir()}]
    boxes = live_view.sandboxes(live_view.sandbox_roots(), None, studio.DAY_S)
    return [{"chat": c, "name": studio.chat_title(c), "base": live_view.feed_dir(boxes[c])} for c in mates(folder, chat) if c in boxes]


def newest(folder: str, chat: str) -> float:
    """When the crew's headless runs last wrote something (0: never, or over a day ago)."""
    found = [run[1] for who in feeds(folder, chat) if (run := live_view.newest_run(who["base"]))]
    at = max(found, default=0.0)
    return at if time.time() - at < studio.DAY_S else 0.0
