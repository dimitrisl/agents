import copy
import datetime
import inspect
import math
import uuid
from typing import Any, Dict, List, Optional

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.core.schemas import CompanionSchema, WildShapeStateSchema
from backend.repositories.rules_repository import RulesRepository
from backend.services.companion_catalog_seed import (
    SPELLCASTER_ROLE_CONFIG,
    SPELLCASTER_SLOT_TABLE,
    build_companion_template_docs,
    build_official_sidekick_docs,
    ensure_companion_catalog_seeded,
)


def _is_2024_edition(char_data: Dict[str, Any], edition: Optional[str] = None) -> bool:
    raw = edition or char_data.get("dnd_edition") or char_data.get("ruleset_version") or ""
    return "2024" in str(raw)


def _ability_mod(score: Any) -> int:
    try:
        return math.floor((int(score) - 10) / 2)
    except (ValueError, TypeError):
        return 0


def _get_stat(char_data: Dict[str, Any], stat: str) -> int:
    stats = char_data.get("stats") or {}
    if isinstance(stats, dict):
        val = stats.get(stat.upper())
        if val is None:
            val = stats.get(stat.lower())
        if val is not None:
            try:
                return int(val)
            except (ValueError, TypeError):
                pass
    return 10


def _class_entries(char_data: Dict[str, Any]) -> List[Dict[str, Any]]:
    classes = char_data.get("classes") or []
    valid = [c for c in classes if isinstance(c, dict) and c.get("class_name")]
    if valid:
        return valid
    cc = str(char_data.get("char_class") or "").strip()
    if cc:
        return [
            {
                "class_name": cc,
                "level": int(char_data.get("char_level") or 1),
                "subclass": char_data.get("subclass"),
            }
        ]
    return []


def class_level_for(char_data: Dict[str, Any], target_class: str) -> int:
    target = target_class.strip().lower()
    total = 0
    for entry in _class_entries(char_data):
        if str(entry.get("class_name") or "").strip().lower() == target:
            try:
                total += max(0, int(entry.get("level") or 0))
            except (ValueError, TypeError):
                pass
    return total


def _format_dice_bonus(dice: str, mod: int) -> str:
    if mod == 0:
        return dice
    return f"{dice}+{mod}" if mod > 0 else f"{dice}{mod}"


def has_subclass(
    char_data: Dict[str, Any], keyword: str, target_class: Optional[str] = None
) -> bool:
    kw = keyword.strip().lower()
    target = target_class.strip().lower() if target_class else None
    entries = _class_entries(char_data)
    for entry in entries:
        if target and str(entry.get("class_name") or "").strip().lower() != target:
            continue
        sub = str(entry.get("subclass") or "").strip().lower()
        if kw in sub:
            return True
    if not entries or (
        not target or str(char_data.get("char_class") or "").strip().lower() == target
    ):
        top_sub = str(char_data.get("subclass") or "").strip().lower()
        if kw in top_sub:
            return True
    return False


def _proficiency_bonus(char_data: Dict[str, Any]) -> int:
    pb = char_data.get("proficiency_bonus")
    if pb is not None:
        try:
            return max(2, int(pb))
        except (ValueError, TypeError):
            pass
    lvl = max(1, int(char_data.get("char_level") or 1))
    return 2 + (lvl - 1) // 4


# ---------------------------------------------------------------------------
# Druid Wild Shape Engine (2014 vs 2024)
# ---------------------------------------------------------------------------


def is_moon_druid(char_data: Dict[str, Any], edition: Optional[str] = None) -> bool:
    min_lvl = 3 if _is_2024_edition(char_data, edition) else 2
    return class_level_for(char_data, "druid") >= min_lvl and has_subclass(
        char_data, "moon", target_class="druid"
    )


