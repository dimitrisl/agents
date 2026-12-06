"""Deterministic & AI-assisted level-up build recommendations."""

from backend.core.constants import EDITION_2014
from backend.core.prompts import LEVEL_UP_BUILD_RECOMMENDATIONS_PROMPT
from backend.services.forge.core import (
    _get_rules_repo,
    generate_ai_json,
    logger,
    resolve_generate_ai_json,
)
from backend.services.forge.subclasses import (
    _generate_dynamic_future_milestones,
    _has_asi,
    _needs_subclass,
)
from backend.services.stats_service import calculate_max_spell_slots


def _get_fallback_level_up_recommendations(
    char_data: dict,
    target_class: str,
    target_class_level: int,
    target_total_level: int,
    edition: str,
    needs_subclass: bool,
    available_subclasses: list[str],
    has_asi: bool,
    max_spell_level: int,
    known_spells: list[str] | None = None,
    current_subclass: str | None = None,
) -> list[dict]:
    """Generates 3 distinct deterministic archetype builds if the LLM is unavailable."""
    primary_stats = {
        "Barbarian": "STR",
        "Bard": "CHA",
        "Cleric": "WIS",
        "Druid": "WIS",
        "Fighter": "STR",
        "Monk": "DEX",
        "Paladin": "STR",
        "Ranger": "DEX",
        "Rogue": "DEX",
        "Sorcerer": "CHA",
        "Warlock": "CHA",
        "Wizard": "INT",
        "Artificer": "INT",
    }
    prim_stat = primary_stats.get(target_class, "STR")
    known_set = {k.strip().lower() for k in (known_spells or [])}

    repo = _get_rules_repo()
    all_class_spells = [
        s
        for s in repo.get_all_spells(edition)
        if target_class.lower() in [c.lower() for c in s.get("classes", [])]
        and s.get("name", "").strip().lower() not in known_set
    ]

    def _get_top_spells(school_keywords: list[str], fallback_list: list[str]) -> list[str]:
        if max_spell_level <= 0:
            return []
        # Filter for unlearned spells of highest available level (current tier)
        tier_spells = [
            s["name"]
            for s in all_class_spells
            if s.get("level", 0) == max_spell_level
            and (
                not school_keywords
                or any(kw in (s.get("school") or "").lower() for kw in school_keywords)
            )
        ]
        if not tier_spells:
            tier_spells = [
                s["name"] for s in all_class_spells if s.get("level", 0) == max_spell_level
            ]
        if not tier_spells:
            tier_spells = [
                s["name"] for s in all_class_spells if 0 < s.get("level", 0) <= max_spell_level
            ]
        # Deduplicate and exclude known
        tier_spells = [s for s in tier_spells if s.strip().lower() not in known_set]
        if tier_spells:
            return tier_spells[:2]
        return [s for s in fallback_list if s.strip().lower() not in known_set][:2]

    is_horizon_walker = "horizon" in str(char_data.get("subclass", "")).lower()
    ranger_offensive = (
        ["Lightning Arrow", "Conjure Animals", "Zephyr Strike"]
        if is_horizon_walker
        else ["Lightning Arrow", "Hunter's Mark", "Zephyr Strike"]
    )

    offensive_spells = {
        "Wizard": ["Fireball", "Scorching Ray", "Magic Missile"],
        "Sorcerer": ["Fireball", "Chaos Bolt", "Lightning Bolt"],
        "Warlock": ["Hunger of Hadar", "Hellish Rebuke", "Hex"],
        "Cleric": ["Spiritual Weapon", "Spirit Guardians", "Guiding Bolt"],
        "Druid": ["Moonbeam", "Call Lightning", "Produce Flame"],
        "Bard": ["Dissonant Whispers", "Shatter", "Vicious Mockery"],
        "Paladin": ["Thunderous Smite", "Wrathful Smite", "Destructive Wave"],
        "Ranger": ranger_offensive,
        "Artificer": ["Catapult", "Shocking Grasp", "Heat Metal"],
    }

    defensive_spells = {
        "Wizard": ["Shield", "Mirror Image", "Misty Step", "Absorb Elements"],
        "Sorcerer": ["Shield", "Misty Step", "Mirror Image", "Absorb Elements"],
        "Warlock": ["Armor of Agathys", "Misty Step", "Darkness"],
        "Cleric": ["Aid", "Shield of Faith", "Sanctuary", "Lesser Restoration"],
        "Druid": ["Barkskin", "Pass without Trace", "Goodberry", "Healing Word"],
        "Bard": ["Healing Word", "Invisibility", "Lesser Restoration"],
        "Paladin": ["Aid", "Cure Wounds", "Lesser Restoration"],
        "Ranger": ["Protection from Energy", "Pass without Trace", "Absorb Elements"],
        "Artificer": ["Shield", "Aid", "Absorb Elements"],
    }

    utility_spells = {
        "Wizard": ["Counterspell", "Fly", "Detect Magic", "Find Familiar"],
        "Sorcerer": ["Counterspell", "Haste", "Polymorph", "Fly"],
        "Warlock": ["Hypnotic Pattern", "Fly", "Counterspell", "Dimension Door"],
        "Cleric": ["Bless", "Revivify", "Dispel Magic", "Guidance"],
        "Druid": ["Entangle", "Spike Growth", "Plant Growth", "Faerie Fire"],
        "Bard": ["Hypnotic Pattern", "Faerie Fire", "Suggestion", "Hold Person"],
        "Paladin": ["Bless", "Find Steed", "Crusader's Mantle"],
        "Ranger": ["Plant Growth", "Wind Wall", "Silence"],
        "Artificer": ["Web", "Haste", "Revivify", "Mending"],
    }

    # Subclass choices per build
    sub_1 = available_subclasses[0] if needs_subclass and available_subclasses else None
    sub_2 = available_subclasses[1] if needs_subclass and len(available_subclasses) > 1 else sub_1
    sub_3 = (
        available_subclasses[2]
        if needs_subclass and len(available_subclasses) > 2
        else (available_subclasses[-1] if needs_subclass and available_subclasses else None)
    )

    # Feats per build
    is_caster = target_class in [
        "Wizard",
        "Sorcerer",
        "Warlock",
        "Cleric",
        "Druid",
        "Bard",
        "Artificer",
    ]
    feat_1 = f"+2 to {prim_stat}" if has_asi else None
    if has_asi and is_caster:
        feat_1 = f"War Caster (or +2 to {prim_stat})"
    elif has_asi and not is_caster:
        feat_1 = f"Great Weapon Master or Polearm Master (or +2 to {prim_stat})"

    feat_2 = "Sentinel or Tough (+2 CON alternative)" if has_asi else None
    feat_3 = f"Fey Touched (+1 {prim_stat}) or Alert" if has_asi else None

    cls_lower = (target_class or "").lower()
    if cls_lower == "fighter":
        asi_milestones = [4, 6, 8, 12, 14, 16, 19]
    elif cls_lower == "rogue":
        asi_milestones = [4, 8, 10, 12, 16, 19]
    else:
        asi_milestones = [4, 8, 12, 16, 19]

    next_asi_lvl = 19
    for m in asi_milestones:
        if m > target_class_level:
            next_asi_lvl = m
            break

    if not feat_1:
        feat_1 = (
            f"War Caster or +2 to {prim_stat} (at Level {next_asi_lvl} ASI)"
            if is_caster
            else f"Sharpshooter or Great Weapon Master (at Level {next_asi_lvl} ASI)"
        )
    if not feat_2:
        feat_2 = f"Alert or Tough (+2 CON) (at Level {next_asi_lvl} ASI)"
    if not feat_3:
        feat_3 = f"Skill Expert or Fey Touched (at Level {next_asi_lvl} ASI)"

    # Spells per build (prioritize newly unlocked tier spells excluding known spells)
    spells_1 = _get_top_spells(["evocation", "necromancy"], offensive_spells.get(target_class, []))
    spells_2 = _get_top_spells(["abjuration"], defensive_spells.get(target_class, []))
    spells_3 = _get_top_spells(
        ["conjuration", "transmutation", "divination"], utility_spells.get(target_class, [])
    )

    sub_for_ms = current_subclass or char_data.get("subclass")

    future_ms_1 = _generate_dynamic_future_milestones(
        target_class=target_class,
        target_class_level=target_class_level,
        subclass=sub_1 or sub_for_ms,
        edition=edition,
        feat_rec=feat_1,
        archetype="offensive",
        known_spells=known_spells,
    )
    future_ms_2 = _generate_dynamic_future_milestones(
        target_class=target_class,
        target_class_level=target_class_level,
        subclass=sub_2 or sub_for_ms,
        edition=edition,
        feat_rec=feat_2,
        archetype="defensive",
        known_spells=known_spells,
    )
    future_ms_3 = _generate_dynamic_future_milestones(
        target_class=target_class,
        target_class_level=target_class_level,
        subclass=sub_3 or sub_for_ms,
        edition=edition,
        feat_rec=feat_3,
        archetype="utility",
        known_spells=known_spells,
    )

    return [
        {
            "build_name": f"The Focused Striker ({target_class} Specialization)",
            "theme": f"Maximize core combat efficiency, offensive output, and primary {prim_stat} scaling.",
            "playstyle_summary": "Focus on proactive engagements. Position to maximize your round-1 damage output and force enemies onto the defensive.",
            "pros": [
                f"Peak scaling for attack rolls and spell save DCs with high {prim_stat}",
                "Consistent single-target and multi-target threat",
                "Straightforward and devastating action economy",
            ],
            "cons": [
                "Less defensive redundancy when cornered",
                "Fewer utility options out of combat",
            ],
            "recommended_subclass": sub_1,
            "recommended_feat_or_asi": feat_1,
            "recommended_spells": spells_1,
            "key_tactics": [
                "Target high-threat priority enemies to break enemy action economy early",
                "Coordinate with frontline allies for flanking and advantage",
            ],
            "future_milestones": future_ms_1,
        },
        {
            "build_name": "The Resilient Anchor (Defensive / Protector)",
            "theme": "Prioritize survivability, concentration defense, and battlefield positioning.",
            "playstyle_summary": "Act as the party's backbone. Use defensive features and reactions to mitigate damage and control enemy movement.",
            "pros": [
                "High survivability and superior concentration saving throw protection",
                "Protects fragile backline allies from being overrun",
                "Extremely durable against attrition and prolonged battles",
            ],
            "cons": [
                "Moderate burst damage compared to pure offensive builds",
                "Requires careful positioning in tight spaces",
            ],
            "recommended_subclass": sub_2,
            "recommended_feat_or_asi": feat_2,
            "recommended_spells": spells_2,
            "key_tactics": [
                "Anchor chokepoints and position between threats and party casters",
                "Activate defensive buffs before stepping into contested terrain",
            ],
            "future_milestones": future_ms_2,
        },
        {
            "build_name": "The Versatile Tactician (Control / Utility)",
            "theme": "Expand tactical toolkit with crowd control, mobility, and out-of-combat utility.",
            "playstyle_summary": "Shape the battlefield. Use positioning, status effects, and versatile spells to disrupt enemy strategies.",
            "pros": [
                "Superior encounter manipulation and crowd control options",
                "High versatility in social, exploration, and stealth pillars",
                "Flexible reaction options to answer unexpected monster abilities",
            ],
            "cons": [
                "Demands careful spell slot and resource pacing",
                "Relies on party coordination to follow up on status effects",
            ],
            "recommended_subclass": sub_3,
            "recommended_feat_or_asi": feat_3,
            "recommended_spells": spells_3,
            "key_tactics": [
                "Open combat with area denial or crowd control on enemy clusters",
                "Keep mobility options available to peel away from heavy melee threats",
            ],
            "future_milestones": future_ms_3,
        },
    ]


