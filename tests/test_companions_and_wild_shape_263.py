import io
import os
from unittest.mock import patch

import mongomock
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from pypdf import PdfReader

from backend.core.schemas import CharacterSchema, CompanionSchema
from backend.repositories.rules_repository import RulesRepository
from backend.services.campaign_service import build_party_update_payload
from backend.services.companion_service import (
    _monster_to_attacks,
    apply_wild_shape_damage,
    build_wild_shape_state,
    can_wild_shape_fly,
    can_wild_shape_swim,
    get_available_companion_templates,
    get_eligible_wild_shape_beasts,
    is_moon_druid,
    wild_shape_max_cr,
)
from backend.services.rest_service import apply_long_rest
from backend.services.stats_service import sync_character_stats
from backend.utils.pdf_exporter import (
    PDFMappingProvider,
    build_companion_pdf_data,
    export_character_to_pdf,
    export_companion_to_pdf,
)
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter

TEMPLATE_PDF = "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf"


class _AsyncResult:
    def __init__(self, modified_count=0, matched_count=0):
        self.modified_count = modified_count
        self.matched_count = matched_count


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, query=None, projection=None):
        return self._coll.find_one(query or {}, projection)

    async def update_one(self, query, update, upsert=False):
        res = self._coll.update_one(query, update, upsert=upsert)
        return _AsyncResult(res.modified_count, res.matched_count)


class _AsyncDatabase:
    def __init__(self):
        self._client = mongomock.MongoClient()
        self._db = self._client["test_companions_263"]

    def __getitem__(self, name):
        return _AsyncCollection(self._db[name])


def _hero(
    *,
    char_class="Druid",
    subclass="",
    level=2,
    edition="2014 Edition",
    stats=None,
    hp_max=20,
    hp_current=20,
):
    return {
        "char_id": "hero-1",
        "owner_id": "user-1",
        "char_name": "Sylvanus",
        "char_class": char_class,
        "subclass": subclass,
        "char_level": level,
        "classes": [{"class_name": char_class, "level": level, "subclass": subclass}],
        "race": "Elf",
        "background": "Hermit",
        "dnd_edition": edition,
        "stats": stats or {"STR": 10, "DEX": 14, "CON": 14, "INT": 12, "WIS": 16, "CHA": 10},
        "hp_max": hp_max,
        "hp_current": hp_current,
        "hp_temp": 0,
        "proficiency_bonus": 2 + (level - 1) // 4,
    }


def test_wild_shape_eligibility_2014_vs_2024():
    repo = RulesRepository()

    # 2014 Level 2 Land Druid: max CR 1/4, no swim, no fly
    d14_l2 = _hero(level=2, subclass="Circle of the Land", edition="2014 Edition")
    assert wild_shape_max_cr(d14_l2) == 0.25
    assert can_wild_shape_swim(d14_l2) is False
    assert can_wild_shape_fly(d14_l2) is False
    beasts_14_l2 = get_eligible_wild_shape_beasts(d14_l2, repo=repo)
    assert any(b["name"] == "Wolf" for b in beasts_14_l2)
    assert all(
        "swim" not in b["speed"].lower() and "fly" not in b["speed"].lower() for b in beasts_14_l2
    )

    # 2024 Level 2 Druid: max CR 1/4, swim IS allowed, fly still locked until L8
    d24_l2 = _hero(level=2, edition="2024 Revision (5.5e)")
    assert wild_shape_max_cr(d24_l2) == 0.25
    assert can_wild_shape_swim(d24_l2) is True
    assert can_wild_shape_fly(d24_l2) is False
    beasts_24_l2 = get_eligible_wild_shape_beasts(d24_l2, repo=repo)
    assert any(b["name"] == "Constrictor Snake" for b in beasts_24_l2)
    assert all("fly" not in b["speed"].lower() for b in beasts_24_l2)

    # Circle of the Moon L6 (2014 & 2024): CR 2 unlocked; L9 -> CR 3; L8+ unlocks fly
    moon_14_l6 = _hero(level=6, subclass="Circle of the Moon", edition="2014 Edition")
    moon_24_l9 = _hero(level=9, subclass="Circle of the Moon", edition="2024 Revision (5.5e)")
    assert wild_shape_max_cr(moon_14_l6) == 2.0
    assert wild_shape_max_cr(moon_24_l9) == 3.0
    assert any(
        b["name"] == "Polar Bear" for b in get_eligible_wild_shape_beasts(moon_14_l6, repo=repo)
    )
    assert any(
        b["name"] == "Giant Eagle" for b in get_eligible_wild_shape_beasts(moon_24_l9, repo=repo)
    )


