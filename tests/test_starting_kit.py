"""2024 starting choices: one create_character call gives a playable character."""
import json

import pytest

from dm20_protocol import main
from dm20_protocol.models import AbilityScore, Character, CharacterClass, Race
from dm20_protocol.rulebooks.manager import RulebookManager
from dm20_protocol.starting_kit import armor_class

REF = lambda i, n, c=1: {"option_type": "counted_reference", "count": c, "of": {"index": i, "name": n}}  # noqa: E731


def _write(cache, name, data):
    (cache / f"{name}.json").write_text(json.dumps(data), encoding="utf-8")


@pytest.fixture
def cache(tmp_path):
    """A tiny offline SRD 2024 cache: one class, species, background, and the gear they give."""
    d = tmp_path / "rulebook_cache" / "srd_2024"
    d.mkdir(parents=True)
    index = {"classes": ["rogue"], "species": ["human"], "backgrounds": ["criminal"], "feats": ["alert"], "spells": [],
             "monsters": [], "equipment": ["leather-armor", "shortsword", "shield"]}
    for kind, names in index.items():
        _write(d, kind, {"count": len(names), "results": [{"index": n, "name": n, "url": f"/api/2024/{kind}/{n}"} for n in names]})
    skills = ["Acrobatics", "Deception", "Perception", "Stealth"]
    _write(d, "classes_rogue", {
        "index": "rogue", "name": "Rogue", "hit_die": 8, "saving_throws": [{"name": "DEX"}, {"name": "INT"}],
        "proficiencies": [{"name": "Light Armor"}],
        "proficiency_choices": [{"choose": 2, "from": {"options": [{"item": {"name": f"Skill: {s}"}} for s in skills]}}],
        "starting_equipment_options": [{"desc": "A or B", "from": {"options": [
            {"option_type": "multiple", "items": [REF("leather-armor", "Leather Armor"), REF("shortsword", "Shortsword"),
                                                  REF("shield", "Shield"), {"option_type": "money", "count": 8, "unit": "gp"}]},
            {"option_type": "money", "count": 100, "unit": "gp"}]}}]})
    _write(d, "classes_rogue_levels", [{"level": 1, "prof_bonus": 2, "features": [{"name": "Sneak Attack"}]}])
    _write(d, "species_human", {"index": "human", "name": "Human", "speed": 30, "size": "Medium", "traits": []})
    _write(d, "feats_alert", {"index": "alert", "name": "Alert", "description": "Add your Proficiency Bonus to Initiative."})
    _write(d, "backgrounds_criminal", {
        "index": "criminal", "name": "Criminal", "ability_scores": [{"name": "DEX"}, {"name": "CON"}, {"name": "INT"}],
        "feat": {"index": "alert", "name": "Alert"}, "proficiencies": [{"name": "Skill: Stealth"}],
        "equipment_options": [{"from": {"options": [{"option_type": "multiple", "items": [
            {"option_type": "money", "count": 16, "unit": "gp"}]}]}}]})
    _write(d, "equipment_leather-armor", {"index": "leather-armor", "name": "Leather Armor", "armor_class": {"base": 11, "dex_bonus": True},
                                          "equipment_categories": [{"index": "armor"}, {"index": "light-armor"}]})
    _write(d, "equipment_shield", {"index": "shield", "name": "Shield", "armor_class": {"base": 2, "dex_bonus": False},
                                   "equipment_categories": [{"index": "armor"}, {"index": "shields"}]})
    _write(d, "equipment_shortsword", {"index": "shortsword", "name": "Shortsword", "properties": [{"name": "Finesse"}],
                                       "equipment_categories": [{"index": "weapons"}, {"index": "martial-weapons"}],
                                       "damage": {"damage_dice": "1d6", "damage_type": {"name": "Piercing"}}})
    return tmp_path / "rulebook_cache"


@pytest.fixture
def table(tmp_path, cache, monkeypatch):
    """The MCP server's storage on a temp folder that has the cache."""
    monkeypatch.setattr(main, "data_path", tmp_path)
    monkeypatch.setenv("DM20_DEFAULT_OVERLAYS", str(tmp_path / "none.json"))
    monkeypatch.delenv("DM20_STORAGE_CONFIG", raising=False)
    old = main.storage
    monkeypatch.setattr(main, "storage", type(old)(data_dir=tmp_path))
    yield main
    main.sync_manager.stop()


