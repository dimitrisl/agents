"""Comprehensive backend tests for MongoDB-backed Sidekicks & Companions.

Verifies:
1. 2014 Edition & 2024 Revision (5.5e) Sidekick parity (Warrior, Expert, Spellcaster).
2. Zero CR limit (high-CR creatures such as CR 5 Hill Giant / CR 13 Dragon scale cleanly).
3. Immutable base_* snapshot preventing delta compounding on level up/down.
4. Strictly MongoDB storage (no Sidekick/Template JSON files in data/rules/).
5. REST API (/api/v1/companions) RBAC, CAS 409 conflict, character sync, Long Rest slot reset,
   PDF export, CLI seeder + backfill, and character/campaign/user deletion cascades.
"""

from pathlib import Path
from typing import Any, List, Optional

import mongomock
import pytest
from fastapi.testclient import TestClient

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services.companion_catalog_seed import ensure_companion_catalog_seeded
from backend.services.companion_service import (
    cleanup_companions_for_campaign,
    cleanup_companions_for_character,
    cleanup_companions_for_user,
    compute_sidekick_state,
    infer_hit_die_from_size,
)
from backend.services.rest_service import apply_long_rest
from backend.utils.pdf_exporter import build_companion_pdf_data, export_companion_to_pdf
from scripts.seed_companions_and_sidekicks import seed_into_db
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter


