"""Subclass milestone tables, feature detail resolution, and placeholder cleanup."""

from backend.core.constants import EDITION_2014
from backend.core.subclass_features_2024 import (
    KNOWN_SUBCLASS_FEATURES_2024,
    SUBCLASS_FEATURES_DETAILS_2024,
)
from backend.services.forge.core import _get_rules_repo
from backend.services.stats_service import calculate_max_spell_slots


def _has_asi(target_class: str, target_class_level: int) -> bool:
    cls_lower = (target_class or "").lower()
    if cls_lower == "fighter":
        return target_class_level in [4, 6, 8, 12, 14, 16, 19]
    elif cls_lower == "rogue":
        return target_class_level in [4, 8, 10, 12, 16, 19]
    return target_class_level in [4, 8, 12, 16, 19]


def _needs_subclass(
    target_class: str,
    target_class_level: int,
    current_subclass: str | None,
    edition: str,
) -> bool:
    if current_subclass and current_subclass not in ["N/A", "None", ""]:
        return False
    subclass_level = 3
    if edition == EDITION_2014:
        cls_title = (target_class or "").title()
        if cls_title in ["Cleric", "Sorcerer", "Warlock"]:
            subclass_level = 1
        elif cls_title in ["Wizard", "Druid"]:
            subclass_level = 2
    return target_class_level >= subclass_level


SUBCLASS_FEATURE_LEVELS_2014 = {
    "Barbarian": [3, 6, 10, 14],
    "Bard": [3, 6, 14],
    "Cleric": [1, 2, 6, 8, 17],
    "Druid": [2, 6, 10, 14],
    "Fighter": [3, 7, 10, 15, 18],
    "Monk": [3, 6, 11, 17],
    "Paladin": [3, 7, 15, 20],
    "Ranger": [3, 7, 11, 15],
    "Rogue": [3, 9, 13, 17],
    "Sorcerer": [1, 6, 14, 18],
    "Warlock": [1, 6, 10, 14],
    "Wizard": [2, 6, 10, 14],
    "Artificer": [3, 5, 9, 15],
}

SUBCLASS_FEATURE_LEVELS_2024 = {
    "Barbarian": [3, 6, 10, 14],
    "Bard": [3, 6, 14],
    "Cleric": [3, 6, 17],
    "Druid": [3, 6, 10, 14],
    "Fighter": [3, 7, 10, 15, 18],
    "Monk": [3, 6, 11, 17],
    "Paladin": [3, 7, 15, 20],
    "Ranger": [3, 7, 11, 15],
    "Rogue": [3, 9, 13, 17],
    "Sorcerer": [3, 6, 14, 18],
    "Warlock": [3, 6, 10, 14],
    "Wizard": [3, 6, 10, 14],
    "Artificer": [3, 6, 10, 14],
}

SUBCLASS_FEATURE_LEVELS = SUBCLASS_FEATURE_LEVELS_2014


KNOWN_SUBCLASS_FEATURES = {
    ("Ranger", "Horizon Walker", 3): "Planar Warrior (1d8) & Detect Portal",
    ("Ranger", "Horizon Walker", 7): "Ethereal Step",
    ("Ranger", "Horizon Walker", 11): "Planar Warrior (2d8) & Distant Strike",
    ("Ranger", "Horizon Walker", 15): "Spectral Defense (Reaction: damage resistance)",
    ("Ranger", "Hunter", 3): "Hunter's Prey (Colossus Slayer)",
    ("Ranger", "Hunter", 7): "Defensive Tactics",
    ("Ranger", "Hunter", 11): "Multiattack (Volley / Whirlwind)",
    ("Ranger", "Hunter", 15): "Superior Hunter's Defense",
    ("Ranger", "Gloom Stalker", 3): "Dread Ambusher & Umbral Sight",
    ("Ranger", "Gloom Stalker", 7): "Iron Mind",
    ("Ranger", "Gloom Stalker", 11): "Stalker's Flurry",
    ("Ranger", "Gloom Stalker", 15): "Shadowy Dodge",
    ("Fighter", "Champion", 3): "Improved Critical (19-20)",
    ("Fighter", "Champion", 7): "Remarkable Athlete",
    ("Fighter", "Champion", 10): "Additional Fighting Style",
    ("Fighter", "Champion", 15): "Superior Critical (18-20)",
    ("Fighter", "Champion", 18): "Survivor",
    ("Fighter", "Battle Master", 3): "Combat Superiority (Maneuvers)",
    ("Fighter", "Battle Master", 7): "Know Your Enemy",
    ("Fighter", "Battle Master", 10): "Improved Combat Superiority (d10)",
    ("Fighter", "Battle Master", 15): "Relentless",
    ("Fighter", "Battle Master", 18): "Superior Combat Superiority (d12)",
    ("Rogue", "Thief", 3): "Fast Hands & Second-Story Work",
    ("Rogue", "Thief", 9): "Supreme Sneak",
    ("Rogue", "Thief", 13): "Use Magic Device",
    ("Rogue", "Thief", 17): "Thief's Reflexes",
    ("Rogue", "Assassin", 3): "Assassinate",
    ("Rogue", "Assassin", 9): "Infiltration Expertise",
    ("Rogue", "Assassin", 13): "Impostor",
    ("Rogue", "Assassin", 17): "Death Strike",
    ("Wizard", "Evocation", 2): "Sculpt Spells",
    ("Wizard", "Evocation", 6): "Potent Cantrip",
    ("Wizard", "Evocation", 10): "Empowered Evocation",
    ("Wizard", "Evocation", 14): "Overchannel",
}


