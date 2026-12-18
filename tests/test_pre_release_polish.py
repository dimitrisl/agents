"""Pre-release regression tests covering 2014 & 2024 rules, weapon parity, hit dice pools, dice engine & VTT RBAC."""

import asyncio
from unittest.mock import patch

import mongomock
import pytest

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.core.schemas import SheetRollCreateRequest
from backend.services.dice_service import roll_dice
from backend.services.rest_service import apply_long_rest, apply_short_rest
from backend.services.stats.spellcasting import calculate_max_prepared_spells
from backend.services.stats_service import sync_character_stats
from backend.services.vtt_service import VTTService


def test_sheet_roll_request_accepts_initiative_roll_type():
    req = SheetRollCreateRequest(
        char_id="c1",
        char_name="Kaelen Vane",
        roll_label="⚔️ INITIATIVE ROLL",
        roll_type="initiative",
        formula="1d20 (14) +3",
        natural_roll=14,
        rolls=[14],
        modifier=3,
        total=17,
        mode="normal",
    )
    assert req.roll_type == "initiative"
    assert req.total == 17


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_global_attack_and_damage_bonus_applied_idempotently_to_weapons(edition):
    char = {
        "char_name": "Eldrin",
        "char_class": "Fighter",
        "char_level": 5,
        "classes": [{"class_name": "Fighter", "level": 5, "subclass": "Champion"}],
        "race": "Human",
        "background": "Soldier",
        "dnd_edition": edition,
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
        "equipment": [
            {
                "name": "Insignia of Claws",
                "equipped": True,
                "mod1": "ATK",
                "val1": 1,
                "mod2": "DMG",
                "val2": 1,
            },
        ],
        "weapons": [
            {
                "name": "Longsword",
                "damage_dice": "1d8 slashing",
                "attack_bonus": "+0",
                "damage_bonus": "+0",
            },
            {
                "name": "Relic Blade",
                "is_custom": True,
                "damage_dice": "1d8 slashing",
                "attack_bonus": "+5",
                "damage_bonus": "+3",
            },
        ],
    }
    synced = sync_character_stats(char)
    assert synced["global_attack_bonus"] == 1
    assert synced["global_damage_bonus"] == 1

    ls = next(w for w in synced["weapons"] if w["name"] == "Longsword")
    relic = next(w for w in synced["weapons"] if w["name"] == "Relic Blade")
    # Standard Longsword: STR(+3) + PB(+3) + global(+1) = +7 atk, STR(+3) + global(+1) = +4 dmg
    assert ls["attack_bonus"] == "+7"
    assert ls["damage_bonus"] == "+4"
    # Custom Relic Blade: base +5/+3 + global(+1/+1) = +6/+4
    assert relic["attack_bonus"] == "+6"
    assert relic["damage_bonus"] == "+4"
    assert relic["global_attack_bonus_applied"] == 1
    assert relic["global_damage_bonus_applied"] == 1

    # Re-syncing must be idempotent (never double-apply global bonus on custom weapons)
    synced_again = sync_character_stats(synced)
    relic2 = next(w for w in synced_again["weapons"] if w["name"] == "Relic Blade")
    assert relic2["attack_bonus"] == "+6"
    assert relic2["damage_bonus"] == "+4"

    # Suppressing magic items cleanly removes global gear bonus from both weapons
    synced_again["magic_items_suppressed"] = True
    suppressed = sync_character_stats(synced_again)
    ls_sup = next(w for w in suppressed["weapons"] if w["name"] == "Longsword")
    relic_sup = next(w for w in suppressed["weapons"] if w["name"] == "Relic Blade")
    assert ls_sup["attack_bonus"] == "+6"
    assert relic_sup["attack_bonus"] == "+5"
    assert relic_sup["damage_bonus"] == "+3"


@pytest.mark.parametrize("edition", [EDITION_2014, EDITION_2024])
def test_multiclass_hit_dice_pools_enforced_across_short_and_long_rests(edition):
    char = sync_character_stats(
        {
            "char_name": "Grog the Scholar",
            "char_class": "Barbarian",
            "char_level": 5,
            "classes": [
                {"class_name": "Barbarian", "level": 3, "subclass": "Path of the Berserker"},
                {"class_name": "Wizard", "level": 2},
            ],
            "race": "Human",
            "background": "Soldier",
            "dnd_edition": edition,
            "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 14, "WIS": 10, "CHA": 8},
        }
    )
    char["hp_current"] = 10

    # Short Rest 1: spend all 3 Barbarian d12s
    after_sr1 = apply_short_rest(char, dice_to_spend=3, die_size=12, hp_healed=15)
    assert after_sr1["hit_dice_used"] == 3
    assert after_sr1["hit_dice_used_by_size"] == {"d12": 3}

    # Short Rest 2: attempting to spend more d12s must be rejected (0 d12 remaining!)
    with pytest.raises(ValueError, match="Only 0 d12 Hit Dice remaining"):
        apply_short_rest(after_sr1, dice_to_spend=1, die_size=12, hp_healed=5)

    # Spending remaining Wizard d6s succeeds
    after_sr2 = apply_short_rest(after_sr1, dice_to_spend=2, die_size=6, hp_healed=8)
    assert after_sr2["hit_dice_used"] == 5
    assert after_sr2["hit_dice_used_by_size"] == {"d12": 3, "d6": 2}

    # Long Rest: 2024 restores all pools; 2014 restores floor(5/2)=2 largest dice first (d12s)
    after_lr = apply_long_rest(after_sr2)
    if edition == EDITION_2024:
        assert after_lr["hit_dice_used"] == 0
        assert after_lr["hit_dice_used_by_size"] == {}
    else:
        assert after_lr["hit_dice_used"] == 3
        assert after_lr["hit_dice_used_by_size"] == {"d12": 1, "d6": 2}


