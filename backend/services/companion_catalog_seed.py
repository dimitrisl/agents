"""Canonical MongoDB catalog definitions & idempotent seeder for Sidekicks & Companion Templates.

All Sidekick class progressions (`official_sidekicks`) and Class Companion blueprints
(`companion_templates`) are persisted in MongoDB (no files in `data/rules/` or `RulesRepository`).
"""

from typing import Any, Dict, List

from backend.core.constants import EDITION_2014, EDITION_2024

# Half-caster-equivalent Tasha Spellcaster slot progression by Sidekick Level (1..20)
SPELLCASTER_SLOT_TABLE: Dict[int, Dict[str, int]] = {
    1: {"1": 2},
    2: {"1": 2},
    3: {"1": 3},
    4: {"1": 3},
    5: {"1": 4, "2": 2},
    6: {"1": 4, "2": 2},
    7: {"1": 4, "2": 3},
    8: {"1": 4, "2": 3},
    9: {"1": 4, "2": 3, "3": 2},
    10: {"1": 4, "2": 3, "3": 2},
    11: {"1": 4, "2": 3, "3": 3},
    12: {"1": 4, "2": 3, "3": 3},
    13: {"1": 4, "2": 3, "3": 3, "4": 1},
    14: {"1": 4, "2": 3, "3": 3, "4": 1},
    15: {"1": 4, "2": 3, "3": 3, "4": 2},
    16: {"1": 4, "2": 3, "3": 3, "4": 2},
    17: {"1": 4, "2": 3, "3": 3, "4": 3, "5": 1},
    18: {"1": 4, "2": 3, "3": 3, "4": 3, "5": 1},
    19: {"1": 4, "2": 3, "3": 3, "4": 3, "5": 2},
    20: {"1": 4, "2": 3, "3": 3, "4": 3, "5": 2},
}

SPELLCASTER_ROLE_CONFIG: Dict[str, Dict[str, Any]] = {
    "mage": {
        "label": "Mage (Wizard Spell List)",
        "ability": "INT",
        "spell_list": "Wizard",
        "spells_by_tier": {
            "0": ["Fire Bolt", "Mage Hand"],
            "1": ["Magic Missile", "Shield", "Detect Magic"],
            "2": ["Misty Step", "Web"],
            "3": ["Fireball", "Counterspell"],
            "4": ["Greater Invisibility", "Dimension Door"],
            "5": ["Cone of Cold", "Wall of Force"],
        },
    },
    "healer": {
        "label": "Healer (Cleric & Druid Lists)",
        "ability": "WIS",
        "spell_list": "Cleric / Druid",
        "spells_by_tier": {
            "0": ["Guidance", "Sacred Flame"],
            "1": ["Bless", "Healing Word", "Cure Wounds"],
            "2": ["Lesser Restoration", "Aid"],
            "3": ["Revivify", "Mass Healing Word"],
            "4": ["Death Ward", "Freedom of Movement"],
            "5": ["Greater Restoration", "Mass Cure Wounds"],
        },
    },
    "prodigy": {
        "label": "Prodigy (Bard & Warlock Lists)",
        "ability": "CHA",
        "spell_list": "Bard / Warlock",
        "spells_by_tier": {
            "0": ["Eldritch Blast", "Vicious Mockery"],
            "1": ["Faerie Fire", "Hex", "Dissonant Whispers"],
            "2": ["Hold Person", "Invisibility"],
            "3": ["Hypnotic Pattern", "Dispel Magic"],
            "4": ["Polymorph", "Dimension Door"],
            "5": ["Synaptic Static", "Hold Monster"],
        },
    },
}


