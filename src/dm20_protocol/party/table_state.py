"""What a player's page shows besides the story: where everyone is, whose turn it is, the journal.

Two sources, both read-only here:

* the campaign's ``table_public.json``, written by whatever tracks the table (the dnd-dm plugin's
  ledger). It holds only what players may see. Missing file: no map, no journal.
* dm20's own game state for combat (``start_combat`` / ``next_turn`` / ``end_combat``).

Combat is shown defensively: numbers belonging to anyone but a player character never leave the
server, and a combatant the table file doesn't list as visible is shown as unseen.
"""

from __future__ import annotations

import json
import logging
import re
import time
from pathlib import Path
from typing import Any

logger = logging.getLogger("dm20-protocol.party.table")

PUBLIC_FILE = "table_public.json"
WATCHING_FILE = "dm_watching"
WATCHING_FOR = 45  # seconds
UNSEEN = "Someone unseen"
SETTINGS_FILE = "party/settings.json"


def read_table(campaign_dir: Path) -> dict[str, Any] | None:
    """The player-safe table file, or None if there is none (or it is being replaced)."""
    try:
        data = json.loads((campaign_dir / PUBLIC_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def shows_posts(campaign_dir: Path) -> bool:
    """Whether this campaign's players read each other's posts: ``{"show_posts": true}`` in party/settings.json."""
    try:
        data = json.loads((campaign_dir / SETTINGS_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("show_posts") is True


def witnesses(storage: Any, campaign_dir: Path, player_id: str) -> list[str]:
    """The player characters who are with this one right now, so whose players may read a post made now.

    Nobody, unless the table file places both of them: not when either is off elsewhere, or when the
    others don't know the poster is there. It is decided as the post is made and never widened later.
    """
    table = read_table(campaign_dir)
    if table is None or not shows_posts(campaign_dir):
        return []
    ids = {c.name: c.id for c in _characters(storage).values()}
    pcs = [w for w in table.get("who") or [] if isinstance(w, dict) and w.get("side") == "pc" and w.get("name") in ids]
    me = next((w for w in pcs if ids[w["name"]] == player_id), None)
    if me is None:
        return []
    unseen = [w for w in table.get("own") or [] if isinstance(w, dict) and w.get("name") in ids]  # hiding, but listening
    return [ids[w["name"]] for w in pcs + unseen if w is not me and w.get("place") == me.get("place")]


def combat_view(storage: Any, table: dict[str, Any] | None, player_id: str) -> dict[str, Any]:
    """Initiative order as this player may see it."""
    try:
        state = storage.get_game_state()
    except Exception:
        state = None
    if state is None or not getattr(state, "in_combat", False) or not getattr(state, "initiative_order", None):
        return {"active": False}

    pcs = _characters(storage)
    seen = [_words(w.get("name", "")) for w in (table or {}).get("who") or []
            if isinstance(w, dict) and w.get("side") != "pc"]
    order = []
    for entry in state.initiative_order:
        name = str(entry.get("name", ""))
        pc = pcs.get(name.lower())
        hidden = bool(entry.get("hidden")) or (pc is None and bool(seen) and not _listed(name, seen))
        item: dict[str, Any] = {
            "name": UNSEEN if hidden and pc is None else name,
            "pc": pc is not None,
            "current": name == state.current_turn,
            "you": pc is not None and pc.id == player_id,
        }
        if pc is not None:
            item["down"] = pc.hit_points_current <= 0
        order.append(item)
    current = next((o for o in order if o["current"]), None)
    return {
        "active": True,
        "round": max(1, int(getattr(state, "combat_round", 0) or 0)),
        "current": current["name"] if current else None,
        "your_turn": bool(current and current["you"]),
        "order": order,
    }


def _words(name: Any) -> frozenset[str]:
    """'The Drowned Hand 2' -> {drowned, hand}: how two records of one creature are matched."""
    return frozenset(w for w in re.findall(r"\w+", str(name).lower()) if w not in ("the", "a", "an") and not w.isdigit())


def _listed(name: str, seen: list[frozenset[str]]) -> bool:
    """True if a visible creature goes by this name, allowing 'Drowned' for 'Drowned Hand'."""
    ws = _words(name)
    return bool(ws) and any(w and (ws <= w or w <= ws) for w in seen)


def party_view(storage: Any, player_id: str) -> list[dict[str, Any]]:
    """The party at a glance: enough to know who needs help, not their sheets."""
    out = []
    for pc in _characters(storage).values():
        out.append({
            "id": pc.id, "name": pc.name, "you": pc.id == player_id,
            "hp": pc.hit_points_current, "max": pc.hit_points_max, "conditions": [str(c) for c in pc.conditions],
        })
    return out


def dm_watching(campaign_dir: Path) -> bool:
    """True while something in the DM's session is waiting for posts.

    Whatever watches the queue touches ``party/dm_watching`` every few seconds; a stale file
    means the session ended or the laptop slept, however recently the DM last spoke.
    """
    try:
        return time.time() - (campaign_dir / "party" / WATCHING_FILE).stat().st_mtime < WATCHING_FOR
    except OSError:
        return False


def _characters(storage: Any) -> dict[str, Any]:
    try:
        return {c.name.lower(): c for c in storage.list_characters_detailed()}
    except Exception as exc:
        logger.debug("character list unavailable: %s", exc)
        return {}


def snapshot(storage: Any, campaign_dir: Path, player_id: str, actions: list[dict[str, Any]]) -> dict[str, Any]:
    """Everything the page's status strip, map and journal need, for one player."""
    table = read_table(campaign_dir)
    names = {c.id: c.name for c in _characters(storage).values()}
    if table is not None:  # a character the others can't see: only their own player gets the spot
        own = [w for w in table.pop("own", None) or [] if isinstance(w, dict) and w.get("name") == names.get(player_id)]
        table["who"] = own + [w for w in table.get("who") or [] if isinstance(w, dict)]
        me = next((w for w in table["who"] if w.get("name") == names.get(player_id)), None)
        if me and me.get("place"):  # off on their own: their page shows where they are, not the others' map
            table["place"], table["map"] = me["place"], None
    waiting = [names.get(a["player_id"], "Someone") for a in actions
               if a.get("status") in ("pending", "processing") and a["player_id"] != player_id
               and not a.get("private")]  # a whisper stays between that player and the DM
    mine = [{"id": a["id"], "text": a["text"], "timestamp": a["timestamp"], "private": bool(a.get("private")),
             "status": a.get("status")} for a in actions if a["player_id"] == player_id]
    theirs = [{"id": a["id"], "from": names.get(a["player_id"], "Someone"), "text": a["text"], "timestamp": a["timestamp"]}
              for a in actions if a["player_id"] != player_id and not a.get("private") and player_id in (a.get("seen_by") or [])]
    shows = shows_posts(campaign_dir)
    return {
        "show_posts": shows,
        "theirs": theirs[-40:] if shows else [],
        "table": table,
        "combat": combat_view(storage, table, player_id),
        "party": party_view(storage, player_id),
        "queue": list(dict.fromkeys(waiting)),
        "mine": mine[-40:],
    }


def fingerprint(storage: Any, campaign_dir: Path) -> str:
    """Changes whenever the snapshot could have changed for anyone."""
    try:
        stamp = str((campaign_dir / PUBLIC_FILE).stat().st_mtime_ns)
    except OSError:
        stamp = "-"
    return stamp + str(dm_watching(campaign_dir)) + json.dumps(combat_view(storage, read_table(campaign_dir), ""), sort_keys=True)
