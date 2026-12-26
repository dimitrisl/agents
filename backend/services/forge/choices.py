"""Structured class choice pickers & server-side allow-list validators (2014 & 2024)."""

from typing import Any

from backend.core.constants import EDITION_2014


def validate_manual_class_choices(
    chosen_class_choices: list | None,
    char_class: str,
    target_level: int,
    subclass: str | None = None,
    edition: str = EDITION_2014,
    repo=None,
) -> list[dict[str, str]]:
    """
    Strictly validate and resolve manual-forge `chosen_class_choices` against an
    edition-, class-, subclass-, and level-scoped allow-list from `class_choices_<ed>.json`.
    Raises ValueError on any cross-class, over-level, duplicate, mutually exclusive,
    unmet-prerequisite, or arbitrary non-catalog entry.
    """
    if not chosen_class_choices:
        return []
    if not isinstance(chosen_class_choices, list):
        raise ValueError("chosen_class_choices must be a list of choice names.")

    from backend.repositories.rules_repository import RulesRepository

    rules_repo = repo or RulesRepository()
    choices_catalog = rules_repo.get_class_choices(edition) or {}
    is_2024 = "2024" in str(edition or "")
    c_lower = str(char_class or "").strip().lower()
    sub_lower = str(subclass or "").strip().lower()
    lvl = max(1, int(target_level or 1))

    allowed: dict[str, dict] = {}

    def _register(items, bucket_name: str, check_min_level: bool = False):
        for it in items or []:
            if not isinstance(it, dict) or not it.get("name"):
                continue
            if check_min_level and int(it.get("min_level", 1) or 1) > lvl:
                continue
            name_clean = str(it["name"]).strip()
            allowed[name_clean.lower()] = {
                "name": name_clean,
                "description": str(it.get("description") or "").strip(),
                "bucket": bucket_name,
                "pact": str(it.get("pact") or "").strip().lower() or None,
                "requires_invocation": str(it.get("requires_invocation") or "").strip().lower()
                or None,
            }

    if is_2024 and c_lower == "cleric":
        _register(choices_catalog.get("divine_orders"), "divine_order")
        if lvl >= 7:
            _register(choices_catalog.get("blessed_strikes"), "blessed_strikes")
    if is_2024 and c_lower == "druid":
        _register(choices_catalog.get("primal_orders"), "primal_order")
        if lvl >= 7:
            _register(choices_catalog.get("elemental_fury"), "elemental_fury")
    if (c_lower == "fighter" and lvl >= 1) or (c_lower in ("paladin", "ranger") and lvl >= 2):
        _register(
            (choices_catalog.get("fighting_styles") or {}).get(c_lower),
            "fighting_style",
        )
    if not is_2024 and c_lower == "warlock" and lvl >= 3:
        _register(choices_catalog.get("pact_boons"), "pact_boon")
    if c_lower == "warlock" and lvl >= (1 if is_2024 else 2):
        _register(
            choices_catalog.get("eldritch_invocations"),
            "eldritch_invocation",
            check_min_level=True,
        )
    if c_lower == "sorcerer" and lvl >= (2 if is_2024 else 3):
        _register(choices_catalog.get("metamagic"), "metamagic")
    if c_lower == "fighter" and "battle master" in sub_lower and lvl >= 3:
        _register(choices_catalog.get("maneuvers"), "maneuver")
    if c_lower == "artificer" and lvl >= 2:
        _register(
            choices_catalog.get("artificer_infusions"),
            "artificer_infusion",
            check_min_level=True,
        )
    if c_lower == "ranger" and "hunter" in sub_lower:
        for tier_str, tier_items in (choices_catalog.get("hunter_choices") or {}).items():
            try:
                if int(tier_str) <= lvl:
                    _register(tier_items, f"hunter_choice_{tier_str}")
            except (TypeError, ValueError):
                continue

    resolved: list[dict] = []
    seen_names: set[str] = set()
    bucket_counts: dict[str, int] = {}

    # Compute exact class-, subclass-, level-, and edition-scoped cardinality caps
    inv_schedule = (
        {1: 1, 2: 2, 5: 2, 7: 1, 9: 1, 12: 1, 15: 1, 18: 1}
        if is_2024
        else {2: 2, 5: 1, 7: 1, 9: 1, 12: 1, 15: 1, 18: 1}
    )
    mm_schedule = {2: 2, 10: 2, 17: 2} if is_2024 else {3: 2, 10: 1, 17: 1}
    bm_schedule = {3: 3, 7: 2, 10: 2, 15: 2}
    inf_schedule = {2: 4, 6: 2, 10: 2, 14: 2, 18: 2}
    champ_extra_style_lvl = 7 if is_2024 else 10
    max_fighting_styles = (
        2
        if (c_lower == "fighter" and "champion" in sub_lower and lvl >= champ_extra_style_lvl)
        else 1
    )

    bucket_limits: dict[str, int] = {
        "divine_order": 1,
        "primal_order": 1,
        "blessed_strikes": 1,
        "elemental_fury": 1,
        "pact_boon": 1,
        "fighting_style": max_fighting_styles,
        "eldritch_invocation": sum(cnt for req_l, cnt in inv_schedule.items() if req_l <= lvl),
        "metamagic": sum(cnt for req_l, cnt in mm_schedule.items() if req_l <= lvl),
        "maneuver": sum(cnt for req_l, cnt in bm_schedule.items() if req_l <= lvl),
        "artificer_infusion": sum(cnt for req_l, cnt in inf_schedule.items() if req_l <= lvl),
    }

    for raw in chosen_class_choices:
        if not isinstance(raw, str):
            raise ValueError("Invalid class choice entry: expected string.")
        clean = raw.strip()
        if not clean:
            continue
        key = clean.lower()
        if key in seen_names:
            raise ValueError(f"Duplicate class choice '{clean}'.")
        entry = allowed.get(key)
        if not entry:
            raise ValueError(
                f"Class choice '{clean}' is not permitted for a Level {lvl} {char_class} ({edition})."
            )
        bucket = entry["bucket"]
        bucket_counts[bucket] = bucket_counts.get(bucket, 0) + 1
        max_for_bucket = 1 if bucket.startswith("hunter_choice_") else bucket_limits.get(bucket, 1)
        if bucket_counts[bucket] > max_for_bucket:
            raise ValueError(
                f"Too many selections for '{bucket.replace('_', ' ')}' at Level {lvl} "
                f"(maximum {max_for_bucket} allowed, got '{entry['name']}')."
            )
        seen_names.add(key)
        resolved.append(entry)

    # Validate invocation prerequisites (pact / requires_invocation)
    selected_low = {item["name"].lower() for item in resolved}
    for item in resolved:
        if item["pact"] and item["pact"] not in selected_low:
            raise ValueError(f"Class choice '{item['name']}' requires '{item['pact'].title()}'.")
        if item["requires_invocation"] and item["requires_invocation"] not in selected_low:
            raise ValueError(
                f"Class choice '{item['name']}' requires '{item['requires_invocation'].title()}'."
            )

    return [{"name": it["name"], "description": it["description"]} for it in resolved]


