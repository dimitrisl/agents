from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services.forge.recommendations import clear_recommendation_cache
from backend.services.forge_service import generate_level_up_build_recommendations
from server.main import app


@pytest.fixture
def test_client():
    return TestClient(app)


@pytest.fixture
def sample_fighter():
    return {
        "char_name": "Valeros",
        "char_class": "Fighter",
        "char_level": 3,
        "race": "Human",
        "background": "Soldier",
        "alignment": "Neutral Good",
        "dnd_edition": EDITION_2014,
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 8},
        "hit_dice": "d10",
        "hp_max": 28,
        "proficiency_bonus": 2,
        "features_traits": [],
        "equipment": [{"name": "Longsword"}],
        "spells": {"cantrips": []},
    }


def test_generate_level_up_build_recommendations_fallback(sample_fighter):
    with patch(
        "backend.services.forge_service.generate_ai_json", side_effect=Exception("API down")
    ):
        recs = generate_level_up_build_recommendations(
            sample_fighter, target_class="Fighter", target_level=4
        )
        assert recs["character_name"] == "Valeros"
        assert recs["target_class"] == "Fighter"
        assert recs["target_level"] == 4
        assert len(recs["builds"]) == 3

        for b in recs["builds"]:
            assert "build_name" in b
            assert "theme" in b
            assert "playstyle_summary" in b
            assert len(b["pros"]) > 0
            assert len(b["cons"]) > 0
            assert b["recommended_feat_or_asi"] is not None  # Level 4 has ASI
            assert (
                b["recommended_subclass"] is not None
            )  # Subclass needed for lvl 4 fighter without one


def test_generate_level_up_build_recommendations_with_ai(sample_fighter):
    mock_ai_json = {
        "builds": [
            {
                "build_name": "Champion of the Forge",
                "theme": "Crit-fishing bruiser",
                "playstyle_summary": "Charge into battle and take advantage of expanded crit range.",
                "pros": ["High critical hit chance", "Simple and effective"],
                "cons": ["Limited tactical utility"],
                "recommended_subclass": "Champion",
                "recommended_feat_or_asi": "Great Weapon Master",
                "recommended_spells": [],
                "key_tactics": ["Flank enemies for advantage"],
            }
        ]
    }

    with patch("backend.services.forge_service.generate_ai_json", return_value=mock_ai_json):
        recs = generate_level_up_build_recommendations(
            sample_fighter, target_class="Fighter", target_level=4
        )
        assert len(recs["builds"]) == 1
        assert recs["builds"][0]["build_name"] == "Champion of the Forge"
        assert recs["builds"][0]["recommended_subclass"] == "Champion"
        assert recs["builds"][0]["recommended_feat_or_asi"] == "Great Weapon Master"


def test_level_up_recommendations_endpoint(test_client, sample_fighter):
    from server.dependencies.auth import get_current_user

    app.dependency_overrides[get_current_user] = lambda: {
        "id": "test_user_id",
        "username": "testuser",
    }

    with patch(
        "backend.services.forge_service.generate_ai_json", side_effect=Exception("Fast fallback")
    ):
        try:
            response = test_client.post(
                "/api/v1/forge/level-up-recommendations",
                json={
                    "character": sample_fighter,
                    "target_class": "Fighter",
                    "target_level": 4,
                },
            )
            assert response.status_code == 200
            data = response.json()
            assert data["character_name"] == "Valeros"
            assert data["target_level"] == 4
            assert len(data["builds"]) == 3
        finally:
            app.dependency_overrides.pop(get_current_user, None)


def test_level_up_recommendations_level_5_wizard():
    wizard = {
        "char_name": "Elminster",
        "char_class": "Wizard",
        "char_level": 5,
        "subclass": "Evocation",
        "race": "Human",
        "background": "Sage",
        "alignment": "Neutral Good",
        "dnd_edition": EDITION_2014,
        "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 18, "WIS": 12, "CHA": 10},
        "hit_dice": "d6",
        "hp_max": 32,
        "features_traits": [],
        "equipment": [{"name": "Staff"}],
        "spells": {"level_1": ["Magic Missile", "Shield"], "level_2": ["Misty Step"]},
    }

    with patch(
        "backend.services.forge_service.generate_ai_json", side_effect=Exception("API down")
    ):
        recs = generate_level_up_build_recommendations(
            wizard, target_class="Wizard", target_level=6
        )
        assert recs["target_level"] == 6
        assert len(recs["builds"]) == 3

        for b in recs["builds"]:
            ms = b["future_milestones"]
            assert len(ms) >= 3
            # Crucial: milestones MUST start at level 6, NOT level 10!
            assert any("Level 6:" in m for m in ms)
            assert any("Level 7:" in m for m in ms)
            assert any("Level 8:" in m for m in ms)
            assert not any("Level 1:" in m for m in ms)
            # Level 8 must be an ASI milestone
            lvl_8_ms = [m for m in ms if "Level 8:" in m]
            assert any("ASI" in m or "Feat" in m for m in lvl_8_ms)