def test_wild_shape_transform_and_damage_2014_vs_2024():
    bear = {
        "id": "srd_brown_bear_2014",
        "name": "Brown Bear",
        "cr": "1",
        "ac": 11,
        "hp": 34,
        "max_hp": 34,
        "speed": "40 ft., climb 30 ft.",
        "stats": {"str": 19, "dex": 10, "con": 16, "int": 2, "wis": 13, "cha": 7},
        "actions": [
            {"name": "Claws", "attack_bonus": 6, "damage_dice": "2d6+4", "damage_type": "slashing"}
        ],
        "traits": [{"name": "Keen Smell", "description": "Advantage on smell Perception."}],
    }

    # 2014: separate beast HP pool + excess carryover on revert
    d14 = _hero(
        level=4, subclass="Circle of the Moon", edition="2014 Edition", hp_max=30, hp_current=30
    )
    d14["wild_shape"] = build_wild_shape_state(d14, bear)
    assert d14["wild_shape"]["temp_hp_granted"] == 0
    assert d14["wild_shape"]["beast_hp_current"] == 34

    after_hit = apply_wild_shape_damage(d14, 10)
    assert after_hit["wild_shape"]["active"] is True
    assert after_hit["wild_shape"]["beast_hp_current"] == 24
    assert after_hit["hp_current"] == 30

    after_overkill = apply_wild_shape_damage(after_hit, 30)
    assert after_overkill["wild_shape"]["active"] is False
    assert after_overkill["wild_shape"]["beast_hp_current"] == 0
    assert after_overkill["hp_current"] == 24  # 30 - 24 = 6 excess carried over

    # 2024 Moon Druid L6 (WIS 18 -> +4): Temp HP = 3 * 6 = 18, AC = max(11, 13 + 4) = 17
    d24 = _hero(
        level=6,
        subclass="Circle of the Moon",
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 14, "CON": 14, "INT": 10, "WIS": 18, "CHA": 10},
        hp_max=45,
        hp_current=45,
    )
    ws24 = build_wild_shape_state(d24, bear)
    assert ws24["temp_hp_granted"] == 18
    assert ws24["beast_ac"] == 17
    d24["wild_shape"] = ws24
    d24["hp_temp"] = ws24["temp_hp_granted"]

    hit24 = apply_wild_shape_damage(d24, 20)
    assert hit24["wild_shape"]["active"] is True
    assert hit24["hp_temp"] == 0
    assert hit24["hp_current"] == 43  # 18 temp absorbed, 2 hit hero HP


def test_companion_templates_and_auto_scaling_2014_vs_2024():
    ranger_14 = _hero(
        char_class="Ranger",
        subclass="Beast Master",
        level=5,
        edition="2014 Edition",
        stats={"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
    )
    tpls_14 = {t["template_id"]: t for t in get_available_companion_templates(ranger_14)}
    land_14 = tpls_14["primal_land"]
    assert land_14["recommended"] is True
    assert land_14["ac"] == 16  # 13 + PB(3)
    assert land_14["hp_max"] == 30  # 5 + 5*5
    assert land_14["attacks"][0]["attack_bonus"] == 6  # PB(3) + WIS(3)
    assert land_14["attacks"][0]["damage"] == "1d8+5"  # 2 + PB(3)

    ranger_24 = _hero(
        char_class="Ranger",
        subclass="Beast Master",
        level=5,
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 18, "CHA": 10},
    )
    tpls_24 = {t["template_id"]: t for t in get_available_companion_templates(ranger_24)}
    assert len(tpls_24) == 10
    assert "eldritch_cannon_flamethrower" in tpls_24
    assert "eldritch_cannon_protector" in tpls_24
    land_24 = tpls_24["primal_land"]
    assert land_24["ac"] == 17  # 13 + WIS(4)
    # 2024 PHB: physical damage at L3-L6, Force unlocks at L7 (Exceptional Training)
    assert land_24["attacks"][0]["damage_type"] == "slashing"
    assert land_24["attacks"][0]["damage"] == "1d8+6"  # 2 + WIS(4)

    ranger_24_l7 = _hero(
        char_class="Ranger",
        subclass="Beast Master",
        level=7,
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 18, "CHA": 10},
    )
    land_24_l7 = {t["template_id"]: t for t in get_available_companion_templates(ranger_24_l7)}[
        "primal_land"
    ]
    assert land_24_l7["attacks"][0]["damage_type"] == "force"

    # Battle Smith Steel Defender L15 gets +2 AC (17) and scales HP with level
    art_15 = _hero(
        char_class="Artificer",
        subclass="Battle Smith",
        level=15,
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 14, "CON": 14, "INT": 20, "WIS": 12, "CHA": 10},
    )
    sd_tpl = next(
        t for t in get_available_companion_templates(art_15) if t["template_id"] == "steel_defender"
    )
    assert sd_tpl["recommended"] is True
    assert sd_tpl["ac"] == 17
    assert sd_tpl["hp_max"] == 2 + 5 + 5 * 15

    # Leveling character updates auto_scale companions via sync_character_stats
    ranger_24["companions"] = [
        {**land_24, "id": "rex-1", "hp_current": 30},
    ]
    ranger_24["char_level"] = 6
    ranger_24["classes"][0]["level"] = 6
    synced = sync_character_stats(ranger_24)
    assert synced["companions"][0]["hp_max"] == 35
    assert synced["companions"][0]["hp_current"] == 35