def _sidekick_definitions_for_edition(edition: str) -> List[Dict[str, Any]]:
    is_2024 = "2024" in edition
    ed_tag = "2024" if is_2024 else "2014"
    mastery_note = (
        " Gains 2 Weapon Masteries compatible with 2024 Revision rules." if is_2024 else ""
    )

    return [
        {
            "id": f"sidekick_warrior_{ed_tag}",
            "sidekick_class": "warrior",
            "edition": edition,
            "name": "Warrior Sidekick",
            "summary": "Martial frontline bodyguard or striker scaling in Extra Attack, critical range, and survivability (no CR cap).",
            "roles": ["attacker", "defender"],
            "default_role": "attacker",
            "asi_levels": [4, 8, 12, 14, 16, 19],
            "features": [
                {
                    "level": 1,
                    "name": "Bonus Proficiencies & Martial Role",
                    "description": (
                        f"Proficient with all armor, shields, and simple/martial weapons.{mastery_note} "
                        "Attacker adds +2 to attack rolls; Defender can use Reaction to impose Disadvantage on attacks against allies within 5 ft."
                    ),
                },
                {
                    "level": 2,
                    "name": "Second Wind",
                    "description": "Bonus action regains 1d10 + Sidekick level HP (1/Short or Long Rest).",
                },
                {
                    "level": 3,
                    "name": "Improved Critical",
                    "description": "Weapon attacks score a critical hit on a roll of 19 or 20.",
                },
                {
                    "level": 6,
                    "name": "Extra Attack",
                    "description": "Can attack twice whenever taking the Attack action.",
                },
                {
                    "level": 7,
                    "name": "Battle Readiness",
                    "description": "Has Advantage on Initiative rolls.",
                },
                {
                    "level": 10,
                    "name": "Improved Defense",
                    "description": "+1 bonus to AC.",
                },
                {
                    "level": 11,
                    "name": "Indomitable",
                    "description": "Can reroll a failed saving throw (1/Long Rest).",
                },
                {
                    "level": 15,
                    "name": "Extra Attack (2)",
                    "description": "Can attack three times whenever taking the Attack action.",
                },
                {
                    "level": 18,
                    "name": "Indomitable (2)",
                    "description": "Can use Indomitable twice between Long Rests.",
                },
                {
                    "level": 20,
                    "name": "Second Wind (2)",
                    "description": "Can use Second Wind twice between Short or Long Rests.",
                },
            ],
        },
        {
            "id": f"sidekick_expert_{ed_tag}",
            "sidekick_class": "expert",
            "edition": edition,
            "name": "Expert Sidekick",
            "summary": "Agile scout, tactician, and skill specialist granting Bonus Action Help, Expertise, Evasion, and Reliable Talent (no CR cap).",
            "roles": [],
            "default_role": None,
            "asi_levels": [4, 8, 10, 12, 16, 19],
            "features": [
                {
                    "level": 1,
                    "name": "Helpful",
                    "description": "Adept at giving well-timed assistance; can take the Help action as a Bonus Action within 30 ft.",
                },
                {
                    "level": 2,
                    "name": "Cunning Action",
                    "description": "Can Dash, Disengage, or Hide as a Bonus Action.",
                },
                {
                    "level": 3,
                    "name": "Expertise",
                    "description": "Doubles proficiency bonus for 2 chosen skill proficiencies.",
                },
                {
                    "level": 6,
                    "name": "Coordinated Strike & Inspiring Help (+1d6)",
                    "description": "Helpful grants an ally +1d6 bonus to the aided d20 roll or damage roll.",
                },
                {
                    "level": 7,
                    "name": "Evasion",
                    "description": "Takes half damage on failed DEX saves and zero damage on successful DEX saves.",
                },
                {
                    "level": 11,
                    "name": "Reliable Talent",
                    "description": "Treats d20 rolls of 9 or lower as 10 on proficient ability checks.",
                },
                {
                    "level": 15,
                    "name": "Expertise (4 Skills)",
                    "description": "Doubles proficiency bonus for 2 additional skill proficiencies.",
                },
                {
                    "level": 18,
                    "name": "Sharp Mind",
                    "description": "Gains proficiency in one extra saving throw (WIS, INT, or CHA).",
                },
                {
                    "level": 20,
                    "name": "Inspiring Help (+2d6)",
                    "description": "Helpful aid bonus scales up to +2d6.",
                },
            ],
        },
        {
            "id": f"sidekick_spellcaster_{ed_tag}",
            "sidekick_class": "spellcaster",
            "edition": edition,
            "name": "Spellcaster Sidekick",
            "summary": "Half-caster progression Mage (INT), Healer (WIS), or Prodigy (CHA) scaling cantrips, slots up to 5th level, and Spell Save DC (no CR cap).",
            "roles": ["mage", "healer", "prodigy"],
            "default_role": "mage",
            "asi_levels": [4, 8, 12, 16, 19],
            "role_configs": SPELLCASTER_ROLE_CONFIG,
            "slot_table": {str(k): v for k, v in SPELLCASTER_SLOT_TABLE.items()},
            "features": [
                {
                    "level": 1,
                    "name": "Spellcasting",
                    "description": "Casts spells from Mage (Wizard), Healer (Cleric/Druid), or Prodigy (Bard/Warlock) list using INT, WIS, or CHA.",
                },
                {
                    "level": 6,
                    "name": "Potent Cantrips",
                    "description": "Adds spellcasting ability modifier to cantrip damage rolls.",
                },
                {
                    "level": 14,
                    "name": "Empowered Spells",
                    "description": "Adds spellcasting ability modifier once per spell cast to one damage or healing roll of a chosen school.",
                },
                {
                    "level": 20,
                    "name": "Focused Casting",
                    "description": "Has Advantage on Constitution saving throws to maintain concentration.",
                },
            ],
        },
    ]


