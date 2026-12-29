"""Phase E of character stat sync: 2024 Masteries/Fighter features, defenses, resources/inv/companions, and L6 death."""

import re

from backend.services.condition_rules import compute_damage_defense_state
from backend.services.stats.core import _get_known_cantrips_for_edition, _merge_homebrew_weapons
from backend.services.stats.sync_context import SyncContext
from backend.services.stats.weapons import get_base_weapon


def run_traits_delegates_phase(ctx: SyncContext) -> None:
    """Sync 2024 martial features, senses/defenses, class resources, inventory, companions, and L6 death clamp."""
    char_data = ctx.char_data
    repo = ctx.repo
    homebrew_content = ctx.homebrew_content
    classes = ctx.classes
    level = ctx.level
    edition = ctx.edition
    is_2024 = ctx.is_2024
    char_class = ctx.char_class
    all_items = ctx.all_items
    effective_exh = ctx.effective_exh

    # ----------------------------------------------------
    # 2024 Edition Rules (5.5e) Enhancements: Masteries, Fighter Features, Spell Cleanup
    # ----------------------------------------------------
    if is_2024:
        # A. Weapon Masteries (per-class martial scaling summed across multiclass builds)
        target_masteries_count = 0
        for cls in classes:
            c_low = (cls.get("class_name") or "").strip().lower()
            c_lvl = int(cls.get("level", 1) or 1)
            if c_low == "fighter":
                target_masteries_count += (
                    6 if c_lvl >= 16 else (5 if c_lvl >= 10 else (4 if c_lvl >= 4 else 3))
                )
            elif c_low == "barbarian":
                target_masteries_count += 4 if c_lvl >= 10 else (3 if c_lvl >= 4 else 2)
            elif c_low in ("paladin", "ranger", "rogue"):
                target_masteries_count += 2

        # PHB 2024 p. 208: Weapon Master General Feat grants +1 Weapon Mastery
        if any(
            "weapon master" in (f if isinstance(f, str) else str(f.get("name") or "")).lower()
            and "weapon mastery"
            not in (f if isinstance(f, str) else str(f.get("name") or "")).lower()
            for f in (char_data.get("features_traits") or [])
        ):
            target_masteries_count += 1

        if target_masteries_count > 0:
            existing_masteries = list(char_data.get("weapon_masteries") or [])
            all_weapons = _merge_homebrew_weapons(repo.get_all_weapons(), homebrew_content)

            # Prioritize masteries matching equipped weapons
            equipped_weapon_masteries = []
            for w in char_data.get("weapons", []):
                if isinstance(w, dict):
                    w_name = (w.get("name") or "").lower()
                    w_data = get_base_weapon(w_name, all_weapons)
                    if w_data and "mastery" in w_data:
                        m_string = f"{w_data['mastery']} ({w_data['name']})"
                        if m_string not in equipped_weapon_masteries:
                            equipped_weapon_masteries.append(m_string)

            # Preserve existing masteries that already match equipped weapons first,
            # then newly equipped weapon masteries, then any other existing masteries.
            kept_equipped = [m for m in existing_masteries if m in equipped_weapon_masteries]
            new_equipped = [m for m in equipped_weapon_masteries if m not in kept_equipped]
            other_existing = [m for m in existing_masteries if m not in equipped_weapon_masteries]
            merged_masteries = kept_equipped + new_equipped + other_existing

            # Popular defaults to ensure we have a good pool of different masteries
            default_weapon_names = [
                "Longsword",
                "Light Crossbow",
                "Greatsword",
                "Dagger",
                "Warhammer",
                "Shortsword",
                "Pike",
                "Greataxe",
            ]
            for def_name in default_weapon_names:
                w_data = next(
                    (x for x in all_weapons if x.get("name", "").lower() == def_name.lower()), None
                )
                if w_data and "mastery" in w_data:
                    m_string = f"{w_data['mastery']} ({w_data['name']})"
                    if len(merged_masteries) >= target_masteries_count:
                        break
                    if m_string not in merged_masteries:
                        merged_masteries.append(m_string)

            char_data["weapon_masteries"] = merged_masteries[:target_masteries_count]
            chosen_mastery_weapons: set[str] = set()
            for m_str in char_data["weapon_masteries"]:
                m_match = re.search(r"\(([^)]+)\)", str(m_str))
                if m_match:
                    chosen_mastery_weapons.add(m_match.group(1).strip().lower())

            for w in char_data.get("weapons", []):
                if isinstance(w, dict):
                    w_name = (w.get("name") or "").lower()
                    raw_props = w.get("properties") or ""
                    props = (
                        ", ".join(str(p) for p in raw_props)
                        if isinstance(raw_props, list)
                        else str(raw_props)
                    )
                    if "mastery" not in props.lower():
                        w_data = get_base_weapon(w_name, all_weapons)
                        if (
                            w_data
                            and "mastery" in w_data
                            and str(w_data.get("name") or "").strip().lower()
                            in chosen_mastery_weapons
                        ):
                            w["properties"] = f"{props}, Mastery: {w_data['mastery']}".strip(", ")

        # C. 2024 Fighter Class Features (Tactical Mind & Tactical Shift)
        fighter_lvl = 0
        classes = char_data.get("classes") or []
        if isinstance(classes, list) and classes:
            for c_entry in classes:
                if (
                    isinstance(c_entry, dict)
                    and str(c_entry.get("class_name") or "").strip().lower() == "fighter"
                ):
                    fighter_lvl += int(c_entry.get("level") or 0)
        elif (char_class or "").strip().lower() == "fighter":
            fighter_lvl = int(level or 1)

        if fighter_lvl > 0:
            ft_names = [
                ((f.get("name") or "") if isinstance(f, dict) else str(f or "")).lower()
                for f in (char_data.get("features_traits") or [])
            ]
            if fighter_lvl >= 2 and not any("tactical mind" in n for n in ft_names):
                char_data.setdefault("features_traits", []).append(
                    {
                        "name": "Tactical Mind (2024)",
                        "description": "When you fail an Ability Check, you can spend 1 use of Second Wind to roll 1d10 and add it to the check. If you still fail, the Second Wind use is not expended.",
                    }
                )
            if fighter_lvl >= 5 and not any("tactical shift" in n for n in ft_names):
                char_data.setdefault("features_traits", []).append(
                    {
                        "name": "Tactical Shift (2024)",
                        "description": "As part of the Bonus Action you take to use Second Wind, you can move up to half your Speed without provoking Opportunity Attacks.",
                    }
                )

        # D. Clean up miscategorized spells (move cantrips out of leveled slots)
        spells_dict = char_data.get("spells")
        if isinstance(spells_dict, dict):
            cantrips = spells_dict.get("cantrips", [])
            if not isinstance(cantrips, list):
                cantrips = []

            undeniable_cantrips = {
                "booming blade",
                "green-flame blade",
                "eldritch blast",
                "fire bolt",
                "mage hand",
                "prestidigitation",
                "minor illusion",
                "ray of frost",
                "shocking grasp",
            }
            edition_val = (
                char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
            )
            known_cantrips_lower = (
                set(_get_known_cantrips_for_edition(edition_val)) | undeniable_cantrips
            )

            for lvl in [f"level_{i}" for i in range(1, 10)]:
                lvl_spells = spells_dict.get(lvl, [])
                if isinstance(lvl_spells, list):
                    new_lvl_spells = []
                    for spell in lvl_spells:
                        spell_clean = str(spell).strip().lower()
                        is_cantrip = spell_clean in known_cantrips_lower
                        if not is_cantrip:
                            for uc in undeniable_cantrips:
                                if uc in spell_clean:
                                    is_cantrip = True
                                    break

                        if is_cantrip:
                            if spell not in cantrips:
                                cantrips.append(spell)
                        else:
                            new_lvl_spells.append(spell)
                    spells_dict[lvl] = new_lvl_spells

            clean_cantrips = [
                (c.get("name") or c.get("spell_name") if isinstance(c, dict) else str(c)).strip()
                for c in cantrips
                if c
            ]
            spells_dict["cantrips"] = list(dict.fromkeys(c for c in clean_cantrips if c))

        # E. (Removed) Eldritch Knight / Arcane Trickster Cantrip Limit
        # This was flawed as it did not account for racial cantrips (e.g. High Elf) or feats (Magic Initiate)

    # Senses & Save Advantages (Racial + Class/Subclass traits), plus 2014/2024 Damage Defenses
    race_name_for_traits = str(char_data.get("race") or "").strip()
    race_meta = repo.get_race_data(race_name_for_traits, edition) if race_name_for_traits else None
    senses_list = [
        str(s).strip() for s in ((race_meta or {}).get("senses") or []) if str(s).strip()
    ]
    save_advs = [
        str(a).strip() for a in ((race_meta or {}).get("save_advantages") or []) if str(a).strip()
    ]

    ft_entries = char_data.get("features_traits") or []

    for f in ft_entries:
        fn = str((f.get("name") if isinstance(f, dict) else f) or "").strip().lower()
        if "blind fighting" in fn and "Blindsight 10 ft." not in senses_list:
            senses_list.append("Blindsight 10 ft.")
        if "devil's sight" in fn and "Devil's Sight 120 ft." not in senses_list:
            senses_list.append("Devil's Sight 120 ft.")
        if "witch sight" in fn:
            ws_sense = "Truesight 30 ft." if is_2024 else "Witch Sight 30 ft. (True Form)"
            if ws_sense not in senses_list:
                senses_list.append(ws_sense)
        if "eyes of the dark" in fn and not any(
            "darkvision" in s.lower() and "120" in s for s in senses_list
        ):
            senses_list = [s for s in senses_list if "darkvision 60" not in s.lower()]
            senses_list.append("Darkvision 120 ft.")
        if "danger sense" in fn:
            adv_txt = "Advantage on DEX saving throws vs visible effects (Danger Sense)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "mindless rage" in fn:
            adv_txt = "Immune to Charmed & Frightened while Raging (Mindless Rage)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "aura of devotion" in fn:
            adv_txt = "Immune to Charmed within 10 ft aura (Aura of Devotion)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "aura of courage" in fn:
            adv_txt = "Immune to Frightened within aura (Aura of Courage)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "brave" in fn and (
            fn == "brave"
            or "frightened"
            in str((f.get("description") if isinstance(f, dict) else "") or "").lower()
        ):
            adv_txt = "Advantage on saving throws against being Frightened (Brave)"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)
        if "war caster" in fn or "eldritch mind" in fn:
            adv_txt = "Advantage on CON saves to maintain Concentration"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)

    for adv in char_data.get("advancements", []) or []:
        if isinstance(adv, dict) and "war caster" in str(adv.get("name") or "").lower():
            adv_txt = "Advantage on CON saves to maintain Concentration"
            if adv_txt not in save_advs:
                save_advs.append(adv_txt)

    # Gloom Stalker Umbral Sight runs after racial senses and Eyes of the Dark so 120ft / 60ft upgrade cleanly
    has_gloom_umbral = any(
        "gloom stalker" in str(c.get("subclass") or "").lower() and int(c.get("level") or 0) >= 3
        for c in classes
    ) or any(
        "umbral sight" in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
        for f in ft_entries
    )
    if has_gloom_umbral:
        if any("darkvision" in s.lower() and "120" in s for s in senses_list):
            senses_list = [
                "Superior Darkvision 150 ft." if ("darkvision" in s.lower() and "120" in s) else s
                for s in senses_list
            ]
        elif any("darkvision" in s.lower() and "60" in s for s in senses_list):
            senses_list = [
                "Darkvision 90 ft." if ("darkvision" in s.lower() and "60" in s) else s
                for s in senses_list
            ]
        elif not any("darkvision" in s.lower() for s in senses_list):
            senses_list.append("Darkvision 60 ft.")

    derived_res, derived_imm, derived_vuln, src_res, src_imm = compute_damage_defense_state(
        char_data, race_meta=race_meta, edition=edition
    )
    char_data["senses"] = list(dict.fromkeys(senses_list))
    char_data["damage_resistances"] = derived_res
    char_data["damage_immunities"] = derived_imm
    char_data["damage_vulnerabilities"] = derived_vuln
    char_data["derived_damage_resistances"] = src_res
    char_data["derived_damage_immunities"] = src_imm
    char_data["save_advantages"] = list(dict.fromkeys(save_advs))

    # G. Class & racial resource pools (Sorcery Points, Ki/Focus, Rage, Breath Weapon, ...)
    # follow class levels, race, and ability scores; hand-made pools are left alone.
    from backend.services.class_resources_service import sync_class_resources

    current_resources = [
        r.model_dump() if hasattr(r, "model_dump") else r
        for r in (char_data.get("class_resources") or [])
    ]
    char_data["class_resources"] = sync_class_resources(
        current_resources,
        classes,
        char_data.get("stats") or {},
        edition,
        race=char_data.get("race"),
        total_level=level,
        subclass=char_data.get("subclass"),
        features_traits=char_data.get("features_traits"),
        char_class=char_class,
    )

    from backend.services.inventory_service import sync_character_inventory

    sync_character_inventory(
        char_data,
        repo=repo,
        all_items=all_items,
        homebrew_content=homebrew_content,
        race_meta=race_meta,
        preserve_existing_on_miss=(homebrew_content is None),
    )

    from backend.services.companion_service import sync_character_companions

    sync_character_companions(char_data)

    if effective_exh >= 6:
        # Both 2014 & 2024 RAW: Exhaustion Level 6 = Death unless bypassed by the DM.
        char_data["speed"] = 0
        char_data["hp_current"] = 0
        char_data["concentrating_on"] = None