SUBCLASS_FEATURES_DETAILS = {
    ("Ranger", "Horizon Walker", 3): {
        "name": "Detect Portal & Planar Warrior (Horizon Walker)",
        "description": "Detect Portal: As an action, detect distance/direction to portals within 1 mile. Planar Warrior: Bonus action to convert weapon attack damage to force damage and deal +1d8 extra force damage.",
    },
    ("Ranger", "Horizon Walker", 7): {
        "name": "Ethereal Step (Horizon Walker)",
        "description": "As a bonus action, you can cast Etherealness without expending a spell slot, lasting until the end of the current turn (1/short or long rest).",
    },
    ("Ranger", "Horizon Walker", 11): {
        "name": "Distant Strike (Horizon Walker)",
        "description": "When you take the Attack action, teleport up to 10 feet before each attack. If you attack at least two different creatures, you can make a third attack against a different creature. In addition, Planar Warrior scales to 2d8 force damage.",
    },
    ("Ranger", "Horizon Walker", 15): {
        "name": "Spectral Defense (Horizon Walker)",
        "description": "When you take damage from an attack, you can use your reaction to give yourself resistance to all of that attack's damage on this turn.",
    },
    ("Ranger", "Hunter", 3): {
        "name": "Hunter's Prey (Colossus Slayer)",
        "description": "Once per turn, deal an extra 1d8 damage to a creature below its maximum hit points.",
    },
    ("Ranger", "Hunter", 7): {
        "name": "Defensive Tactics (Hunter)",
        "description": "Bolster your defense with Escape the Horde, Multiattack Defense, or Steel Will.",
    },
    ("Ranger", "Hunter", 11): {
        "name": "Multiattack: Volley / Whirlwind Attack",
        "description": "Ranged volley within 10ft of a point, or melee whirlwind attack against all adjacent creatures.",
    },
    ("Ranger", "Hunter", 15): {
        "name": "Superior Hunter's Defense",
        "description": "Gain Evasion, Stand Against the Tide, or Uncanny Dodge to negate lethal attacks.",
    },
    ("Fighter", "Champion", 3): {
        "name": "Improved Critical (Champion)",
        "description": "Your weapon attacks score a critical hit on a roll of 19 or 20.",
    },
    ("Fighter", "Champion", 7): {
        "name": "Remarkable Athlete (Champion)",
        "description": "Add half your proficiency bonus to any STR, DEX, or CON check that doesn't already use it. Running long jump distance increases by STR modifier in feet.",
    },
    ("Fighter", "Champion", 10): {
        "name": "Additional Fighting Style (Champion)",
        "description": "Choose a second option from the Fighting Style class feature.",
    },
    ("Fighter", "Champion", 15): {
        "name": "Superior Critical (Champion)",
        "description": "Your weapon attacks score a critical hit on a roll of 18-20.",
    },
    ("Fighter", "Champion", 18): {
        "name": "Survivor (Champion)",
        "description": "At the start of each of your turns, you regain 5 + CON modifier HP if you have no more than half your HP left.",
    },
}