def _build_level_up_order_choices(
    is_2024: bool,
    c_lower: str,
    target_level: int,
    owned_ft_low: set[str],
    choices_catalog: dict,
) -> list[dict[str, Any]]:
    """Build 2024 Level 1 Divine/Primal Order choices (emitted BEFORE spells so index stays stable)."""
    order_choices: list[dict[str, Any]] = []
    # 2024 Cleric Level 1: Divine Order (Protector vs Thaumaturge)
    has_concrete_divine_order = any(
        ("protector" in fn and "thaumaturge" not in fn and ("divine" in fn or fn == "protector"))
        or ("thaumaturge" in fn and "protector" not in fn)
        for fn in owned_ft_low
    )
    if is_2024 and c_lower == "cleric" and target_level == 1 and not has_concrete_divine_order:
        order_opts = [
            opt["name"] for opt in (choices_catalog.get("divine_orders") or []) if opt.get("name")
        ]
        if order_opts:
            order_choices.append(
                {
                    "type": "divine_order",
                    "label": "Choose your Divine Order",
                    "options": order_opts,
                    "ai_recommendation": "Protector grants Heavy Armor & Martial Weapons; Thaumaturge grants +1 Cantrip and +WIS to Arcana & Religion.",
                }
            )

    # 2024 Druid Level 1: Primal Order (Magician vs Warden)
    has_concrete_primal_order = any(
        ("warden" in fn and "magician" not in fn and ("primal" in fn or fn == "warden"))
        or (
            "magician" in fn
            and "warden" not in fn
            and ("primal" in fn or "druid" in fn or fn == "magician")
        )
        for fn in owned_ft_low
    )
    if is_2024 and c_lower == "druid" and target_level == 1 and not has_concrete_primal_order:
        primal_opts = [
            opt["name"] for opt in (choices_catalog.get("primal_orders") or []) if opt.get("name")
        ]
        if primal_opts:
            order_choices.append(
                {
                    "type": "primal_order",
                    "label": "Choose your Primal Order",
                    "options": primal_opts,
                    "ai_recommendation": "Magician grants +1 Cantrip and +WIS to Arcana & Nature; Warden grants Medium Armor & Martial Weapons.",
                }
            )
    return order_choices