def call(tool, **kw):
    return getattr(tool, "fn", tool)(**kw)


ROGUE = dict(name="Ro", character_class="Rogue", class_level=1, race="Human", background="Criminal", ability_method="standard_array",
             ability_assignments=json.dumps(dict(strength=8, dexterity=15, constitution=13, intelligence=14, wisdom=12, charisma=10)))


def test_campaign_comes_with_its_rules_and_keeps_them(table):
    assert "srd-2024" in call(table.create_campaign, name="C", description="d")
    assert "srd-2024" in call(table.load_campaign, name="C")


def test_one_call_makes_a_playable_character(table):
    call(table.create_campaign, name="C", description="d")
    out = call(table.create_character, **ROGUE, background_bonuses='{"dexterity": 2, "constitution": 1}', skills='["Perception", "Deception"]')
    pc = table.storage.get_character("Ro")
    assert pc.abilities["dexterity"].score == 17 and pc.abilities["constitution"].score == 14
    assert pc.hit_points_max == pc.hit_points_current == 10  # 8 + the CON modifier after the increase
    assert pc.skill_proficiencies == ["Stealth", "Perception", "Deception"]
    assert pc.armor_class == 14 and pc.equipment["armor"].name == "Leather Armor"
    assert pc.equipment["shield"] is None  # rogues aren't trained with shields
    assert next(i for i in pc.inventory if i.name == "Gold Pieces").quantity == 24
    assert "Initiative" in next(f for f in pc.features if f.name == "Origin Feat: Alert").description
    assert "AC 14" in out


def test_choices_the_rules_forbid_save_nothing(table):
    call(table.create_campaign, name="C", description="d")
    for bad in ('{"strength": 2, "dexterity": 1}', '{"dexterity": 3}'):
        assert "nothing saved" in call(table.create_character, **ROGUE, background_bonuses=bad)
    assert "isn't a skill" in call(table.create_character, **ROGUE, skills='["Vibes"]')
    assert table.storage.get_character("Ro") is None


def test_2014_campaigns_are_left_alone(table):
    out = call(table.create_campaign, name="Old", description="d", rules_version="2014")
    assert "srd-2024" not in out


def test_storage_follows_a_project_set_up_later(table, tmp_path, monkeypatch):
    project = tmp_path / "project"
    (project / ".claude").mkdir(parents=True)
    config = project / ".claude" / "dnd-dm.json"
    monkeypatch.setenv("DM20_STORAGE_CONFIG", str(config))
    assert str(tmp_path) in call(table.list_campaigns)
    config.write_text('{"data_dir": "games"}')
    (project / "games").mkdir()
    call(table.create_campaign, name="C", description="d")
    assert (project / "games" / "campaigns" / "C" / "campaign.json").is_file()
    assert not (tmp_path / "campaigns" / "C").exists()


@pytest.mark.parametrize("cls,expected", [("Barbarian", 15), ("Monk", 13), ("Wizard", 12)])
def test_unarmored_defense(cls, expected):
    char = Character(name="X", classes=[CharacterClass(name=cls, level=1)], race=Race(name="Human"))
    for ability, score in (("dexterity", 14), ("constitution", 16), ("wisdom", 12)):
        char.abilities[ability] = AbilityScore(score=score)
    assert armor_class(char) == expected


def test_restore_uses_the_shared_cache(tmp_path, cache):
    campaign = tmp_path / "campaigns" / "C"
    campaign.mkdir(parents=True)
    assert RulebookManager(campaign)._restore_cache_dir() == cache


def test_features_the_level_does_not_give_are_trimmed_and_speed_added():
    from dm20_protocol.models import Feature
    from dm20_protocol.starting_kit import class_speed, trim_features

    names = ("Draconic Flight", "Twinned Spell", "Innate Sorcery")
    char = Character(name="S", race=Race(name="Dragonborn"), character_class=CharacterClass(name="Sorcerer", level=1, hit_dice="1d6"),
                     features=[Feature(name=n, source="x") for n in names], features_and_traits=list(names))
    trim_features(char)
    assert [f.name for f in char.features] == ["Innate Sorcery"] == char.features_and_traits
    for cls, level, extra in (("Monk", 2, 10), ("Barbarian", 10, 10), ("Fighter", 5, 0)):
        char.classes = [CharacterClass(name=cls, level=level, hit_dice="1d8")]
        assert class_speed(char) == extra