def _generate_dynamic_future_milestones(
    target_class: str,
    target_class_level: int,
    subclass: str | None,
    edition: str,
    feat_rec: str,
    archetype: str,
    known_spells: list[str] | None = None,
) -> list[str]:
    repo = _get_rules_repo()
    is_2024 = "2024" in str(edition)
    known_set = {k.strip().lower() for k in (known_spells or [])}
    cls_lower = (target_class or "Fighter").lower()

    if cls_lower == "fighter":
        asi_milestones = [4, 6, 8, 12, 14, 16, 19]
    elif cls_lower == "rogue":
        asi_milestones = [4, 8, 10, 12, 16, 19]
    else:
        asi_milestones = [4, 8, 12, 16, 19]

    milestone_table = SUBCLASS_FEATURE_LEVELS_2024 if is_2024 else SUBCLASS_FEATURE_LEVELS_2014
    subclass_milestones = milestone_table.get(target_class, [3, 7, 11, 15])
    start_lvl = target_class_level
    end_lvl = min(20, target_class_level + 5) if target_class_level < 18 else 20

    school_map = {
        "offensive": ["evocation", "necromancy"],
        "defensive": ["abjuration"],
        "utility": ["conjuration", "transmutation", "divination"],
    }
    preferred_schools = school_map.get(archetype, [])

    all_class_spells = [
        s
        for s in repo.get_all_spells(edition)
        if target_class.lower() in [c.lower() for c in s.get("classes", [])]
        and s.get("name", "").strip().lower() not in known_set
    ]

    milestones = []
    for lvl in range(start_lvl, end_lvl + 1):
        details = []
        raw_features = repo.get_features_at_level(target_class, lvl, edition)
        feat_names = []
        for f in raw_features:
            fname = f.get("name", "")
            flwr = fname.lower()
            if "ability score improvement" in flwr:
                continue
            if any(
                ph in flwr
                for ph in [
                    "archetype feature",
                    "tradition feature",
                    "domain feature",
                    "college feature",
                    "path feature",
                    "circle feature",
                    "origin feature",
                    "patron feature",
                    "monastic tradition",
                ]
            ):
                continue
            feat_names.append(fname)

        if feat_names:
            details.append(" & ".join(feat_names))

        # Subclass feature
        if lvl in subclass_milestones:
            known_match = None
            if subclass:
                features_map = KNOWN_SUBCLASS_FEATURES_2024 if is_2024 else KNOWN_SUBCLASS_FEATURES
                for (c, sc, feat_lvl), desc in features_map.items():
                    if (
                        c.lower() == target_class.lower()
                        and sc.lower() in subclass.lower()
                        and feat_lvl == lvl
                    ):
                        known_match = desc
                        break
                if not known_match and is_2024:
                    for (c, sc, feat_lvl), desc in KNOWN_SUBCLASS_FEATURES.items():
                        if (
                            c.lower() == target_class.lower()
                            and sc.lower() in subclass.lower()
                            and feat_lvl == lvl
                        ):
                            known_match = desc
                            break
            if not known_match:
                sub_entry = (
                    repo.get_subclass_entry(target_class, subclass, edition) if subclass else None
                )
                if isinstance(sub_entry, dict):
                    sub_feat = (sub_entry.get("features") or {}).get(str(lvl))
                    if isinstance(sub_feat, dict) and sub_feat.get("name"):
                        known_match = str(sub_feat["name"])
                    elif isinstance(sub_feat, list) and sub_feat:
                        known_match = " & ".join(
                            str(x.get("name"))
                            for x in sub_feat
                            if isinstance(x, dict) and x.get("name")
                        )
            if known_match:
                details.append(known_match)
            else:
                sub_mech = repo.get_subclass_mechanics(target_class, edition)
                subclasses_map = (
                    sub_mech.get("subclasses", {}) if isinstance(sub_mech, dict) else {}
                )
                sub_info = (
                    next(
                        (
                            v
                            for k, v in subclasses_map.items()
                            if str(k).strip().lower() == subclass.strip().lower()
                        ),
                        {},
                    )
                    if subclass
                    else {}
                )
                scaling_found = []
                for k, val in sub_info.get("scaling", {}).items():
                    for step in val.get("steps", []):
                        if step.get("level") == lvl:
                            scaling_found.append(
                                f"{val.get('name', k)} ({step.get('notation', '')})"
                            )
                if scaling_found:
                    details.append(f"{subclass}: {', '.join(scaling_found)}")
                elif subclass and subclass not in ["None", "N/A", ""]:
                    details.append(f"{subclass} Feature")
                else:
                    details.append("Subclass Feature")

        # ASI milestone
        if lvl in asi_milestones:
            details.append(
                f"Major ASI / Feat Milestone ({feat_rec})"
                if feat_rec
                else "Major ASI / Feat Milestone"
            )

        # Spell tier unlock
        slots_curr = calculate_max_spell_slots(target_class, lvl, subclass, edition=edition)
        slots_prev = (
            calculate_max_spell_slots(target_class, max(1, lvl - 1), subclass, edition=edition)
            if lvl > 1
            else {}
        )
        max_curr = max(
            [int(k.replace("level_", "")) for k, v in slots_curr.items() if v > 0] or [0]
        )
        max_prev = max(
            [int(k.replace("level_", "")) for k, v in slots_prev.items() if v > 0] or [0]
        )

        if max_curr > max_prev or (lvl == start_lvl and max_curr > 0):
            tier_spells = [
                s["name"]
                for s in all_class_spells
                if s.get("level") == max_curr
                and any(kw in (s.get("school") or "").lower() for kw in preferred_schools)
            ]
            if not tier_spells:
                tier_spells = [s["name"] for s in all_class_spells if s.get("level") == max_curr]
            sample = ", ".join(tier_spells[:2])
            spell_tag = (
                f"Tier {max_curr} Spells ({sample})" if sample else f"Tier {max_curr} Spells"
            )
            details.append(spell_tag)

        if lvl == 20:
            details.append("Epic Level 20 Capstone")

        if not details:
            details.append("Hit Points & Tactical Resource Expansion")

        milestones.append(f"Level {lvl}: " + " & ".join(details))
    return milestones