def _build_level_up_class_choices(
    is_2024: bool,
    c_lower: str,
    sub_lower: str,
    target_level: int,
    owned_ft_low: set[str],
    choices_catalog: dict,
) -> list[dict[str, Any]]:
    """Build structured non-order class/subclass build choices for a single class level-up."""
    class_choices: list[dict[str, Any]] = []
    owned_pacts = {name for name in owned_ft_low if name.startswith("pact of the ")}

    # Fighting Styles (2014: Fighter L1, Champion L10, Paladin/Ranger L2; 2024: Fighter L1, Champion L7, Paladin/Ranger L2)
    champion_extra_style_lvl = 7 if is_2024 else 10
    if (
        (c_lower == "fighter" and target_level == 1)
        or (
            c_lower == "fighter"
            and "champion" in sub_lower
            and target_level == champion_extra_style_lvl
        )
        or (c_lower in ("paladin", "ranger") and target_level == 2)
    ):
        style_opts = [
            opt["name"]
            for opt in (choices_catalog.get("fighting_styles") or {}).get(c_lower, [])
            if opt.get("name") and opt["name"].lower() not in owned_ft_low
        ]
        if style_opts:
            class_choices.append(
                {
                    "type": "fighting_style",
                    "label": "Choose a Fighting Style",
                    "options": style_opts,
                    "ai_recommendation": f"Pick {style_opts[0]} to sharpen your martial combat role.",
                }
            )

    # Warlock Pact Boon (2014 Level 3 only; in 2024 Pact Boons are Level 1 Eldritch Invocations)
    if not is_2024 and c_lower == "warlock" and target_level == 3 and not owned_pacts:
        boon_opts = [
            opt["name"] for opt in (choices_catalog.get("pact_boons") or []) if opt.get("name")
        ]
        if boon_opts:
            class_choices.append(
                {
                    "type": "pact_boon",
                    "label": "Choose your Pact Boon",
                    "options": boon_opts,
                    "ai_recommendation": "Pact of the Tome (utility rituals/cantrips) or Pact of the Blade (Hexblade/melee).",
                }
            )

    # Warlock Eldritch Invocations
    # 2014: L2 (+2), L5/7/9/12/15/18 (+1)
    # 2024: L1 (+1), L2 (+2), L5 (+2), L7/9/12/15/18 (+1)
    inv_grants = (
        {1: 1, 2: 2, 5: 2, 7: 1, 9: 1, 12: 1, 15: 1, 18: 1}
        if is_2024
        else {2: 2, 5: 1, 7: 1, 9: 1, 12: 1, 15: 1, 18: 1}
    )
    if c_lower == "warlock" and target_level in inv_grants:
        inv_opts = [
            opt["name"]
            for opt in (choices_catalog.get("eldritch_invocations") or [])
            if opt.get("name")
            and opt["name"].lower() not in owned_ft_low
            and int(opt.get("min_level", 1 if is_2024 else 2) or (1 if is_2024 else 2))
            <= target_level
            and (not opt.get("pact") or opt["pact"].lower() in owned_pacts)
            and (
                not opt.get("requires_invocation")
                or opt["requires_invocation"].lower() in owned_ft_low
            )
        ]
        if inv_opts:
            count_inv = inv_grants[target_level]
            for idx_i in range(count_inv):
                class_choices.append(
                    {
                        "type": "eldritch_invocation",
                        "label": "Choose an Eldritch Invocation"
                        if count_inv == 1
                        else f"Choose Eldritch Invocation #{idx_i + 1}",
                        "options": inv_opts,
                        "ai_recommendation": "Pact of the Blade/Tome/Chain at L1 and Agonizing Blast / Eldritch Mind at L2+ are staples."
                        if is_2024
                        else "Agonizing Blast is staple for Eldritch Blast DPR; Devil's Sight and Eldritch Mind offer strong defense.",
                    }
                )

    # Sorcerer Metamagic (2014: L3 +2, L10/17 +1; 2024: L2 +2, L10/17 +2)
    mm_grants = {2: 2, 10: 2, 17: 2} if is_2024 else {3: 2, 10: 1, 17: 1}
    if c_lower == "sorcerer" and target_level in mm_grants:
        mm_opts = [
            opt["name"]
            for opt in (choices_catalog.get("metamagic") or [])
            if opt.get("name") and opt["name"].lower() not in owned_ft_low
        ]
        if mm_opts:
            count_mm = mm_grants[target_level]
            for idx_m in range(count_mm):
                class_choices.append(
                    {
                        "type": "metamagic",
                        "label": "Choose a Metamagic Option"
                        if count_mm == 1
                        else f"Choose Metamagic Option #{idx_m + 1}",
                        "options": mm_opts,
                        "ai_recommendation": "Quickened Spell, Subtle Spell, and Heightened Spell offer top versatility.",
                    }
                )

    # Fighter (Battle Master) Maneuvers (L3 gains 3; L7/10/15 gain 2)
    bm_grants = {3: 3, 7: 2, 10: 2, 15: 2}
    if c_lower == "fighter" and "battle master" in sub_lower and target_level in bm_grants:
        bm_opts = [
            opt["name"]
            for opt in (choices_catalog.get("maneuvers") or [])
            if opt.get("name") and opt["name"].lower() not in owned_ft_low
        ]
        if bm_opts:
            count_bm = bm_grants[target_level]
            for idx_b in range(count_bm):
                class_choices.append(
                    {
                        "type": "maneuver",
                        "label": f"Battle Master: Choose Maneuver #{idx_b + 1}",
                        "options": bm_opts,
                        "ai_recommendation": "Precision Attack, Trip Attack, and Riposte maximize accuracy and DPR.",
                    }
                )

    # Artificer Infusions / 2024 Replicate Magic Item Plans (L2 gains 4; L6/10/14/18 each gain 2)
    inf_grants = {2: 4, 6: 2, 10: 2, 14: 2, 18: 2}
    if c_lower == "artificer" and target_level in inf_grants:
        inf_opts = [
            opt["name"]
            for opt in (choices_catalog.get("artificer_infusions") or [])
            if opt.get("name")
            and opt["name"].lower() not in owned_ft_low
            and int(opt.get("min_level", 2) or 2) <= target_level
        ]
        if inf_opts:
            count_inf = inf_grants[target_level]
            plan_label = "Artificer Magic Item Plan" if is_2024 else "Artificer Infusion"
            for idx_a in range(count_inf):
                class_choices.append(
                    {
                        "type": "infusion",
                        "label": f"Choose an {plan_label}"
                        if count_inf == 1
                        else f"Choose {plan_label} #{idx_a + 1}",
                        "options": inf_opts,
                        "ai_recommendation": "Enhanced Defense / Enhanced Weapon / Mind Sharpener boost party survivability.",
                    }
                )

    # Ranger (Hunter) archetype options (2014: L3/7/11/15; 2024: L3/7)
    if (
        c_lower == "ranger"
        and "hunter" in sub_lower
        and str(target_level) in (choices_catalog.get("hunter_choices") or {})
    ):
        h_opts = [
            opt["name"]
            for opt in (choices_catalog.get("hunter_choices") or {}).get(str(target_level), [])
            if opt.get("name") and opt["name"].lower() not in owned_ft_low
        ]
        if h_opts:
            class_choices.append(
                {
                    "type": "hunter_choice",
                    "label": f"Hunter (Level {target_level}): Choose Archetype Option",
                    "options": h_opts,
                    "ai_recommendation": f"Consider {h_opts[0]} for reliable combat impact.",
                }
            )

    # 2024 Cleric Blessed Strikes (Level 7+) & Druid Elemental Fury (Level 7+)
    if is_2024 and c_lower == "cleric" and target_level >= 7:
        has_bs = any(
            "blessed strikes: divine strike" in n or "blessed strikes: potent spellcasting" in n
            for n in owned_ft_low
        )
        if not has_bs:
            bs_opts = [
                opt["name"]
                for opt in (choices_catalog.get("blessed_strikes") or [])
                if opt.get("name")
            ]
            if bs_opts:
                class_choices.append(
                    {
                        "type": "blessed_strikes",
                        "label": "Blessed Strikes (Level 7): Choose Your Enhancement",
                        "options": bs_opts,
                        "ai_recommendation": "Potent Spellcasting for caster builds; Divine Strike for melee clerics.",
                    }
                )

    if is_2024 and c_lower == "druid" and target_level >= 7:
        has_ef = any(
            "elemental fury: potent spellcasting" in n or "elemental fury: primal strike" in n
            for n in owned_ft_low
        )
        if not has_ef:
            ef_opts = [
                opt["name"]
                for opt in (choices_catalog.get("elemental_fury") or [])
                if opt.get("name")
            ]
            if ef_opts:
                class_choices.append(
                    {
                        "type": "elemental_fury",
                        "label": "Elemental Fury (Level 7): Choose Your Enhancement",
                        "options": ef_opts,
                        "ai_recommendation": "Potent Spellcasting for caster druids; Primal Strike for Moon/melee druids.",
                    }
                )

    return class_choices


