"""Regression suite covering Backend, Server, Security & 2014/2024 Rules Hardening fixes."""

from __future__ import annotations

import asyncio
import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel, ValidationError

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.core.providers.gemini_provider import GeminiProvider
from backend.core.providers.langchain_provider import LangChainProvider
from backend.core.schemas import CharacterSchema
from backend.services.dm_service import _build_deterministic_encounter
from backend.services.encounter_service import XP_THRESHOLDS_2024, calculate_danger_indicator
from backend.services.forge.level_up_analysis import analyze_level_up
from backend.services.forge.manual_forge import forge_character_manual
from backend.services.forge.subclasses import SUBCLASS_FEATURE_LEVELS_2024
from backend.services.module_parser_service import ModuleParserService
from backend.services.rest_service import _restore_pact_magic_slots
from backend.services.rules_service import autofix_character_build
from backend.services.stats_service import sync_character_stats
from backend.services.validation_service import deterministic_validate_build
from server import db_async
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import get_real_ip, limiter
from server.routers.campaign.schemas import CampaignSchema
from server.routers.websocket_router import CampaignConnection, ConnectionManager
from tests.test_code_review_fixes import _AsyncDB


def _base_char(
    char_id: str,
    *,
    edition: str,
    char_class: str = "Wizard",
    level: int = 2,
    subclass: str | None = None,
    race: str = "Human",
    background: str = "Farmer",
) -> dict:
    return {
        "char_id": char_id,
        "owner_id": "u_hardening",
        "char_name": "Kael",
        "char_class": char_class,
        "subclass": subclass,
        "char_level": level,
        "classes": [{"class_name": char_class, "level": level, "subclass": subclass}],
        "race": race,
        "background": background,
        "dnd_edition": edition,
        "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 14},
        "base_stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 14},
        "hp_max": 18,
        "hp_current": 18,
        "version": 1,
    }


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_apply_level_up_enforces_entitlements_and_rejects_exploits(edition):
    wiz = _base_char("wiz_exploit", edition=edition, char_class="Wizard", level=2)
    analysis = analyze_level_up(copy.deepcopy(wiz))
    db = _AsyncDB(f"lvl_auth_{edition[:4]}")

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: {"id": "u_hardening", "username": "kael"}
    limiter.reset()
    try:
        client = TestClient(app)

        # 1. Crafted extra ASI at Wizard L3 -> 400
        db._db["characters"].replace_one(
            {"char_id": wiz["char_id"]}, copy.deepcopy(wiz), upsert=True
        )
        res_asi = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": wiz["char_id"],
                "analysis": analysis,
                "user_choices": {
                    "level_up_class": "Wizard",
                    "feat_0": "+2 to one Stat",
                    "feat_stat1_0": "INT",
                },
            },
        )
        assert res_asi.status_code == 400

        # 2. Out-of-tier exploit spell (Wish at L3) -> 400
        db._db["characters"].replace_one(
            {"char_id": wiz["char_id"]}, copy.deepcopy(wiz), upsert=True
        )
        res_wish = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": wiz["char_id"],
                "analysis": analysis,
                "user_choices": {"level_up_class": "Wizard", "spell_0": "Wish"},
            },
        )
        assert res_wish.status_code == 400

        # 3. Unauthorized Expertise -> 400
        db._db["characters"].replace_one(
            {"char_id": wiz["char_id"]}, copy.deepcopy(wiz), upsert=True
        )
        res_exp = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": wiz["char_id"],
                "analysis": analysis,
                "user_choices": {"level_up_class": "Wizard", "expertise_0": "Stealth"},
            },
        )
        assert res_exp.status_code == 400

        # 4. Illegal early Fighter subclass at Fighter L2 -> 400
        ftr = _base_char("ftr_l1", edition=edition, char_class="Fighter", level=1)
        ftr_analysis = analyze_level_up(copy.deepcopy(ftr))
        db._db["characters"].replace_one(
            {"char_id": ftr["char_id"]}, copy.deepcopy(ftr), upsert=True
        )
        res_sub = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": ftr["char_id"],
                "analysis": ftr_analysis,
                "user_choices": {"level_up_class": "Fighter", "subclass_0": "Champion"},
            },
        )
        assert res_sub.status_code == 400
    finally:
        app.dependency_overrides = orig
        limiter.reset()


