"""Text fields must survive render -> parse unchanged.

Regression: strings were wrapped in double quotes without escaping, so YAML
folded line breaks (each sync flattened one level of paragraphs) and a note
containing a double quote or backslash made the sheet unparseable.
"""

from pathlib import Path

import pytest

from dm20_protocol.models import Character, CharacterClass, Race
from dm20_protocol.sheets.diff import SheetDiffEngine
from dm20_protocol.sheets.parser import CharacterSheetParser
from dm20_protocol.sheets.renderer import CharacterSheetRenderer

TEXTS = [
    "Fighter 4.\n\nCoin Purse: 47 gp.",
    "Para one.\n\nPara two.\n\nPara three: with a colon.",
    "Single line break\nkept.",
    'She said "hello" and left.',
    "A backslash \\ and a tab\tinside.",
    "Ends with a newline\n",
    "Two paras then blank lines\n\nsecond\n\n\n",
    "Two trailing newlines\n\n",
    "  Leading spaces: kept",
    "Trailing spaces  \n\nnext para",
    "Unicode — arrows → and Tatuí",
    "# not a comment",
    "- not a list item",
    "yes",
    "",
    "Line one\n  indented line two\n\nThree",
]


def _character(text: str) -> Character:
    return Character(
        id="rt01",
        name="Round Trip",
        character_class=CharacterClass(name="Bard", level=4, hit_dice="1d8"),
        race=Race(name="Elf"),
        notes=text,
        bio=text,
        description=text,
        languages=["Common", 'Thieves\' "Cant"', "Back\\slash"],
    )


@pytest.mark.parametrize("text", TEXTS)
def test_text_fields_roundtrip_exactly(text: str, tmp_path: Path) -> None:
    char = _character(text)
    path, _ = CharacterSheetRenderer(tmp_path).write(char)
    fm = CharacterSheetParser.parse_file(path)
    for key in ("notes", "bio", "description"):
        if key in fm:
            assert fm[key] == text, key
    assert fm["languages"] == char.languages
    diff = SheetDiffEngine.compute_diff(char, fm)
    assert not diff.has_changes, [c.display for c in diff.changes]


@pytest.mark.parametrize("text", TEXTS)
def test_repeated_syncs_are_stable(text: str, tmp_path: Path) -> None:
    """Rendering what was parsed must reproduce the same file, sync after sync."""
    char = _character(text)
    renderer = CharacterSheetRenderer(tmp_path)
    path, first_hash = renderer.write(char)
    first = path.read_text(encoding="utf-8")
    for _ in range(3):
        fm = CharacterSheetParser.parse_file(path)
        char.notes = fm.get("notes", char.notes)
        path, h = renderer.write(char)
        assert h == first_hash
    assert path.read_text(encoding="utf-8") == first