def validate_level_up_structured_choices(
    structured_entries: list[tuple[str, str, str]],
    pre_features_traits: list | None,
    target_class: str,
    new_class_level: int,
    chosen_subclass: str | None = None,
    edition: str = EDITION_2014,
    repo=None,
) -> list[dict[str, str]]:
    """
    Authoritatively validate structured class choices submitted to `/forge/level-up-apply`
    against the exact class-, subclass-, level-, and edition-scoped progression grants.
    Rejects cross-class, over-level, unmet-prerequisite, arbitrary, duplicate, over-cap,
    and mutually exclusive selections with ValueError.
    """
    if not structured_entries:
        return []

    from backend.repositories.rules_repository import RulesRepository

    rules_repo = repo or RulesRepository()
    choices_catalog = rules_repo.get_class_choices(edition) or {}
    is_2024 = "2024" in str(edition or "")
    c_lower = str(target_class or "").strip().lower()
    sub_lower = str(chosen_subclass or "").strip().lower()
    lvl = max(1, int(new_class_level or 1))
    owned_ft_low = {
        str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
        for f in (pre_features_traits or [])
        if str((f.get("name") if isinstance(f, dict) else f) or "").strip()
    }

    expected_specs = _build_level_up_order_choices(
        is_2024, c_lower, lvl, owned_ft_low, choices_catalog
    ) + _build_level_up_class_choices(
        is_2024, c_lower, sub_lower, lvl, owned_ft_low, choices_catalog
    )

    allowed_slots: dict[str, int] = {}
    allowed_options_by_type: dict[str, dict[str, str]] = {}
    for spec in expected_specs:
        c_type = str(spec.get("type") or "").strip()
        if not c_type:
            continue
        allowed_slots[c_type] = allowed_slots.get(c_type, 0) + 1
        opt_map = allowed_options_by_type.setdefault(c_type, {})
        for opt_name in spec.get("options") or []:
            clean_opt = str(opt_name).strip()
            if clean_opt:
                opt_map[clean_opt.lower()] = clean_opt

    desc_by_name: dict[str, str] = {}
    for bucket_val in choices_catalog.values():
        items_iter = (
            [item for sub_lst in bucket_val.values() for item in (sub_lst or [])]
            if isinstance(bucket_val, dict)
            else (bucket_val if isinstance(bucket_val, list) else [])
        )
        for it in items_iter:
            if isinstance(it, dict) and it.get("name"):
                desc_by_name[str(it["name"]).strip().lower()] = str(
                    it.get("description") or ""
                ).strip()

    seen_in_payload: set[str] = set()
    counts_by_type: dict[str, int] = {}
    validated: list[dict[str, str]] = []

    for base_type, choice_label, clean_choice in structured_entries:
        clean_low = clean_choice.lower()
        if clean_low in seen_in_payload:
            raise ValueError(
                f"Duplicate selection '{clean_choice}' for '{choice_label}'. Please choose distinct options."
            )
        if base_type not in allowed_slots:
            raise ValueError(
                f"Class choice '{clean_choice}' (type '{base_type}') is not permitted when leveling "
                f"{target_class} to Level {lvl} ({edition})."
            )
        if clean_low in owned_ft_low:
            raise ValueError(
                f"Duplicate selection '{clean_choice}' for '{choice_label}'. Character already has this option."
            )
        canonical_name = allowed_options_by_type.get(base_type, {}).get(clean_low)
        if not canonical_name:
            raise ValueError(
                f"Class choice '{clean_choice}' is not permitted for '{base_type.replace('_', ' ')}' "
                f"at Level {lvl} {target_class} ({edition})."
            )
        counts_by_type[base_type] = counts_by_type.get(base_type, 0) + 1
        if counts_by_type[base_type] > allowed_slots[base_type]:
            raise ValueError(
                f"Too many selections for '{base_type.replace('_', ' ')}' at Level {lvl} "
                f"(maximum {allowed_slots[base_type]} allowed, got '{canonical_name}')."
            )
        seen_in_payload.add(clean_low)
        validated.append(
            {
                "name": canonical_name,
                "description": desc_by_name.get(clean_low) or f"Selected for {choice_label}",
                "source": "Class",
            }
        )

    return validated