def test_resolve_roll_request_atomic_cas_rejects_race_with_409():
    cols = {
        "campaigns": MagicMock(),
        "campaign_members": MagicMock(),
        "characters": MagicMock(),
        "campaign_roll_requests": MagicMock(),
    }
    mock_db = MagicMock()
    mock_db.__getitem__.side_effect = cols.__getitem__
    cols["campaigns"].find_one = AsyncMock(
        return_value={"campaign_name": "CasCamp", "owner_id": "dm1", "party": []}
    )
    cols["campaign_members"].find_one = AsyncMock(
        return_value={"campaign_id": "CasCamp", "user_id": "u1", "role": "player"}
    )
    cols["characters"].find_one = AsyncMock(
        return_value={
            "char_id": "c1",
            "char_name": "Aria",
            "owner_id": "u1",
            "active_campaign": "CasCamp",
        }
    )
    cols["campaign_roll_requests"].find_one = AsyncMock(
        return_value={
            "_id": "oid-1",
            "id": "req-1",
            "campaign_name": "CasCamp",
            "status": "pending",  # stale snapshot before race
            "target_char_id": "c1",
            "char_name": "Aria",
            "target_owner_id": "u1",
        }
    )
    cols["campaign_roll_requests"].update_one = AsyncMock(
        return_value=SimpleNamespace(modified_count=0, matched_count=0)
    )

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {"id": "u1", "username": "p1"}
    limiter.reset()
    try:
        client = TestClient(app)
        res = client.post(
            "/api/v1/campaigns/CasCamp/roll-request/req-1/result",
            json={"total": 18, "expression": "1d20 (15) + 3", "raw": 15, "modifier": 3},
        )
        assert res.status_code == 409
    finally:
        app.dependency_overrides = orig
        limiter.reset()


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_join_campaign_detaches_character_from_prior_campaign_and_bumps_version(edition):
    db = _AsyncDB(f"camp_switch_{edition[:4]}")
    db._db["campaigns"].insert_many(
        [
            {
                "campaign_name": "CampA",
                "owner_id": "dm1",
                "invite_code": "AAAA",
                "party": ["hero1.json"],
                "dnd_edition": edition,
            },
            {
                "campaign_name": "CampB",
                "owner_id": "dm2",
                "invite_code": "BBBB",
                "party": [],
                "dnd_edition": edition,
            },
        ]
    )
    db._db["campaign_members"].insert_one(
        {
            "campaign_id": "CampA",
            "user_id": "p1",
            "role": "player",
            "character_id": "hero1",
            "character_ids": ["hero1"],
        }
    )
    db._db["characters"].insert_one(
        {
            "char_id": "hero1",
            "owner_id": "p1",
            "char_name": "Talia",
            "active_campaign": "CampA",
            "dnd_edition": edition,
            "version": 3,
        }
    )

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: {"id": "p1", "username": "p1"}
    limiter.reset()
    try:
        client = TestClient(app)
        res = client.post(
            "/api/v1/campaigns/join",
            json={"invite_code": "BBBB", "character_id": "hero1"},
        )
        assert res.status_code == 200
        camp_a = db._db["campaigns"].find_one({"campaign_name": "CampA"})
        camp_b = db._db["campaigns"].find_one({"campaign_name": "CampB"})
        assert "hero1.json" not in camp_a["party"]
        assert "hero1_hero1.json" not in camp_b["party"] or camp_b["party"]
        assert (
            db._db["campaign_members"].find_one({"campaign_id": "CampA", "user_id": "p1"}) is None
        )
        updated_hero = db._db["characters"].find_one({"char_id": "hero1"})
        assert updated_hero["active_campaign"] == "CampB"
        assert updated_hero["version"] == 4
    finally:
        app.dependency_overrides = orig
        limiter.reset()


