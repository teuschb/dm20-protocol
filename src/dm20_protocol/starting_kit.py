"""Finish a freshly built 2024-rules character.

The builder fills in what a class and species always give. The 2024 rules also hand a new
character things that depend on a choice: ability increases and an origin feat from the
background, class skills, starting gear, spells. ``finish_character`` applies those from the
SRD data, uses the caller's choices where given and sensible defaults otherwise, equips the
gear, works out Armor Class, and reports what it chose and what is still open.
"""

from __future__ import annotations

from typing import Any

from .level_up_engine import LevelUpEngine
from .models import AbilityScore, Character, Feature, Item, Spell
from .rulebooks.manager import RulebookManager

ABILITIES = {"str": "strength", "dex": "dexterity", "con": "constitution",
             "int": "intelligence", "wis": "wisdom", "cha": "charisma"}
SKILL_ABILITY = {
    "Acrobatics": "dexterity", "Animal Handling": "wisdom", "Arcana": "intelligence", "Athletics": "strength",
    "Deception": "charisma", "History": "intelligence", "Insight": "wisdom", "Intimidation": "charisma",
    "Investigation": "intelligence", "Medicine": "wisdom", "Nature": "intelligence", "Perception": "wisdom",
    "Performance": "charisma", "Persuasion": "charisma", "Religion": "intelligence", "Sleight of Hand": "dexterity",
    "Stealth": "dexterity", "Survival": "wisdom",
}


class KitError(ValueError):
    """A choice the rules don't allow, worded so the caller can fix it."""


def _index(name: str) -> str:
    return name.strip().lower().replace("'", "").replace("\u2019", "").replace(" ", "-")


def _from_sources(rm: RulebookManager, getter: str, name: str, attr: str) -> Any:
    """The first definition (highest priority first) that actually fills ``attr``.

    A correction overlay may replace a class without repeating its choices, so looking
    only at the winning definition would lose them.
    """
    for source in reversed(list(rm.sources.values())):
        found = getattr(source, getter)(_index(name))
        if found is not None and getattr(found, attr, None):
            return getattr(found, attr)
    return None


def _ability(name: str) -> str:
    key = str(name).strip().lower()
    full = ABILITIES.get(key[:3])
    if not full or not full.startswith(key):
        raise KitError(f"'{name}' isn't an ability")
    return full


# ------------------------------------------------------------------ background

def apply_background(char: Character, rm: RulebookManager, bonuses: dict[str, int] | None) -> list[str]:
    options = _from_sources(rm, "get_background", char.background or "", "ability_options") or []
    options = [_ability(o) for o in options]
    notes = []
    if bonuses is not None:
        chosen = {_ability(k): int(v) for k, v in bonuses.items() if int(v)}
        if sorted(chosen.values()) not in ([1, 2], [1, 1, 1]):
            raise KitError("background_bonuses must be +2 and +1, or +1 to three abilities")
        wrong = [a for a in chosen if options and a not in options]
        if wrong:
            raise KitError(f"{char.background} can't raise {', '.join(wrong)}; its abilities are {', '.join(options)}")
    elif options:
        first, second = sorted(options, key=lambda a: -char.abilities[a].score)[:2]
        chosen = {first: 2, second: 1}
    else:
        return []
    old_con = char.abilities["constitution"].mod
    for ability, bonus in chosen.items():
        char.abilities[ability] = AbilityScore(score=min(20, char.abilities[ability].score + bonus))
    gained = (char.abilities["constitution"].mod - old_con) * char.total_level
    char.hit_points_max += gained
    char.hit_points_current += gained
    notes.append("Background: " + ", ".join(f"{a.capitalize()} +{b}" for a, b in chosen.items())
                 + ("" if bonuses is not None else " (picked for you; background_bonuses to choose)"))
    for feature in char.features:
        if feature.name.startswith("Origin Feat: "):
            feat = rm.get_feat(_index(feature.name.removeprefix("Origin Feat: ")))
            if feat and feat.desc:
                feature.description = "\n".join(feat.desc)
            notes.append(feature.name)
    return notes