def test_long_rest_resets_wild_shape_and_heals_companions():
    hero = _hero(
        level=4,
        subclass="Circle of the Moon",
        edition="2024 Revision (5.5e)",
        hp_max=30,
        hp_current=10,
    )
    hero["wild_shape"] = {
        "active": True,
        "beast_name": "Brown Bear",
        "beast_ac": 16,
        "beast_hp_current": 20,
        "beast_hp_max": 34,
        "beast_speed": "40 ft.",
        "edition_mode": "2024",
    }
    hero["companions"] = [
        {
            "id": "owl-1",
            "name": "Archimedes",
            "kind": "familiar",
            "creature_type": "Fey",
            "ac": 11,
            "hp_current": 0,
            "hp_max": 1,
            "speed": "5 ft., fly 60 ft.",
            "is_active": True,
        }
    ]
    rested = apply_long_rest(hero)
    assert rested["wild_shape"]["active"] is False
    assert rested["companions"][0]["hp_current"] == 1


def test_dual_printable_pdf_export_main_and_companion():
    hero = _hero(
        char_class="Ranger",
        subclass="Beast Master",
        level=5,
        edition="2024 Revision (5.5e)",
        hp_max=44,
        hp_current=44,
    )
    hero["companions"] = [
        {
            "id": "rex-id",
            "name": "Rex",
            "kind": "primal_companion",
            "template_id": "primal_land",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Medium",
            "ac": 16,
            "hp_current": 30,
            "hp_max": 30,
            "speed": "40 ft., climb 40 ft.",
            "stats": {"STR": 14, "DEX": 14, "CON": 15, "INT": 8, "WIS": 14, "CHA": 11},
            "attacks": [
                {
                    "name": "Beast's Strike (Maul)",
                    "attack_bonus": 6,
                    "damage": "1d8+5",
                    "damage_type": "force",
                }
            ],
            "traits": [{"name": "Charge", "description": "+1d6 damage after 20 ft. move."}],
            "is_active": True,
        }
    ]
    synced = sync_character_stats(hero)
    mapper = PDFMappingProvider()
    mapped_main = mapper.get_field_data(synced)
    assert mapped_main["CharacterName"] == "Sylvanus"
    assert "Rex" in str(mapped_main.get("Allies") or "")

    comp_sheet_data = build_companion_pdf_data(synced, synced["companions"][0])
    mapped_comp = mapper.get_field_data(comp_sheet_data)
    assert mapped_comp["CharacterName"] == "Rex"
    assert mapped_comp["AC"] == "16"
    assert mapped_comp["HPMax"] == "30"
    assert mapped_comp["HPCurrent"] == "30"
    assert mapped_comp["Wpn Name"] == "Beast's Strike (Maul)"
    assert mapped_comp["Wpn1 AtkBonus"] == "+6"
    assert "Sylvanus" in str(mapped_comp.get("Allies") or "")

    if os.path.exists(TEMPLATE_PDF):
        main_pdf = export_character_to_pdf(synced, TEMPLATE_PDF)
        assert main_pdf and main_pdf.startswith(b"%PDF")
        main_reader = PdfReader(io.BytesIO(main_pdf))
        main_fields = {k: v.get("/V") for k, v in (main_reader.get_fields() or {}).items()}
        assert main_fields["CharacterName"] == "Sylvanus"
        assert "Rex" in str(main_fields.get("Allies") or "")

        comp_pdf = export_companion_to_pdf(synced, synced["companions"][0], TEMPLATE_PDF)
        assert comp_pdf and comp_pdf.startswith(b"%PDF")
        comp_reader = PdfReader(io.BytesIO(comp_pdf))
        comp_fields = {k: v.get("/V") for k, v in (comp_reader.get_fields() or {}).items()}
        assert comp_fields["CharacterName"] == "Rex"
        assert comp_fields["AC"] == "16"
        assert comp_fields["HPMax"] == "30"
        assert comp_fields["Wpn Name"] == "Beast's Strike (Maul)"
        assert comp_fields["Wpn1 AtkBonus"] == "+6"
        assert "Sylvanus" in str(comp_fields.get("Allies") or "")


