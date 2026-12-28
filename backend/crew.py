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
_FEEDS: dict[tuple[str, str], tuple[float, list[dict[str, Any]]]] = {}
_TOGETHER_S = 3600.0
_FEEDS_S = 3.0  # an open view asks many times a second while it loads; who is on the build changes seldom


def _read(folder: str) -> dict[str, str]:
    try:
        rows = json.loads((Path(folder) / "items.json").read_text(encoding="utf-8"))
        return {str(k): str(v) for k, v in rows.items()}
    except (OSError, ValueError, AttributeError):
        return {}


def _bob(folder: str) -> Path | None:
    """Where the Bob plugin keeps its builds, a folder per chat; None while it is not there or off."""
    try:
        from backend.plugin_api import is_plugin_enabled

        if not is_plugin_enabled("bob"):
            return None
    except Exception:  # an app that can't say: its files do
        pass
    root = Path(folder).parent.parent / "bob" / "live"
    return root if root.is_dir() else None


def _items(folder: str) -> dict[str, str]:
    """chat -> what it builds, also for the agents who said so to Bob."""
    bob = _bob(folder)
    return {**(_read(str(bob)) if bob else {}), **_read(folder)}


def _bob_feeds(folder: str, chats: Iterable[str]) -> dict[str, Path]:
    """chat -> the folder of its Bob builds."""
    bob = _bob(folder)
    return {c: bob / c for c in chats if c and (bob / c / "runs").is_dir()} if bob else {}


def _bob_chats(folder: str) -> list[str]:
    bob = _bob(folder)
    try:
        return [p.name for p in bob.iterdir() if p.is_dir()] if bob else []
    except OSError:
        return []


def item_of(folder: str, chat: str) -> str:
    return _items(folder).get(chat, "") if chat else ""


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
    _FEEDS.clear()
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
    items = {c: name.casefold() for c, name in _items(folder).items()}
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
    while lead:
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
    at, known = _FEEDS.get((folder, chat), (0.0, []))
    if known and time.monotonic() - at < _FEEDS_S:
        return known
    boxes = live_view.sandboxes(live_view.sandbox_roots(), None, studio.DAY_S)
    crew = mates(folder, chat, [*boxes, *_bob_chats(folder)])
    out = [{"chat": c, "name": studio.chat_title(c), "base": live_view.feed_dir(boxes[c]), "lead": lead_of(c), "tool": live_view.TOOL}
           for c in crew if c in boxes]
    out += _others(folder, chat, out, _bob_feeds(folder, crew), "Bob")
    _FEEDS[(folder, chat)] = (time.monotonic(), out)
    return out


def _others(folder: str, chat: str, mine: list[dict[str, Any]], bases: dict[str, Path], tool: str) -> list[dict[str, Any]]:
    """What the crew built with the other tool for the same model: under the same item, or, when nobody
    named one, around the time of the last build here. ``bases``: chat -> where its builds with it are."""
    if not bases:
        return []
    last = max((run[1] for who in mine if (run := live_view.newest_run(who["base"]))), default=0.0)
    bob = _bob(folder)
    said = _read(str(bob)) if bob else {}
    item, out = item_of(folder, chat).casefold(), []
    for c, base in bases.items():
        run, his = live_view.newest_run(base), said.get(c, "").casefold()
        if not run or time.time() - run[1] > studio.DAY_S:
            continue
        if his == item if his and item else run[1] > last - _TOGETHER_S:
            out.append({"chat": c, "name": studio.chat_title(c), "base": base, "lead": lead_of(c), "tool": tool})
    return out


def builds(folder: str, runs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The rows of the Blender tab: agents who share a scene are one build, never a row each (Dec 26
    2026: a team of 80 was 80 rows that all opened the same scene). ``runs``: ``studio.runs()``, newest
    first. ``chats`` are all of its agents, ``live`` how many of them build now; ``chat``, ``pid`` and
    ``script`` are of the one that builds, else of the last one."""
    left = {r["chat"]: r for r in runs}
    items, out = _items(folder), []
    while left:
        first = next(iter(left))
        mine = [left.pop(c) for c in mates(folder, first, list(left)) if c in left]
        live = [r for r in mine if r["running"]]
        chats = [r["chat"] for r in mine]
        row = {**(live or mine)[0], "item": next((name for c, name in items.items() if name and c in chats), ""), "chats": chats, "agents": len(mine), "live": len(live),
               "at": max(r["at"] for r in mine), "parts": sum(r["parts"] for r in mine)}
        if len(mine) > 1:  # the same whoever built last: the item, else the lead of the whole team, else its group
            groups = _groups(first)[::-1]
            lead = next((who for g in groups if (who := studio.chat_meta(g)["lead"])), "")
            row["title"] = row["item"] or studio.chat_title(lead or (groups or [first])[0]) or row["title"]
        out.append(row)
    return out


def newest(folder: str, chat: str) -> float:
    """When the crew's headless runs last wrote something (0: never, or over a day ago)."""
    found = [run[1] for who in feeds(folder, chat) if who.get("tool", live_view.TOOL) == live_view.TOOL and (run := live_view.newest_run(who["base"]))]
    at = max(found, default=0.0)
    return at if time.time() - at < studio.DAY_S else 0.0