# ---------------------------------------------------------------------- skills

def apply_skills(char: Character, rm: RulebookManager, wanted: list[str] | None) -> list[str]:
    choice = _from_sources(rm, "get_class", char.classes[0].name, "proficiency_choices") or {}
    names = [(o.get("item") or {}).get("name", "") for o in (choice.get("from") or {}).get("options", [])]
    pool = [n.removeprefix("Skill: ") for n in names if n.startswith("Skill: ")]
    count = int(choice.get("choose", 0)) if pool else 0
    if not count:
        return []
    background = _from_sources(rm, "get_background", char.background or "", "starting_proficiencies") or []
    fixed = [p.removeprefix("Skill: ") for p in background if p.startswith("Skill: ")]
    if wanted:
        by_low = {s.lower(): s for s in SKILL_ABILITY}
        picks = []
        for w in wanted:
            skill = by_low.get(str(w).strip().lower())
            if not skill:
                raise KitError(f"'{w}' isn't a skill")
            if skill not in fixed and skill not in picks:
                picks.append(skill)
        traits = {t.split(" (")[0].lower() for t in char.race.traits}
        spare = 1 if traits & {"skillful", "keen senses"} else 0  # a species may add one from outside the class list
        off_list = [s for s in picks if s not in pool]
        if len(picks) > count + spare:
            raise KitError(f"a {char.classes[0].name} picks {count} skills" + (f", plus {spare} from being {char.race.name}" if spare else "")
                           + f"; {len(picks)} were given besides the background's {', '.join(fixed) or 'none'}")
        if len(off_list) > spare:
            raise KitError(f"{', '.join(off_list)}: not on the {char.classes[0].name} list ({', '.join(pool)})")
        auto = [s for s in pool if s not in fixed + picks][:max(0, count - len(picks))]
    else:
        picks, auto = [], sorted((s for s in pool if s not in fixed),
                                 key=lambda s: -char.abilities[SKILL_ABILITY[s]].score)[:count]
    char.skill_proficiencies = list(dict.fromkeys(fixed + picks + auto))
    note = f"Skills chosen: {', '.join(picks + auto)}"
    return [note + (f" ({', '.join(auto)} picked for you; skills to choose)" if auto else "")]


# ------------------------------------------------------------------- equipment

def _tidy(name: str) -> str:
    if name == "Holy Symbols":
        return "Holy Symbol"
    if ", " in name:  # "Clothes, Traveler's" -> "Traveler's Clothes"
        head, tail = name.split(", ", 1)
        return f"{tail} {head}"
    return name


def make_item(rm: RulebookManager, index: str, name: str, quantity: int = 1) -> Item:
    data = rm.get_item(index) or rm.get_item(_index(name))
    item = Item(name=_tidy(name), quantity=quantity)
    if not data:
        return item
    item.weight = data.weight
    if data.weapon_category or data.damage:
        item.item_type = "weapon"
        props: dict[str, Any] = {}
        if data.damage:
            kind = (data.damage.get("damage_type") or {}).get("name", "")
            props["damage"] = f"{data.damage.get('damage_dice', '')} {kind.lower()}".strip()
        if data.properties:
            props["properties"] = data.properties
        if data.range:
            props["range"] = data.range
        props["category"] = " ".join(x for x in (data.weapon_category, data.weapon_range) if x)
        item.properties = props
    elif data.armor_category:
        item.item_type = "shield" if data.armor_category == "Shield" else "armor"
        item.properties = {"armor_category": data.armor_category, "armor_class": data.armor_class or {}}
    elif "ammunition" in data.equipment_category:
        item.item_type = "ammunition"
    elif "tools" in data.equipment_category:
        item.item_type = "tool"
    return item