def test_compound_d20_advantage_and_crit_detection():
    with patch("backend.services.dice_service.random.randint", side_effect=[6, 20, 3]):
        res = roll_dice("1d20 + 1d4 + 5", advantage=True)
    assert res["rolls"] == [6, 20, 3]
    assert res["raw_result"] == 23  # kept 20 + 3
    assert res["total"] == 28
    assert res["is_nat20"] is True
    assert res["is_nat1"] is False

    # Non-d20 compound roll totaling 20 must NEVER trigger is_nat20
    with patch("backend.services.dice_service.random.randint", side_effect=[10, 10]):
        res2 = roll_dice("2d10")
    assert res2["total"] == 20
    assert res2["is_nat20"] is False


def test_2024_sorcerer_prepared_caps_merchant_dueling_monk_and_weapon_master():
    # PHB 2024 p. 139: Sorcerer prepares 2 at L1 and 4 at L2
    assert (
        calculate_max_prepared_spells(
            [{"class_name": "Sorcerer", "level": 1}],
            "Sorcerer",
            None,
            1,
            {"CHA": 16},
            EDITION_2024,
        )
        == 2
    )
    assert (
        calculate_max_prepared_spells(
            [{"class_name": "Sorcerer", "level": 2}],
            "Sorcerer",
            None,
            2,
            {"CHA": 16},
            EDITION_2024,
        )
        == 4
    )

    # 2024 Merchant background injects Origin Feat: Lucky; Weapon Master grants +1 mastery;
    # Dueling excludes Unarmed Strike; 2024 Monk Light Martial weapon (Scimitar) scales with Martial Arts
    monk_merchant = sync_character_stats(
        {
            "char_name": "Sora",
            "char_class": "Monk",
            "char_level": 5,
            "classes": [{"class_name": "Monk", "level": 5, "subclass": "Warrior of the Open Hand"}],
            "race": "Halfling",
            "background": "Merchant",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "features_traits": [
                {
                    "name": "Fighting Style: Dueling",
                    "description": "+2 dmg with 1-handed melee weapon",
                },
                {"name": "Weapon Master", "description": "Gain mastery with one weapon"},
            ],
            "weapons": [
                {"name": "Unarmed Strike", "damage_dice": "1d4 bludgeoning"},
                {"name": "Scimitar", "damage_dice": "1d6 slashing", "properties": "Light, Finesse"},
            ],
        }
    )
    feat_names = [
        f["name"].lower() for f in monk_merchant["features_traits"] if isinstance(f, dict)
    ]
    assert any("lucky" in n for n in feat_names)
    assert len(monk_merchant.get("weapon_masteries") or []) >= 1

    unarmed = next(w for w in monk_merchant["weapons"] if w["name"] == "Unarmed Strike")
    scimitar = next(w for w in monk_merchant["weapons"] if w["name"] == "Scimitar")
    # Unarmed Strike: DEX(+4), NO Dueling (+2)
    assert unarmed["damage_bonus"] == "+4"
    # Scimitar: 2024 Monk L5 Martial Arts die scales 1d6 -> 1d8 + DEX(+4) + Dueling(+2) = +6
    assert scimitar["damage_dice"].startswith("1d8")
    assert scimitar["damage_bonus"] == "+6"


def test_vtt_move_token_blocks_player_moving_enemy_or_hidden_token():
    mock_client = mongomock.MongoClient()
    db = mock_client["test_vtt_move_rbac"]
    db["campaigns"].insert_one(
        {
            "campaign_name": "Sanctum",
            "vtt_state": {
                "is_active": True,
                "tokens": [
                    {
                        "id": "tok-enemy",
                        "name": "Kaelen",
                        "x": 10,
                        "y": 10,
                        "is_enemy": True,
                        "is_hidden": False,
                    },
                    {
                        "id": "tok-hidden",
                        "name": "Kaelen",
                        "x": 20,
                        "y": 20,
                        "is_enemy": False,
                        "is_hidden": True,
                    },
                    {
                        "id": "tok-player",
                        "name": "Kaelen",
                        "x": 30,
                        "y": 30,
                        "is_enemy": False,
                        "is_hidden": False,
                    },
                ],
            },
        }
    )
    svc = VTTService()

    # Player must NOT move enemy or hidden tokens even if names match
    s1 = asyncio.run(
        svc.move_token(db, "Sanctum", "tok-enemy", 99, 99, role="player", character_name="Kaelen")
    )
    assert next(t for t in s1.tokens if t.id == "tok-enemy").x == 10

    s2 = asyncio.run(
        svc.move_token(db, "Sanctum", "tok-hidden", 88, 88, role="player", character_name="Kaelen")
    )
    assert next(t for t in s2.tokens if t.id == "tok-hidden").x == 20

    # Player CAN move their own visible ally/player token
    s3 = asyncio.run(
        svc.move_token(db, "Sanctum", "tok-player", 77, 77, role="player", character_name="Kaelen")
    )
    assert next(t for t in s3.tokens if t.id == "tok-player").x == 77