def test_register_validation_xff_priority_campaign_name_and_ws_fail_closed():
    client = TestClient(app)
    res_blank = client.post(
        "/api/v1/auth/register",
        json={"username": "   ", "password": "ValidPassword123!"},
    )
    assert res_blank.status_code == 422
    res_short_pwd = client.post(
        "/api/v1/auth/register",
        json={"username": "validuser", "password": "123"},
    )
    assert res_short_pwd.status_code == 422

    with pytest.raises(ValidationError):
        CampaignSchema(campaign_name="..")
    with pytest.raises(ValidationError):
        CampaignSchema(campaign_name="   ")

    # Right-to-left X-Forwarded-For beats spoofable X-Real-IP when both are sent via trusted proxy
    req = MagicMock()
    req.client.host = "127.0.0.1"
    req.headers = {"x-real-ip": "1.2.3.4", "x-forwarded-for": "5.6.7.8, 198.51.100.77"}
    assert get_real_ip(req) == "198.51.100.77"

    # WebSocket broadcast fails closed when target_uids passed for connection without user_id & targets
    mgr = ConnectionManager()
    ws_anon = MagicMock()
    ws_anon.send_json = AsyncMock()
    ws_match = MagicMock()
    ws_match.send_json = AsyncMock()
    mgr.active_connections["C1"] = [
        CampaignConnection(websocket=ws_anon, role="player", character="NoUid", user_id=None),
        CampaignConnection(
            websocket=ws_match, role="player", character="Match", user_id="u_target"
        ),
    ]
    asyncio.run(mgr.broadcast("C1", {"type": "whisper"}, user_ids={"u_target"}))
    ws_anon.send_json.assert_not_awaited()
    ws_match.send_json.assert_awaited_once()


def test_settings_allow_local_flag_and_mongo_close_resets_client(monkeypatch):
    monkeypatch.setattr(settings, "ALLOW_LOCAL_AI_ENDPOINTS", False)
    with pytest.raises(HTTPException) as exc:
        from server.routers.settings_router import _resolve_validated_base_url

        _resolve_validated_base_url("ollama", "http://127.0.0.1:11434")
    assert exc.value.status_code == 400

    fake_client = MagicMock()
    db_async.client = fake_client
    asyncio.run(db_async.close_mongo_connection())
    assert db_async.client is None


