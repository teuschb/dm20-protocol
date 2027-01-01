"""What the player page is told about the table: useful, live, and nothing it shouldn't know."""

import json
import os
import time
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from dm20_protocol import main as m
from dm20_protocol.claudmaster.pc_tracking import MultiPlayerConfig, PCRegistry
from dm20_protocol.models import AbilityScore, Character, CharacterClass, Race
from dm20_protocol.party import table_state
from dm20_protocol.party.server import PartyServer
from dm20_protocol.permissions import PermissionResolver
from dm20_protocol.storage import DnDStorage


def pc(name, hp=10):
    abilities = {a: AbilityScore(score=10) for a in
                 ("strength", "dexterity", "constitution", "intelligence", "wisdom", "charisma")}
    return Character(name=name, character_class=CharacterClass(name="Fighter", level=1, hit_dice="d10"),
                     race=Race(name="Human"), abilities=abilities, hit_points_max=10, hit_points_current=hp)


@pytest.fixture
def table(tmp_path, monkeypatch):
    storage = DnDStorage(data_dir=tmp_path)
    storage.create_campaign(name="T", description="d")
    a, b = pc("Ana O'Brien"), pc("Bo")
    storage.add_character(a)
    storage.add_character(b)
    monkeypatch.setattr(m, "storage", storage)
    registry = PCRegistry(MultiPlayerConfig())
    folder = storage._split_backend._get_campaign_dir("T")
    server = PartyServer(registry, PermissionResolver(), storage, folder)
    tokens = {c.id: server.token_manager.generate_token(c.id) for c in (a, b)}
    client = TestClient(server.app)
    get = lambda who: client.get(f"/table?token={tokens[who.id]}").json()
    return SimpleNamespace(storage=storage, server=server, client=client, get=get, a=a, b=b, dir=folder, tokens=tokens)


def fight(*rows):
    m.start_combat.fn([{"name": n, "initiative": i, **extra} for n, i, extra in rows])


def test_needs_a_token(table):
    assert table.client.get("/table").status_code == 401


def test_whose_turn_and_round(table):
    fight(("Ana O'Brien", 15, {}), ("Goblin", 10, {}), ("Bo", 5, {}))
    assert table.get(table.a)["combat"]["your_turn"] is True
    assert table.get(table.b)["combat"]["current"] == "Ana O'Brien"
    for _ in range(3):
        m.next_turn.fn()
    c = table.get(table.a)["combat"]
    assert (c["round"], c["your_turn"]) == (2, True)
    m.end_combat.fn()
    assert table.get(table.a)["combat"] == {"active": False}


def test_someone_the_players_cannot_see_is_masked(table):
    fight(("Ana O'Brien", 15, {}), ("Lurker", 10, {"hidden": True}))
    m.next_turn.fn()
    view = table.get(table.a)
    assert view["combat"]["current"] == table_state.UNSEEN
    assert "Lurker" not in json.dumps(view)


def test_combatant_missing_from_the_public_table_is_masked(table):
    (table.dir / "table_public.json").write_text(json.dumps({"who": [{"name": "Goblin", "side": "foe"}]}))
    fight(("Goblin", 12, {}), ("Assassin", 10, {}))
    names = [o["name"] for o in table.get(table.a)["combat"]["order"]]
    assert names == ["Goblin", table_state.UNSEEN]


def test_a_character_the_others_cannot_see_shows_only_to_their_player(table):
    (table.dir / "table_public.json").write_text(json.dumps(
        {"who": [{"name": "Bo", "side": "pc"}], "own": [{"name": "Ana O'Brien", "side": "pc", "at": "in the skiff"}]}))
    assert [w["name"] for w in table.get(table.a)["table"]["who"]] == ["Ana O'Brien", "Bo"]
    other = table.get(table.b)["table"]
    assert [w["name"] for w in other["who"]] == ["Bo"] and "own" not in other
    assert "skiff" not in json.dumps(other)


def test_a_dying_character_keeps_their_turn_for_the_death_save(table):
    fight(("Ana O'Brien", 15, {}), ("Bo", 5, {}))
    table.storage.update_character(table.b.id, hit_points_current=0)
    out = m.next_turn.fn()
    assert "Bo" in out and "Death Saving Throw" in out
    table.storage.update_character(table.b.id, death_saves_failure=3)
    m.next_turn.fn()
    assert "Skipped" in m.next_turn.fn()


def test_own_posts_come_back_and_others_do_not(table):
    q = table.server.action_queue
    q.push(table.a.id, "I open the door")
    q.push(table.b.id, "I pocket the ring", private=True)
    mine, theirs = table.get(table.a), table.get(table.b)
    assert [x["text"] for x in mine["mine"]] == ["I open the door"]
    assert "ring" not in json.dumps(mine)
    assert mine["queue"] == []             # a whisper is not announced
    assert theirs["queue"] == ["Ana O'Brien"]