def _wears(rm: RulebookManager, char: Character, item: Item) -> bool:
    """Whether the first class is trained in this armor or shield."""
    trained = " ".join(_from_sources(rm, "get_class", char.classes[0].name, "proficiencies") or []).lower()
    if item.item_type == "shield":
        return "shield" in trained
    kind = str(item.properties.get("armor_category", "")).lower()
    return "all armor" in trained or f"{kind} armor" in trained


def _bundle(option_list: list[dict] | None, letter: str) -> list[dict]:
    if not option_list:
        return []
    choices = (option_list[0].get("from") or {}).get("options") or []
    pos = ord(letter.upper()[:1]) - ord("A")
    picked = choices[pos] if 0 <= pos < len(choices) else choices[0]
    return picked.get("items") or [picked]


def apply_equipment(char: Character, rm: RulebookManager, letter: str | None) -> list[str]:
    notes, gold, open_choices = [], 0, []
    class_opts = _from_sources(rm, "get_class", char.classes[0].name, "starting_equipment_options")
    bg_opts = _from_sources(rm, "get_background", char.background or "", "starting_equipment_options")
    if not class_opts and not bg_opts:
        return []
    if not letter:  # the Fighter's second kit is the light one, for archers and duelists
        light = char.classes[0].name == "Fighter" and char.abilities["dexterity"].score > char.abilities["strength"].score
        letter = "B" if light else "A"
    char.inventory = []
    class_kit = _bundle(class_opts, letter)
    if char.classes[0].name == "Sorcerer":
        # The SRD API's item list says Leather Armor where its own text (and the rules) say Spear.
        class_kit = [{**e, "of": {"index": "spear", "name": "Spear"}}
                     if (e.get("of") or {}).get("index") == "leather-armor" else e for e in class_kit]
    for entry in class_kit + _bundle(bg_opts, "A"):
        kind = entry.get("option_type")
        if kind == "money":
            gold += int(entry.get("count", 0))
        elif kind == "counted_reference":
            ref = entry["of"]
            new = make_item(rm, ref.get("index", ""), ref["name"], int(entry.get("count", 1)))
            same = next((i for i in char.inventory if i.name == new.name), None)
            if same:
                same.quantity += new.quantity
            else:
                char.inventory.append(new)
        elif kind == "choice":
            choice = entry.get("choice") or {}
            category = ((choice.get("from") or {}).get("equipment_category") or {}).get("name")
            open_choices.append(choice.get("desc") or category or "one item")
    if gold:
        char.inventory.append(Item(name="Gold Pieces", item_type="currency", quantity=gold, value="1 gp"))
    notes.append(f"Gear (kit {letter.upper()}): " + ", ".join(
        i.name + (f" x{i.quantity}" if i.quantity > 1 else "") for i in char.inventory))
    if open_choices:
        notes.append("STILL OPEN, gear: " + "; ".join(open_choices) + " (add_item_to_character)")
    return notes


def equip_best(char: Character, rm: RulebookManager) -> None:
    """Wear the armor, raise the shield, draw the weapon that suits the character."""
    def take(slot: str, item: Item) -> None:
        if item.quantity > 1:
            item.quantity -= 1
            item = item.model_copy(update={"quantity": 1, "id": item.id + "e"})
        else:
            char.inventory.remove(item)
        char.equipment[slot] = item

    armors = [i for i in char.inventory if i.item_type == "armor" and i.properties.get("armor_class") and _wears(rm, char, i)]
    if armors and not char.equipment.get("armor"):
        take("armor", max(armors, key=lambda i: i.properties["armor_class"].get("base", 0)))
    str_mod, dex_mod = char.abilities["strength"].mod, char.abilities["dexterity"].mod

    def value(i: Item) -> float:
        props = i.properties.get("properties") or []
        ranged = "Ranged" in i.properties.get("category", "")
        mod = dex_mod if ranged else max(str_mod, dex_mod) if "Finesse" in props else str_mod
        dice = str(i.properties.get("damage", "1d1")).split(" ")[0]
        n, _, sides = dice.partition("d")
        avg = int(n) * (int(sides) + 1) / 2 if n.isdigit() and sides.isdigit() else 1
        return avg + 2 * mod - (0.5 if ranged else 0)

    weapons = [i for i in char.inventory if i.item_type == "weapon"]
    if weapons and not char.equipment.get("weapon_main"):
        take("weapon_main", max(weapons, key=value))
    main = char.equipment.get("weapon_main")
    two_handed = main is not None and "Two-Handed" in (main.properties.get("properties") or [])
    shields = [i for i in char.inventory if i.item_type == "shield" and _wears(rm, char, i)]
    if shields and not two_handed and not char.equipment.get("shield"):
        take("shield", shields[0])