def wild_shape_max_cr(char_data: Dict[str, Any], edition: Optional[str] = None) -> float:
    druid_lvl = class_level_for(char_data, "druid")
    if druid_lvl < 2:
        return -1.0
    if is_moon_druid(char_data, edition=edition):
        if druid_lvl >= 6:
            return float(max(1, druid_lvl // 3))
        return 1.0
    if druid_lvl >= 8:
        return 1.0
    if druid_lvl >= 4:
        return 0.5
    return 0.25


def can_wild_shape_swim(char_data: Dict[str, Any], edition: Optional[str] = None) -> bool:
    druid_lvl = class_level_for(char_data, "druid")
    if druid_lvl < 2:
        return False
    if _is_2024_edition(char_data, edition):
        return True
    return druid_lvl >= 4


def can_wild_shape_fly(char_data: Dict[str, Any], edition: Optional[str] = None) -> bool:
    druid_lvl = class_level_for(char_data, "druid")
    return druid_lvl >= 8


def _parse_senses_list(raw: Any) -> List[str]:
    if isinstance(raw, list):
        return [str(s).strip() for s in raw if str(s).strip()]
    if isinstance(raw, str) and raw.strip():
        return [part.strip() for part in raw.split(",") if part.strip()]
    return []


def _monster_to_attacks(monster: Dict[str, Any]) -> List[Dict[str, Any]]:
    attacks: List[Dict[str, Any]] = []
    for action in monster.get("actions") or []:
        if not isinstance(action, dict):
            continue
        name = str(action.get("name") or "").strip()
        if not name:
            continue
        raw_bonus = action.get("attack_bonus")
        atk_bonus: Optional[int]
        if raw_bonus is None or isinstance(raw_bonus, bool):
            atk_bonus = None
        else:
            try:
                atk_bonus = int(str(raw_bonus).strip().lstrip("+"))
            except (ValueError, TypeError):
                atk_bonus = None
        dmg_dice = str(action.get("damage_dice") or "").strip()
        dmg_type = str(action.get("damage_type") or "").strip()
        desc = str(action.get("description") or "")
        if atk_bonus is None and not dmg_dice:
            continue
        if atk_bonus is not None:
            kind = "attack"
        else:
            desc_lower = desc.lower()
            kind = (
                "save"
                if ("saving throw" in desc_lower or "save" in desc_lower or "dc " in desc_lower)
                else "utility"
            )
        attacks.append(
            {
                "name": name,
                "kind": kind,
                "attack_bonus": atk_bonus if atk_bonus is not None else 0,
                "damage": dmg_dice or "1",
                "damage_type": dmg_type or "bludgeoning",
                "notes": desc,
            }
        )
    return attacks


def _monster_to_traits(monster: Dict[str, Any]) -> List[Dict[str, Any]]:
    traits: List[Dict[str, Any]] = []
    for t in monster.get("traits") or []:
        if isinstance(t, dict) and t.get("name"):
            traits.append(
                {
                    "name": str(t["name"]),
                    "description": str(t.get("description") or ""),
                    "source": "Wild Shape",
                }
            )
    return traits


def get_eligible_wild_shape_beasts(
    char_data: Dict[str, Any],
    repo: Optional[RulesRepository] = None,
    edition: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Returns SRD beasts the Druid can legally assume at their class level & edition."""
    max_cr = wild_shape_max_cr(char_data, edition=edition)
    if max_cr < 0:
        return []

    is_2024 = _is_2024_edition(char_data, edition)
    ed_short = "2024" if is_2024 else "2014"
    allow_swim = can_wild_shape_swim(char_data, edition=edition)
    allow_fly = can_wild_shape_fly(char_data, edition=edition)

    rules_repo = repo or RulesRepository()
    monsters = rules_repo.get_all_monsters(ed_short)

    eligible: List[Dict[str, Any]] = []
    for m in monsters:
        if not isinstance(m, dict):
            continue
        if "beast" not in str(m.get("type") or "").lower():
            continue
        try:
            cr_val = float(m.get("cr_numeric") if m.get("cr_numeric") is not None else 99)
        except (ValueError, TypeError):
            cr_val = 99.0
        if cr_val > max_cr:
            continue

        speed_low = str(m.get("speed") or "").lower()
        if (not allow_swim) and "swim" in speed_low:
            continue
        if (not allow_fly) and "fly" in speed_low:
            continue
        eligible.append(m)

    eligible.sort(key=lambda b: (float(b.get("cr_numeric") or 0), str(b.get("name") or "")))
    return eligible


def build_wild_shape_state(
    char_data: Dict[str, Any],
    beast: Dict[str, Any],
    edition: Optional[str] = None,
) -> Dict[str, Any]:
    """Constructs the active WildShapeState dict with 2014 vs 2024 mechanics."""
    is_2024 = _is_2024_edition(char_data, edition)
    druid_lvl = max(1, class_level_for(char_data, "druid"))
    wis_mod = _ability_mod(_get_stat(char_data, "WIS"))
    moon = is_moon_druid(char_data, edition=edition)

    base_ac = int(beast.get("ac") or 10)
    base_hp = max(1, int(beast.get("max_hp") or beast.get("hp") or 1))
    temp_hp = (druid_lvl * 3 if moon else druid_lvl) if is_2024 else 0
    effective_ac = max(base_ac, 13 + wis_mod) if (is_2024 and moon) else base_ac

    state = WildShapeStateSchema(
        active=True,
        beast_id=beast.get("id"),
        beast_name=str(beast.get("name") or "Beast"),
        cr=str(beast.get("cr") or "0"),
        beast_ac=effective_ac,
        beast_hp_current=base_hp,
        beast_hp_max=base_hp,
        beast_speed=str(beast.get("speed") or "30 ft."),
        beast_stats=beast.get("stats") or {},
        beast_senses=_parse_senses_list(beast.get("senses")),
        attacks=_monster_to_attacks(beast),
        traits=_monster_to_traits(beast),
        temp_hp_granted=temp_hp,
        edition_mode="2024" if is_2024 else "2014",
    )
    return state.model_dump()


def apply_wild_shape_damage(char_data: Dict[str, Any], damage: int) -> Dict[str, Any]:
    """
    Applies damage to a Druid, honoring 2014 separate Beast HP + excess carryover
    vs 2024 Temporary HP buffer.
    """
    updated = copy.deepcopy(char_data)
    dmg = max(0, int(damage or 0))
    if dmg == 0:
        return updated

    ws = updated.get("wild_shape")
    is_2024 = _is_2024_edition(updated)

    if isinstance(ws, dict) and ws.get("active") and not is_2024:
        beast_hp = max(0, int(ws.get("beast_hp_current") or 0))
        if dmg < beast_hp:
            ws["beast_hp_current"] = beast_hp - dmg
            updated["wild_shape"] = ws
            return updated

        excess = dmg - beast_hp
        ws["beast_hp_current"] = 0
        ws["active"] = False
        updated["wild_shape"] = ws
        dmg = excess

    if dmg <= 0:
        return updated

    hp_temp = max(0, int(updated.get("hp_temp") or 0))
    hp_curr = int(
        updated.get("hp_current")
        if updated.get("hp_current") is not None
        else (updated.get("hp_max") or 1)
    )
    if hp_temp > 0:
        absorbed = min(hp_temp, dmg)
        updated["hp_temp"] = hp_temp - absorbed
        dmg -= absorbed
    new_hp = max(0, hp_curr - dmg)
    updated["hp_current"] = new_hp

    if is_2024 and isinstance(ws, dict) and ws.get("active") and new_hp <= 0:
        ws["active"] = False
        updated["wild_shape"] = ws

    return updated


# ---------------------------------------------------------------------------
# Auto-Scaled Companion Templates (All Classes)
# ---------------------------------------------------------------------------


def _compute_template_stats(
    template_id: str, char_data: Dict[str, Any], edition: Optional[str] = None
) -> Optional[Dict[str, Any]]:
    is_2024 = _is_2024_edition(char_data, edition)
    pb = _proficiency_bonus(char_data)
    wis_mod = _ability_mod(_get_stat(char_data, "WIS"))
    int_mod = _ability_mod(_get_stat(char_data, "INT"))
    cha_mod = _ability_mod(_get_stat(char_data, "CHA"))
    ranger_lvl = max(1, class_level_for(char_data, "ranger"))
    artificer_lvl = max(1, class_level_for(char_data, "artificer"))
    paladin_lvl = max(1, class_level_for(char_data, "paladin"))
    spell_mod = max(wis_mod, cha_mod, int_mod)

    if template_id == "primal_land":
        ac = (13 + wis_mod) if is_2024 else (13 + pb)
        hp = 5 + 5 * ranger_lvl
        atk = pb + wis_mod
        dmg_mod = 2 + (wis_mod if is_2024 else pb)
        use_force = is_2024 and ranger_lvl >= 7
        traits = [
            {
                "name": "Primal Bond",
                "description": f"Add +{pb} (PB) to any ability check or saving throw the beast makes.",
                "source": "Beast Master",
            },
            {
                "name": "Charge",
                "description": "If the beast moves at least 20 ft. straight toward a target before a Maul hit, it deals +1d6 damage and forces a Save vs Prone.",
                "source": "Beast Master",
            },
        ]
        if ranger_lvl >= 11:
            traits.append(
                {
                    "name": "Bestial Fury",
                    "description": "When commanded to take the Attack action, the beast makes two Beast's Strike attacks.",
                    "source": "Beast Master",
                }
            )
        return {
            "name": "Beast of the Land",
            "kind": "primal_companion",
            "template_id": "primal_land",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Medium",
            "ac": ac,
            "hp_max": hp,
            "speed": "40 ft., climb 40 ft.",
            "stats": {"STR": 14, "DEX": 14, "CON": 15, "INT": 8, "WIS": 14, "CHA": 11},
            "senses": ["Darkvision 60 ft."],
            "attacks": [
                {
                    "name": "Beast's Strike (Maul)",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": _format_dice_bonus("1d8", dmg_mod),
                    "damage_type": "force" if use_force else "slashing",
                    "notes": "Deals Force or Bludgeoning/Piercing/Slashing damage (Exceptional Training L7+)."
                    if is_2024
                    else "Counts as magical from Ranger L7+.",
                }
            ],
            "traits": traits,
        }

    if template_id == "primal_sea":
        ac = (13 + wis_mod) if is_2024 else (13 + pb)
        hp = 5 + 5 * ranger_lvl
        atk = pb + wis_mod
        dmg_mod = 2 + (wis_mod if is_2024 else pb)
        use_force = is_2024 and ranger_lvl >= 7
        traits = [
            {
                "name": "Amphibious",
                "description": "The beast can breathe both air and water.",
                "source": "Beast Master",
            },
            {
                "name": "Primal Bond",
                "description": f"Add +{pb} (PB) to any ability check or saving throw.",
                "source": "Beast Master",
            },
        ]
        if ranger_lvl >= 11:
            traits.append(
                {
                    "name": "Bestial Fury",
                    "description": "When commanded to take the Attack action, the beast makes two Binding Strike attacks.",
                    "source": "Beast Master",
                }
            )
        return {
            "name": "Beast of the Sea",
            "kind": "primal_companion",
            "template_id": "primal_sea",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Medium",
            "ac": ac,
            "hp_max": hp,
            "speed": "5 ft., swim 60 ft.",
            "stats": {"STR": 14, "DEX": 14, "CON": 15, "INT": 8, "WIS": 14, "CHA": 11},
            "senses": ["Darkvision 60 ft."],
            "attacks": [
                {
                    "name": "Binding Strike",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": _format_dice_bonus("1d6", dmg_mod),
                    "damage_type": "force" if use_force else "piercing",
                    "notes": "Target is Grappled (escape DC 8 + PB + WIS) on a hit.",
                }
            ],
            "traits": traits,
        }

    if template_id == "primal_sky":
        ac = (13 + wis_mod) if is_2024 else (13 + pb)
        hp = 4 + 4 * ranger_lvl
        atk = pb + wis_mod
        dmg_mod = 3 + (wis_mod if is_2024 else pb)
        use_force = is_2024 and ranger_lvl >= 7
        traits = [
            {
                "name": "Flyby",
                "description": "Does not provoke opportunity attacks when flying out of an enemy's reach.",
                "source": "Beast Master",
            },
            {
                "name": "Primal Bond",
                "description": f"Add +{pb} (PB) to any ability check or saving throw.",
                "source": "Beast Master",
            },
        ]
        if ranger_lvl >= 11:
            traits.append(
                {
                    "name": "Bestial Fury",
                    "description": "When commanded to take the Attack action, the beast makes two Shred attacks.",
                    "source": "Beast Master",
                }
            )
        return {
            "name": "Beast of the Sky",
            "kind": "primal_companion",
            "template_id": "primal_sky",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Small",
            "ac": ac,
            "hp_max": hp,
            "speed": "10 ft., fly 60 ft.",
            "stats": {"STR": 6, "DEX": 16, "CON": 13, "INT": 8, "WIS": 14, "CHA": 11},
            "senses": ["Darkvision 60 ft."],
            "attacks": [
                {
                    "name": "Shred",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": _format_dice_bonus("1d4", dmg_mod),
                    "damage_type": "force" if use_force else "slashing",
                    "notes": "Flyby prevents Opportunity Attacks when flying out of reach.",
                }
            ],
            "traits": traits,
        }

    if template_id == "drake_companion":
        ac = 14 + pb
        hp = 5 + 5 * ranger_lvl
        atk = 3 + pb
        elem = "1d6" if ranger_lvl >= 7 else ""
        notes = (
            f"Plus {elem} infused elemental damage."
            if elem
            else "Infused Strikes adds +1d6 reaction damage."
        )
        return {
            "name": "Drake Companion",
            "kind": "drake_companion",
            "template_id": "drake_companion",
            "auto_scale": True,
            "creature_type": "Dragon",
            "size": "Large" if ranger_lvl >= 15 else ("Medium" if ranger_lvl >= 7 else "Small"),
            "ac": ac,
            "hp_max": hp,
            "speed": "40 ft., fly 40 ft." if ranger_lvl >= 7 else "40 ft.",
            "stats": {"STR": 16, "DEX": 12, "CON": 15, "INT": 8, "WIS": 14, "CHA": 8},
            "senses": ["Darkvision 60 ft."],
            "attacks": [
                {
                    "name": "Bite",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": _format_dice_bonus("1d6", pb),
                    "damage_type": "piercing",
                    "notes": notes,
                }
            ],
            "traits": [
                {
                    "name": "Draconic Essence",
                    "description": "Resistance to chosen elemental damage type (Acid, Cold, Fire, Lightning, or Poison).",
                    "source": "Drakewarden",
                }
            ],
        }

    if template_id == "steel_defender":
        ac = 17 if artificer_lvl >= 15 else 15
        hp = max(1, 2 + int_mod + 5 * artificer_lvl)
        atk = pb + int_mod
        deflect_dmg = (
            f"{_format_dice_bonus('1d4', int_mod)} force" if artificer_lvl >= 15 else "Disadvantage"
        )
        return {
            "name": "Steel Defender",
            "kind": "steel_defender",
            "template_id": "steel_defender",
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Medium",
            "ac": ac,
            "hp_max": hp,
            "speed": "40 ft.",
            "stats": {"STR": 14, "DEX": 12, "CON": 14, "INT": 4, "WIS": 10, "CHA": 6},
            "senses": ["Darkvision 60 ft."],
            "attacks": [
                {
                    "name": "Force-Empowered Rend",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": _format_dice_bonus("1d8", pb),
                    "damage_type": "force",
                    "notes": "Commanded via Bonus Action.",
                },
                {
                    "name": "Repair (3/Day)",
                    "kind": "utility",
                    "attack_bonus": 0,
                    "damage": _format_dice_bonus("2d8", pb),
                    "damage_type": "healing",
                    "notes": "Restores HP to itself or one construct/object within 5 ft.",
                },
            ],
            "traits": [
                {
                    "name": "Deflect Attack",
                    "description": f"Reaction imposes Disadvantage on an attack within 5 ft. ({deflect_dmg}).",
                    "source": "Battle Smith",
                },
                {
                    "name": "Vigilant",
                    "description": "The defender can't be surprised.",
                    "source": "Battle Smith",
                },
            ],
        }

    if template_id in (
        "eldritch_cannon_flamethrower",
        "eldritch_cannon_force_ballista",
        "eldritch_cannon_protector",
    ):
        hp = 5 * artificer_lvl
        save_dc = 8 + pb + int_mod
        atk = pb + int_mod
        dice = "3d8" if artificer_lvl >= 9 else "2d8"
        if template_id == "eldritch_cannon_flamethrower":
            attack = {
                "name": "Flamethrower (15-ft Cone)",
                "kind": "save",
                "attack_bonus": 0,
                "damage": dice,
                "damage_type": "fire",
                "notes": f"DEX Save DC {save_dc} (half on success).",
            }
            cname = "Eldritch Cannon (Flamethrower)"
        elif template_id == "eldritch_cannon_force_ballista":
            attack = {
                "name": "Force Ballista (120 ft.)",
                "kind": "attack",
                "attack_bonus": atk,
                "damage": dice,
                "damage_type": "force",
                "notes": "Pushes target 5 ft. away on hit.",
            }
            cname = "Eldritch Cannon (Force Ballista)"
        else:
            attack = {
                "name": "Protector Pulse (10-ft)",
                "kind": "utility",
                "attack_bonus": 0,
                "damage": _format_dice_bonus("1d8", max(1, int_mod)),
                "damage_type": "temp hp",
                "notes": "Grants Temporary HP to self and allies within 10 ft.",
            }
            cname = "Eldritch Cannon (Protector)"
        return {
            "name": cname,
            "kind": "eldritch_cannon",
            "template_id": template_id,
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Small",
            "ac": 18,
            "hp_max": hp,
            "speed": "15 ft. (walk/climb)",
            "stats": {"STR": 10, "DEX": 10, "CON": 10, "INT": 10, "WIS": 10, "CHA": 10},
            "senses": [],
            "attacks": [attack],
            "traits": [
                {
                    "name": "Magical Object",
                    "description": "Immune to Poison and Psychic damage; Mending restores 2d6 HP.",
                    "source": "Artillerist",
                }
            ],
        }

    if template_id == "find_steed":
        spell_lvl = (
            2 if paladin_lvl < 9 else (3 if paladin_lvl < 13 else (4 if paladin_lvl < 17 else 5))
        )
        ac = 10 + spell_lvl if is_2024 else 11
        hp = (5 + 10 * spell_lvl) if is_2024 else 19
        atk = (pb + cha_mod) if is_2024 else 6
        dmg = _format_dice_bonus("1d8", spell_lvl) if is_2024 else "2d4+4"
        return {
            "name": "Otherworldly Steed" if is_2024 else "Find Steed (Warhorse)",
            "kind": "steed",
            "template_id": "find_steed",
            "auto_scale": is_2024,
            "creature_type": "Celestial / Fey / Fiend",
            "size": "Large",
            "ac": ac,
            "hp_max": hp,
            "speed": "60 ft." + (" (fly 60 ft. @ SL 4+)" if is_2024 and spell_lvl >= 4 else ""),
            "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 6, "WIS": 12, "CHA": 8},
            "senses": [],
            "attacks": [
                {
                    "name": "Otherworldly Slam" if is_2024 else "Hooves",
                    "kind": "attack",
                    "attack_bonus": atk,
                    "damage": dmg,
                    "damage_type": "radiant" if is_2024 else "bludgeoning",
                    "notes": "Shares self-targeted spells while mounted.",
                }
            ],
            "traits": [
                {
                    "name": "Bonded Mount",
                    "description": "Telepathic bond within 1 mile; acts as an independent or controlled mount.",
                    "source": "Paladin",
                }
            ],
        }

    if template_id == "familiar_owl":
        return {
            "name": "Owl Familiar",
            "kind": "familiar",
            "template_id": "familiar_owl",
            "auto_scale": False,
            "creature_type": "Fey",
            "size": "Tiny",
            "cr": "0",
            "ac": 11,
            "hp_max": 1,
            "speed": "5 ft., fly 60 ft.",
            "stats": {"STR": 3, "DEX": 13, "CON": 8, "INT": 2, "WIS": 12, "CHA": 7},
            "senses": ["Darkvision 120 ft."],
            "attacks": [
                {
                    "name": "Help Action / Deliver Touch Spell",
                    "kind": "utility",
                    "attack_bonus": pb + spell_mod,
                    "damage": "0",
                    "damage_type": "utility",
                    "notes": "Grants Advantage on an ally's next attack roll or delivers Touch spells.",
                }
            ],
            "traits": [
                {
                    "name": "Flyby",
                    "description": "Doesn't provoke opportunity attacks when flying out of reach.",
                    "source": "Find Familiar",
                }
            ],
        }

    return None


def get_available_companion_templates(
    char_data: Dict[str, Any], edition: Optional[str] = None
) -> List[Dict[str, Any]]:
    """Returns relevant companion templates sorted with class/subclass matches first."""
    all_ids = [
        "primal_land",
        "primal_sea",
        "primal_sky",
        "steel_defender",
        "eldritch_cannon_force_ballista",
        "eldritch_cannon_flamethrower",
        "eldritch_cannon_protector",
        "drake_companion",
        "find_steed",
        "familiar_owl",
    ]
    is_bm = class_level_for(char_data, "ranger") >= 3 and has_subclass(
        char_data, "beast master", target_class="ranger"
    )
    is_dw = class_level_for(char_data, "ranger") >= 3 and has_subclass(
        char_data, "drakewarden", target_class="ranger"
    )
    is_bs = class_level_for(char_data, "artificer") >= 3 and has_subclass(
        char_data, "battle smith", target_class="artificer"
    )
    is_art = class_level_for(char_data, "artificer") >= 3 and has_subclass(
        char_data, "artillerist", target_class="artificer"
    )
    is_pal = class_level_for(char_data, "paladin") >= 5

    recommended_map = {
        "primal_land": is_bm,
        "primal_sea": is_bm,
        "primal_sky": is_bm,
        "drake_companion": is_dw,
        "steel_defender": is_bs,
        "eldritch_cannon_force_ballista": is_art,
        "eldritch_cannon_flamethrower": is_art,
        "eldritch_cannon_protector": is_art,
        "find_steed": is_pal,
        "familiar_owl": (
            class_level_for(char_data, "wizard") >= 1
            or class_level_for(char_data, "warlock") >= 1
            or class_level_for(char_data, "druid") >= 2
        ),
    }

    templates: List[Dict[str, Any]] = []
    for tid in all_ids:
        data = _compute_template_stats(tid, char_data, edition=edition)
        if not data:
            continue
        data["recommended"] = bool(recommended_map.get(tid, False))
        templates.append(data)

    templates.sort(key=lambda t: (0 if t.get("recommended") else 1, str(t.get("name") or "")))
    return templates


# ---------------------------------------------------------------------------
# D&D Sidekick Progression Engine (2014 & 2024 Parity — Zero CR Cap)
# ---------------------------------------------------------------------------

_SIZE_HIT_DIE: Dict[str, int] = {
    "tiny": 4,
    "small": 6,
    "medium": 8,
    "large": 10,
    "huge": 12,
    "gargantuan": 20,
}


def _all_catalog_sidekick_spells() -> set[str]:
    return {
        sp
        for cfg in SPELLCASTER_ROLE_CONFIG.values()
        for sp_list in (cfg.get("spells_by_tier") or {}).values()
        for sp in sp_list
    }


def _strip_sidekick_metadata(comp: Dict[str, Any]) -> Dict[str, Any]:
    """Clear Sidekick progression fields when converting a companion to a non-Sidekick kind."""
    comp["sidekick_class"] = None
    comp["sidekick_subclass"] = None
    comp["sidekick_level"] = None
    comp["hit_die"] = None
    comp["base_hp_max"] = None
    comp["base_ac"] = None
    comp["base_stats"] = None
    comp["spells"] = []
    comp["spell_slots"] = {}
    comp["spell_ability"] = None
    comp["spell_save_dc"] = None
    comp["attacks"] = [
        {k: v for k, v in atk.items() if k != "base_attack_bonus"}
        for atk in (comp.get("attacks") or [])
        if isinstance(atk, dict) and not str(atk.get("name") or "").startswith("[Sidekick]")
    ]
    comp["traits"] = [
        t
        for t in (comp.get("traits") or [])
        if isinstance(t, dict) and not str(t.get("source") or "").startswith("Sidekick")
    ]
    return comp


def infer_hit_die_from_size(size: Optional[str]) -> int:
    clean = str(size or "Medium").strip().lower()
    return _SIZE_HIT_DIE.get(clean, 8)


def _sidekick_asi_count(sidekick_class: str, level: int) -> int:
    if sidekick_class == "warrior":
        thresholds = (4, 8, 12, 14, 16, 19)
    elif sidekick_class == "expert":
        thresholds = (4, 8, 10, 12, 16, 19)
    else:
        thresholds = (4, 8, 12, 16, 19)
    return sum(1 for t in thresholds if level >= t)


def compute_sidekick_state(
    comp_data: Dict[str, Any],
    hero_data: Optional[Dict[str, Any]] = None,
    edition: Optional[str] = None,
    sidekick_catalog: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Deterministically scale a Sidekick (Warrior, Expert, or Spellcaster) with no CR cap."""
    comp = copy.deepcopy(comp_data)
    comp["kind"] = "sidekick"
    sk_class = str(comp.get("sidekick_class") or "warrior").strip().lower()
    if sk_class not in ("warrior", "expert", "spellcaster"):
        sk_class = "warrior"
    comp["sidekick_class"] = sk_class

    raw_role = str(comp.get("sidekick_subclass") or "").strip().lower() or None
    if sk_class == "warrior":
        sk_role = raw_role if raw_role in ("attacker", "defender") else "attacker"
    elif sk_class == "spellcaster":
        sk_role = raw_role if raw_role in ("mage", "healer", "prodigy") else "mage"
    else:
        sk_role = None
    comp["sidekick_subclass"] = sk_role

    hero_level = max(1, min(20, int((hero_data or {}).get("char_level") or 1)))
    if comp.get("auto_scale"):
        eff_level = hero_level
    else:
        eff_level = max(1, min(20, int(comp.get("sidekick_level") or hero_level)))
    comp["sidekick_level"] = eff_level

    is_2024 = _is_2024_edition(hero_data or {}, edition)
    resolved_edition = EDITION_2024 if is_2024 else EDITION_2014

    # Capture immutable base statblock once so repeated syncs never compound deltas
    if comp.get("base_hp_max") is None:
        comp["base_hp_max"] = max(1, int(comp.get("hp_max") or 10))
    if comp.get("base_ac") is None:
        comp["base_ac"] = max(1, min(35, int(comp.get("ac") or 12)))
    if comp.get("base_stats") is None:
        comp["base_stats"] = copy.deepcopy(comp.get("stats") or {})
    if comp.get("hit_die") is None:
        comp["hit_die"] = infer_hit_die_from_size(comp.get("size"))

    base_hp = max(1, int(comp["base_hp_max"]))
    base_ac = max(1, min(35, int(comp["base_ac"])))
    hit_die = max(4, min(20, int(comp["hit_die"])))
    base_stats = copy.deepcopy(comp["base_stats"] or {})
    stats: Dict[str, int] = {
        k: max(1, min(30, int(base_stats.get(k, base_stats.get(k.lower(), 10)) or 10)))
        for k in ("STR", "DEX", "CON", "INT", "WIS", "CHA")
    }

    # Apply +2 primary ability score per ASI milestone (up to 20, or 22 in 2024 L19+)
    asi_count = _sidekick_asi_count(sk_class, eff_level)
    if asi_count > 0:
        if sk_class == "spellcaster":
            primary_stat = SPELLCASTER_ROLE_CONFIG.get(sk_role or "mage", {}).get("ability", "INT")
        elif sk_class == "expert":
            primary_stat = "DEX"
        else:
            primary_stat = "STR" if stats["STR"] >= stats["DEX"] else "DEX"
        cap = max(stats[primary_stat], 22 if (is_2024 and eff_level >= 19) else 20)
        stats[primary_stat] = min(cap, stats[primary_stat] + 2 * asi_count)
    comp["stats"] = stats

    pb = 2 + (eff_level - 1) // 4
    con_mod = _ability_mod(stats["CON"])
    hp_per_lvl = max(1, (hit_die // 2) + 1 + con_mod)
    old_max = max(1, int(comp.get("hp_max") or base_hp))
    old_curr = int(comp["hp_current"]) if comp.get("hp_current") is not None else old_max
    new_hp_max = max(1, base_hp + (eff_level - 1) * hp_per_lvl)
    delta_hp = new_hp_max - old_max
    comp["hp_max"] = new_hp_max
    comp["hp_current"] = max(
        0, min(new_hp_max, old_curr + delta_hp if delta_hp > 0 else min(old_curr, new_hp_max))
    )

    ac_bonus = 1 if (sk_class == "warrior" and eff_level >= 10) else 0
    comp["ac"] = min(35, base_ac + ac_bonus)

    # Scale existing weapon/physical attacks cleanly from base_attack_bonus without compounding
    scaled_attacks: List[Dict[str, Any]] = []
    pb_delta = pb - 2
    attacker_bonus = 2 if (sk_class == "warrior" and sk_role == "attacker") else 0
    for atk in comp.get("attacks") or []:
        if not isinstance(atk, dict):
            continue
        atk_copy = copy.deepcopy(atk)
        atk_name = str(atk_copy.get("name") or "")
        # Skip derived sidekick synthetic entries; they are regenerated deterministically below
        if atk_name.startswith("[Sidekick]"):
            continue
        if atk_copy.get("kind", "attack") == "attack":
            if atk_copy.get("base_attack_bonus") is None:
                atk_copy["base_attack_bonus"] = int(atk_copy.get("attack_bonus") or 0)
            atk_copy["attack_bonus"] = (
                int(atk_copy["base_attack_bonus"]) + pb_delta + attacker_bonus
            )
        scaled_attacks.append(atk_copy)

    # Rebuild class-specific synthetic actions & spellcasting
    if sk_class == "expert":
        help_bonus = "+2d6" if eff_level >= 20 else ("+1d6" if eff_level >= 6 else "Advantage")
        scaled_attacks.append(
            {
                "name": "[Sidekick] Helpful Aid",
                "kind": "utility",
                "attack_bonus": 0,
                "damage": "1d6" if eff_level >= 6 else "0",
                "damage_type": "utility",
                "notes": f"Bonus Action Help (30 ft.): grants Advantage + {help_bonus}.",
            }
        )
    elif sk_class == "spellcaster":
        role_cfg = SPELLCASTER_ROLE_CONFIG.get(sk_role or "mage", SPELLCASTER_ROLE_CONFIG["mage"])
        ability = role_cfg["ability"]
        spell_mod = _ability_mod(stats[ability])
        save_dc = 8 + pb + spell_mod
        spell_atk = pb + spell_mod
        comp["spell_ability"] = ability
        comp["spell_save_dc"] = save_dc

        raw_slot_map = SPELLCASTER_SLOT_TABLE.get(eff_level, {"1": 2})
        existing_slots = comp.get("spell_slots") or {}
        next_slots: Dict[str, Dict[str, int]] = {}
        max_slot_lvl = 1
        for lvl_key, slot_max in raw_slot_map.items():
            max_slot_lvl = max(max_slot_lvl, int(lvl_key))
            prev_used = int((existing_slots.get(lvl_key) or {}).get("used") or 0)
            next_slots[lvl_key] = {"max": slot_max, "used": min(slot_max, max(0, prev_used))}
        comp["spell_slots"] = next_slots

        tiers = role_cfg.get("spells_by_tier") or {}
        auto_spells: List[str] = []
        for tier_key in sorted(tiers.keys(), key=lambda k: int(k)):
            if int(tier_key) <= max_slot_lvl:
                auto_spells.extend(tiers[tier_key])
        catalog_spells = _all_catalog_sidekick_spells()
        custom_spells = [
            str(s).strip()
            for s in (comp.get("spells") or [])
            if str(s).strip() and str(s).strip() not in catalog_spells
        ]
        comp["spells"] = list(dict.fromkeys([*auto_spells, *custom_spells]))

        cantrip_dmg = f"{1 + (eff_level >= 5) + (eff_level >= 11) + (eff_level >= 17)}d10"
        potent_bonus = spell_mod if eff_level >= 6 else 0
        scaled_attacks.append(
            {
                "name": f"[Sidekick] {role_cfg['spell_list'].split(' ')[0]} Cantrip",
                "kind": "attack",
                "attack_bonus": spell_atk,
                "base_attack_bonus": spell_atk,
                "damage": _format_dice_bonus(cantrip_dmg, potent_bonus),
                "damage_type": "radiant" if sk_role == "healer" else "force",
                "notes": f"Spell Save DC {save_dc} ({ability}).",
            }
        )
    else:
        comp["spell_ability"] = None
        comp["spell_save_dc"] = None
        comp["spell_slots"] = {}
        comp["spells"] = []

    comp["attacks"] = scaled_attacks

    # Rebuild Sidekick class traits non-destructively using catalog definitions
    catalog_docs = sidekick_catalog or [
        d for d in build_official_sidekick_docs() if d.get("edition") == resolved_edition
    ]
    cls_doc = next(
        (d for d in catalog_docs if d.get("sidekick_class") == sk_class),
        None,
    )
    existing_traits = [
        copy.deepcopy(t)
        for t in (comp.get("traits") or [])
        if isinstance(t, dict) and not str(t.get("source") or "").startswith("Sidekick")
    ]
    sk_source = f"Sidekick ({sk_class.title()})"
    unlocked_features = [
        f for f in ((cls_doc or {}).get("features") or []) if int(f.get("level") or 1) <= eff_level
    ]
    for feat in unlocked_features:
        existing_traits.append(
            {
                "name": f"Lv {feat['level']}: {feat['name']}",
                "description": feat["description"],
                "source": sk_source,
            }
        )
    comp["traits"] = existing_traits
    return comp


def sync_character_companions(char_data: Dict[str, Any]) -> Dict[str, Any]:
    """
    Re-computes auto-scaled companion and Sidekick stats (AC, max HP, attacks,
    spell slots, traits) while preserving user HP damage and custom entries.
    """
    raw_companions = char_data.get("companions")
    if not isinstance(raw_companions, list):
        char_data["companions"] = []
        return char_data

    synced_list: List[Dict[str, Any]] = []
    for raw in raw_companions:
        comp = raw.model_dump() if hasattr(raw, "model_dump") else copy.deepcopy(raw)
        if not isinstance(comp, dict):
            continue
        if not comp.get("id"):
            comp["id"] = str(uuid.uuid4())
        tpl_id = comp.get("template_id")
        if comp.get("kind") == "sidekick":
            comp = compute_sidekick_state(comp, hero_data=char_data)
        else:
            if comp.get("sidekick_class") or comp.get("spell_save_dc") is not None:
                comp = _strip_sidekick_metadata(comp)
            if comp.get("auto_scale") and tpl_id:
                scaled = _compute_template_stats(str(tpl_id), char_data)
                if scaled:
                    old_max = max(1, int(comp.get("hp_max") or scaled["hp_max"]))
                    old_curr = int(
                        comp.get("hp_current") if comp.get("hp_current") is not None else old_max
                    )
                    new_max = int(scaled["hp_max"])
                    delta = new_max - old_max
                    comp["ac"] = scaled["ac"]
                    comp["hp_max"] = new_max
                    comp["hp_current"] = max(0, min(new_max, old_curr + max(0, delta)))
                    comp["speed"] = scaled["speed"]
                    comp["size"] = scaled["size"]
                    comp["attacks"] = scaled["attacks"]
                    comp["traits"] = scaled["traits"]
        if char_data.get("char_id") and not comp.get("char_id"):
            comp["char_id"] = char_data["char_id"]
        if char_data.get("owner_id") and not comp.get("owner_id"):
            comp["owner_id"] = char_data["owner_id"]
        if char_data.get("active_campaign") and not comp.get("campaign_name"):
            comp["campaign_name"] = char_data["active_campaign"]
        validated = CompanionSchema.model_validate(comp, strict=False)
        synced_list.append(validated.model_dump())

    char_data["companions"] = synced_list
    return char_data


# ---------------------------------------------------------------------------
# Async MongoDB Helpers (Catalog + Live `companions` Collection)
# ---------------------------------------------------------------------------


def _safe_coll(db: Any, name: str) -> Any:
    """Safely access a MongoDB collection or return None for partial dict test mocks."""
    if db is None:
        return None
    if isinstance(db, dict):
        return db.get(name)
    try:
        return db[name]
    except (KeyError, TypeError):
        return None


async def _collect_cursor(cursor: Any, limit: int = 200) -> List[Dict[str, Any]]:
    """Collect Motor, custom async-iterator, or sync cursors uniformly."""
    if cursor is None:
        return []
    if hasattr(cursor, "to_list"):
        return await cursor.to_list(length=limit)
    if hasattr(cursor, "__aiter__"):
        out: List[Dict[str, Any]] = []
        async for doc in cursor:
            out.append(doc)
            if len(out) >= limit:
                break
        return out
    if hasattr(cursor, "__iter__"):
        return list(cursor)[:limit]
    return []


async def load_sidekick_catalog_from_db(db: Any, edition: str) -> List[Dict[str, Any]]:
    """Query `official_sidekicks` from MongoDB (auto-seeding if empty)."""
    norm_ed = EDITION_2024 if "2024" in str(edition or "") else EDITION_2014
    if db is None:
        return [d for d in build_official_sidekick_docs() if d.get("edition") == norm_ed]

    await ensure_companion_catalog_seeded(db)
    coll = _safe_coll(db, "official_sidekicks")
    find_fn = getattr(coll, "find", None) if coll is not None else None
    if callable(find_fn):
        cursor = find_fn({"edition": norm_ed})
        docs = await _collect_cursor(cursor, limit=50)
        for d in docs:
            d.pop("_id", None)
        if docs:
            return docs
    return [d for d in build_official_sidekick_docs() if d.get("edition") == norm_ed]


async def load_companion_templates_from_db(
    db: Any, char_data: Dict[str, Any], edition: Optional[str] = None
) -> List[Dict[str, Any]]:
    """Query `companion_templates` from MongoDB and compute runtime stats for `char_data`."""
    norm_ed = EDITION_2024 if _is_2024_edition(char_data, edition) else EDITION_2014
    blueprints: List[Dict[str, Any]] = []
    if db is not None:
        await ensure_companion_catalog_seeded(db)
        coll = _safe_coll(db, "companion_templates")
        find_fn = getattr(coll, "find", None) if coll is not None else None
        if callable(find_fn):
            cursor = find_fn({"edition": norm_ed})
            blueprints = await _collect_cursor(cursor, limit=100)
            for b in blueprints:
                b.pop("_id", None)

    if not blueprints:
        blueprints = [d for d in build_companion_template_docs() if d.get("edition") == norm_ed]

    # Hydrate runtime formulas onto MongoDB catalog blueprints
    hydrated = get_available_companion_templates(char_data, edition=norm_ed)
    by_tid = {h.get("template_id"): h for h in hydrated}
    out: List[Dict[str, Any]] = []
    for bp in blueprints:
        tid = bp.get("template_id")
        if tid in by_tid:
            out.append(by_tid[tid])
    out.sort(key=lambda t: (0 if t.get("recommended") else 1, str(t.get("name") or "")))
    return out


async def load_character_companions_from_db(db: Any, char_doc: Dict[str, Any]) -> Dict[str, Any]:
    """Hydrate `char_doc['companions']` from MongoDB `companions` collection with transparent backfill."""
    char_id = char_doc.get("char_id")
    if db is None or not char_id:
        return sync_character_companions(char_doc)

    coll = _safe_coll(db, "companions")
    find_fn = getattr(coll, "find", None) if coll is not None else None
    if not callable(find_fn):
        return sync_character_companions(char_doc)

    cursor = find_fn({"char_id": char_id})
    docs = await _collect_cursor(cursor, limit=100)
    if docs:
        cleaned = []
        for d in docs:
            d.pop("_id", None)
            cleaned.append(d)
        char_doc["companions"] = cleaned
        return sync_character_companions(char_doc)

    # Backfill legacy embedded companions cleanly into db["companions"] once
    if char_doc.get("companions"):
        return await sync_character_companions_to_db(db, char_doc)
    return sync_character_companions(char_doc)


async def sync_character_companions_to_db(db: Any, char_doc: Dict[str, Any]) -> Dict[str, Any]:
    """Sync `char_doc['companions']` into MongoDB `companions` collection atomically."""
    synced_char = sync_character_companions(char_doc)
    char_id = synced_char.get("char_id")
    if db is None or not char_id:
        return synced_char

    coll = _safe_coll(db, "companions")
    if coll is None:
        return synced_char
    now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
    owner_id = synced_char.get("owner_id")
    campaign_name = synced_char.get("active_campaign")
    find_one_fn = getattr(coll, "find_one", None)
    update_fn = getattr(coll, "update_one", None)
    delete_many_fn = getattr(coll, "delete_many", None)
    keep_ids: List[str] = []
    any_id_regenerated = False

    for comp in synced_char.get("companions") or []:
        existing_doc = await find_one_fn({"id": comp["id"]}) if callable(find_one_fn) else None
        if existing_doc is not None:
            ex_owner = existing_doc.get("owner_id")
            ex_char = existing_doc.get("char_id")
            if (ex_owner and owner_id and ex_owner != owner_id) or (ex_char != char_id):
                comp["id"] = str(uuid.uuid4())
                existing_doc = None
                any_id_regenerated = True

        comp["char_id"] = char_id
        comp["owner_id"] = owner_id
        comp["campaign_name"] = campaign_name or None
        comp["updated_at"] = now_iso
        if existing_doc is not None:
            comp["version"] = int(existing_doc.get("version") or comp.get("version") or 1) + 1
        else:
            comp["version"] = int(comp.get("version") or 1)
        keep_ids.append(comp["id"])

        if callable(update_fn):
            await update_fn({"id": comp["id"], "char_id": char_id}, {"$set": comp}, upsert=True)

    if any_id_regenerated:
        char_coll = _safe_coll(db, "characters")
        char_upd = getattr(char_coll, "update_one", None) if char_coll is not None else None
        if callable(char_upd):
            await _await_if_needed(
                char_upd(
                    {"char_id": char_id},
                    {"$set": {"companions": synced_char.get("companions") or []}},
                )
            )

    if callable(delete_many_fn):
        if keep_ids:
            await delete_many_fn({"char_id": char_id, "id": {"$nin": keep_ids}})
        else:
            await delete_many_fn({"char_id": char_id})

    return synced_char


async def sync_companions_campaign_for_character(
    db: Any, char_id: str, campaign_name: Optional[str]
) -> None:
    """Keep `db['companions'].campaign_name` synced when a hero joins or leaves a campaign."""
    if db is None or not char_id:
        return
    coll = _safe_coll(db, "companions")
    upd_fn = getattr(coll, "update_many", None) if coll is not None else None
    if callable(upd_fn):
        await _await_if_needed(
            upd_fn({"char_id": char_id}, {"$set": {"campaign_name": campaign_name or None}})
        )


async def _await_if_needed(val: Any) -> Any:
    return await val if inspect.isawaitable(val) else val


async def cleanup_companions_for_character(db: Any, char_id: str) -> int:
    if db is None or not char_id:
        return 0
    coll = _safe_coll(db, "companions")
    del_fn = getattr(coll, "delete_many", None) if coll is not None else None
    if callable(del_fn):
        res = await _await_if_needed(del_fn({"char_id": char_id}))
        return int(getattr(res, "deleted_count", 0) or 0)
    return 0


async def cleanup_companions_for_campaign(db: Any, campaign_name: str) -> int:
    if db is None or not campaign_name:
        return 0
    coll = _safe_coll(db, "companions")
    if coll is None:
        return 0
    deleted = 0
    del_fn = getattr(coll, "delete_many", None)
    if callable(del_fn):
        # Delete campaign-scoped unattached Sidekicks/Companions and detach hero ones
        res = await _await_if_needed(del_fn({"campaign_name": campaign_name, "char_id": None}))
        deleted = int(getattr(res, "deleted_count", 0) or 0)
    upd_fn = getattr(coll, "update_many", None)
    if callable(upd_fn):
        await _await_if_needed(
            upd_fn({"campaign_name": campaign_name}, {"$set": {"campaign_name": None}})
        )
    return deleted


async def cleanup_companions_for_user(db: Any, user_id: str) -> int:
    if db is None or not user_id:
        return 0
    coll = _safe_coll(db, "companions")
    del_fn = getattr(coll, "delete_many", None) if coll is not None else None
    if callable(del_fn):
        res = await _await_if_needed(del_fn({"owner_id": user_id}))
        return int(getattr(res, "deleted_count", 0) or 0)
    return 0