@pytest.fixture
def api_client():
    mock_db = _AsyncDatabase()
    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {
        "id": "user-1",
        "username": "druid_player",
    }
    limiter.enabled = False
    yield TestClient(app), mock_db
    app.dependency_overrides = orig
    limiter.reset()


def test_companion_and_wild_shape_endpoints(api_client):
    client, mock_db = api_client
    hero = _hero(level=6, subclass="Circle of the Moon", edition="2024 Revision (5.5e)")
    hero["companions"] = [
        {
            "id": "comp-1",
            "name": "Hoot",
            "kind": "familiar",
            "creature_type": "Fey",
            "ac": 11,
            "hp_current": 1,
            "hp_max": 1,
            "speed": "5 ft., fly 60 ft.",
            "attacks": [
                {"name": "Help", "attack_bonus": 5, "damage": "0", "damage_type": "utility"}
            ],
            "traits": [{"name": "Flyby", "description": "No opportunity attacks."}],
            "is_active": True,
        }
    ]
    hero["wild_shape"] = {
        "active": True,
        "beast_name": "Brown Bear",
        "cr": "1",
        "beast_ac": 16,
        "beast_hp_current": 34,
        "beast_hp_max": 34,
        "beast_speed": "40 ft., climb 30 ft.",
        "edition_mode": "2024",
    }
    validated = CharacterSchema.model_validate(hero).model_dump()
    mock_db["characters"]._coll.insert_one(validated)

    # Rules endpoints (2014 & 2024)
    r1 = client.get(
        "/api/v1/rules/wild-shape/beasts",
        params={"edition": "2024", "druid_level": 6, "subclass": "Circle of the Moon"},
    )
    assert r1.status_code == 200
    assert any(b["name"] == "Brown Bear" for b in r1.json())

    r2 = client.get(
        "/api/v1/rules/companions/templates",
        params={
            "edition": "2014",
            "char_class": "Ranger",
            "subclass": "Beast Master",
            "char_level": 5,
        },
    )
    assert r2.status_code == 200
    assert r2.json()[0]["recommended"] is True

    # Companion & Wild Shape PDF export (uses real template locally; stubs binary render in CI where copyrighted template PDF is gitignored)
    if os.path.exists(TEMPLATE_PDF):
        pdf_comp = client.post("/api/v1/characters/hero-1/companions/comp-1/export-pdf")
        assert pdf_comp.status_code == 200
        assert pdf_comp.headers["content-type"] == "application/pdf"
        assert pdf_comp.content.startswith(b"%PDF")

        pdf_ws = client.post("/api/v1/characters/hero-1/wild-shape/export-pdf")
        assert pdf_ws.status_code == 200
        assert pdf_ws.content.startswith(b"%PDF")
    else:
        with patch(
            "server.routers.character_router.export_companion_to_pdf",
            return_value=b"%PDF-1.4\n%%EOF\n",
        ):
            pdf_comp = client.post("/api/v1/characters/hero-1/companions/comp-1/export-pdf")
            assert pdf_comp.status_code == 200
            assert pdf_comp.headers["content-type"] == "application/pdf"
            assert pdf_comp.content.startswith(b"%PDF")

            pdf_ws = client.post("/api/v1/characters/hero-1/wild-shape/export-pdf")
            assert pdf_ws.status_code == 200
            assert pdf_ws.content.startswith(b"%PDF")

    # Unknown companion -> 404
    missing = client.post("/api/v1/characters/hero-1/companions/does-not-exist/export-pdf")
    assert missing.status_code == 404

    # IDOR check: different user cannot export
    app.dependency_overrides[get_current_user] = lambda: {
        "id": "other-user",
        "username": "intruder",
    }
    idor = client.post("/api/v1/characters/hero-1/companions/comp-1/export-pdf")
    assert idor.status_code == 404


