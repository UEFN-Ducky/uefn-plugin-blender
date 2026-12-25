"""Who builds what. Agents share one live view when they name the same item or sit in the same
team (a group and the groups in it), and a sub-agent is shown under the agent that leads it."""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterable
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


def _groups(chat: str) -> list[str]:
    """The groups a chat sits in, the closest one first; a group counts itself."""
    out = [chat] if studio.chat_meta(chat)["is_group"] else []
    group = studio.chat_meta(chat)["group"]
    while group and group not in out and len(out) < 8:
        out.append(group)
        group = studio.chat_meta(group)["group"]
    return out


def lead_of(chat: str, depth: int = 6) -> dict[str, Any] | None:
    """The agent this one works for (the lead of its group, or of the group around that), and who
    that one works for in turn."""
    for group in _groups(chat) if chat else []:
        lead = studio.chat_meta(group)["lead"]
        if lead and lead != chat:
            return {"id": lead, "name": studio.chat_title(lead), "lead": lead_of(lead, depth - 1) if depth else None}
    return None


def mates(folder: str, chat: str, boxes: Iterable[str] = ()) -> list[str]:
    """``chat`` first, then the others on its item or in its team (``boxes``: chats to look at
    besides those that named an item). Teammates who named another item build something else."""
    if not chat:
        return [chat]
    items = {c: name.casefold() for c, name in _read(folder).items()}
    mine, team = items.get(chat, ""), _groups(chat)[-1:]
    out = [chat]
    for c in dict.fromkeys([*items, *boxes]):
        his = items.get(c, "")
        if c and c != chat and (his == mine if his and mine else bool(team) and _groups(c)[-1:] == team):
            out.append(c)
    return out


def watchers(folder: str, chat: str, boxes: Iterable[str] = ()) -> list[str]:
    """Every chat whose person can watch what ``chat`` builds: its mates, its leads, its groups."""
    out = [*mates(folder, chat, boxes), *(_groups(chat) if chat else [])]
    lead = lead_of(chat)
    while lead and lead["id"] not in out:
        out.append(lead["id"])
        lead = lead["lead"]
    return list(dict.fromkeys(out))


def team(folder: str, chat: str, running: Iterable[str], boxes: Iterable[str] = ()) -> list[dict[str, Any]]:
    """Everyone on what ``chat`` builds, also who has built nothing yet. ``running``: the chats at work
    in the app now; ``boxes``: those with a sandbox used lately. A mate in neither left long ago."""
    if not chat:
        return []
    on, lately = set(running), set(boxes)
    seen = [c for c in mates(folder, chat, [*on, *lately]) if c == chat or c in on or c in lately]
    lead = lead_of(chat)
    while lead:
        seen.append(lead["id"])
        lead = lead["lead"]
    return [{"id": c, "name": studio.chat_title(c) or "Agent", "active": c in on, "lead": lead_of(c)}
            for c in dict.fromkeys(seen) if not studio.chat_meta(c)["is_group"]]


def feeds(folder: str, chat: str) -> list[dict[str, Any]]:
    """Where the headless runs of ``chat`` and its mates are, as ``live_view.together`` takes them."""
    if not chat:
        return [{"chat": "", "name": "", "base": live_view.feed_dir()}]
    boxes = live_view.sandboxes(live_view.sandbox_roots(), None, studio.DAY_S)
    return [{"chat": c, "name": studio.chat_title(c), "base": live_view.feed_dir(boxes[c]), "lead": lead_of(c)}
            for c in mates(folder, chat, boxes) if c in boxes]


def newest(folder: str, chat: str) -> float:
    """When the crew's headless runs last wrote something (0: never, or over a day ago)."""
    found = [run[1] for who in feeds(folder, chat) if (run := live_view.newest_run(who["base"]))]
    at = max(found, default=0.0)
    return at if time.time() - at < studio.DAY_S else 0.0