def armor_class(char: Character) -> int:
    """AC from worn gear, or from Unarmored Defense. Magic and feats are not counted."""
    dex = char.abilities["dexterity"].mod
    armor, shield = char.equipment.get("armor"), char.equipment.get("shield")
    if armor and (armor.properties or {}).get("armor_class"):
        data = armor.properties["armor_class"]
        cap = data.get("max_bonus")
        base = int(data.get("base", 10))
        if data.get("dex_bonus"):
            base += min(dex, cap if cap is not None else (2 if armor.properties.get("armor_category") == "Medium" else 99))
    else:
        names = {c.name for c in char.classes}
        base = 10 + dex
        if "Barbarian" in names:
            base = max(base, 10 + dex + char.abilities["constitution"].mod)
        if "Monk" in names and not shield:
            base = max(base, 10 + dex + char.abilities["wisdom"].mod)
    return base + (2 if shield else 0)


# ---------------------------------------------------------------------- spells

def _to_spell(definition: Any) -> Spell:
    feet = "".join(ch for ch in definition.range.split(" ")[0] if ch.isdigit())
    return Spell(name=definition.name, level=definition.level, school=definition.school.value,
                 casting_time=definition.casting_time, range=int(feet) if feet else (5 if definition.range == "Touch" else 0),
                 duration=definition.duration, components=list(definition.components),
                 description="\n".join(definition.desc), material_components=definition.material, prepared=True)


def apply_spells(char: Character, rm: RulebookManager, wanted: list[str] | None) -> list[str]:
    cls = char.classes[0]
    levels = {}
    for source in rm.sources.values():  # the SRD base has the counts, overlays may not
        found = source.get_class(_index(cls.name))
        info = found.class_levels.get(cls.level) if found else None
        if info and info.class_specific.get("spellcasting"):
            levels = info.class_specific["spellcasting"]
    if not wanted and not levels:
        return []
    notes, class_index = [], _index(cls.name)
    top = max((n for n in range(1, 10) if levels.get(f"spell_slots_level_{n}")), default=0)
    initiate = any("magic initiate" in f.name.lower() for f in char.features) or "versatile" in " ".join(char.race.traits).lower()
    for name in wanted or []:
        definition = rm.get_spell(_index(str(name)))
        if not definition:
            raise KitError(f"no spell '{name}' in the loaded rules")
        if definition.classes and class_index not in definition.classes:
            lineage = definition.level == 0 and any("lineage" in t.lower() or "legacy" in t.lower() for t in char.race.traits)
            if not lineage and not (initiate and definition.level <= 1):
                raise KitError(f"{definition.name} isn't on the {cls.name} list")
            notes.append(f"CHECK: {definition.name} isn't on the {cls.name} list; fine if it comes from Magic Initiate or the species")
        if top and definition.level > top:
            raise KitError(f"{definition.name} is a level {definition.level} spell; a level {cls.level} {cls.name} can cast up to level {top}")
        if not any(s.name == definition.name for s in char.spells_known):
            char.spells_known.append(_to_spell(definition))
    have_c = sum(1 for s in char.spells_known if s.level == 0)
    have_p = len(char.spells_known) - have_c
    need_c, need_p = int(levels.get("cantrips_known") or 0), int(levels.get("prepared_spells") or 0)
    if char.spells_known:
        notes.append("Spells: " + ", ".join(s.name for s in char.spells_known))
    if have_c < need_c or have_p < need_p:
        notes.append(f"STILL OPEN, spells: {max(0, need_c - have_c)} cantrip(s) and {max(0, need_p - have_p)} prepared spell(s) "
                     "(pass spells, or add_spell)")
    return notes