def test_review_regressions_multiclass_non_moon_neg_mods_and_ws_long_rest():
    # 1. Multiclass subclass scoping: Druid 2 + Sorcerer 3 ("Lunar Moon") must NOT be Moon Druid
    mc_druid = _hero(
        char_class="Sorcerer",
        subclass="Lunar Moon Sorcery",
        level=5,
        edition="2014 Edition",
    )
    mc_druid["classes"] = [
        {"class_name": "Sorcerer", "level": 3, "subclass": "Lunar Moon Sorcery"},
        {"class_name": "Druid", "level": 2, "subclass": "Circle of the Land"},
    ]
    assert is_moon_druid(mc_druid) is False
    assert wild_shape_max_cr(mc_druid) == 0.25

    # 2. 2024 non-Moon Druid gets 1x Druid Level Temp HP (not 3x) and normal beast AC
    d24_land = _hero(
        level=5,
        subclass="Circle of the Land",
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 14, "CON": 14, "INT": 10, "WIS": 20, "CHA": 10},
    )
    wolf = {
        "id": "srd_wolf_2024",
        "name": "Wolf",
        "cr": "1/4",
        "ac": 13,
        "hp": 11,
        "speed": "40 ft.",
    }
    ws_land = build_wild_shape_state(d24_land, wolf)
    assert ws_land["temp_hp_granted"] == 5
    assert ws_land["beast_ac"] == 13

    # 3. Negative ability modifiers never emit invalid "+-" dice strings, and PDF formats negative bonuses & 0 HP cleanly
    low_wis_ranger = _hero(
        char_class="Ranger",
        subclass="Beast Master",
        level=5,
        edition="2024 Revision (5.5e)",
        stats={"STR": 10, "DEX": 14, "CON": 14, "INT": 6, "WIS": 4, "CHA": 10},
    )
    tpls = {t["template_id"]: t for t in get_available_companion_templates(low_wis_ranger)}
    assert "+-" not in tpls["primal_land"]["attacks"][0]["damage"]
    assert tpls["primal_land"]["attacks"][0]["damage"] == "1d8-1"

    low_wis_ranger["wild_shape"] = {
        "active": True,
        "beast_name": "Wolf",
        "cr": "1/4",
        "beast_ac": 13,
        "beast_hp_current": 0,
        "beast_hp_max": 11,
        "beast_speed": "40 ft.",
        "attacks": [{"name": "Weak Bite", "attack_bonus": -1, "damage": "1d4-1"}],
        "edition_mode": "2014",
    }
    ws_pdf_data = build_companion_pdf_data(
        low_wis_ranger, low_wis_ranger["wild_shape"], is_wild_shape=True
    )
    assert ws_pdf_data["hp_current"] == 0
    mapped_allies = str(PDFMappingProvider().get_field_data(low_wis_ranger).get("Allies") or "")
    assert "+-" not in mapped_allies
    assert "(-1 · 1d4-1)" in mapped_allies
    if os.path.exists(TEMPLATE_PDF):
        main_pdf = export_character_to_pdf(low_wis_ranger, TEMPLATE_PDF)
        main_fields = {
            k: v.get("/V") for k, v in (PdfReader(io.BytesIO(main_pdf)).get_fields() or {}).items()
        }
        assert "+-" not in str(main_fields.get("Allies") or "")
        assert "(-1 · 1d4-1)" in str(main_fields.get("Allies") or "")

    # 4. DM Party Long Rest WS payload includes updated wild_shape & companions
    rested = apply_long_rest(low_wis_ranger)
    ws_payload = build_party_update_payload(rested, source="dm", action="long_rest")
    assert "wild_shape" in ws_payload
    assert ws_payload["wild_shape"]["active"] is False
    assert "companions" in ws_payload

    # 5. 2024 Level 2 Druid with pre-set Circle of the Moon is NOT Moon Druid until L3
    d24_l2_moon = _hero(level=2, subclass="Circle of the Moon", edition="2024 Revision (5.5e)")
    assert is_moon_druid(d24_l2_moon) is False
    d24_l3_moon = _hero(level=3, subclass="Circle of the Moon", edition="2024 Revision (5.5e)")
    assert is_moon_druid(d24_l3_moon) is True

    # 6. 2024 Find Steed uses CHA modifier (not WIS/INT), and PDF prints Save / — for save/utility actions
    pal24 = _hero(
        char_class="Paladin",
        level=5,
        edition="2024 Revision (5.5e)",
        stats={"STR": 16, "DEX": 10, "CON": 14, "INT": 20, "WIS": 20, "CHA": 14},
    )
    pal_tpls = {t["template_id"]: t for t in get_available_companion_templates(pal24)}
    assert (
        pal_tpls["find_steed"]["attacks"][0]["attack_bonus"] == 3 + 2
    )  # PB(3) + CHA(+2), not WIS(+5)

    flamethrower = pal_tpls["eldritch_cannon_flamethrower"]
    flame_pdf_data = build_companion_pdf_data(pal24, flamethrower)
    assert flame_pdf_data["weapons"][0]["attack_bonus"] == "Save"
    protector = pal_tpls["eldritch_cannon_protector"]
    prot_pdf_data = build_companion_pdf_data(pal24, protector)
    assert prot_pdf_data["weapons"][0]["attack_bonus"] == "—"