def _lookup_subclass_detail(
    details_map: dict, char_class: str, subclass_to_use: str, target_level: int
) -> dict | None:
    """Resolve subclass detail preferring exact name match before longest substring match."""
    cls_lower = char_class.lower()
    sub_lower = subclass_to_use.lower().strip()
    for (c, sc, lvl), detail in details_map.items():
        if c.lower() == cls_lower and lvl == target_level and sc.lower() == sub_lower:
            return detail
    for (c, sc, lvl), detail in sorted(
        details_map.items(), key=lambda item: len(item[0][1]), reverse=True
    ):
        if c.lower() == cls_lower and lvl == target_level and sc.lower() in sub_lower:
            return detail
    return None


_SUBCLASS_PLACEHOLDERS = (
    "archetype feature",
    "tradition feature",
    "subclass feature",
    "domain feature",
    "path feature",
    "martial archetype",
    "roguish archetype",
    "sorcerous origin",
    "divine domain",
    "arcane tradition",
    "primal path",
    "bard college",
    "druid circle",
    "monastic tradition",
    "sacred oath",
    "ranger archetype",
    "otherworldly patron",
    "artificer specialist",
)


def is_subclass_placeholder_name(feature_name: str) -> bool:
    """Return True when a class table feature name is a generic subclass placeholder."""
    flwr = str(feature_name or "").lower().strip()
    return flwr.endswith(" subclass") or any(ph in flwr for ph in _SUBCLASS_PLACEHOLDERS)


def resolve_level_up_automatic_features(
    char_class: str,
    target_level: int,
    subclass_to_use: str | None = None,
    edition: str = "2014 Edition",
) -> list[dict]:
    """Build deterministic automatic level-up features from RulesRepository."""
    from backend.repositories.rules_repository import RulesRepository

    is_2024 = "2024" in str(edition)
    rules_repo = RulesRepository()
    static_features = rules_repo.get_features_at_level(char_class, target_level, edition)
    if not subclass_to_use:
        return [{"source": f.get("source") or "Class", **f} for f in static_features]

    resolved_features = []
    for feat in static_features:
        if is_subclass_placeholder_name(feat.get("name", "")):
            sub_detail = None
            # Single source of truth: consult data/rules/subclasses/<edition>/<class>.json first
            # across both 2014 and 2024 editions, falling back to Python tables only if absent.
            sub_entry = rules_repo.get_subclass_entry(char_class, subclass_to_use, edition)
            if isinstance(sub_entry, dict):
                raw_lvl_feat = (sub_entry.get("features") or {}).get(str(target_level))
                if isinstance(raw_lvl_feat, dict) and raw_lvl_feat.get("name"):
                    sub_detail = {
                        "name": str(raw_lvl_feat["name"]),
                        "description": str(raw_lvl_feat.get("description") or ""),
                    }
                elif isinstance(raw_lvl_feat, list):
                    for item in raw_lvl_feat:
                        if isinstance(item, dict) and item.get("name"):
                            resolved_features.append({**item, "source": "Subclass"})
                    continue
            if not sub_detail and is_2024:
                sub_detail = _lookup_subclass_detail(
                    SUBCLASS_FEATURES_DETAILS_2024, char_class, subclass_to_use, target_level
                )
            if not sub_detail:
                details_map = SUBCLASS_FEATURES_DETAILS
                sub_detail = _lookup_subclass_detail(
                    details_map, char_class, subclass_to_use, target_level
                )
            if sub_detail:
                resolved_features.append({**sub_detail, "source": "Subclass"})
            else:
                resolved_features.append(
                    {
                        "name": f"{subclass_to_use} Subclass Feature",
                        "description": feat.get(
                            "description",
                            f"Special feature granted by the {subclass_to_use} subclass at Level {target_level}.",
                        ),
                        "source": "Subclass",
                    }
                )
        else:
            resolved_features.append({"source": feat.get("source") or "Class", **feat})
    return resolved_features