def test_level_up_recommendations_level_17_ranger():
    ranger = {
        "char_name": "Ulad Bhor",
        "char_class": "Ranger",
        "char_level": 17,
        "subclass": "Horizon Walker",
        "race": "Wood Elf",
        "background": "Outlander",
        "alignment": "Chaotic Good",
        "dnd_edition": EDITION_2014,
        "stats": {"STR": 10, "DEX": 20, "CON": 16, "INT": 12, "WIS": 16, "CHA": 8},
        "hit_dice": "d10",
        "hp_max": 145,
        "features_traits": [],
        "equipment": [{"name": "Longbow +1"}],
        "spells": {"level_1": ["Zephyr Strike"], "level_4": ["Freedom of Movement"]},
    }

    with patch(
        "backend.services.forge_service.generate_ai_json", side_effect=Exception("API down")
    ):
        recs = generate_level_up_build_recommendations(
            ranger, target_class="Ranger", target_level=18
        )
        assert recs["target_level"] == 18
        assert len(recs["builds"]) == 3

        for b in recs["builds"]:
            ms = b["future_milestones"]
            assert len(ms) >= 3
            # Crucial: milestones MUST start at level 18, NOT level 10!
            assert any("Level 18:" in m for m in ms)
            assert any("Level 19:" in m for m in ms)
            assert any("Level 20:" in m for m in ms)
            # Must never show level 10 milestones for a level 17/18 character
            assert not any("Level 10:" in m for m in ms)
            assert not any("Level 11:" in m for m in ms)
            # Level 20 must highlight capstone
            lvl_20_ms = [m for m in ms if "Level 20:" in m]
            assert any("Foe Slayer" in m or "Capstone" in m for m in lvl_20_ms)


def test_level_up_planning_custom_target_level():
    ranger = {
        "char_name": "Ulad Bhor",
        "char_class": "Ranger",
        "char_level": 9,
        "subclass": "Horizon Walker",
        "race": "Wood Elf",
        "background": "Outlander",
        "alignment": "Chaotic Good",
        "dnd_edition": EDITION_2014,
        "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 12, "WIS": 14, "CHA": 8},
        "hit_dice": "d10",
        "hp_max": 76,
        "features_traits": [],
        "equipment": [{"name": "Longbow +1"}],
        "spells": {},
    }

    # When user uses the planning switcher to jump to Level 12
    with patch(
        "backend.services.forge_service.generate_ai_json", side_effect=Exception("API down")
    ):
        recs = generate_level_up_build_recommendations(
            ranger, target_class="Ranger", target_level=12
        )
        assert recs["target_level"] == 12
        assert len(recs["builds"]) == 3

        for b in recs["builds"]:
            ms = b["future_milestones"]
            # Planning from Level 12 should start at Level 12
            assert any("Level 12:" in m for m in ms)
            assert not any("Level 10:" in m for m in ms)
            lvl_12_ms = [m for m in ms if "Level 12:" in m]
            assert any("ASI" in m or "Feat" in m for m in lvl_12_ms)