def test_pass3_real_srd_actions_wild_shape_pdf_raw_schema_and_dm_revert(api_client):
    client, mock_db = api_client
    repo = RulesRepository()

    # 1. Real SRD Brown Bear (Multiattack with attack_bonus=None, damage_dice=None) & Red Dragon Wyrmling (Fire Breath save)
    monsters_2014 = repo.get_all_monsters("2014 Edition")
    brown_bear = next(m for m in monsters_2014 if m["name"] == "Brown Bear")
    bear_attacks = _monster_to_attacks(brown_bear)
    assert [a["name"] for a in bear_attacks] == ["Bite", "Claws"]
    assert all(a["kind"] == "attack" for a in bear_attacks)

    wyrmling = next(m for m in monsters_2014 if m["name"] == "Red Dragon Wyrmling")
    wyrm_attacks = {a["name"]: a for a in _monster_to_attacks(wyrmling)}
    assert wyrm_attacks["Bite"]["kind"] == "attack"
    assert wyrm_attacks["Fire Breath"]["kind"] == "save"
    assert wyrm_attacks["Fire Breath"]["damage"] == "7d6"

    # 2. Wild Shape printable PDF retains Druid INT/WIS/CHA & saves, and uses Druid HP + Temp HP in 2024 vs Beast HP in 2014
    druid_2014 = _hero(
        level=4,
        subclass="Circle of the Moon",
        edition="2014 Edition",
        hp_max=32,
        hp_current=28,
        stats={"STR": 10, "DEX": 12, "CON": 14, "INT": 14, "WIS": 18, "CHA": 12},
    )
    druid_2014["saving_throws"] = ["INT", "WIS"]
    druid_2014["skill_proficiencies"] = ["Perception"]
    ws_14 = build_wild_shape_state(druid_2014, brown_bear)
    ws_14["beast_hp_current"] = 21
    pdf_data_14 = build_companion_pdf_data(druid_2014, ws_14, is_wild_shape=True)
    assert pdf_data_14["stats"]["STR"] == 19  # Beast STR
    assert pdf_data_14["stats"]["INT"] == 14  # Druid INT retained
    assert pdf_data_14["stats"]["WIS"] == 18  # Druid WIS retained
    assert pdf_data_14["stats"]["CHA"] == 12  # Druid CHA retained
    assert pdf_data_14["saving_throws"] == ["INT", "WIS"]
    assert pdf_data_14["passive_perception"] == 10 + 4 + 2  # 10 + WIS(+4) + PB(2)
    assert pdf_data_14["hp_max"] == 34  # 2014 uses Beast HP
    assert pdf_data_14["hp_current"] == 21
    assert pdf_data_14["hp_temp"] == 0

    druid_2024 = _hero(
        level=6,
        subclass="Circle of the Moon",
        edition="2024 Revision (5.5e)",
        hp_max=48,
        hp_current=35,
        stats={"STR": 10, "DEX": 12, "CON": 14, "INT": 16, "WIS": 20, "CHA": 12},
    )
    druid_2024["saving_throws"] = ["INT", "WIS"]
    ws_24 = build_wild_shape_state(druid_2024, brown_bear)
    pdf_data_24 = build_companion_pdf_data(druid_2024, ws_24, is_wild_shape=True)
    assert pdf_data_24["stats"]["STR"] == 19
    assert pdf_data_24["stats"]["INT"] == 16
    assert pdf_data_24["stats"]["WIS"] == 20
    assert pdf_data_24["stats"]["CHA"] == 12
    assert pdf_data_24["hp_max"] == 48  # 2024 retains Druid HP
    assert pdf_data_24["hp_current"] == 35
    assert pdf_data_24["hp_temp"] == 18  # 3 * Druid Lvl 6
    mapped_ws_24 = PDFMappingProvider().get_field_data(pdf_data_24)
    assert mapped_ws_24["HPMax"] == "48"
    assert mapped_ws_24["HPCurrent"] == "35"
    assert mapped_ws_24["HPTemp"] == "18"
    assert mapped_ws_24["WIS"] == "20"
    if os.path.exists(TEMPLATE_PDF):
        ws_pdf_24_bytes = export_companion_to_pdf(
            druid_2024, ws_24, TEMPLATE_PDF, is_wild_shape=True
        )
        ws_fields_24 = {
            k: v.get("/V")
            for k, v in (PdfReader(io.BytesIO(ws_pdf_24_bytes)).get_fields() or {}).items()
        }
        assert ws_fields_24["HPMax"] == "48"
        assert ws_fields_24["HPCurrent"] == "35"
        assert ws_fields_24["HPTemp"] == "18"
        assert ws_fields_24["WIS"] == "20"

    # 3. 2024 Paladin L17 Find Steed scales up to 5th-level spell slot
    pal17 = _hero(
        char_class="Paladin",
        level=17,
        edition="2024 Revision (5.5e)",
        stats={"STR": 18, "DEX": 10, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
    )
    pal17_tpls = {t["template_id"]: t for t in get_available_companion_templates(pal17)}
    assert pal17_tpls["find_steed"]["ac"] == 15
    assert pal17_tpls["find_steed"]["hp_max"] == 55
    assert pal17_tpls["find_steed"]["attacks"][0]["damage"] == "1d8+5"

    # 4. Schema validator resilience on malformed strings & max_length=50 bound on companions
    coerced = CompanionSchema.model_validate(
        {
            "name": "Resilient Ally",
            "hp_current": "",
            "hp_max": "not-a-number",
            "stats": {"STR": "", "DEX": "14", "CON": "bad"},
        }
    )
    assert coerced.hp_current == 0
    assert coerced.hp_max == 1
    assert coerced.stats.STR == 10
    assert coerced.stats.DEX == 14
    assert coerced.stats.CON == 10

    oversized_hero = _hero()
    oversized_hero["companions"] = [{"name": f"Ally {i}"} for i in range(51)]
    with pytest.raises(ValidationError):
        CharacterSchema.model_validate(oversized_hero)

    # 5. DM dropping a Wild Shaped Druid to 0 HP via PATCH /party/{char_id}/state reverts wild_shape.active
    mock_db["campaigns"]._coll.insert_one(
        {
            "campaign_name": "Ironwood",
            "owner_id": "user-1",
            "dm_id": "user-1",
            "party": ["hero-dm-ws"],
            "dnd_edition": "2024 Revision (5.5e)",
        }
    )
    mock_db["campaign_members"]._coll.insert_one(
        {"campaign_id": "Ironwood", "user_id": "user-1", "role": "dm"}
    )
    druid_doc = CharacterSchema.model_validate(
        {
            **druid_2024,
            "char_id": "hero-dm-ws",
            "active_campaign": "Ironwood",
            "wild_shape": ws_24,
        }
    ).model_dump()
    mock_db["characters"]._coll.insert_one(druid_doc)

    patch_resp = client.patch(
        "/api/v1/campaigns/Ironwood/party/hero-dm-ws/state",
        json={"hp_current": 0},
    )
    assert patch_resp.status_code == 200
    saved_after = mock_db["characters"]._coll.find_one({"char_id": "hero-dm-ws"})
    assert saved_after["hp_current"] == 0
    assert saved_after["wild_shape"]["active"] is False