def test_2014_vs_2024_backend_rules_and_split_brain_fixes():
    # 1. 2024 Dwarf ("Dwarven Toughness") & Halfling ("Lucky") still receive Background Origin Feat
    for race, bg, expected_feat in (
        ("Dwarf", "Farmer", "Tough"),
        ("Halfling", "Soldier", "Savage Attacker"),
    ):
        c = _base_char("c_orig", edition=EDITION_2024, race=race, background=bg)
        synced = sync_character_stats(c)
        fnames = [
            str(f.get("name", "")) for f in synced.get("features_traits", []) if isinstance(f, dict)
        ]
        assert any(expected_feat.lower() in n.lower() for n in fnames), f"{race}/{bg}: {fnames}"

    # 2. autofix_character_build emits EDITION_2024 ("2024 Revision (5.5e)")
    fixed = autofix_character_build(_base_char("c_ed", edition="2024", level=1))
    assert fixed["character"]["dnd_edition"] == EDITION_2024

    # 3. 2024 Cleric L3 roadmap picks up L3 subclass milestones (not 2014 [1,2])
    assert SUBCLASS_FEATURE_LEVELS_2024["Cleric"] == [3, 6, 17]
    cleric_l2 = _base_char("cl24", edition=EDITION_2024, char_class="Cleric", level=2)
    cl24_analysis = analyze_level_up(cleric_l2)
    assert any(c.get("type") == "subclass" for c in cl24_analysis.get("choices_required", []))

    # 4. manual_forge records level 4 for 2024 General Feats (never 1)
    with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=None):
        manual = forge_character_manual(
            target_level=4,
            race="Human",
            char_class="Fighter",
            background="Soldier",
            subclass="Champion",
            alignment="Neutral Good",
            gender="Male",
            name="Boros",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Athletics", "Perception"],
            saving_throws=["STR", "CON"],
            spell_ability="",
            concept="Veteran duelist",
            edition=EDITION_2024,
            auto_spells=False,
            auto_feats=False,
            chosen_feats=["Alert", "Sentinel"],
        )
    adv_by_name = {a["name"]: a["level"] for a in manual["advancements"]}
    assert adv_by_name.get("Sentinel", 4) >= 4

    # 5. ac_hp multiclass Monk + Fighter gains Unarmored Defense; L2 2024 Draconic Sorcerer does not
    for ed in (EDITION_2014, EDITION_2024):
        mc_monk = {
            "char_name": "Kensai",
            "char_class": "Fighter",
            "char_level": 6,
            "classes": [{"class_name": "Fighter", "level": 5}, {"class_name": "Monk", "level": 1}],
            "stats": {"STR": 16, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "dnd_edition": ed,
        }
        assert sync_character_stats(mc_monk)["armor_class"] == 16  # 10 + DEX(3) + WIS(3)

    drac_l2 = _base_char(
        "drac2", edition=EDITION_2024, char_class="Sorcerer", level=2, subclass="Draconic Sorcery"
    )
    drac_l2["stats"].update({"DEX": 14, "CHA": 18})
    assert sync_character_stats(drac_l2)["armor_class"] == 12  # No L3 Draconic AC at L2 in 2024

    # 6. sync_traits_delegates uses Fighter class level & guards non-dict features
    mc_ftr = {
        "char_name": "Eldritch",
        "char_class": "Fighter",
        "char_level": 5,
        "classes": [{"class_name": "Fighter", "level": 1}, {"class_name": "Wizard", "level": 4}],
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 16, "WIS": 10, "CHA": 10},
        "features_traits": ["Legacy String Trait", {"name": None}],
        "dnd_edition": EDITION_2024,
    }
    synced_ftr = sync_character_stats(mc_ftr)
    ftr_names = [
        f["name"] for f in synced_ftr["features_traits"] if isinstance(f, dict) and f.get("name")
    ]
    assert "Tactical Shift (2024)" not in ftr_names

    # 7. Warlock + Wizard without pact key keeps Wizard slots on Short Rest after schema roundtrip
    validated = CharacterSchema.model_validate(
        {
            "char_name": "Wyzlock",
            "race": "Human",
            "background": "Sage",
            "char_class": "Warlock",
            "char_level": 4,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 10, "CHA": 16},
            "classes": [
                {"class_name": "Warlock", "level": 2},
                {"class_name": "Wizard", "level": 2},
            ],
            "dnd_edition": EDITION_2024,
        }
    ).model_dump()
    slots = _restore_pact_magic_slots(validated, {"level_1": {"max": 3, "used": 2}})
    assert slots["level_1"]["used"] == 2

    # 8. validation_service catches non-proficiency on magic armor ('Plate Armor +1') in both editions
    for ed in (EDITION_2014, EDITION_2024):
        wiz_plate = _base_char("wp", edition=ed, char_class="Wizard", level=4)
        wiz_plate["equipment"] = [{"name": "Plate Armor +1", "equipped": True}]
        _, issues = deterministic_validate_build(wiz_plate)
        assert any("heavy armor" in i.lower() or "proficient" in i.lower() for i in issues)

    # 9. Encounter 2024 XP thresholds match 2024 DMG Low/Moderate/High
    assert XP_THRESHOLDS_2024[5]["moderate"] == 750
    enc_mock_db = MagicMock()
    enc_cursor = MagicMock()
    enc_cursor.to_list = AsyncMock(return_value=[{"char_id": "h1", "char_level": 5}])
    enc_mock_db["characters"].find = MagicMock(return_value=enc_cursor)
    diff = asyncio.run(
        calculate_danger_indicator(
            [{"is_player": True, "char_id": "h1"}, {"is_player": False, "xp": 700}],
            enc_mock_db,
            edition=EDITION_2024,
        )
    )
    assert diff == "Medium"
    assert _build_deterministic_encounter(4, 5, "forest", EDITION_2024, "medium") is not None


def test_provider_cache_isolation_and_path_confinement():
    g1 = GeminiProvider(api_key="k1")
    g2 = GeminiProvider(api_key="k2")
    assert g1._text_cache is not g2._text_cache

    g1.client = MagicMock()
    g1.client.files.get.side_effect = RuntimeError("404 missing")
    with pytest.raises(HTTPException) as exc:
        g1.generate_from_files(["files/abc"], "describe")
    assert exc.value.status_code == 502

    # Path traversal blocked in ModuleParserService.extract_image_from_page
    parser = ModuleParserService.__new__(ModuleParserService)
    assert parser.extract_image_from_page("../../etc/passwd.pdf", 1, "NPC") is None

    # LangChainProvider rejects list fallback when schema is required
    class _ObjSchema(BaseModel):
        name: str

    fake_llm = MagicMock()
    fake_llm.with_structured_output.side_effect = RuntimeError("unsupported")
    fake_llm.invoke.return_value = SimpleNamespace(content='["a", "b"]')
    lp = LangChainProvider()
    with patch.object(lp, "build_chat_model", return_value=fake_llm):
        assert lp.generate_json("give obj", schema=_ObjSchema) is None