def _companion_template_blueprints_for_edition(edition: str) -> List[Dict[str, Any]]:
    is_2024 = "2024" in edition
    ed_tag = "2024" if is_2024 else "2014"
    return [
        {
            "id": f"tpl_primal_land_{ed_tag}",
            "template_id": "primal_land",
            "edition": edition,
            "name": "Beast of the Land",
            "kind": "primal_companion",
            "required_class": "Ranger",
            "required_subclass": "Beast Master",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Medium",
        },
        {
            "id": f"tpl_primal_sea_{ed_tag}",
            "template_id": "primal_sea",
            "edition": edition,
            "name": "Beast of the Sea",
            "kind": "primal_companion",
            "required_class": "Ranger",
            "required_subclass": "Beast Master",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Medium",
        },
        {
            "id": f"tpl_primal_sky_{ed_tag}",
            "template_id": "primal_sky",
            "edition": edition,
            "name": "Beast of the Sky",
            "kind": "primal_companion",
            "required_class": "Ranger",
            "required_subclass": "Beast Master",
            "auto_scale": True,
            "creature_type": "Beast",
            "size": "Small",
        },
        {
            "id": f"tpl_drake_companion_{ed_tag}",
            "template_id": "drake_companion",
            "edition": edition,
            "name": "Drake Companion",
            "kind": "drake_companion",
            "required_class": "Ranger",
            "required_subclass": "Drakewarden",
            "auto_scale": True,
            "creature_type": "Dragon",
            "size": "Small",
        },
        {
            "id": f"tpl_steel_defender_{ed_tag}",
            "template_id": "steel_defender",
            "edition": edition,
            "name": "Steel Defender",
            "kind": "steel_defender",
            "required_class": "Artificer",
            "required_subclass": "Battle Smith",
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Medium",
        },
        {
            "id": f"tpl_eldritch_cannon_force_ballista_{ed_tag}",
            "template_id": "eldritch_cannon_force_ballista",
            "edition": edition,
            "name": "Eldritch Cannon (Force Ballista)",
            "kind": "eldritch_cannon",
            "required_class": "Artificer",
            "required_subclass": "Artillerist",
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Small",
        },
        {
            "id": f"tpl_eldritch_cannon_flamethrower_{ed_tag}",
            "template_id": "eldritch_cannon_flamethrower",
            "edition": edition,
            "name": "Eldritch Cannon (Flamethrower)",
            "kind": "eldritch_cannon",
            "required_class": "Artificer",
            "required_subclass": "Artillerist",
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Small",
        },
        {
            "id": f"tpl_eldritch_cannon_protector_{ed_tag}",
            "template_id": "eldritch_cannon_protector",
            "edition": edition,
            "name": "Eldritch Cannon (Protector)",
            "kind": "eldritch_cannon",
            "required_class": "Artificer",
            "required_subclass": "Artillerist",
            "auto_scale": True,
            "creature_type": "Construct",
            "size": "Small",
        },
        {
            "id": f"tpl_find_steed_{ed_tag}",
            "template_id": "find_steed",
            "edition": edition,
            "name": "Otherworldly Steed" if is_2024 else "Find Steed (Warhorse)",
            "kind": "steed",
            "required_class": "Paladin",
            "required_subclass": None,
            "auto_scale": is_2024,
            "creature_type": "Celestial / Fey / Fiend",
            "size": "Large",
        },
        {
            "id": f"tpl_familiar_owl_{ed_tag}",
            "template_id": "familiar_owl",
            "edition": edition,
            "name": "Owl Familiar",
            "kind": "familiar",
            "required_class": None,
            "required_subclass": None,
            "auto_scale": False,
            "creature_type": "Fey",
            "size": "Tiny",
        },
    ]