def generate_level_up_build_recommendations(
    char_data: dict,
    target_class: str | None = None,
    target_level: int | None = None,
) -> dict:
    """
    Analyzes the character and returns up to 3 distinct, highly synergistic build paths
    for their upcoming level up.
    """
    repo = _get_rules_repo()
    edition = char_data.get("dnd_edition", EDITION_2014)
    classes = char_data.get("classes", [])
    current_total_level = char_data.get("char_level", 1)
    target_class = target_class or char_data.get("char_class", "Fighter")

    # Current class level
    class_current_level = 0
    current_subclass = None
    if classes:
        for cls in classes:
            if cls.get("class_name", "").lower() == target_class.lower():
                class_current_level = cls.get("level", 0)
                current_subclass = cls.get("subclass")
                break
    else:
        if target_class.lower() == char_data.get("char_class", "Fighter").lower():
            class_current_level = current_total_level
            current_subclass = char_data.get("subclass")

    if target_level is not None and target_level > class_current_level:
        target_class_level = min(20, target_level)
    else:
        target_class_level = min(20, class_current_level + 1)

    level_gain = max(1, target_class_level - class_current_level)
    target_total_level = min(20, current_total_level + level_gain)

    needs_sub = _needs_subclass(target_class, target_class_level, current_subclass, edition)
    available_subclasses = repo.get_subclasses(target_class, edition) if needs_sub else []
    has_asi = _has_asi(target_class, target_class_level)

    cls_lower = (target_class or "").lower()
    if cls_lower == "fighter":
        asi_milestones = [4, 6, 8, 12, 14, 16, 19]
    elif cls_lower == "rogue":
        asi_milestones = [4, 8, 10, 12, 16, 19]
    else:
        asi_milestones = [4, 8, 12, 16, 19]

    next_asi_lvl = 19
    for m in asi_milestones:
        if m > target_class_level:
            next_asi_lvl = m
            break

    primary_stats = {
        "Barbarian": "STR",
        "Bard": "CHA",
        "Cleric": "WIS",
        "Druid": "WIS",
        "Fighter": "STR",
        "Monk": "DEX",
        "Paladin": "STR",
        "Ranger": "DEX",
        "Rogue": "DEX",
        "Sorcerer": "CHA",
        "Warlock": "CHA",
        "Wizard": "INT",
        "Artificer": "INT",
    }
    prim_stat = primary_stats.get(target_class, "STR")

    # Calculate max castable spell level for target class
    max_slots = calculate_max_spell_slots(
        target_class, target_class_level, current_subclass, edition=edition
    )
    max_spell_level = 0
    for i in range(1, 10):
        if max_slots.get(f"level_{i}", 0) > 0:
            max_spell_level = i

    # Collect ALL known/prepared spells across all tiers
    all_known_spells = []
    sp_dict = char_data.get("spells") or {}
    if isinstance(sp_dict, dict):
        for lvl_list in sp_dict.values():
            if isinstance(lvl_list, list):
                for s in lvl_list:
                    name = s.get("name") if isinstance(s, dict) else str(s)
                    if name and name not in all_known_spells:
                        all_known_spells.append(name)
    elif isinstance(sp_dict, list):
        for s in sp_dict:
            name = s.get("name") if isinstance(s, dict) else str(s)
            if name and name not in all_known_spells:
                all_known_spells.append(name)

    known_spells_str = ", ".join(all_known_spells) if all_known_spells else "None"

    # Fallback template generator helper
    def fallback_result():
        fallback_builds = _get_fallback_level_up_recommendations(
            char_data=char_data,
            target_class=target_class,
            target_class_level=target_class_level,
            target_total_level=target_total_level,
            edition=edition,
            needs_subclass=needs_sub,
            available_subclasses=available_subclasses,
            has_asi=has_asi,
            max_spell_level=max_spell_level,
            known_spells=all_known_spells,
            current_subclass=current_subclass,
        )
        return {
            "character_name": char_data.get("char_name", "Unknown"),
            "target_class": target_class,
            "target_level": target_total_level,
            "builds": fallback_builds,
        }

    # Format AI prompt
    try:
        # Collect weapons with details
        weapons_list = []
        for w in char_data.get("weapons", []):
            if isinstance(w, dict):
                w_str = w.get("name", "Weapon")
                dmg = (
                    w.get("damage")
                    or f"{w.get('damage_dice', '')} {w.get('damage_bonus', '')}".strip()
                )
                rng = w.get("range")
                props = w.get("properties")
                extra = []
                if dmg:
                    extra.append(f"Dmg: {dmg}")
                if rng and rng != "Melee":
                    extra.append(f"Range: {rng}")
                if props:
                    extra.append(props)
                if extra:
                    w_str += f" ({', '.join(extra)})"
                weapons_list.append(w_str)
        weapons_str = "; ".join(weapons_list) if weapons_list else "None specified"

        # Collect equipment
        eq_list = [
            eq.get("name")
            for eq in char_data.get("equipment", [])
            if isinstance(eq, dict) and eq.get("name")
        ]
        equipment_str = ", ".join(eq_list[:15]) if eq_list else "Standard gear"

        # Collect all features & traits
        all_features = [
            f.get("name")
            for f in char_data.get("features_traits", [])
            if isinstance(f, dict) and f.get("name")
        ]
        features_str = ", ".join(all_features) if all_features else "None"

        # Collect fighting style
        fighting_styles = [
            f
            for f in all_features
            if "fighting style" in f.lower()
            or any(
                s in f.lower()
                for s in ["archery", "dueling", "defense", "great weapon", "two-weapon"]
            )
        ]
        fighting_styles_str = ", ".join(fighting_styles) if fighting_styles else "None"

        prompt = LEVEL_UP_BUILD_RECOMMENDATIONS_PROMPT.format(
            edition=edition,
            current_level=current_total_level,
            target_level=target_total_level,
            target_class=target_class,
            target_class_level=target_class_level,
            max_projected_level=min(20, target_class_level + 5),
            next_asi_level=next_asi_lvl,
            primary_stat=prim_stat,
            name=char_data.get("char_name", "Unknown"),
            char_class=char_data.get("char_class", "Unknown"),
            subclass=current_subclass or char_data.get("subclass", "None"),
            race=char_data.get("race", "Unknown"),
            background=char_data.get("background", "Unknown"),
            stats=char_data.get("stats", {}),
            weapons=weapons_str,
            equipment=equipment_str,
            fighting_styles=fighting_styles_str,
            known_spells=known_spells_str,
            features=features_str,
            needs_subclass="YES" if needs_sub else "NO",
            available_subclasses=", ".join(available_subclasses)
            if available_subclasses
            else "None",
            has_asi="YES" if has_asi else "NO",
            max_spell_level=max_spell_level,
        )

        ai_response = resolve_generate_ai_json(generate_ai_json)(prompt)
        if not ai_response or not isinstance(ai_response, dict):
            logger.warning("AI build recommendations returned non-dict response. Using fallback.")
            return fallback_result()

        raw_builds = ai_response.get("builds")
        if not isinstance(raw_builds, list) or len(raw_builds) == 0:
            logger.warning("AI build recommendations returned empty builds list. Using fallback.")
            return fallback_result()

        cleaned_builds = []
        for idx, b in enumerate(raw_builds[:3]):
            if not isinstance(b, dict):
                continue
            ms = [str(m) for m in b.get("future_milestones", []) if m]
            if not ms:
                archetype_type = (
                    "offensive" if idx == 0 else ("defensive" if idx == 1 else "utility")
                )
                ms = _generate_dynamic_future_milestones(
                    target_class=target_class,
                    target_class_level=target_class_level,
                    subclass=str(b.get("recommended_subclass"))
                    if b.get("recommended_subclass")
                    else current_subclass,
                    edition=edition,
                    feat_rec=str(b.get("recommended_feat_or_asi") or ""),
                    archetype=archetype_type,
                    known_spells=all_known_spells,
                )
            cleaned_builds.append(
                {
                    "build_name": str(b.get("build_name") or "Custom Archetype"),
                    "theme": str(b.get("theme") or ""),
                    "playstyle_summary": str(b.get("playstyle_summary") or ""),
                    "pros": [str(p) for p in b.get("pros", []) if p],
                    "cons": [str(c) for c in b.get("cons", []) if c],
                    "recommended_subclass": str(b.get("recommended_subclass"))
                    if b.get("recommended_subclass")
                    else None,
                    "recommended_feat_or_asi": str(b.get("recommended_feat_or_asi"))
                    if b.get("recommended_feat_or_asi")
                    else None,
                    "recommended_spells": [str(s) for s in b.get("recommended_spells", []) if s],
                    "key_tactics": [str(t) for t in b.get("key_tactics", []) if t],
                    "future_milestones": ms,
                }
            )

        if not cleaned_builds:
            return fallback_result()

        return {
            "character_name": char_data.get("char_name", "Unknown"),
            "target_class": target_class,
            "target_level": target_total_level,
            "builds": cleaned_builds,
        }
    except Exception as e:
        logger.error(
            f"Failed to generate AI build recommendations: {e}. Falling back to rule-based archetypes."
        )
        return fallback_result()