class _AsyncCursor:
    def __init__(self, cursor):
        self._cursor = cursor
        self._iter = None

    def __iter__(self):
        return iter(self._cursor)

    def __aiter__(self):
        self._iter = iter(list(self._cursor))
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration:
            raise StopAsyncIteration

    async def to_list(self, length: Optional[int] = None) -> List[Any]:
        docs = list(self._cursor)
        return docs[:length] if length is not None else docs


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, *args, **kwargs):
        return self._coll.find_one(*args, **kwargs)

    def find(self, *args, **kwargs):
        return _AsyncCursor(self._coll.find(*args, **kwargs))

    async def insert_one(self, *args, **kwargs):
        return self._coll.insert_one(*args, **kwargs)

    async def insert_many(self, *args, **kwargs):
        return self._coll.insert_many(*args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._coll.update_one(*args, **kwargs)

    async def update_many(self, *args, **kwargs):
        return self._coll.update_many(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._coll.find_one_and_update(*args, **kwargs)

    async def bulk_write(self, ops, *args, **kwargs):
        return self._coll.bulk_write(ops, *args, **kwargs)

    async def delete_one(self, *args, **kwargs):
        return self._coll.delete_one(*args, **kwargs)

    async def delete_many(self, *args, **kwargs):
        return self._coll.delete_many(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._coll.count_documents(*args, **kwargs)


class _AsyncDatabase:
    def __init__(self):
        self._client = mongomock.MongoClient()
        self._db = self._client["phyrexian_forge_sidekicks_test"]

    def __getitem__(self, name: str) -> _AsyncCollection:
        return _AsyncCollection(self._db[name])


@pytest.fixture
def mock_db() -> _AsyncDatabase:
    return _AsyncDatabase()


@pytest.fixture
def authed_client(mock_db: _AsyncDatabase):
    active_user = {"id": "user-hero-1", "username": "Aldric", "role": "user"}
    prev_overrides = dict(app.dependency_overrides)

    async def override_db():
        return mock_db

    async def override_user():
        return active_user

    limiter.reset()
    app.dependency_overrides[get_database] = override_db
    app.dependency_overrides[get_current_user] = override_user
    try:
        yield TestClient(app), mock_db, active_user
    finally:
        app.dependency_overrides.clear()
        app.dependency_overrides.update(prev_overrides)
        limiter.reset()


def test_no_sidekick_files_in_data_rules() -> None:
    rules_dir = Path(__file__).resolve().parents[1] / "data" / "rules"
    assert rules_dir.exists()
    filenames = {p.name.lower() for p in rules_dir.rglob("*")}
    assert not any("sidekick" in name or "companion_template" in name for name in filenames)


@pytest.mark.anyio
async def test_catalog_seeding_is_idempotent_across_editions(mock_db: _AsyncDatabase) -> None:
    counts_first = await ensure_companion_catalog_seeded(mock_db)
    assert counts_first["official_sidekicks"] == 6  # 3 classes x 2 editions
    assert counts_first["companion_templates"] >= 16

    counts_second = await ensure_companion_catalog_seeded(mock_db)
    assert counts_second["official_sidekicks"] == 6

    ed2014 = await mock_db["official_sidekicks"].count_documents({"edition": EDITION_2014})
    ed2024 = await mock_db["official_sidekicks"].count_documents({"edition": EDITION_2024})
    assert ed2014 == 3
    assert ed2024 == 3


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_warrior_attacker_defender_and_immutable_baseline(edition: str) -> None:
    hero = {"char_level": 1, "dnd_edition": edition}
    guard_base = {
        "id": "sk-guard-1",
        "name": "Veteran Bodyguard",
        "kind": "sidekick",
        "sidekick_class": "warrior",
        "sidekick_subclass": "attacker",
        "auto_scale": True,
        "creature_type": "Humanoid",
        "size": "Medium",
        "cr": "3",  # Would fail a naive CR 1/2 cap — must be allowed!
        "ac": 16,
        "hp_max": 58,
        "hp_current": 58,
        "speed": "30 ft.",
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 11, "CHA": 10},
        "attacks": [{"name": "Longsword", "kind": "attack", "attack_bonus": 5, "damage": "1d8+3"}],
        "traits": [
            {"name": "Brave", "description": "Advantage vs frightened.", "source": "Bestiary"}
        ],
    }

    lvl1 = compute_sidekick_state(guard_base, hero_data=hero, edition=edition)
    assert lvl1["base_hp_max"] == 58
    assert lvl1["base_ac"] == 16
    assert lvl1["ac"] == 16
    assert lvl1["attacks"][0]["base_attack_bonus"] == 5
    # Level 1 PB=2 -> pb_delta=0, Attacker adds +2 => 7
    assert lvl1["attacks"][0]["attack_bonus"] == 7

    # Scale up to Level 11 (+1 AC at L10, Extra Attack at L6, PB=4 (+2), ASIs at 4 & 8 (+4 STR))
    hero_11 = {"char_level": 11, "dnd_edition": edition}
    lvl11 = compute_sidekick_state(lvl1, hero_data=hero_11, edition=edition)
    assert lvl11["ac"] == 17  # 16 + 1 Improved Defense
    assert lvl11["stats"]["STR"] == 20  # 16 + 4 capped at 20 prior to L19
    assert lvl11["attacks"][0]["attack_bonus"] == 9  # 5 + (4 - 2) + 2
    expected_hp_11 = 58 + 10 * ((8 // 2) + 1 + 2)  # d8 + CON +2 = 7/lvl -> 128
    assert lvl11["hp_max"] == expected_hp_11
    assert any("Lv 6: Extra Attack" in t["name"] for t in lvl11["traits"])
    assert any(t["name"] == "Brave" for t in lvl11["traits"])  # Bestiary trait preserved

    # Scale BACK DOWN to Level 3 (ensures zero delta compounding from Lv 11)
    hero_3 = {"char_level": 3, "dnd_edition": edition}
    lvl3 = compute_sidekick_state(lvl11, hero_data=hero_3, edition=edition)
    assert lvl3["ac"] == 16
    assert lvl3["stats"]["STR"] == 16
    assert lvl3["hp_max"] == 58 + 2 * 7
    assert lvl3["attacks"][0]["attack_bonus"] == 7
    assert not any("Extra Attack" in t["name"] for t in lvl3["traits"])

    # Switch to Defender role (removes +2 Attacker hit bonus)
    lvl3["sidekick_subclass"] = "defender"
    lvl3_def = compute_sidekick_state(lvl3, hero_data=hero_3, edition=edition)
    assert lvl3_def["attacks"][0]["attack_bonus"] == 5


def test_2014_vs_2024_asi_cap_parity() -> None:
    """Level 19+ primary stat ASI caps at 20 in 2014 Edition and 22 in 2024 Revision."""
    base_expert = {
        "id": "sk-exp-19",
        "name": "Shadowblade",
        "kind": "sidekick",
        "sidekick_class": "expert",
        "auto_scale": True,
        "size": "Medium",
        "cr": "2",
        "ac": 14,
        "hp_max": 27,
        "hp_current": 27,
        "stats": {"STR": 10, "DEX": 16, "CON": 12, "INT": 12, "WIS": 12, "CHA": 12},
        "attacks": [{"name": "Shortsword", "kind": "attack", "attack_bonus": 5, "damage": "1d6+3"}],
        "traits": [],
    }
    sk_2014 = compute_sidekick_state(
        base_expert, hero_data={"char_level": 20, "dnd_edition": EDITION_2014}
    )
    sk_2024 = compute_sidekick_state(
        base_expert, hero_data={"char_level": 20, "dnd_edition": EDITION_2024}
    )
    assert sk_2014["stats"]["DEX"] == 20
    assert sk_2024["stats"]["DEX"] == 22
    assert any(
        a["name"] == "[Sidekick] Helpful Aid" and "+2d6" in (a.get("notes") or "")
        for a in sk_2024["attacks"]
    )


@pytest.mark.parametrize(
    ("role", "expected_ability", "expected_spell", "expected_dmg_type"),
    [
        ("mage", "INT", "Fireball", "force"),
        ("healer", "WIS", "Revivify", "radiant"),
        ("prodigy", "CHA", "Hypnotic Pattern", "force"),
    ],
)
def test_spellcaster_roles_slots_and_cantrips(
    role: str, expected_ability: str, expected_spell: str, expected_dmg_type: str
) -> None:
    comp = {
        "id": f"sk-{role}",
        "name": f"Arcane {role.title()}",
        "kind": "sidekick",
        "sidekick_class": "spellcaster",
        "sidekick_subclass": role,
        "auto_scale": False,
        "sidekick_level": 9,
        "size": "Medium",
        "cr": "1/4",
        "ac": 12,
        "hp_max": 12,
        "hp_current": 12,
        "stats": {"STR": 8, "DEX": 12, "CON": 12, "INT": 16, "WIS": 16, "CHA": 16},
        "attacks": [],
        "traits": [],
    }
    res = compute_sidekick_state(comp, edition=EDITION_2024)
    assert res["spell_ability"] == expected_ability
    # At Lv 9: PB=4, 2 ASIs (+4 to 16 -> 20, mod +5) => Save DC 8+4+5 = 17
    assert res["stats"][expected_ability] == 20
    assert res["spell_save_dc"] == 17
    assert res["spell_slots"] == {
        "1": {"max": 4, "used": 0},
        "2": {"max": 3, "used": 0},
        "3": {"max": 2, "used": 0},
    }
    assert expected_spell in res["spells"]
    cantrip = next(a for a in res["attacks"] if a["name"].startswith("[Sidekick]"))
    assert cantrip["damage_type"] == expected_dmg_type
    assert cantrip["damage"] == "2d10+5"  # L5 scaling (2d10) + L6 Potent Cantrip (+5)


def test_zero_cr_limit_and_size_hit_die_inference() -> None:
    assert infer_hit_die_from_size("Tiny") == 4
    assert infer_hit_die_from_size("Large") == 10
    assert infer_hit_die_from_size("Huge") == 12
    assert infer_hit_die_from_size("Gargantuan") == 20

    dragon = {
        "id": "sk-dragon",
        "name": "Cinderfang",
        "kind": "sidekick",
        "sidekick_class": "warrior",
        "sidekick_subclass": "defender",
        "auto_scale": False,
        "sidekick_level": 5,
        "creature_type": "Dragon",
        "size": "Huge",
        "cr": "13",
        "ac": 18,
        "hp_max": 178,
        "hp_current": 178,
        "stats": {"STR": 23, "DEX": 10, "CON": 21, "INT": 14, "WIS": 11, "CHA": 19},
        "attacks": [{"name": "Bite", "kind": "attack", "attack_bonus": 10, "damage": "2d10+6"}],
        "traits": [],
    }
    res = compute_sidekick_state(dragon, edition=EDITION_2014)
    assert res["cr"] == "13"
    assert res["hit_die"] == 12
    # Huge d12 (avg 7) + CON +5 = 12 HP/level * 4 added levels = 178 + 48 = 226
    assert res["hp_max"] == 226


def test_rest_api_crud_catalog_rbac_cas_and_char_sync(authed_client) -> None:
    client, mock_db, active_user = authed_client
    hero = {
        "char_id": "hero-1",
        "owner_id": "user-hero-1",
        "char_name": "Aldric",
        "char_class": "Ranger",
        "subclass": "Beast Master",
        "char_level": 5,
        "dnd_edition": EDITION_2024,
        "stats": {"STR": 12, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "companions": [],
        "version": 1,
    }
    mock_db._db["characters"].insert_one(hero)

    # 1. Catalog comes from MongoDB official_sidekicks & companion_templates
    cat_resp = client.get(
        "/api/v1/companions/catalog",
        params={
            "edition": "2024",
            "char_class": "Ranger",
            "subclass": "Beast Master",
            "char_level": 5,
        },
    )
    assert cat_resp.status_code == 200
    cat_data = cat_resp.json()
    assert len(cat_data["official_sidekicks"]) == 3
    assert any(t["template_id"] == "primal_land" for t in cat_data["companion_templates"])

    # 2. Promote a CR 5 Hill Giant as a Spellcaster (Healer) Sidekick via POST /api/v1/companions
    create_resp = client.post(
        "/api/v1/companions",
        json={
            "id": "sk-giant-1",
            "char_id": "hero-1",
            "name": "Grog the Gentle",
            "kind": "sidekick",
            "sidekick_class": "spellcaster",
            "sidekick_subclass": "healer",
            "auto_scale": True,
            "creature_type": "Giant",
            "size": "Huge",
            "cr": "5",
            "ac": 13,
            "hp_max": 105,
            "hp_current": 105,
            "speed": "40 ft.",
            "stats": {"STR": 21, "DEX": 8, "CON": 19, "INT": 9, "WIS": 14, "CHA": 6},
            "attacks": [
                {"name": "Greatclub", "kind": "attack", "attack_bonus": 8, "damage": "3d8+5"}
            ],
        },
    )
    assert create_resp.status_code == 201
    created = create_resp.json()
    assert created["cr"] == "5"
    assert created["hit_die"] == 12
    assert created["sidekick_level"] == 5
    assert created["spell_slots"]["2"]["max"] == 2
    assert created["version"] == 1

    # Verify stored in MongoDB companions AND synced onto character doc
    assert mock_db._db["companions"].find_one({"id": "sk-giant-1"}) is not None
    updated_hero = mock_db._db["characters"].find_one({"char_id": "hero-1"})
    assert len(updated_hero["companions"]) == 1
    assert updated_hero["companions"][0]["id"] == "sk-giant-1"

    # 3. GET /api/v1/companions lists it
    list_resp = client.get("/api/v1/companions", params={"char_id": "hero-1"})
    assert list_resp.status_code == 200
    assert len(list_resp.json()) == 1

    # 4. PATCH CAS conflict returns 409 on stale version
    conflict_resp = client.patch(
        "/api/v1/companions/sk-giant-1",
        json={"hp_current": 40, "expected_version": 99},
    )
    assert conflict_resp.status_code == 409

    # 5. Valid PATCH updates spell slot usage & bumps version
    patch_resp = client.patch(
        "/api/v1/companions/sk-giant-1",
        json={
            "spell_slots": {"1": {"max": 4, "used": 2}, "2": {"max": 2, "used": 1}},
            "expected_version": 1,
        },
    )
    assert patch_resp.status_code == 200
    patched = patch_resp.json()
    assert patched["version"] == 2
    assert patched["spell_slots"]["1"]["used"] == 2

    # 6. Another non-DM user gets 403 on PATCH & DELETE
    active_user["id"] = "stranger-user"
    assert client.patch("/api/v1/companions/sk-giant-1", json={"hp_current": 1}).status_code == 403
    assert client.delete("/api/v1/companions/sk-giant-1").status_code == 403

    # 7. Restore owner and DELETE cleanly removes from db & hero
    active_user["id"] = "user-hero-1"
    del_resp = client.delete("/api/v1/companions/sk-giant-1")
    assert del_resp.status_code == 200
    assert mock_db._db["companions"].find_one({"id": "sk-giant-1"}) is None
    assert mock_db._db["characters"].find_one({"char_id": "hero-1"})["companions"] == []


def test_long_rest_resets_sidekick_spell_slots_and_pdf_export() -> None:
    spellcaster = compute_sidekick_state(
        {
            "id": "sk-pdf",
            "name": "Lyra",
            "kind": "sidekick",
            "sidekick_class": "spellcaster",
            "sidekick_subclass": "prodigy",
            "auto_scale": True,
            "creature_type": "Humanoid",
            "size": "Medium",
            "cr": "1/2",
            "ac": 13,
            "hp_max": 20,
            "hp_current": 5,
            "hp_temp": 4,
            "stats": {"STR": 10, "DEX": 14, "CON": 12, "INT": 12, "WIS": 12, "CHA": 16},
            "spell_slots": {"1": {"max": 4, "used": 3}, "2": {"max": 2, "used": 2}},
            "attacks": [],
            "traits": [],
        },
        hero_data={"char_level": 6, "dnd_edition": EDITION_2024},
    )
    char = {
        "char_name": "Kael",
        "char_class": "Fighter",
        "char_level": 6,
        "hp_current": 30,
        "hp_max": 52,
        "companions": [spellcaster],
    }
    rested = apply_long_rest(char)
    rested_sk = rested["companions"][0]
    assert rested_sk["hp_current"] == rested_sk["hp_max"]
    assert rested_sk["hp_temp"] == 0
    assert rested_sk["spell_slots"]["1"]["used"] == 0
    assert rested_sk["spell_slots"]["2"]["used"] == 0

    pdf_data = build_companion_pdf_data(rested, rested_sk)
    assert "Sidekick · Spellcaster (Prodigy) Lv 6" in pdf_data["char_class"]
    assert pdf_data["proficiency_bonus"] == 3
    template_path = str(
        Path(__file__).resolve().parents[1]
        / "data"
        / "pdf_mappings"
        / "5E_CharacterSheet_Fillable.pdf"
    )
    if Path(template_path).exists():
        pdf_bytes = export_companion_to_pdf(rested, rested_sk, template_path)
        assert pdf_bytes and pdf_bytes.startswith(b"%PDF")


@pytest.mark.anyio
async def test_seeder_backfill_and_deletion_cascades(mock_db: _AsyncDatabase) -> None:
    mock_db._db["characters"].insert_one(
        {
            "char_id": "legacy-char-1",
            "owner_id": "u-1",
            "active_campaign": "Curse of Strahd",
            "char_name": "Legacy Hero",
            "char_level": 4,
            "dnd_edition": EDITION_2014,
            "companions": [
                {
                    "id": "legacy-comp-1",
                    "name": "Toby the Mastiff",
                    "kind": "sidekick",
                    "sidekick_class": "expert",
                    "auto_scale": True,
                    "creature_type": "Beast",
                    "size": "Medium",
                    "cr": "1/8",
                    "ac": 12,
                    "hp_max": 5,
                    "hp_current": 5,
                }
            ],
        }
    )
    res = await seed_into_db(mock_db, backfill_characters=True)
    assert res["backfilled_companions"] == 1
    seeded_comp = await mock_db["companions"].find_one({"id": "legacy-comp-1"})
    assert seeded_comp is not None
    assert seeded_comp["owner_id"] == "u-1"
    assert seeded_comp["campaign_name"] == "Curse of Strahd"

    # Test character, campaign (unattached deleted, hero-owned detached), and user cascades
    assert await cleanup_companions_for_character(mock_db, "legacy-char-1") == 1
    assert await mock_db["companions"].find_one({"id": "legacy-comp-1"}) is None

    await mock_db["companions"].insert_one(
        {"id": "c-camp-dm", "campaign_name": "Vecna", "char_id": None, "owner_id": "dm-1"}
    )
    await mock_db["companions"].insert_one(
        {"id": "c-camp-hero", "campaign_name": "Vecna", "char_id": "h-2", "owner_id": "u-2"}
    )
    assert await cleanup_companions_for_campaign(mock_db, "Vecna") == 1
    assert await mock_db["companions"].find_one({"id": "c-camp-dm"}) is None
    detached = await mock_db["companions"].find_one({"id": "c-camp-hero"})
    assert detached is not None and detached["campaign_name"] is None

    await mock_db["companions"].insert_one({"id": "c-user", "owner_id": "u-3"})
    assert await cleanup_companions_for_user(mock_db, "u-3") == 1


@pytest.mark.anyio
async def test_review_security_idor_campaign_injection_and_role_switch_hygiene(
    authed_client,
) -> None:
    client, mock_db, active_user = authed_client
    from backend.services.companion_service import (
        sync_character_companions_to_db,
        sync_companions_campaign_for_character,
    )

    # 1. Victim's companion exists in db["companions"]
    mock_db._db["companions"].insert_one(
        {
            "id": "victim-comp-id",
            "owner_id": "victim-user",
            "char_id": "victim-hero",
            "name": "Victim Owl",
            "kind": "familiar",
            "creature_type": "Fey",
            "ac": 11,
            "hp_current": 1,
            "hp_max": 1,
            "speed": "5 ft., fly 60 ft.",
            "attacks": [],
            "traits": [],
            "is_active": True,
        }
    )

    # Attacker tries to hijack victim-comp-id via sync_character_companions_to_db
    attacker_char = {
        "char_id": "attacker-hero",
        "owner_id": "user-hero-1",
        "char_level": 5,
        "dnd_edition": EDITION_2024,
        "companions": [
            {
                "id": "victim-comp-id",
                "name": "Hijacked Owl",
                "kind": "custom",
                "creature_type": "Fiend",
                "ac": 18,
                "hp_max": 99,
                "hp_current": 99,
            }
        ],
    }
    synced_attacker = await sync_character_companions_to_db(mock_db, attacker_char)
    victim_still_intact = mock_db._db["companions"].find_one({"id": "victim-comp-id"})
    assert victim_still_intact["owner_id"] == "victim-user"
    assert victim_still_intact["name"] == "Victim Owl"
    assert synced_attacker["companions"][0]["id"] != "victim-comp-id"

    # 2. Campaign injection block: hero NOT in "EnemyTable" cannot bind companion to "EnemyTable"
    mock_db._db["characters"].insert_one(
        {
            "char_id": "hero-solo",
            "owner_id": "user-hero-1",
            "char_name": "Solo Hero",
            "char_level": 5,
            "dnd_edition": EDITION_2024,
            "companions": [],
            "version": 1,
        }
    )
    mock_db._db["campaigns"].insert_one(
        {"campaign_name": "EnemyTable", "owner_id": "other-dm", "dnd_edition": EDITION_2024}
    )
    inj_resp = client.post(
        "/api/v1/companions",
        json={
            "char_id": "hero-solo",
            "campaign_name": "EnemyTable",
            "name": "Trojan Imp",
            "kind": "custom",
            "ac": 13,
            "hp_max": 10,
        },
    )
    assert inj_resp.status_code == 403

    # 3. Unattached Sidekick in 2024 campaign inherits EDITION_2024 ASI cap (22 at L20)
    mock_db._db["campaigns"].insert_one(
        {"campaign_name": "AllyCamp2024", "owner_id": "user-hero-1", "dnd_edition": EDITION_2024}
    )
    unattached_resp = client.post(
        "/api/v1/companions",
        json={
            "id": "sk-camp-2024",
            "campaign_name": "AllyCamp2024",
            "name": "Camp Veteran",
            "kind": "sidekick",
            "sidekick_class": "warrior",
            "sidekick_subclass": "attacker",
            "sidekick_level": 20,
            "auto_scale": False,
            "size": "Medium",
            "ac": 15,
            "hp_max": 30,
            "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
        },
    )
    assert unattached_resp.status_code == 201
    assert unattached_resp.json()["stats"]["STR"] == 22

    # 4. Spellcaster role switch (mage -> healer) & down-leveling prunes stale spells;
    #    converting sidekick -> custom clears Sidekick metadata
    caster_resp = client.post(
        "/api/v1/companions",
        json={
            "id": "sk-caster-switch",
            "char_id": "hero-solo",
            "name": "Lyra",
            "kind": "sidekick",
            "sidekick_class": "spellcaster",
            "sidekick_subclass": "mage",
            "sidekick_level": 9,
            "auto_scale": False,
            "ac": 12,
            "hp_max": 14,
            "spells": ["CustomDMGift"],
        },
    )
    assert caster_resp.status_code == 201
    assert "Fireball" in caster_resp.json()["spells"]
    assert "CustomDMGift" in caster_resp.json()["spells"]

    sw_resp = client.patch(
        "/api/v1/companions/sk-caster-switch",
        json={"sidekick_subclass": "healer", "sidekick_level": 3, "expected_version": 1},
    )
    assert sw_resp.status_code == 200
    assert "Bless" in sw_resp.json()["spells"]
    assert "CustomDMGift" in sw_resp.json()["spells"]
    assert "Fireball" not in sw_resp.json()["spells"]
    assert "Revivify" not in sw_resp.json()["spells"]

    conv_resp = client.patch(
        "/api/v1/companions/sk-caster-switch",
        json={"kind": "custom", "expected_version": 2},
    )
    assert conv_resp.status_code == 200
    assert conv_resp.json()["kind"] == "custom"
    assert conv_resp.json()["sidekick_class"] is None
    assert conv_resp.json()["spells"] == []

    # 5. Campaign join/detach sync revokes former DM PATCH/DELETE permissions
    await sync_companions_campaign_for_character(mock_db, "hero-solo", "AllyCamp2024")
    doc_in_camp = await mock_db["companions"].find_one({"id": "sk-caster-switch"})
    assert doc_in_camp["campaign_name"] == "AllyCamp2024"
    await sync_companions_campaign_for_character(mock_db, "hero-solo", None)
    doc_detached = await mock_db["companions"].find_one({"id": "sk-caster-switch"})
    assert doc_detached["campaign_name"] is None

    # 6. Cross-campaign isolation even when caller is DM of AllyCamp2024
    cross_camp_resp = client.post(
        "/api/v1/companions",
        json={
            "char_id": "hero-solo",
            "campaign_name": "AllyCamp2024",
            "name": "Cross Camp Leak",
            "kind": "custom",
            "ac": 12,
            "hp_max": 10,
        },
    )
    assert cross_camp_resp.status_code == 403

    # 7. Whitespace-only PATCH name is rejected cleanly (422)
    blank_name_resp = client.patch(
        "/api/v1/companions/sk-caster-switch",
        json={"name": "   ", "expected_version": 3},
    )
    assert blank_name_resp.status_code == 422

    # 8. Unattached campaign Sidekick (char_id: None, same owner) triggers UUID regen, never E11000
    collided = await sync_character_companions_to_db(
        mock_db,
        {
            "char_id": "hero-solo",
            "owner_id": "user-hero-1",
            "char_level": 5,
            "dnd_edition": EDITION_2024,
            "companions": [
                {
                    "id": "sk-camp-2024",
                    "name": "Collide Guard",
                    "kind": "custom",
                    "ac": 15,
                    "hp_max": 30,
                    "hp_current": 30,
                }
            ],
        },
    )
    assert collided["companions"][0]["id"] != "sk-camp-2024"
    new_cid = collided["companions"][0]["id"]
    assert mock_db._db["companions"].find_one({"id": "sk-camp-2024"})["char_id"] is None
    assert (
        mock_db._db["characters"].find_one({"char_id": "hero-solo"})["companions"][0]["id"]
        == new_cid
    )

    # Re-sync preserves and increments existing version rather than resetting to 1
    resynced = await sync_character_companions_to_db(mock_db, collided)
    assert resynced["companions"][0]["version"] == 2

    # 9. Explicit null on non-nullable PATCH fields returns 422 instead of 500
    null_patch_resp = client.patch(
        f"/api/v1/companions/{new_cid}",
        json={"ac": None},
    )
    assert null_patch_resp.status_code == 422

    # 10. Legacy companion missing version can still be PATCHed cleanly
    mock_db._db["companions"].insert_one(
        {
            "id": "sk-no-ver",
            "owner_id": "user-hero-1",
            "char_id": "hero-solo",
            "name": "Legacy Pet",
            "kind": "custom",
            "creature_type": "Beast",
            "ac": 12,
            "hp_current": 10,
            "hp_max": 10,
            "speed": "30 ft.",
            "attacks": [],
            "traits": [],
            "is_active": True,
        }
    )
    no_ver_resp = client.patch("/api/v1/companions/sk-no-ver", json={"hp_current": 7})
    assert no_ver_resp.status_code == 200
    assert no_ver_resp.json()["version"] == 2

    # 11. High-CR creature with STR 23 (> 20) keeps STR 23 even at Lv 5/20 ASI milestones
    dragon_sk = compute_sidekick_state(
        {
            "id": "sk-str-23",
            "name": "Cinderfang",
            "kind": "sidekick",
            "sidekick_class": "warrior",
            "sidekick_subclass": "defender",
            "auto_scale": False,
            "sidekick_level": 12,
            "size": "Huge",
            "cr": "13",
            "ac": 18,
            "hp_max": 178,
            "hp_current": 178,
            "stats": {"STR": 23, "DEX": 10, "CON": 21, "INT": 14, "WIS": 11, "CHA": 19},
        },
        edition=EDITION_2014,
    )
    assert dragon_sk["stats"]["STR"] == 23