# ---------------------------------------------------------------- limited uses

def _tier(level: int, *steps: tuple[int, int]) -> int:
    return [n for at, n in steps if level >= at][-1]


METAMAGIC = {"Careful Spell", "Distant Spell", "Empowered Spell", "Extended Spell", "Heightened Spell", "Quickened Spell", "Seeking Spell",
             "Subtle Spell", "Transmuted Spell", "Twinned Spell"}
LEVEL_FIVE_TRAITS = {"Draconic Flight", "Large Form"}


def trim_features(char: Character) -> None:
    """Drop what the source data lists but the character doesn't have: unchosen Metamagic, level 5 traits."""
    gone = set(METAMAGIC) | (LEVEL_FIVE_TRAITS if char.total_level < 5 else set())
    char.features = [f for f in char.features if f.name not in gone]
    char.features_and_traits = [n for n in char.features_and_traits if n not in gone]


def class_speed(char: Character) -> int:
    """Feet of extra Speed from Unarmored Movement and Fast Movement, in the armor worn now."""
    armor, extra = char.equipment.get("armor"), 0
    for cls in char.classes:
        if cls.name == "Monk" and not armor and not char.equipment.get("shield"):
            extra += _tier(cls.level, (1, 0), (2, 10), (6, 15), (10, 20), (14, 25), (18, 30))
        if cls.name == "Barbarian" and cls.level >= 5 and (armor is None or armor.properties.get("armor_category") != "Heavy"):
            extra += 10
    return extra


def open_choices(char: Character) -> list[str]:
    """Class choices the source data only names."""
    out = []
    names = [f.name for f in char.features]
    for cls in char.classes:
        if cls.level >= 3 and not cls.subclass:
            out.append(f"STILL OPEN: {cls.name} subclass")
        if cls.name == "Sorcerer" and cls.level >= 2:
            out.append(f"STILL OPEN: {_tier(cls.level, (2, 2), (10, 4), (17, 6))} Metamagic options")
        if cls.name == "Warlock":
            out.append(f"STILL OPEN: {_tier(cls.level, (1, 1), (2, 3), (5, 5), (7, 6), (9, 7), (12, 8), (15, 9), (18, 10))} Eldritch Invocation(s)")
    improvements = names.count("Ability Score Improvement")
    if improvements:
        out.append(f"STILL OPEN: {improvements} Ability Score Improvement(s) or feat(s)")
    if any(n == "Origin Feat: Magic Initiate" for n in names):
        out.append("STILL OPEN: Magic Initiate, two cantrips and a level 1 spell from the background's list (add_spell)")
    return out