def test_ai_prompt_dynamic_parameters():
    ranger = {
        "char_name": "Robin",
        "char_class": "Ranger",
        "char_level": 5,
        "subclass": "Hunter",
        "race": "Human",
        "background": "Folk Hero",
        "alignment": "Neutral Good",
        "dnd_edition": EDITION_2014,
        "stats": {"STR": 12, "DEX": 16, "CON": 14, "INT": 10, "WIS": 14, "CHA": 10},
        "hit_dice": "d10",
        "hp_max": 44,
        "features_traits": [],
        "equipment": [{"name": "Shortbow"}],
        "spells": {},
    }

    captured_prompt = None

    def mock_ai(prompt):
        nonlocal captured_prompt
        captured_prompt = prompt
        return {"builds": []}

    with patch("backend.services.forge_service.generate_ai_json", side_effect=mock_ai):
        recs = generate_level_up_build_recommendations(
            ranger, target_class="Ranger", target_level=6
        )
        assert captured_prompt is not None
        assert "Target Ranger Level: 6" in captured_prompt
        assert "Milestones MUST start at Level 6" in captured_prompt
        assert "Level 8" in captured_prompt  # Upcoming ASI level for lvl 6 ranger
        assert len(recs["builds"]) == 3  # Fallback builds populated cleanly when AI returns empty


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_personalized_prompt_includes_sheet_identity_and_filters_owned(edition):
    from backend.core.schemas import CharacterSchema

    clear_recommendation_cache()
    hero_model = CharacterSchema(
        char_id="hero-personal-1",
        char_name="Kaelen",
        char_class="Paladin",
        char_level=3,
        subclass="Oath of Devotion",
        race="Half-Elf",
        background="Noble",
        alignment="Lawful Good",
        dnd_edition=edition,
        stats={"STR": 17, "DEX": 10, "CON": 14, "INT": 8, "WIS": 13, "CHA": 16},
        saving_throws=["WIS", "CHA"],
        weapons=[{"name": "Sun Blade", "damage": "1d8+5", "properties": "Finesse"}],
        weapon_masteries=["Sap", "Topple"],
        equipment=[
            {"name": "Plate Armor", "equipped": True},
            {"name": "Amulet of Health", "attuned": True},
        ],
        features_traits=[
            {
                "name": "Feat: War Caster",
                "source": "Feat",
                "description": "Advantage on concentration saves.",
            }
        ],
        prepared_spells=["Bless"],
        always_prepared_spells=["Protection from Evil and Good"],
        spells={"1": [{"name": "Shield of Faith"}]},
        companions=[
            {"name": "Celestial Steed", "kind": "steed", "is_active": True},
            {"name": "Dormant Familiar", "kind": "familiar", "is_active": False},
        ],
        wild_shape={"active": True, "beast_name": "Dire Wolf"},
        personality_traits="Never breaks a sworn oath",
        backstory="Exiled temple guardian hunting shadow cultists",
        playstyle_guide="Hold chokepoints with smites and aura control",
    )
    hero = hero_model.model_dump()

    captured_prompt = None

    def mock_ai(prompt):
        nonlocal captured_prompt
        captured_prompt = prompt
        return {
            "builds": [
                {
                    "build_name": "Kaelen's Oathbreaker Bane",
                    "theme": "Turn STR 17 into 18 while protecting party",
                    "playstyle_summary": "Frontline burst + aura anchor",
                    "personal_rationale": "Rounds Kaelen's odd 17 STR with Heavy Armor Master",
                    "synergy_tags": ["Sun Blade", "STR 17 -> 18", "Boss Focus"],
                    "pros": ["Higher hit/damage mod"],
                    "cons": ["Fewer ranged options"],
                    "recommended_subclass": None,
                    "recommended_feat_or_asi": "Heavy Armor Master",
                    "recommended_spells": ["Bless", "Aid"],  # Bless already known -> filtered out!
                    "key_tactics": ["Open with Topple + Divine Smite"],
                    "future_milestones": ["Level 4: ASI/Feat Heavy Armor Master"],
                }
            ]
        }

    with patch("backend.services.forge.recommendations.generate_ai_json", side_effect=mock_ai):
        recs = generate_level_up_build_recommendations(
            hero,
            target_class="Paladin",
            target_level=4,
            player_goal="Crush undead bosses and round odd stats",
        )

    assert captured_prompt is not None
    assert "STR 17 (+1 reaches 18)" in captured_prompt
    assert "WIS 13 (+1 reaches 14)" in captured_prompt
    assert "Plate Armor [Equipped]" in captured_prompt
    assert "Amulet of Health [Attuned]" in captured_prompt
    assert "Sap, Topple" in captured_prompt
    assert "Celestial Steed (steed)" in captured_prompt
    assert "Dormant Familiar" not in captured_prompt
    assert "Wild Shape active: Dire Wolf" in captured_prompt
    assert "Crush undead bosses and round odd stats" in captured_prompt
    assert "Exiled temple guardian" in captured_prompt
    assert "Already Owned Non-Repeatable Feats (NEVER Re-Suggest): War Caster" in captured_prompt
    # Core feats like Tough must not be buried by unsorted Dragonmark slicing in 2014/2024
    assert "Tough" in captured_prompt
    assert recs["cached"] is False
    # Known spell "Bless" is stripped; unlearned "Aid" remains
    assert recs["builds"][0]["recommended_spells"] == ["Aid"]
    assert (
        recs["builds"][0]["personal_rationale"]
        == "Rounds Kaelen's odd 17 STR with Heavy Armor Master"
    )
    assert recs["builds"][0]["synergy_tags"] == ["Sun Blade", "STR 17 -> 18", "Boss Focus"]


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_recommendation_cache_hit_scoping_and_force_refresh(edition, sample_fighter):
    clear_recommendation_cache()
    char = {
        **sample_fighter,
        "char_id": f"cache-hero-{edition}",
        "dnd_edition": edition,
        "version": 1,
    }
    calls = 0

    def mock_ai(_prompt):
        nonlocal calls
        calls += 1
        return {
            "builds": [
                {
                    "build_name": f"Call #{calls} Vanguard",
                    "theme": "Custom build",
                    "playstyle_summary": "Strike first",
                    "personal_rationale": "Matches Longsword mastery",
                    "synergy_tags": ["Fighter"],
                    "pros": ["Consistent"],
                    "cons": ["Melee bound"],
                    "recommended_subclass": "Battle Master",
                    "recommended_feat_or_asi": "Sentinel",
                    "recommended_spells": [],
                    "key_tactics": ["Hold chokepoints"],
                    "future_milestones": ["Level 4: Sentinel"],
                }
            ]
        }

    with patch("backend.services.forge.recommendations.generate_ai_json", side_effect=mock_ai):
        first = generate_level_up_build_recommendations(
            char, target_class="Fighter", target_level=4, cache_owner_id="user-1"
        )
        assert calls == 1
        assert first["cached"] is False
        assert first["builds"][0]["build_name"] == "Call #1 Vanguard"

        # Identical repeat returns cached result with zero AI invocation
        second = generate_level_up_build_recommendations(
            char, target_class="Fighter", target_level=4, cache_owner_id="user-1"
        )
        assert calls == 1
        assert second["cached"] is True
        assert second["builds"][0]["build_name"] == "Call #1 Vanguard"

        # Distinct goal misses cache cleanly and scopes its own cache entry
        custom_goal = generate_level_up_build_recommendations(
            char,
            target_class="Fighter",
            target_level=4,
            player_goal="Grappler tank",
            cache_owner_id="user-1",
        )
        assert calls == 2
        assert custom_goal["cached"] is False

        # Different user owner misses cache cleanly (no cross-user cache leak)
        other_owner = generate_level_up_build_recommendations(
            char, target_class="Fighter", target_level=4, cache_owner_id="user-2"
        )
        assert calls == 3
        assert other_owner["cached"] is False

        # Explicit force_refresh bypasses cache, calls AI, and overwrites cache
        refreshed = generate_level_up_build_recommendations(
            char,
            target_class="Fighter",
            target_level=4,
            force_refresh=True,
            cache_owner_id="user-1",
        )
        assert calls == 4
        assert refreshed["cached"] is False
        assert refreshed["builds"][0]["build_name"] == "Call #4 Vanguard"

        # Subsequent normal call receives the refreshed entry from cache
        after_refresh = generate_level_up_build_recommendations(
            char, target_class="Fighter", target_level=4, cache_owner_id="user-1"
        )
        assert calls == 4
        assert after_refresh["cached"] is True
        assert after_refresh["builds"][0]["build_name"] == "Call #4 Vanguard"


