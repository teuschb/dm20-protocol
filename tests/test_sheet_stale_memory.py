"""Sheet sync must not save a stale in-memory campaign over newer files.

Regression: with several MCP server processes open (one per client session),
a git checkout that replaced characters.json and the sheets made each process
diff the new sheets against its old in-memory characters, auto-apply the
"changes" and save, overwriting the checked-out files.
"""

import json
from pathlib import Path

import pytest

from dm20_protocol.models import Character, CharacterClass, Race
from dm20_protocol.sheets.sync import SheetSyncManager
from dm20_protocol.storage import DnDStorage


def _hero(notes: str) -> Character:
    return Character(
        id="hero01",
        name="Iona",
        character_class=CharacterClass(name="Bard", level=4, hit_dice="1d8"),
        race=Race(name="Elf"),
        notes=notes,
    )


@pytest.fixture
def setup(tmp_path: Path):
    storage = DnDStorage(data_dir=tmp_path)
    storage.create_campaign(name="Stale Test", description="d")
    storage.add_character(_hero("Old notes."))
    campaign_dir = tmp_path / "campaigns" / "Stale Test"
    sync = SheetSyncManager()
    sync.wire_storage(storage)
    storage.register_character_callback(sync.on_event)
    sync.start(campaign_dir / "sheets", enable_watcher=False)
    sync.render_all(storage.get_current_campaign().characters)
    return storage, sync, campaign_dir


def _external_update(storage: DnDStorage, campaign_dir: Path, notes: str) -> Path:
    """Simulate another process (or git) writing newer characters.json + sheet."""
    other = DnDStorage(data_dir=campaign_dir.parent.parent)
    other.load_campaign("Stale Test")
    other.get_current_campaign().characters["Iona"].notes = notes
    other.save()
    renderer_sync = SheetSyncManager()
    renderer_sync.wire_storage(other)
    renderer_sync.start(campaign_dir / "sheets", enable_watcher=False)
    [path] = renderer_sync.render_all(other.get_current_campaign().characters)
    return path


def test_external_change_is_picked_up_not_overwritten(setup) -> None:
    storage, sync, campaign_dir = setup
    newer = "Newer notes.\n\nSecond paragraph."
    sheet = _external_update(storage, campaign_dir, newer)
    on_disk_before = (campaign_dir / "characters.json").read_text()

    diff = sync.process_file_change(sheet)

    assert diff is not None and not diff.has_changes
    assert (campaign_dir / "characters.json").read_text() == on_disk_before
    assert storage.get_current_campaign().characters["Iona"].notes == newer


def test_player_edit_still_applies_after_refresh(setup) -> None:
    storage, sync, campaign_dir = setup
    sheet = campaign_dir / "sheets" / "Iona.md"
    text = sheet.read_text().replace("notes: Old notes.", "notes: Player wrote this.")
    assert text != sheet.read_text()
    sheet.write_text(text)

    sync.process_file_change(sheet)

    saved = json.loads((campaign_dir / "characters.json").read_text())
    assert saved["Iona"]["notes"] == "Player wrote this."


def test_refresh_ignores_unreadable_file(setup) -> None:
    storage, _, campaign_dir = setup
    (campaign_dir / "characters.json").write_text("{ half written")
    assert storage.refresh_from_disk() == []
    assert storage.get_current_campaign().characters["Iona"].notes == "Old notes."


def test_refresh_ignores_invalid_data(setup) -> None:
    storage, _, campaign_dir = setup
    (campaign_dir / "characters.json").write_text(json.dumps({"Iona": {"bogus": 1}}))
    assert storage.refresh_from_disk() == []
    assert "Iona" in storage.get_current_campaign().characters


def test_refresh_is_noop_after_own_save(setup) -> None:
    storage, _, _ = setup
    storage.get_current_campaign().characters["Iona"].notes = "Mine."
    storage.save()
    assert storage.refresh_from_disk() == []