def set_uses(char: Character) -> None:
    """Give limited-use class features their counts, so rests restore them."""
    cha = max(1, char.abilities["charisma"].mod)
    for cls in char.classes:
        lv = cls.level
        table: dict[str, tuple[int, str, int | None]] = {
            "Second Wind": (_tier(lv, (1, 2), (4, 3), (10, 4)), "long", 1),
            "Action Surge": (_tier(lv, (1, 1), (17, 2)), "short", None),
            "Rage": (_tier(lv, (1, 2), (3, 3), (6, 4), (12, 5), (17, 6)), "long", 1),
            "Bardic Inspiration": (cha, "short" if lv >= 5 else "long", None),
            "Lay On Hands": (5 * lv, "long", None),
            "Innate Sorcery": (2, "long", None),
            "Arcane Recovery": (1, "long", None),
            "Wild Shape": (_tier(lv, (1, 2), (6, 3), (17, 4)), "long", 1),
            "Channel Divinity": (_tier(lv, (1, 2), (6, 3), (18, 4)) if cls.name == "Cleric"
                                 else _tier(lv, (1, 2), (11, 3)), "long", 1),
        }
        low = {k.lower(): v for k, v in table.items()}
        for feature in char.features:
            if feature.uses_max is None and feature.source.startswith(cls.name) and feature.name.lower() in low:
                feature.uses_max, feature.recharge, feature.short_rest_regain = low[feature.name.lower()]


# ------------------------------------------------------------------------- all

def finish_character(
    char: Character,
    rm: RulebookManager,
    *,
    background_bonuses: dict[str, int] | None = None,
    skills: list[str] | None = None,
    kit: str | None = None,
    spells: list[str] | None = None,
) -> list[str]:
    """Apply every 2024 starting choice. Returns lines saying what was chosen and what is open."""
    trim_features(char)
    notes = apply_background(char, rm, background_bonuses)
    extra = LevelUpEngine._flat_hp_per_level(char) * char.total_level  # Dwarven Toughness, Tough
    char.hit_points_max += extra
    char.hit_points_current += extra
    notes += apply_skills(char, rm, skills)
    char.tool_proficiencies = list(dict.fromkeys(
        p.removeprefix("Tool: ") for p in char.tool_proficiencies if not p.startswith("Saving Throw")))
    notes += apply_equipment(char, rm, kit)
    equip_best(char, rm)
    char.armor_class = armor_class(char)
    char.speed += class_speed(char)
    notes += apply_spells(char, rm, spells)
    set_uses(char)
    worn = ", ".join(f"{slot.replace('weapon_', '')}: {i.name}" for slot, i in char.equipment.items() if i)
    notes.append(f"AC {char.armor_class}" + (f" ({worn})" if worn else " (unarmored)"))
    if any(t.lower() in ("skillful", "versatile") for t in char.race.traits):
        notes.append("STILL OPEN, Human: one extra skill (Skillful) and one extra Origin feat (Versatile)")
    traits = {t.split(" (")[0].split(":")[0].lower() for t in char.race.traits}
    if "keen senses" in traits:
        notes.append("STILL OPEN, Elf: Keen Senses skill (Insight, Perception or Survival)")
    line = next((t for t in ("elven lineage", "gnomish lineage", "draconic ancestor", "giant ancestry", "fiendish legacy")
                 if t in traits or (t == "draconic ancestor" and char.race.name == "Dragonborn")), None)
    if line and not char.race.subrace:
        notes.append(f"STILL OPEN, {char.race.name}: {line.title()} (pass subrace, or add_features)")
    for order, where in (("Divine Order", "Protector: Martial weapons and Heavy armor; Thaumaturge: a cantrip and better Arcana/Religion"),
                         ("Primal Order", "Magician: a cantrip and better Arcana/Nature; Warden: Martial weapons and Medium armor")):
        if any(f.name == order for f in char.features):
            notes.append(f"STILL OPEN: {order} ({where})")
    if any(f.name == "Fighting Style" for f in char.features):
        notes.append("STILL OPEN: Fighting Style feat (Defense adds +1 AC in armor)")
    if any(f.name == "Expertise" for f in char.features):
        notes.append("STILL OPEN: Expertise, two of the skills above (add_features, named like 'Expertise: Stealth and Perception', so the "
                     "sheet doubles them)")
    if any(f.name == "Weapon Mastery" for f in char.features):
        notes.append("STILL OPEN: which weapons Weapon Mastery covers")
    notes += open_choices(char)
    return notes
