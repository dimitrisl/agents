"""Level-up spell, cantrip, spell-swap, multiclass skill/instrument, and expertise choice builders."""

from typing import Any

from backend.services.forge.core import _norm_spell_key
from backend.services.forge.spell_swaps import get_spell_swap_candidates
from backend.services.stats.spellcasting import (
    _2024_PREPARED_TABLES,
    calculate_max_prepared_spells,
)
from backend.services.stats_service import calculate_max_spell_slots
from backend.services.validation_service import (
    get_multiclass_instrument_options,
    get_multiclass_skill_options,
)

# Official 2014 PHB Spells Known tables (index = level - 1) for Known spellcasters
_2014_SPELLS_KNOWN_TABLES: dict[str, tuple[int, ...]] = {
    "bard": (4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 15, 16, 18, 19, 19, 20, 22, 22, 22),
    "sorcerer": (2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 12, 13, 13, 14, 14, 15, 15, 15, 15),
    "warlock": (2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15),
    "ranger": (0, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11),
    "eldritch_knight": (0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13),
    "arcane_trickster": (0, 0, 3, 4, 4, 4, 5, 6, 6, 7, 8, 8, 9, 10, 10, 11, 11, 11, 12, 13),
}


def _should_prompt_new_leveled_spell(
    c_lower: str,
    sub_lower: str,
    prev_level: int,
    target_level: int,
    is_2024: bool,
    stats: dict,
    edition: str,
    max_spell_level: int,
    prev_max_spell_level: int,
) -> bool:
    """Return True iff advancing prev_level -> target_level entitles a new leveled spell pick."""
    if max_spell_level < 1:
        return False
    table_key = c_lower
    if c_lower == "fighter" and "eldritch knight" in sub_lower:
        table_key = "eldritch_knight"
    elif c_lower == "rogue" and "arcane trickster" in sub_lower:
        table_key = "arcane_trickster"

    # Wizards always add spells to their spellbook on every Wizard level-up (capped at prepare time)
    if table_key == "wizard":
        return True

    t_idx = max(0, min(19, target_level - 1))
    p_idx = max(0, min(19, prev_level - 1)) if prev_level >= 1 else -1

    if is_2024:
        tbl = _2024_PREPARED_TABLES.get(table_key)
        if tbl is not None:
            prev_cnt = tbl[p_idx] if p_idx >= 0 else 0
            new_cnt = tbl[t_idx]
            return new_cnt > prev_cnt
        return True

    # 2014 Known casters follow PHB Spells Known tables
    if table_key in _2014_SPELLS_KNOWN_TABLES:
        tbl14 = _2014_SPELLS_KNOWN_TABLES[table_key]
        prev_cnt = tbl14[p_idx] if p_idx >= 0 else 0
        new_cnt = tbl14[t_idx]
        return new_cnt > prev_cnt

    # 2014 Prepared casters (Cleric, Druid, Paladin, Artificer): prompt when prepared cap grows
    # or a brand-new spell slot tier unlocks (or first casting level).
    if prev_level <= 0 or max_spell_level > prev_max_spell_level:
        return True
    prev_cap = calculate_max_prepared_spells(
        [{"class_name": c_lower, "level": prev_level, "subclass": sub_lower}],
        c_lower,
        sub_lower,
        prev_level,
        stats,
        edition,
    )
    new_cap = calculate_max_prepared_spells(
        [{"class_name": c_lower, "level": target_level, "subclass": sub_lower}],
        c_lower,
        sub_lower,
        target_level,
        stats,
        edition,
    )
    if prev_cap is not None and new_cap is not None:
        return new_cap > prev_cap
    return True