def test_endpoint_campaign_context_spoiler_free_and_rbac_guard(test_client, sample_fighter):
    from server.db_async import get_database
    from server.dependencies.auth import get_current_user

    clear_recommendation_cache()

    class _MockCursor:
        def __init__(self, docs):
            self._docs = list(docs)

        async def to_list(self, length=None):
            return self._docs[:length] if length else self._docs

    class _MockColl:
        def __init__(self, docs):
            self._docs = list(docs)

        async def find_one(self, query):
            for d in self._docs:
                if all(d.get(k) == v for k, v in query.items()):
                    return d
            return None

        def find(self, query, _proj=None):
            matched = []
            for d in self._docs:
                ok = True
                for k, v in query.items():
                    if isinstance(v, dict) and "$ne" in v:
                        if d.get(k) == v["$ne"]:
                            ok = False
                    elif d.get(k) != v:
                        ok = False
                if ok:
                    matched.append(d)
            return _MockCursor(matched)

    mock_db = {
        "campaigns": _MockColl(
            [
                {
                    "campaign_name": "Curse of Strahd",
                    "owner_id": "dm-user",
                    "vtt_state": {"vibe_preset": "Gothic Horror"},
                    "dm_notes": "SECRET_DM_SPOILER_LAIR",
                }
            ]
        ),
        "campaign_members": _MockColl(
            [
                {"campaign_id": "Curse of Strahd", "user_id": "player-1", "role": "player"},
                {"campaign_id": "Curse of Strahd", "user_id": "player-2", "role": "player"},
            ]
        ),
        "characters": _MockColl(
            [
                {
                    "char_id": "pc-1",
                    "owner_id": "player-1",
                    "active_campaign": "Curse of Strahd",
                    "char_name": "Valeros",
                    "char_class": "Fighter",
                    "char_level": 3,
                },
                {
                    "char_id": "ally-1",
                    "owner_id": "player-2",
                    "active_campaign": "Curse of Strahd",
                    "char_name": "Ireena",
                    "char_class": "Cleric",
                    "char_level": 4,
                },
                {
                    "char_id": "npc-1",
                    "owner_id": "dm-user",
                    "active_campaign": "Curse of Strahd",
                    "char_name": "Strahd NPC",
                    "char_class": "Wizard",
                    "char_level": 9,
                    "is_npc": True,
                },
            ]
        ),
        "campaign_quests": _MockColl(
            [
                {"campaign_name": "Curse of Strahd", "title": "Save Barovia", "is_revealed": True},
                {
                    "campaign_name": "Curse of Strahd",
                    "title": "SECRET_UNREVEALED_QUEST",
                    "is_revealed": False,
                },
            ]
        ),
    }

    captured_prompts: list[str] = []

    def mock_ai(prompt):
        captured_prompts.append(prompt)
        return {"builds": []}

    hero_payload = {**sample_fighter, "char_id": "pc-1", "active_campaign": "Curse of Strahd"}
    current_user_id = "player-1"

    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: {
        "id": current_user_id,
        "username": "tester",
    }

    try:
        with patch("backend.services.forge.recommendations.generate_ai_json", side_effect=mock_ai):
            res_member = test_client.post(
                "/api/v1/forge/level-up-recommendations",
                json={"character": hero_payload, "target_class": "Fighter", "target_level": 4},
            )
            assert res_member.status_code == 200
            assert "Gothic Horror" in captured_prompts[-1]
            assert "Ireena: Cleric 4" in captured_prompts[-1]
            assert "Strahd NPC" not in captured_prompts[-1]
            assert "Save Barovia" in captured_prompts[-1]
            assert "SECRET_DM_SPOILER_LAIR" not in captured_prompts[-1]
            assert "SECRET_UNREVEALED_QUEST" not in captured_prompts[-1]

            # Campaign DM (campaigns.owner_id) also receives context cleanly
            current_user_id = "dm-user"
            res_dm = test_client.post(
                "/api/v1/forge/level-up-recommendations",
                json={"character": hero_payload, "target_class": "Fighter", "target_level": 4},
            )
            assert res_dm.status_code == 200
            assert "Gothic Horror" in captured_prompts[-1]
            assert "Save Barovia" in captured_prompts[-1]

            # Non-member cannot inject arbitrary campaign_name to peek party/quest context
            current_user_id = "stranger-99"
            res_stranger = test_client.post(
                "/api/v1/forge/level-up-recommendations",
                json={"character": hero_payload, "target_class": "Fighter", "target_level": 4},
            )
            assert res_stranger.status_code == 200
            assert "Solo / No active campaign context" in captured_prompts[-1]
            assert "Ireena: Cleric 4" not in captured_prompts[-1]
            assert "Save Barovia" not in captured_prompts[-1]
    finally:
        app.dependency_overrides.pop(get_database, None)
        app.dependency_overrides.pop(get_current_user, None)


def test_canonicalizes_lowercase_target_class_and_handles_null_lists(sample_fighter):
    clear_recommendation_cache()
    char = {
        **sample_fighter,
        "char_class": "Wizard",
        "classes": [{"class_name": "Wizard", "level": 4}],
    }
    ai_null_payload = {
        "builds": [
            {
                "build_name": "Null-Safe Evoker",
                "theme": "Clean parsing",
                "playstyle_summary": "Resists malformed null arrays",
                "personal_rationale": None,
                "synergy_tags": None,
                "pros": None,
                "cons": None,
                "recommended_subclass": None,
                "recommended_feat_or_asi": None,
                "recommended_spells": None,
                "key_tactics": None,
                "future_milestones": None,
            }
        ]
    }
    with patch(
        "backend.services.forge.recommendations.generate_ai_json", return_value=ai_null_payload
    ):
        recs = generate_level_up_build_recommendations(char, target_class="wizard", target_level=5)

    assert recs["target_class"] == "Wizard"
    assert len(recs["builds"]) == 1
    assert recs["builds"][0]["synergy_tags"] == []
    assert recs["builds"][0]["recommended_spells"] == []
    assert len(recs["builds"][0]["future_milestones"]) >= 1