def test_listening_follows_the_heartbeat_file(table):
    assert table.get(table.a)["dm_watching"] is False
    beat = table.dir / "party" / table_state.WATCHING_FILE
    beat.parent.mkdir(exist_ok=True)
    beat.touch()
    assert table.get(table.a)["dm_watching"] is True
    old = time.time() - 300
    os.utime(beat, (old, old))
    assert table.get(table.a)["dm_watching"] is False


def test_broken_table_file_is_no_table(table):
    (table.dir / "table_public.json").write_text("{half")
    assert table.get(table.a)["table"] is None


def test_name_with_a_quote_does_not_break_the_page(table):
    html = table.client.get(f"/play?token={table.tokens[table.a.id]}").text
    assert '"playerName": "Ana O\'Brien"' in html
    assert "Ana O&#x27;Brien at the table</title>" in html


def test_fingerprint_moves_with_the_turn(table):
    before = table_state.fingerprint(table.storage, table.dir)
    fight(("Ana O'Brien", 15, {}), ("Bo", 5, {}))
    started = table_state.fingerprint(table.storage, table.dir)
    m.next_turn.fn()
    assert len({before, started, table_state.fingerprint(table.storage, table.dir)}) == 3


def test_a_foe_known_by_a_shorter_name_is_not_unseen(table):
    (table.dir / "table_public.json").write_text(json.dumps({"who": [{"name": "Drowned Hand", "side": "foe"}]}))
    fight(("The Drowned", 12, {}), ("Assassin", 10, {}))
    assert [o["name"] for o in table.get(table.a)["combat"]["order"]] == ["The Drowned", table_state.UNSEEN]


def test_someone_elsewhere_sees_their_own_place_and_not_the_map(table):
    (table.dir / "table_public.json").write_text(json.dumps(
        {"place": "Mill", "map": {"w": 5, "h": 5}, "who": [{"name": "Bo", "side": "pc"}],
         "own": [{"name": "Ana O'Brien", "side": "pc", "place": "Vault"}]}))
    mine, other = table.get(table.a)["table"], table.get(table.b)["table"]
    assert (mine["place"], mine["map"]) == ("Vault", None)
    assert other["place"] == "Mill" and "Vault" not in json.dumps(other)


def seat(table, a=None, b=None, own=(), on=True):
    rows = [{"name": c.name, "side": "pc", **({"place": p} if p else {})}
            for c, p in ((table.a, a), (table.b, b)) if c.name not in own]
    hid = [{"name": n, "side": "pc"} for n in own]
    (table.dir / "table_public.json").write_text(json.dumps({"place": "Hall", "who": rows, "own": hid}))
    (table.dir / "party").mkdir(exist_ok=True)
    (table.dir / "party" / "settings.json").write_text(json.dumps({"show_posts": on}))


def say(table, who, text, private=False):
    r = table.client.post(f"/action?token={table.tokens[who.id]}", json={"action": text, "private": private})
    assert r.json()["success"]


def theirs(table, who):
    return [(p["from"], p["text"]) for p in table.get(who)["theirs"]]


def test_posts_are_not_shared_unless_the_campaign_says_so(table):
    seat(table, on=False)
    say(table, table.a, "I knock")
    assert theirs(table, table.b) == [] and table.get(table.b)["show_posts"] is False
    seat(table)   # switching it on doesn't open up what was written before
    assert theirs(table, table.b) == []
    say(table, table.a, "I knock again")
    assert theirs(table, table.b) == [("Ana O'Brien", "I knock again")]
    assert theirs(table, table.a) == []
    seat(table, on=False)
    assert theirs(table, table.b) == []


def test_a_whisper_is_never_shared(table):
    seat(table)
    say(table, table.a, "I pocket the ring", private=True)
    assert "pocket the ring" not in json.dumps(table.get(table.b))


def test_only_those_who_were_there_can_read_a_post(table):
    seat(table, a="the cellar")
    say(table, table.a, "I open the chest")
    say(table, table.b, "I wait in the hall")
    seat(table)   # back together: what was said apart stays apart
    assert theirs(table, table.b) == [] and theirs(table, table.a) == []


def test_a_hidden_characters_posts_stay_hidden_but_they_hear_the_others(table):
    seat(table, own=(table.b.name,))
    say(table, table.b, "I creep behind the throne")
    say(table, table.a, "Who's there?")
    assert "throne" not in json.dumps(table.get(table.a))
    assert theirs(table, table.b) == [("Ana O'Brien", "Who's there?")]


def test_without_a_table_file_nobody_reads_others_posts(table):
    seat(table)
    (table.dir / "table_public.json").unlink()
    say(table, table.a, "Hello?")
    assert theirs(table, table.b) == []