def _append_spell_and_skill_choices(
    *,
    char_data: dict,
    char_class: str,
    c_lower: str,
    sub_lower: str,
    current_subclass: str | None,
    subclass_to_use: str | None,
    class_current_level: int,
    target_level: int,
    edition: str,
    is_2024: bool,
    is_new_multiclass: bool,
    spell_list_class: str | None,
    rules_repo: Any,
    choices: list[dict],
    owned_ft_names_low: set[str],
    pending_choice_vals_low: set[str],
) -> tuple[list[str], list[str]]:
    """Populate spell/cantrip/swap, multiclass skill/instrument, and expertise choices."""
    # Explicit init guards non-caster builds that skip `if spell_list_class:` against UnboundLocalError.
    replaceable_spells: list[str] = []
    spell_swap_options: list[str] = []

    def _has_order_extra_cantrip(cls_low: str, names_low: set[str]) -> bool:
        if not is_2024:
            return False
        if cls_low == "cleric":
            return any("thaumaturge" in fn and "protector" not in fn for fn in names_low)
        if cls_low == "druid":
            return any(
                "warden" not in fn
                and (
                    "primal order: magician" in fn
                    or fn == "magician"
                    or ("magician" in fn and ("primal" in fn or "druid" in fn))
                )
                for fn in names_low
            )
        return False

    def _expected_cantrips(
        cls_low: str, lvl: int, sub_low: str, include_pending: bool = False
    ) -> int:
        if lvl <= 0:
            return 0
        extra = 0
        check_names = (
            owned_ft_names_low | pending_choice_vals_low if include_pending else owned_ft_names_low
        )
        if _has_order_extra_cantrip(cls_low, check_names):
            extra = 1
        if cls_low in ("wizard", "cleric"):
            return (3 if lvl < 4 else (4 if lvl < 10 else 5)) + extra
        if cls_low == "sorcerer":
            return 4 if lvl < 4 else (5 if lvl < 10 else 6)
        if cls_low in ("bard", "druid", "warlock"):
            return (2 if lvl < 4 else (3 if lvl < 10 else 4)) + extra
        if cls_low == "artificer":
            return 2 if lvl < 10 else (3 if lvl < 14 else 4)
        if cls_low == "fighter" and "eldritch knight" in sub_low:
            return 0 if lvl < 3 else (2 if lvl < 10 else 3)
        if cls_low == "rogue" and "arcane trickster" in sub_low:
            return 0 if lvl < 3 else (3 if lvl < 10 else 4)
        return 0

    if spell_list_class:
        max_slots = calculate_max_spell_slots(
            char_class, target_level, subclass_to_use, edition=edition
        )
        max_spell_level = 0
        for i in range(1, 10):
            if max_slots.get(f"level_{i}", 0) > 0:
                max_spell_level = i

        # Warlock Pact slots cap at level 5; Mystic Arcanum unlocks 1 spell each at L11/13/15/17
        warlock_arcanum_map = {11: 6, 13: 7, 15: 8, 17: 9}
        arcanum_lvl = warlock_arcanum_map.get(target_level) if c_lower == "warlock" else None

        # Collect all spells already known by the character to exclude them
        known_spells_lower = set()
        sp_dict = char_data.get("spells") or {}
        if isinstance(sp_dict, dict):
            for lvl_list in sp_dict.values():
                if isinstance(lvl_list, list):
                    for s in lvl_list:
                        name = s.get("name") if isinstance(s, dict) else str(s)
                        if name:
                            known_spells_lower.add(_norm_spell_key(name))
        elif isinstance(sp_dict, list):
            for s in sp_dict:
                name = s.get("name") if isinstance(s, dict) else str(s)
                if name:
                    known_spells_lower.add(_norm_spell_key(name))

        all_spells = rules_repo.get_all_spells(edition)
        spells_level_map = {s["name"]: s.get("level", 0) for s in all_spells if "name" in s}

        spells = []
        cantrip_options = []
        arcanum_options = []
        magical_secrets_spells = []
        magical_discoveries_2024 = []
        is_2024_edition = "2024" in str(edition or "")
        for s in all_spells:
            s_name = s.get("name", "")
            if not s_name or _norm_spell_key(s_name) in known_spells_lower:
                continue
            s_level = s.get("level", 0)
            s_classes = [str(c).lower() for c in s.get("classes", [])]
            in_cdw = any(c in ("cleric", "druid", "wizard") for c in s_classes)
            matches_class = (
                not s_classes
                or spell_list_class in s_classes
                or (
                    is_2024_edition
                    and spell_list_class == "bard"
                    and target_level >= 10
                    and s_level > 0
                    and in_cdw
                )
            )
            if s_level == 0 and (not s_classes or spell_list_class in s_classes):
                cantrip_options.append(s_name)
            elif 0 < s_level <= max_spell_level:
                magical_secrets_spells.append(s_name)
                if in_cdw:
                    magical_discoveries_2024.append(s_name)
                if matches_class:
                    spells.append(s_name)
            elif arcanum_lvl and s_level == arcanum_lvl and matches_class:
                arcanum_options.append(s_name)

        # Sort spells: highest level (newest tier) first, then alphabetical
        spells.sort(key=lambda n: (-spells_level_map.get(n, 0), n))
        magical_secrets_spells.sort(key=lambda n: (-spells_level_map.get(n, 0), n))
        magical_discoveries_2024.sort(key=lambda n: (-spells_level_map.get(n, 0), n))
        cantrip_options.sort()
        arcanum_options.sort()

        # Grant newly unlocked Cantrip choice(s) when expected cantrip count increases
        prev_cantrips = _expected_cantrips(
            c_lower, class_current_level, str(current_subclass or "").lower(), include_pending=False
        )
        new_cantrips = _expected_cantrips(c_lower, target_level, sub_lower, include_pending=True)
        gained_cantrips = max(0, new_cantrips - prev_cantrips)
        if gained_cantrips > 0 and cantrip_options:
            for idx_c in range(min(gained_cantrips, 4)):
                choices.append(
                    {
                        "type": "spell",
                        "label": f"Learn a {spell_list_class.title()} Cantrip"
                        if gained_cantrips == 1
                        else f"Learn {spell_list_class.title()} Cantrip #{idx_c + 1}",
                        "options": cantrip_options,
                        "ai_recommendation": f"Choose a signature cantrip like {cantrip_options[0]}.",
                    }
                )

        # Grant Mystic Arcanum choice specifically at Warlock L11/13/15/17
        if arcanum_lvl and arcanum_options:
            choices.append(
                {
                    "type": "spell",
                    "label": f"Mystic Arcanum: Choose a Level {arcanum_lvl} Warlock Spell",
                    "options": arcanum_options,
                    "ai_recommendation": f"Choose one Level {arcanum_lvl} spell you can cast once per Long Rest without a Pact slot.",
                }
            )

        # Dynamic AI recommendation focused on the highest unlocked tier
        top_candidates = [s for s in spells if spells_level_map.get(s, 0) == max_spell_level][:3]
        if top_candidates:
            ai_spell_rec = f"Top new choices for Tier {max_spell_level} (Level {target_level}+): {', '.join(top_candidates)}."
        elif spells:
            ai_spell_rec = f"Consider high-synergy picks like {spells[0]}."
        else:
            ai_spell_rec = f"Explore unlearned spells for your {char_class}."

        # Bard Magical Secrets overrides
        if char_class == "Bard" and (
            target_level == 10 or (not is_2024_edition and target_level in [14, 18])
        ):
            ms_options = magical_discoveries_2024 if is_2024_edition else magical_secrets_spells
            ms_scope = "Cleric, Druid, or Wizard" if is_2024_edition else "Any Class"
            choices.append(
                {
                    "type": "spell_secret_1",
                    "label": f"Magical Secrets: Choose 1st Spell ({ms_scope})",
                    "options": ms_options,
                    "ai_recommendation": f"Pick high-impact spells up to Level {max_spell_level} ({ms_scope}).",
                }
            )
            choices.append(
                {
                    "type": "spell_secret_2",
                    "label": f"Magical Secrets: Choose 2nd Spell ({ms_scope})",
                    "options": ms_options,
                    "ai_recommendation": f"Pick high-impact spells up to Level {max_spell_level} ({ms_scope}).",
                }
            )
        elif char_class == "Bard" and target_level == 6 and "college of lore" in (sub_lower or ""):
            lore_options = magical_discoveries_2024 if is_2024_edition else magical_secrets_spells
            lore_label = (
                "Magical Discoveries (2024)" if is_2024_edition else "Additional Magical Secrets"
            )
            lore_scope = "Cleric, Druid, or Wizard" if is_2024_edition else "any class"
            choices.append(
                {
                    "type": "spell_secret_1",
                    "label": f"{lore_label}: Choose 1st Spell ({lore_scope})",
                    "options": lore_options,
                    "ai_recommendation": f"Lore Bards choose up to Level {max_spell_level} spells from {lore_scope}.",
                }
            )
            choices.append(
                {
                    "type": "spell_secret_2",
                    "label": f"{lore_label}: Choose 2nd Spell ({lore_scope})",
                    "options": lore_options,
                    "ai_recommendation": f"Lore Bards choose up to Level {max_spell_level} spells from {lore_scope}.",
                }
            )
        elif max_spell_level >= 1 and spells:
            prev_slots = (
                calculate_max_spell_slots(
                    char_class,
                    class_current_level,
                    current_subclass or subclass_to_use,
                    edition=edition,
                )
                if class_current_level >= 1
                else {}
            )
            prev_max_spell_level = 0
            for i in range(1, 10):
                if prev_slots.get(f"level_{i}", 0) > 0:
                    prev_max_spell_level = i
            if _should_prompt_new_leveled_spell(
                c_lower=c_lower,
                sub_lower=sub_lower,
                prev_level=class_current_level,
                target_level=target_level,
                is_2024=is_2024_edition,
                stats=char_data.get("stats") or {},
                edition=edition,
                max_spell_level=max_spell_level,
                prev_max_spell_level=prev_max_spell_level,
            ):
                choices.append(
                    {
                        "type": "spell",
                        "label": f"Learn/Prepare a {spell_list_class.title()} Spell",
                        "options": spells,
                        "ai_recommendation": ai_spell_rec,
                    }
                )

        if max_spell_level >= 1 and spells:
            replaceable_spells, _ = get_spell_swap_candidates(
                char_data,
                char_class,
                subclass_to_use,
                target_level,
                max_spell_level,
                edition,
                rules_repo,
                all_spells=all_spells,
            )
            if replaceable_spells:
                spell_swap_options = list(spells)

    if is_new_multiclass and char_class.strip().lower() in ("bard", "ranger", "rogue"):
        mc_skills = get_multiclass_skill_options(
            char_class, char_data.get("skill_proficiencies") or []
        )
        if mc_skills:
            choices.append(
                {
                    "type": "skill",
                    "label": f"Multiclass {char_class}: Choose 1 Bonus Skill Proficiency",
                    "options": mc_skills,
                    "ai_recommendation": f"Choose {mc_skills[0]} to complement your multiclass build.",
                }
            )
    if is_new_multiclass and char_class.strip().lower() == "bard":
        mc_instruments = get_multiclass_instrument_options(
            char_data.get("tool_proficiencies") or []
        )
        if mc_instruments:
            choices.append(
                {
                    "type": "tool",
                    "label": "Multiclass Bard: Choose 1 Musical Instrument",
                    "options": mc_instruments,
                    "ai_recommendation": "Choose Lute or Flute as your Bardic spellcasting focus.",
                }
            )

    # 4. Expertise — restrict to proficient skills not already having Expertise (fallback safely if empty)
    skills = [
        "Acrobatics",
        "Animal Handling",
        "Arcana",
        "Athletics",
        "Deception",
        "History",
        "Insight",
        "Intimidation",
        "Investigation",
        "Medicine",
        "Nature",
        "Perception",
        "Performance",
        "Persuasion",
        "Religion",
        "Sleight of Hand",
        "Stealth",
        "Survival",
    ]
    prof_low = {str(s).strip().lower() for s in (char_data.get("skill_proficiencies") or []) if s}
    exp_low = {str(s).strip().lower() for s in (char_data.get("skill_expertise") or []) if s}

    def _expertise_pool(slots_needed: int) -> list[str]:
        prof_eligible = [
            sk for sk in skills if sk.lower() in prof_low and sk.lower() not in exp_low
        ]
        if len(prof_eligible) >= slots_needed:
            return prof_eligible
        # Keep proficient skills first, widening with remaining non-expertise skills so 2-slot picks never starve
        non_exp_rest = [
            sk for sk in skills if sk.lower() not in prof_low and sk.lower() not in exp_low
        ]
        widened = prof_eligible + non_exp_rest
        return widened if len(widened) >= slots_needed else (widened or skills)

    def _academic_expertise_options() -> list[str]:
        academic = ["Arcana", "History", "Investigation", "Medicine", "Nature", "Religion"]
        prof_acad = [sk for sk in academic if sk.lower() in prof_low and sk.lower() not in exp_low]
        if prof_acad:
            return prof_acad
        return [sk for sk in academic if sk.lower() not in exp_low] or academic

    if char_class == "Bard" and (
        (is_2024 and target_level in [2, 9]) or (not is_2024 and target_level in [3, 10])
    ):
        bard_exp_opts = _expertise_pool(2)
        choices.append(
            {
                "type": "expertise_1",
                "label": "Choose 1st skill for Expertise",
                "options": bard_exp_opts,
                "ai_recommendation": "Pick a skill you are already proficient in.",
            }
        )
        choices.append(
            {
                "type": "expertise_2",
                "label": "Choose 2nd skill for Expertise",
                "options": bard_exp_opts,
                "ai_recommendation": "Pick another skill for Expertise.",
            }
        )
    elif char_class == "Rogue" and target_level in [1, 6]:
        rogue_exp_opts = _expertise_pool(2)
        choices.append(
            {
                "type": "expertise_1",
                "label": "Choose 1st skill for Expertise",
                "options": rogue_exp_opts,
                "ai_recommendation": "Pick a skill you are already proficient in.",
            }
        )
        choices.append(
            {
                "type": "expertise_2",
                "label": "Choose 2nd skill for Expertise",
                "options": rogue_exp_opts,
                "ai_recommendation": "Pick another skill for Expertise.",
            }
        )
    elif is_2024 and char_class == "Ranger" and target_level == 2:
        choices.append(
            {
                "type": "expertise_1",
                "label": "Deft Explorer: Choose a skill for Expertise",
                "options": _expertise_pool(1),
                "ai_recommendation": "Pick Stealth, Perception, or Survival for your Ranger Expertise.",
            }
        )
    elif is_2024 and char_class == "Ranger" and target_level == 9:
        ranger_exp_opts = _expertise_pool(2)
        choices.append(
            {
                "type": "expertise_1",
                "label": "Expertise (Level 9): Choose 1st skill for Expertise",
                "options": ranger_exp_opts,
                "ai_recommendation": "Pick a skill you are already proficient in.",
            }
        )
        choices.append(
            {
                "type": "expertise_2",
                "label": "Expertise (Level 9): Choose 2nd skill for Expertise",
                "options": ranger_exp_opts,
                "ai_recommendation": "Pick another skill for Expertise.",
            }
        )
    elif is_2024 and char_class == "Wizard" and target_level == 2:
        choices.append(
            {
                "type": "expertise_1",
                "label": "Scholar: Choose an Academic Skill for Expertise",
                "options": _academic_expertise_options(),
                "ai_recommendation": "Arcana or Investigation synergizes best with Wizard INT.",
            }
        )

    return replaceable_spells, spell_swap_options