def build_official_sidekick_docs() -> List[Dict[str, Any]]:
    docs: List[Dict[str, Any]] = []
    for ed in (EDITION_2014, EDITION_2024):
        docs.extend(_sidekick_definitions_for_edition(ed))
    return docs


def build_companion_template_docs() -> List[Dict[str, Any]]:
    docs: List[Dict[str, Any]] = []
    for ed in (EDITION_2014, EDITION_2024):
        docs.extend(_companion_template_blueprints_for_edition(ed))
    return docs


async def ensure_companion_catalog_seeded(db: Any, force: bool = False) -> Dict[str, int]:
    """Idempotently populate `official_sidekicks` and `companion_templates` in MongoDB."""
    sk_docs = build_official_sidekick_docs()
    tpl_docs = build_companion_template_docs()
    if db is None:
        return {"official_sidekicks": len(sk_docs), "companion_templates": len(tpl_docs)}

    if isinstance(db, dict):
        sidekick_coll = db.get("official_sidekicks")
        tpl_coll = db.get("companion_templates")
    else:
        try:
            sidekick_coll = db["official_sidekicks"]
            tpl_coll = db["companion_templates"]
        except (KeyError, TypeError):
            return {"official_sidekicks": len(sk_docs), "companion_templates": len(tpl_docs)}

    need_sidekicks = force
    if not force:
        count_fn = (
            getattr(sidekick_coll, "count_documents", None) if sidekick_coll is not None else None
        )
        if callable(count_fn):
            need_sidekicks = (await count_fn({})) == 0
        else:
            need_sidekicks = False

    if (
        need_sidekicks
        and sidekick_coll is not None
        and callable(getattr(sidekick_coll, "update_one", None))
    ):
        for d in sk_docs:
            await sidekick_coll.update_one({"id": d["id"]}, {"$set": d}, upsert=True)

    need_tpls = force
    if not force:
        count_fn = getattr(tpl_coll, "count_documents", None) if tpl_coll is not None else None
        if callable(count_fn):
            need_tpls = (await count_fn({})) == 0
        else:
            need_tpls = False

    if need_tpls and tpl_coll is not None and callable(getattr(tpl_coll, "update_one", None)):
        for d in tpl_docs:
            await tpl_coll.update_one({"id": d["id"]}, {"$set": d}, upsert=True)

    count_sk = (
        await sidekick_coll.count_documents({})
        if sidekick_coll is not None and callable(getattr(sidekick_coll, "count_documents", None))
        else len(sk_docs)
    )
    count_tpl = (
        await tpl_coll.count_documents({})
        if tpl_coll is not None and callable(getattr(tpl_coll, "count_documents", None))
        else len(tpl_docs)
    )
    return {"official_sidekicks": int(count_sk), "companion_templates": int(count_tpl)}