def ensure_class_skill_expertise(
    result: dict, *, char_class: str, target_level: int, edition: str
) -> None:
    """Deterministically populate missing class Expertise entitlements (Rogue, Bard, 2024 Ranger/Wizard)."""
    is_2024_ed = "2024" in str(edition or "")
    cls_low = str(char_class or "").strip().lower()
    exp_target = 0
    exp_candidates: list[str] | None = None
    if cls_low == "rogue":
        exp_target = 4 if target_level >= 6 else 2
    elif cls_low == "bard":
        if is_2024_ed:
            exp_target = 4 if target_level >= 9 else (2 if target_level >= 2 else 0)
        else:
            exp_target = 4 if target_level >= 10 else (2 if target_level >= 3 else 0)
    elif cls_low == "ranger" and is_2024_ed:
        exp_target = 3 if target_level >= 9 else (1 if target_level >= 2 else 0)
    elif cls_low == "wizard" and is_2024_ed and target_level >= 2:
        exp_target = 1
        exp_candidates = ["Arcana", "History", "Investigation", "Medicine", "Nature", "Religion"]

    if exp_target <= 0:
        return

    cur_exp = [str(s).strip() for s in (result.get("skill_expertise") or []) if str(s).strip()]
    seen_exp = {s.lower() for s in cur_exp}
    profs_list = [
        str(s).strip() for s in (result.get("skill_proficiencies") or []) if str(s).strip()
    ]
    exp_prose = " ".join(
        str((ft.get("description") if isinstance(ft, dict) else "") or "")
        for ft in (result.get("features_traits") or [])
        if any(
            kw in str((ft.get("name") if isinstance(ft, dict) else ft) or "").lower()
            for kw in ("expertise", "deft explorer", "scholar")
        )
    ).lower()
    pool = (
        [s for s in profs_list if s in exp_candidates]
        if exp_candidates is not None
        else list(profs_list)
    )
    prioritized = [s for s in pool if s.lower() in exp_prose] + [
        s for s in pool if s.lower() not in exp_prose
    ]
    for sk in prioritized:
        if len(cur_exp) >= exp_target:
            break
        if sk.lower() not in seen_exp:
            cur_exp.append(sk)
            seen_exp.add(sk.lower())
    result["skill_expertise"] = cur_exp
