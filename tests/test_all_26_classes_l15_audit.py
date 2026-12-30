"""
Permanent full-matrix L1 -> L15 regression suite covering all 13 D&D classes across both
2014 Edition and 2024 Revision (5.5e), plus Direct L15 manual forge, Hexblade/Pact of the Blade,
Witch Sight, Tiefling lineage resistances, 2024 Warlock resources, College of Dance unarmored sync,
subclasses catalog parity, Mystic Arcanum PDF checkboxes, and level-up prep-cap ordering.
"""

from unittest.mock import patch

import mongomock
import pytest
from fastapi.testclient import TestClient

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services.forge.manual_forge import process_character_update
from backend.services.stats.spellcasting import warlock_mystic_arcanum_spell_keys
from backend.services.validation_service import collect_build_suggestions
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app, limiter


class _AsyncResult:
    def __init__(self, deleted_count=0, modified_count=0):
        self.deleted_count = deleted_count
        self.modified_count = modified_count


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, query, *args, **kwargs):
        return self._coll.find_one(query, *args, **kwargs)

    async def insert_one(self, doc, *args, **kwargs):
        return self._coll.insert_one(doc, *args, **kwargs)

    async def update_one(self, query, update, *args, **kwargs):
        res = self._coll.update_one(query, update, *args, **kwargs)
        return _AsyncResult(modified_count=res.modified_count)

    async def find_one_and_update(self, query, update, *args, **kwargs):
        return self._coll.find_one_and_update(query, update, *args, **kwargs)

    async def delete_one(self, query, *args, **kwargs):
        res = self._coll.delete_one(query, *args, **kwargs)
        return _AsyncResult(deleted_count=res.deleted_count)

    async def replace_one(self, query, doc, *args, **kwargs):
        res = self._coll.replace_one(query, doc, *args, **kwargs)
        return _AsyncResult(modified_count=res.modified_count)

    def find(self, query, *args, **kwargs):
        cursor = self._coll.find(query, *args, **kwargs)

        class _AsyncCursor:
            def __init__(self, items):
                self._items = list(items)
                self._idx = 0

            async def to_list(self, length=None):
                return self._items

            def __aiter__(self):
                self._idx = 0
                return self

            async def __anext__(self):
                if self._idx >= len(self._items):
                    raise StopAsyncIteration
                item = self._items[self._idx]
                self._idx += 1
                return item

        return _AsyncCursor(cursor)


class _AsyncDB:
    def __init__(self, db):
        self._db = db

    def __getitem__(self, name):
        return _AsyncCollection(self._db[name])


def _make_client(mdb):
    orig_overrides = dict(app.dependency_overrides)
    orig_limiter = limiter.enabled
    limiter.enabled = False
    app.dependency_overrides[get_current_user] = lambda: {
        "id": "audit_26_user",
        "username": "audit_26",
        "name": "Audit 26",
        "role": "player",
        "is_admin": False,
    }
    app.dependency_overrides[get_database] = lambda: _AsyncDB(mdb)
    return TestClient(app), orig_overrides, orig_limiter


FULL_SLOTS_15 = {
    "level_1": 4,
    "level_2": 3,
    "level_3": 3,
    "level_4": 3,
    "level_5": 2,
    "level_6": 1,
    "level_7": 1,
    "level_8": 1,
}
HALF_SLOTS_15 = {"level_1": 4, "level_2": 3, "level_3": 3, "level_4": 2}
THIRD_SLOTS_15 = {"level_1": 4, "level_2": 3, "level_3": 2}
PACT_SLOTS_15 = {"level_5": 3}

HIT_DIE = {
    "Artificer": 8,
    "Barbarian": 12,
    "Bard": 8,
    "Cleric": 8,
    "Druid": 8,
    "Fighter": 10,
    "Monk": 8,
    "Paladin": 10,
    "Ranger": 10,
    "Rogue": 8,
    "Sorcerer": 6,
    "Warlock": 8,
    "Wizard": 6,
}

ALL_26_BUILDS = [
    # ---- 2014 EDITION ----
    {
        "key": "2014_Artificer",
        "edition": EDITION_2014,
        "char_class": "Artificer",
        "subclass": "Battle Smith",
        "subclass_level": 3,
        "race": "Rock Gnome",
        "background": "Guild Artisan",
        "stats": {"STR": 10, "DEX": 14, "CON": 15, "INT": 16, "WIS": 12, "CHA": 8},
        "skills": ["Arcana", "Investigation", "Insight", "Persuasion"],
        "asi_plan": {
            4: ("+2 to one Stat", "INT"),
            8: ("+2 to one Stat", "INT"),
            12: ("Resilient", "WIS"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"CON", "INT", "WIS"},
        "expected_speed": 25,
        "expected_resources": ["Flash of Genius", "Arcane Jolt", "Spell-Storing Item"],
    },
    {
        "key": "2014_Barbarian",
        "edition": EDITION_2014,
        "char_class": "Barbarian",
        "subclass": "Path of the Totem Warrior",
        "subclass_level": 3,
        "race": "Half-Orc",
        "background": "Outlander",
        "stats": {"STR": 17, "DEX": 14, "CON": 16, "INT": 8, "WIS": 12, "CHA": 10},
        "skills": ["Athletics", "Intimidation", "Survival", "Perception"],
        "asi_plan": {
            4: ("+1 to two Stats", ("STR", "CON")),
            8: ("+2 to one Stat", "STR"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": {},
        "expected_saves": {"STR", "CON"},
        "expected_speed": 40,
        "expected_resources": ["Rage", "Relentless Endurance"],
    },
    {
        "key": "2014_Bard",
        "edition": EDITION_2014,
        "char_class": "Bard",
        "subclass": "College of Lore",
        "subclass_level": 3,
        "race": "Half-Elf",
        "background": "Entertainer",
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 12, "WIS": 12, "CHA": 17},
        "skills": ["Performance", "Acrobatics", "Persuasion", "Deception", "Stealth"],
        "asi_plan": {
            4: ("+1 to two Stats", ("CHA", "DEX")),
            8: ("+2 to one Stat", "CHA"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"DEX", "CHA", "CON"},
        "expected_speed": 30,
        "expected_resources": ["Bardic Inspiration"],
    },
    {
        "key": "2014_Cleric",
        "edition": EDITION_2014,
        "char_class": "Cleric",
        "subclass": "Life Domain",
        "subclass_level": 1,
        "race": "Hill Dwarf",
        "background": "Acolyte",
        "stats": {"STR": 15, "DEX": 10, "CON": 16, "INT": 10, "WIS": 16, "CHA": 8},
        "skills": ["Insight", "Religion", "Medicine", "Persuasion"],
        "asi_plan": {
            4: ("+2 to one Stat", "WIS"),
            8: ("+2 to one Stat", "WIS"),
            12: ("War Caster", None),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"WIS", "CHA"},
        "expected_speed": 25,
        "hp_bonus_per_level": 1,
        "expected_resources": ["Channel Divinity"],
    },
    {
        "key": "2014_Druid",
        "edition": EDITION_2014,
        "char_class": "Druid",
        "subclass": "Circle of the Land",
        "subclass_level": 2,
        "race": "Wood Elf",
        "background": "Hermit",
        "stats": {"STR": 8, "DEX": 14, "CON": 15, "INT": 12, "WIS": 16, "CHA": 10},
        "skills": ["Nature", "Survival", "Medicine", "Religion"],
        "asi_plan": {
            4: ("+2 to one Stat", "WIS"),
            8: ("+2 to one Stat", "WIS"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"INT", "WIS", "CON"},
        "expected_speed": 35,
        "expected_resources": ["Wild Shape", "Natural Recovery"],
    },
    {
        "key": "2014_Fighter",
        "edition": EDITION_2014,
        "char_class": "Fighter",
        "subclass": "Eldritch Knight",
        "subclass_level": 3,
        "race": "Mountain Dwarf",
        "background": "Soldier",
        "stats": {"STR": 17, "DEX": 12, "CON": 16, "INT": 14, "WIS": 10, "CHA": 8},
        "skills": ["Athletics", "Intimidation", "Perception", "Survival"],
        "asi_plan": {
            4: ("+1 to two Stats", ("STR", "INT")),
            6: ("+2 to one Stat", "STR"),
            8: ("+2 to one Stat", "CON"),
            12: ("+2 to one Stat", "INT"),
            14: ("Tough", None),
        },
        "l1_choices": ["Fighting Style: Defense"],
        "expected_slots": THIRD_SLOTS_15,
        "expected_saves": {"STR", "CON"},
        "expected_speed": 25,
        "tough": True,
        "expected_resources": ["Second Wind", "Action Surge", "Indomitable"],
    },
    {
        "key": "2014_Monk",
        "edition": EDITION_2014,
        "char_class": "Monk",
        "subclass": "Way of the Open Hand",
        "subclass_level": 3,
        "race": "Variant Human",
        "background": "Hermit",
        "stats": {"STR": 8, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "skills": ["Acrobatics", "Stealth", "Medicine", "Religion", "Perception"],
        "asi_plan": {
            4: ("+2 to one Stat", "DEX"),
            8: ("+2 to one Stat", "DEX"),
            12: ("+2 to one Stat", "WIS"),
        },
        "l1_choices": [],
        "expected_slots": {},
        "expected_saves": {"STR", "DEX", "CON", "INT", "WIS", "CHA"},
        "expected_speed": 55,
        "expected_resources": ["Ki Points", "Wholeness of Body"],
    },
    {
        "key": "2014_Paladin",
        "edition": EDITION_2014,
        "char_class": "Paladin",
        "subclass": "Oath of Devotion",
        "subclass_level": 3,
        "race": "Dragonborn",
        "background": "Noble",
        "stats": {"STR": 16, "DEX": 10, "CON": 14, "INT": 8, "WIS": 12, "CHA": 16},
        "skills": ["Athletics", "Intimidation", "History", "Persuasion"],
        "asi_plan": {
            4: ("+2 to one Stat", "CHA"),
            8: ("+2 to one Stat", "CHA"),
            12: ("+2 to one Stat", "STR"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"WIS", "CHA"},
        "expected_speed": 30,
        "expected_resources": [
            "Lay on Hands",
            "Divine Sense",
            "Channel Divinity",
            "Cleansing Touch",
        ],
    },
    {
        "key": "2014_Ranger",
        "edition": EDITION_2014,
        "char_class": "Ranger",
        "subclass": "Gloom Stalker",
        "subclass_level": 3,
        "race": "Wood Elf",
        "background": "Outlander",
        "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 8},
        "skills": ["Stealth", "Perception", "Survival", "Athletics", "Nature"],
        "asi_plan": {
            4: ("+2 to one Stat", "DEX"),
            8: ("+2 to one Stat", "DEX"),
            12: ("+2 to one Stat", "WIS"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"STR", "DEX", "WIS"},
        "expected_speed": 35,
        "expected_resources": [],
    },
    {
        "key": "2014_Rogue",
        "edition": EDITION_2014,
        "char_class": "Rogue",
        "subclass": "Arcane Trickster",
        "subclass_level": 3,
        "race": "Lightfoot Halfling",
        "background": "Criminal",
        "stats": {"STR": 8, "DEX": 17, "CON": 14, "INT": 14, "WIS": 12, "CHA": 10},
        "skills": [
            "Stealth",
            "Sleight of Hand",
            "Acrobatics",
            "Investigation",
            "Deception",
            "Perception",
        ],
        "asi_plan": {
            4: ("+1 to two Stats", ("DEX", "INT")),
            8: ("+2 to one Stat", "DEX"),
            10: ("+2 to one Stat", "INT"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": THIRD_SLOTS_15,
        "expected_saves": {"DEX", "INT", "WIS"},
        "expected_speed": 25,
        "expected_resources": [],
    },
    {
        "key": "2014_Sorcerer",
        "edition": EDITION_2014,
        "char_class": "Sorcerer",
        "subclass": "Draconic Bloodline",
        "subclass_level": 1,
        "race": "High Elf",
        "background": "Sage",
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 12, "WIS": 12, "CHA": 16},
        "skills": ["Arcana", "History", "Deception", "Persuasion"],
        "asi_plan": {
            4: ("+2 to one Stat", "CHA"),
            8: ("+2 to one Stat", "CHA"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"CON", "CHA"},
        "expected_speed": 30,
        "hp_bonus_per_level": 1,
        "expected_resources": ["Sorcery Points"],
    },
    {
        "key": "2014_Warlock",
        "edition": EDITION_2014,
        "char_class": "Warlock",
        "subclass": "The Hexblade",
        "subclass_level": 1,
        "race": "Tiefling",
        "background": "Charlatan",
        "stats": {"STR": 8, "DEX": 14, "CON": 15, "INT": 10, "WIS": 12, "CHA": 17},
        "skills": ["Arcana", "Intimidation", "Deception", "Sleight of Hand"],
        "asi_plan": {
            4: ("+1 to two Stats", ("CHA", "CON")),
            8: ("+2 to one Stat", "CHA"),
            12: ("War Caster", None),
        },
        "l1_choices": [],
        "expected_slots": PACT_SLOTS_15,
        "expected_saves": {"WIS", "CHA"},
        "expected_speed": 30,
        "expected_resources": [
            "Mystic Arcanum (6th-Level)",
            "Mystic Arcanum (7th-Level)",
            "Mystic Arcanum (8th-Level)",
        ],
    },
    {
        "key": "2014_Wizard",
        "edition": EDITION_2014,
        "char_class": "Wizard",
        "subclass": "School of Abjuration",
        "subclass_level": 2,
        "race": "Forest Gnome",
        "background": "Sage",
        "stats": {"STR": 8, "DEX": 14, "CON": 15, "INT": 17, "WIS": 12, "CHA": 10},
        "skills": ["Arcana", "History", "Investigation", "Insight"],
        "asi_plan": {
            4: ("+1 to two Stats", ("INT", "CON")),
            8: ("+2 to one Stat", "INT"),
            12: ("War Caster", None),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"INT", "WIS"},
        "expected_speed": 25,
        "expected_resources": ["Arcane Recovery"],
    },
    # ---- 2024 REVISION (5.5e) ----
    {
        "key": "2024_Artificer",
        "edition": EDITION_2024,
        "char_class": "Artificer",
        "subclass": "Armorer",
        "subclass_level": 3,
        "race": "Warforged",
        "background": "Artisan",
        "stats": {"STR": 10, "DEX": 14, "CON": 15, "INT": 17, "WIS": 12, "CHA": 8},
        "skills": ["Arcana", "History", "Investigation", "Persuasion"],
        "asi_plan": {
            4: ("War Caster", "INT"),
            8: ("+2 to one Stat", "INT"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"CON", "INT"},
        "expected_speed": 30,
        "expected_resources": ["Flash of Genius", "Spell-Storing Item"],
    },
    {
        "key": "2024_Barbarian",
        "edition": EDITION_2024,
        "char_class": "Barbarian",
        "subclass": "Path of the World Tree",
        "subclass_level": 3,
        "race": "Goliath",
        "background": "Soldier",
        "stats": {"STR": 17, "DEX": 14, "CON": 16, "INT": 8, "WIS": 12, "CHA": 10},
        "skills": ["Athletics", "Intimidation", "Survival", "Perception"],
        "asi_plan": {
            4: ("+1 to two Stats", ("STR", "CON")),
            8: ("+2 to one Stat", "STR"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": {},
        "expected_saves": {"STR", "CON"},
        "expected_speed": 45,
        "expected_masteries": 4,
        "expected_resources": ["Rage"],
    },
    {
        "key": "2024_Bard",
        "edition": EDITION_2024,
        "char_class": "Bard",
        "subclass": "College of Dance",
        "subclass_level": 3,
        "race": "Human",
        "background": "Entertainer",
        "stats": {"STR": 8, "DEX": 16, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
        "skills": ["Acrobatics", "Performance", "Persuasion", "Deception", "Stealth"],
        "asi_plan": {
            4: ("+2 to one Stat", "CHA"),
            8: ("+2 to one Stat", "CHA"),
            12: ("+2 to one Stat", "DEX"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"DEX", "CHA"},
        "expected_speed": 30,
        "expected_resources": ["Bardic Inspiration"],
    },
    {
        "key": "2024_Cleric",
        "edition": EDITION_2024,
        "char_class": "Cleric",
        "subclass": "War Domain",
        "subclass_level": 3,
        "race": "Dwarf",
        "background": "Acolyte",
        "stats": {"STR": 15, "DEX": 10, "CON": 16, "INT": 10, "WIS": 17, "CHA": 8},
        "skills": ["Insight", "Religion", "Medicine", "Persuasion"],
        "asi_plan": {
            4: ("War Caster", "WIS"),
            8: ("+2 to one Stat", "WIS"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": ["Divine Order: Protector"],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"WIS", "CHA", "CON"},
        "expected_speed": 30,
        "hp_bonus_per_level": 1,
        "expected_resources": ["Channel Divinity"],
    },
    {
        "key": "2024_Druid",
        "edition": EDITION_2024,
        "char_class": "Druid",
        "subclass": "Circle of the Moon",
        "subclass_level": 3,
        "race": "Elf",
        "background": "Guide",
        "stats": {"STR": 8, "DEX": 14, "CON": 15, "INT": 12, "WIS": 17, "CHA": 10},
        "skills": ["Stealth", "Survival", "Nature", "Medicine"],
        "asi_plan": {
            4: ("War Caster", "WIS"),
            8: ("+2 to one Stat", "WIS"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": ["Primal Order: Magician"],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"INT", "WIS", "CON"},
        "expected_speed": 30,
        "expected_resources": ["Wild Shape"],
    },
    {
        "key": "2024_Fighter",
        "edition": EDITION_2024,
        "char_class": "Fighter",
        "subclass": "Eldritch Knight",
        "subclass_level": 3,
        "race": "Dragonborn",
        "background": "Guard",
        "stats": {"STR": 17, "DEX": 12, "CON": 16, "INT": 14, "WIS": 10, "CHA": 8},
        "skills": ["Athletics", "Perception", "Intimidation", "History"],
        "asi_plan": {
            4: ("+1 to two Stats", ("STR", "INT")),
            6: ("+2 to one Stat", "STR"),
            8: ("+2 to one Stat", "CON"),
            12: ("+2 to one Stat", "INT"),
            14: ("Resilient", "WIS"),
        },
        "l1_choices": ["Fighting Style: Defense"],
        "expected_slots": THIRD_SLOTS_15,
        "expected_saves": {"STR", "CON", "WIS"},
        "expected_speed": 30,
        "expected_masteries": 5,
        "expected_resources": ["Second Wind", "Action Surge", "Indomitable"],
    },
    {
        "key": "2024_Monk",
        "edition": EDITION_2024,
        "char_class": "Monk",
        "subclass": "Warrior of Shadow",
        "subclass_level": 3,
        "race": "Orc",
        "background": "Sailor",
        "stats": {"STR": 8, "DEX": 17, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "skills": ["Acrobatics", "Perception", "Stealth", "Insight"],
        "asi_plan": {
            4: ("+1 to two Stats", ("DEX", "WIS")),
            8: ("+2 to one Stat", "DEX"),
            12: ("+2 to one Stat", "WIS"),
        },
        "l1_choices": [],
        "expected_slots": {},
        "expected_saves": {"STR", "DEX", "CON", "INT", "WIS", "CHA"},
        "expected_speed": 55,
        "expected_resources": ["Focus Points", "Relentless Endurance"],
    },
    {
        "key": "2024_Paladin",
        "edition": EDITION_2024,
        "char_class": "Paladin",
        "subclass": "Oath of Vengeance",
        "subclass_level": 3,
        "race": "Aasimar",
        "background": "Noble",
        "stats": {"STR": 16, "DEX": 10, "CON": 14, "INT": 8, "WIS": 12, "CHA": 17},
        "skills": ["History", "Persuasion", "Athletics", "Intimidation"],
        "asi_plan": {
            4: ("War Caster", "CHA"),
            8: ("+2 to one Stat", "CHA"),
            12: ("+2 to one Stat", "STR"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"WIS", "CHA"},
        "expected_speed": 30,
        "expected_masteries": 2,
        "expected_resources": ["Lay on Hands", "Channel Divinity"],
    },
    {
        "key": "2024_Ranger",
        "edition": EDITION_2024,
        "char_class": "Ranger",
        "subclass": "Hunter",
        "subclass_level": 3,
        "race": "Halfling",
        "background": "Guide",
        "stats": {"STR": 10, "DEX": 17, "CON": 14, "INT": 10, "WIS": 16, "CHA": 8},
        "skills": ["Stealth", "Survival", "Perception", "Nature", "Athletics"],
        "asi_plan": {
            4: ("+1 to two Stats", ("DEX", "WIS")),
            8: ("+2 to one Stat", "DEX"),
            12: ("+2 to one Stat", "WIS"),
        },
        "l1_choices": [],
        "expected_slots": HALF_SLOTS_15,
        "expected_saves": {"STR", "DEX"},
        "expected_speed": 40,
        "expected_masteries": 2,
        "expected_resources": ["Favored Enemy"],
    },
    {
        "key": "2024_Rogue",
        "edition": EDITION_2024,
        "char_class": "Rogue",
        "subclass": "Arcane Trickster",
        "subclass_level": 3,
        "race": "Gnome",
        "background": "Criminal",
        "stats": {"STR": 8, "DEX": 17, "CON": 14, "INT": 15, "WIS": 12, "CHA": 10},
        "skills": [
            "Sleight of Hand",
            "Stealth",
            "Acrobatics",
            "Investigation",
            "Deception",
            "Perception",
        ],
        "asi_plan": {
            4: ("+1 to two Stats", ("DEX", "INT")),
            8: ("+2 to one Stat", "DEX"),
            10: ("+2 to one Stat", "INT"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": THIRD_SLOTS_15,
        "expected_saves": {"DEX", "INT", "WIS", "CHA"},
        "expected_speed": 30,
        "expected_masteries": 2,
        "expected_resources": [],
    },
    {
        "key": "2024_Sorcerer",
        "edition": EDITION_2024,
        "char_class": "Sorcerer",
        "subclass": "Draconic Sorcery",
        "subclass_level": 3,
        "race": "Tiefling",
        "background": "Merchant",
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 17},
        "skills": ["Animal Handling", "Persuasion", "Arcana", "Deception"],
        "asi_plan": {
            4: ("War Caster", "CHA"),
            8: ("+2 to one Stat", "CHA"),
            12: ("+2 to one Stat", "CON"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"CON", "CHA"},
        "expected_speed": 30,
        "hp_bonus_per_level": 1,
        "expected_resources": ["Innate Sorcery", "Sorcery Points"],
    },
    {
        "key": "2024_Warlock",
        "edition": EDITION_2024,
        "char_class": "Warlock",
        "subclass": "Fiend Patron",
        "subclass_level": 3,
        "race": "Tiefling",
        "background": "Charlatan",
        "stats": {"STR": 8, "DEX": 13, "CON": 15, "INT": 10, "WIS": 12, "CHA": 17},
        "skills": ["Arcana", "Intimidation", "Deception", "Sleight of Hand"],
        "asi_plan": {
            4: ("War Caster", "CHA"),
            8: ("Resilient", "CON"),
            12: ("+2 to one Stat", "CHA"),
        },
        "l1_choices": ["Pact of the Blade"],
        "expected_slots": PACT_SLOTS_15,
        "expected_saves": {"WIS", "CHA", "CON"},
        "expected_speed": 30,
        "expected_resources": [
            "Magical Cunning",
            "Dark One's Own Luck",
            "Contact Patron",
            "Hurl Through Hell",
            "Mystic Arcanum (6th-Level)",
            "Mystic Arcanum (7th-Level)",
            "Mystic Arcanum (8th-Level)",
        ],
    },
    {
        "key": "2024_Wizard",
        "edition": EDITION_2024,
        "char_class": "Wizard",
        "subclass": "Evoker",
        "subclass_level": 3,
        "race": "Elf",
        "background": "Sage",
        "stats": {"STR": 8, "DEX": 14, "CON": 15, "INT": 17, "WIS": 12, "CHA": 10},
        "skills": ["Arcana", "History", "Investigation", "Insight"],
        "asi_plan": {
            4: ("War Caster", "INT"),
            8: ("+2 to one Stat", "INT"),
            12: ("Resilient", "CON"),
        },
        "l1_choices": [],
        "expected_slots": FULL_SLOTS_15,
        "expected_saves": {"INT", "WIS", "CON"},
        "expected_speed": 30,
        "expected_resources": ["Arcane Recovery"],
    },
]


@pytest.mark.parametrize("build", ALL_26_BUILDS, ids=[b["key"] for b in ALL_26_BUILDS])
def test_all_26_classes_l1_to_l15_progression(build):
    """Every 2014 & 2024 class reaches L15 cleanly with RAW HP, saves, slots, prepared cap, resources, and spells."""
    mdb = mongomock.MongoClient()[f"audit_{build['key']}"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=None):
            cls = build["char_class"]
            sub = build["subclass"]
            ed = build["edition"]
            l1_payload = {
                "target_level": 1,
                "race": build["race"],
                "char_class": cls,
                "background": build["background"],
                "subclass": sub if build["subclass_level"] == 1 else "",
                "alignment": "Neutral",
                "gender": "Other",
                "name": f"Hero_{build['key']}",
                "base_stats": dict(build["stats"]),
                "skill_proficiencies": list(build["skills"]),
                "concept": f"Regression {build['key']}",
                "edition": ed,
                "auto_spells": True,
                "auto_feats": False,
            }
            if build["l1_choices"]:
                l1_payload["chosen_class_choices"] = list(build["l1_choices"])

            r1 = client.post("/api/v1/forge/enrich-manual", json=l1_payload)
            assert r1.status_code == 200, f"{build['key']} L1 enrich failed: {r1.text}"
            rs = client.post("/api/v1/characters", json=r1.json())
            assert rs.status_code in (200, 201), rs.text
            char = rs.json()
            cid = char["char_id"]

            asi_levels_seen = []
            for tgt_lvl in range(2, 16):
                ran = client.post(
                    "/api/v1/forge/level-up-analysis",
                    json={"character": char, "user_choices": {"level_up_class": cls}},
                )
                assert ran.status_code == 200, (
                    f"{build['key']} L{tgt_lvl} analysis failed: {ran.text}"
                )
                an = ran.json()
                user_choices = {"level_up_class": cls, "hp_method": "average"}
                picked: dict[str, set[str]] = {}

                for idx, ch in enumerate(an.get("choices_required") or []):
                    ct = ch["type"]
                    opts = ch.get("options") or []
                    if not opts:
                        continue
                    ckey = f"{ct}_{idx}"
                    bk = (
                        "expertise"
                        if ct.startswith("expertise")
                        else ("spell_secret" if ct.startswith("spell_secret") else ct)
                    )
                    used = picked.setdefault(bk, set())

                    if ct == "subclass":
                        match = next((o for o in opts if o.lower() == sub.lower()), None)
                        assert match, (
                            f"{build['key']} L{tgt_lvl} missing subclass {sub!r} in {opts}"
                        )
                        user_choices[ckey] = match
                    elif ct == "feat":
                        asi_levels_seen.append(tgt_lvl)
                        fname, fstat = build["asi_plan"][tgt_lvl]
                        match = next((o for o in opts if o.lower() == fname.lower()), None)
                        assert match, f"{build['key']} L{tgt_lvl} missing feat {fname!r}"
                        user_choices[ckey] = match
                        if isinstance(fstat, tuple):
                            user_choices[f"feat_stat1_{idx}"] = fstat[0]
                            user_choices[f"feat_stat2_{idx}"] = fstat[1]
                        elif fstat is not None:
                            user_choices[f"feat_stat1_{idx}"] = fstat
                    else:
                        pick = next((o for o in opts if o.lower() not in used), opts[0])
                        used.add(pick.lower())
                        user_choices[ckey] = pick

                rap = client.post(
                    "/api/v1/forge/level-up-apply",
                    json={"character_id": cid, "analysis": an, "user_choices": user_choices},
                )
                assert rap.status_code == 200, f"{build['key']} L{tgt_lvl} apply failed: {rap.text}"
                char = rap.json()

            # 1. Level, PB, and RAW ASI schedule
            assert char["char_level"] == 15
            assert char["proficiency_bonus"] == 5
            expected_asis = (
                [4, 6, 8, 12, 14]
                if cls == "Fighter"
                else ([4, 8, 10, 12] if cls == "Rogue" else [4, 8, 12])
            )
            assert asi_levels_seen == expected_asis

            # 2. Exact RAW HP (including retroactive CON, racial/subclass +1/lvl, Tough)
            hd = HIT_DIE[cls]
            con_mod = (char["stats"]["CON"] - 10) // 2
            exp_hp = (
                hd + 14 * ((hd // 2) + 1) + 15 * con_mod + 15 * build.get("hp_bonus_per_level", 0)
            )
            if build.get("tough"):
                exp_hp += 30
            assert char["hp_max"] == exp_hp

            # 3. Saving throws, Speed, 2024 Masteries
            assert build["expected_saves"].issubset(set(char.get("saving_throws") or []))
            assert char["speed"] == build["expected_speed"]
            if "expected_masteries" in build:
                assert len(char.get("weapon_masteries") or []) == build["expected_masteries"]

            # 4. Spell slots
            got_slots = {
                k: v["max"]
                for k, v in (char.get("spell_slots") or {}).items()
                if isinstance(v, dict) and v.get("max", 0) > 0
            }
            assert got_slots == build["expected_slots"]

            # 5. Prepared spell cap, zero leaked cantrips, zero invisible always-prepared spells
            spells_dict = char.get("spells") or {}
            cantrips_low = {str(c).strip().lower() for c in (spells_dict.get("cantrips") or [])}
            prep = char.get("prepared_spells") or []
            always_low = {
                str(a).strip().lower() for a in (char.get("always_prepared_spells") or [])
            }
            arcanum_low = warlock_mystic_arcanum_spell_keys(char)
            assert not [s for s in prep if str(s).strip().lower() in cantrips_low]
            if char.get("max_prepared_spells") is not None:
                manual_prep = [
                    s
                    for s in prep
                    if str(s).strip().lower() not in always_low
                    and str(s).strip().lower() not in cantrips_low
                    and str(s).strip().lower() not in arcanum_low
                ]
                assert len(manual_prep) <= char["max_prepared_spells"]

            all_known_low = {
                str(sp).strip().lower()
                for lv in spells_dict.values()
                if isinstance(lv, list)
                for sp in lv
            }
            missing_always = [
                sp
                for sp in (char.get("always_prepared_spells") or [])
                if str(sp).strip().lower() not in all_known_low
            ]
            assert missing_always == []

            # 6. Expected class resources
            res_low = [str(r.get("name", "")).lower() for r in (char.get("class_resources") or [])]
            for req_r in build["expected_resources"]:
                assert any(req_r.lower() in rn for rn in res_low), (
                    f"{build['key']} missing {req_r!r} in {res_low}"
                )

            # 7. Class-specific regression invariants
            if cls == "Monk":
                unarmed = next(
                    (
                        w
                        for w in (char.get("weapons") or [])
                        if "unarmed" in (w.get("name") or "").lower()
                    ),
                    None,
                )
                assert unarmed is not None
                exp_ma = "1d10" if "2024" in ed else "1d8"
                assert exp_ma in str(unarmed.get("damage_dice") or "")
            if build["key"] == "2024_Bard":
                assert char["armor_class"] == 10 + ((char["stats"]["DEX"] - 10) // 2) + (
                    (char["stats"]["CHA"] - 10) // 2
                )
            if build["key"] == "2024_Cleric":
                assert any("120" in s for s in (char.get("senses") or []))
            if build["key"] in ("2024_Sorcerer", "2024_Warlock"):
                assert "Fire" in (char.get("damage_resistances") or [])
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_hexblade_2014_and_pact_of_blade_2024_cha_weapons():
    """2014 Hexblade and 2024 Pact of the Blade use CHA for melee weapons (and 2024 grants proficiency)."""
    hexblade = process_character_update(
        {
            "char_id": "hex14",
            "char_name": "Hex",
            "char_class": "Warlock",
            "subclass": "The Hexblade",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "The Hexblade"}],
            "race": "Tiefling",
            "background": "Charlatan",
            "dnd_edition": EDITION_2014,
            "stats": {"STR": 8, "DEX": 14, "CON": 16, "INT": 10, "WIS": 12, "CHA": 20},
            "weapons": [
                {"name": "Longsword", "damage_dice": "1d8", "damage_type": "slashing"},
                {"name": "Greatsword", "damage_dice": "2d6", "properties": "Heavy, Two-Handed"},
            ],
        }
    )
    ls14 = next(w for w in hexblade["weapons"] if w["name"] == "Longsword")
    gs14 = next(w for w in hexblade["weapons"] if w["name"] == "Greatsword")
    assert ls14["proficient"] is True
    assert ls14["attack_bonus"] == "+10"
    assert ls14["damage_bonus"] == "+5"
    # Without Pact of the Blade, Two-Handed Greatsword uses STR (-1) + PB (+5) = +4
    assert gs14["attack_bonus"] == "+4"

    bladelock24 = process_character_update(
        {
            "char_id": "blade24",
            "char_name": "Blade",
            "char_class": "Warlock",
            "subclass": "Fiend Patron",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Fiend Patron"}],
            "race": "Tiefling",
            "background": "Charlatan",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 13, "CON": 16, "INT": 10, "WIS": 12, "CHA": 20},
            "features_traits": [
                {
                    "name": "Pact of the Blade",
                    "description": "Use CHA for Pact Weapon attacks.",
                    "source": "Class",
                },
                {
                    "name": "Witch Sight",
                    "description": "You have Truesight with a range of 30 feet.",
                    "source": "Class",
                },
            ],
            "weapons": [
                {
                    "name": "Longsword (Pact Weapon)",
                    "damage_dice": "1d8",
                    "damage_type": "slashing",
                },
            ],
        }
    )
    ls24 = bladelock24["weapons"][0]
    assert ls24["proficient"] is True
    assert ls24["attack_bonus"] == "+10"
    assert ls24["damage_bonus"] == "+5"
    assert "Truesight 30 ft." in bladelock24["senses"]


def test_direct_l15_manual_forge_chosen_feats_chosen_spells_and_class_choices():
    """Direct L15 enrich-manual handles chosen_class_choices (no 500), chosen_feats stat/HP bumps, and Armor of Agathys L1 bucketing."""
    mdb = mongomock.MongoClient()["audit_direct_l15"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=None):
            resp = client.post(
                "/api/v1/forge/enrich-manual",
                json={
                    "target_level": 15,
                    "race": "Tiefling",
                    "char_class": "Warlock",
                    "background": "Charlatan",
                    "subclass": "Fiend Patron",
                    "name": "DirectBlade",
                    "base_stats": {"STR": 8, "DEX": 13, "CON": 15, "INT": 10, "WIS": 12, "CHA": 17},
                    "skill_proficiencies": [
                        "Arcana",
                        "Intimidation",
                        "Deception",
                        "Sleight of Hand",
                    ],
                    "edition": EDITION_2024,
                    "auto_spells": False,
                    "auto_feats": False,
                    "chosen_spells": ["Eldritch Blast", "Armor of Agathys", "Hex"],
                    "chosen_feats": ["Skilled", "War Caster", "Resilient (CON)", "+2 CHA"],
                    "chosen_class_choices": ["Pact of the Blade", "Witch Sight"],
                },
            )
            assert resp.status_code == 200, resp.text
            hero = resp.json()
            assert hero["stats"]["CHA"] == 20
            assert hero["stats"]["CON"] == 16
            assert hero["hp_max"] == 123
            assert "CON" in hero["saving_throws"]
            assert "Armor of Agathys" in hero["spells"]["level_1"]
            assert "Armor of Agathys" not in hero["spells"].get("cantrips", [])
            assert "Eldritch Blast" not in hero["prepared_spells"]
            assert "Truesight 30 ft." in hero["senses"]
            assert "Fire" in hero["damage_resistances"]
            assert any(a["type"] == "ASI" and "+2 CHA" in a["name"] for a in hero["advancements"])
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_2024_warlock_subclass_resources_tiefling_lineages_and_validator_cap_notice():
    """Verify 2024 Archfey/Celestial resources, Abyssal/Chthonic Tiefling resistances, and validator prepared-spell cap notice."""
    archfey = process_character_update(
        {
            "char_id": "arch24",
            "char_name": "Fey",
            "char_class": "Warlock",
            "subclass": "Archfey Patron",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Archfey Patron"}],
            "race": "Tiefling (Abyssal)",
            "background": "Charlatan",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
        }
    )
    arch_res = {r["name"]: r["max"] for r in archfey["class_resources"]}
    assert arch_res["Steps of the Fey"] == 5
    assert arch_res["Contact Patron"] == 1
    assert arch_res["Mystic Arcanum (8th-Level)"] == 1
    assert archfey["damage_resistances"] == ["Poison"]

    celestial = process_character_update(
        {
            "char_id": "cel24",
            "char_name": "Cel",
            "char_class": "Warlock",
            "subclass": "Celestial Patron",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Celestial Patron"}],
            "race": "Tiefling (Chthonic)",
            "background": "Acolyte",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
        }
    )
    cel_res = {r["name"]: r["max"] for r in celestial["class_resources"]}
    assert cel_res["Healing Light (d6s)"] == 16  # 1 + Warlock level (15)
    assert celestial["damage_resistances"] == ["Necrotic"]

    # Validator surfaces a notice when prepared_spells exceed max_prepared_spells
    over_prep = dict(celestial)
    over_prep["prepared_spells"] = [f"Spell {i}" for i in range(20)]
    notices = collect_build_suggestions(over_prep)
    assert any("exceed your maximum prepared spell limit" in n for n in notices)


def test_direct_l15_2024_college_of_dance_bard_stays_unarmored_after_sync():
    """Direct L15 2024 College of Dance Bard keeps Leather Armor unequipped after sync_character_stats() (AC 18, not 14)."""
    mdb = mongomock.MongoClient()["audit_direct_dance"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=None):
            resp = client.post(
                "/api/v1/forge/enrich-manual",
                json={
                    "target_level": 15,
                    "race": "Human",
                    "char_class": "Bard",
                    "background": "Entertainer",
                    "subclass": "College of Dance",
                    "name": "Dancer15",
                    "base_stats": {"STR": 8, "DEX": 16, "CON": 14, "INT": 10, "WIS": 10, "CHA": 20},
                    "skill_proficiencies": ["Acrobatics", "Performance", "Persuasion", "Deception"],
                    "edition": EDITION_2024,
                    "auto_spells": True,
                    "auto_feats": False,
                },
            )
            assert resp.status_code == 200, resp.text
            hero = resp.json()
            leather = [
                e
                for e in hero.get("equipment", [])
                if str(e.get("name") or "").strip().lower() in ("leather armor", "leather")
            ]
            assert leather and all(not e.get("equipped") for e in leather)
            assert hero["armor_class"] == 18  # 10 + DEX(3) + CHA(5)
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_2024_manual_forge_asi_feat_names_and_level_budget():
    """2024 'Ability Score Improvement' entries apply full +2, honor explicit stats, avoid Feat traits, and obey level budget."""
    mdb = mongomock.MongoClient()["audit_manual_asi"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=None):
            resp = client.post(
                "/api/v1/forge/enrich-manual",
                json={
                    "target_level": 12,
                    "race": "Human",
                    "char_class": "Warlock",
                    "background": "Charlatan",
                    "subclass": "Fiend Patron",
                    "name": "AsiLock",
                    "base_stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
                    "skill_proficiencies": ["Arcana", "Deception"],
                    "edition": EDITION_2024,
                    "auto_spells": False,
                    "auto_feats": False,
                    "chosen_feats": [
                        "Ability Score Improvement (+2 CHA)",
                        "Ability Score Improvement (+1 STR, +1 CON)",
                        "Ability Score Improvement",
                    ],
                },
            )
            assert resp.status_code == 200, resp.text
            hero = resp.json()
            assert hero["stats"]["CHA"] == 20  # 16 +2 (first) +2 (bare third via priority)
            assert hero["stats"]["STR"] == 9  # 8 +1
            assert hero["stats"]["CON"] == 15  # 14 +1
            asi_advs = [a for a in hero["advancements"] if a["type"] == "ASI"]
            assert len(asi_advs) == 3
            assert not any(
                "ability score improvement" in str(f.get("name") or "").lower()
                and (
                    str(f.get("source") or "").lower() == "feat"
                    or str(f.get("name") or "").lower().startswith("feat:")
                )
                for f in hero["features_traits"]
            )

            # L1 character cannot apply ASI entries via chosen_feats
            resp_l1 = client.post(
                "/api/v1/forge/enrich-manual",
                json={
                    "target_level": 1,
                    "race": "Human",
                    "char_class": "Fighter",
                    "background": "Soldier",
                    "name": "Lvl1Guard",
                    "base_stats": {"STR": 15, "DEX": 14, "CON": 14, "INT": 8, "WIS": 10, "CHA": 10},
                    "skill_proficiencies": ["Athletics", "Intimidation"],
                    "edition": EDITION_2024,
                    "auto_spells": False,
                    "auto_feats": False,
                    "chosen_feats": ["+2 STR", "Ability Score Improvement (+2 DEX)"],
                },
            )
            assert resp_l1.status_code == 200, resp_l1.text
            hero_l1 = resp_l1.json()
            assert hero_l1["stats"]["STR"] == 15
            assert hero_l1["stats"]["DEX"] == 14
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_subclasses_index_constants_and_subclass_files_parity():
    """subclasses.json, SUBCLASSES_2024 constants, and data/rules/subclasses/{2014,2024}/*.json stay 100% synced."""
    import json
    from pathlib import Path

    from backend.core.constants import SUBCLASSES_2024

    root = Path(__file__).resolve().parent.parent / "data" / "rules"
    sub_index = json.loads((root / "subclasses.json").read_text(encoding="utf-8"))
    for ed_key, folder in [("2014 Edition", "2014"), ("2024 Edition", "2024")]:
        for cls_name, listed in sub_index[ed_key].items():
            sub_file = root / "subclasses" / folder / f"{cls_name.lower()}.json"
            assert sub_file.exists(), f"Missing subclass file {sub_file}"
            file_subs = set(
                (json.loads(sub_file.read_text(encoding="utf-8")).get("subclasses") or {}).keys()
            )
            assert set(listed) == file_subs, (
                f"Mismatch for {ed_key} {cls_name}: {set(listed) ^ file_subs}"
            )
            if ed_key == "2024 Edition":
                assert set(SUBCLASSES_2024[cls_name]) == file_subs
    assert "Horizon Walker" in sub_index["2024 Edition"]["Ranger"]
    assert "Horizon Walker" in SUBCLASSES_2024["Ranger"]


def test_tiefling_lineage_isolation_witch_sight_edition_and_mystic_arcanum_pdf():
    """Tiefling lineage resists unrelated feature lore, 2014 vs 2024 Witch Sight differs, and Mystic Arcanum checks PDF boxes."""
    from backend.utils.pdf_exporter import PDFMappingProvider

    chthonic_with_infernal = process_character_update(
        {
            "char_id": "tief_chth",
            "char_name": "Nyx",
            "char_class": "Warlock",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Fiend Patron"}],
            "race": "Tiefling (Chthonic)",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
            "features_traits": [
                {"name": "Infernal Calling", "description": "Summon a devil.", "source": "Spell"},
            ],
        }
    )
    assert chthonic_with_infernal["damage_resistances"] == ["Necrotic"]

    default_with_abyssal_lore = process_character_update(
        {
            "char_id": "tief_def",
            "char_name": "Ignis",
            "char_class": "Warlock",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Fiend Patron"}],
            "race": "Tiefling",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
            "features_traits": [
                {
                    "name": "Demon Scholar",
                    "description": "You speak Abyssal and know demon lore.",
                    "source": "Background",
                },
            ],
        }
    )
    assert default_with_abyssal_lore["damage_resistances"] == ["Fire"]

    # 2014 Witch Sight vs 2024 Witch Sight
    lock14_ws = process_character_update(
        {
            "char_id": "ws14",
            "char_name": "Seer14",
            "char_class": "Warlock",
            "char_level": 15,
            "dnd_edition": EDITION_2014,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
            "features_traits": [
                {"name": "Witch Sight", "description": "See true form within 30 ft."}
            ],
        }
    )
    assert "Witch Sight 30 ft. (True Form)" in lock14_ws["senses"]
    assert "Truesight 30 ft." not in lock14_ws["senses"]

    # Warlock Mystic Arcanum L6-L8 checkboxes export as "Yes" in PDF mapping even when omitted from prepared_spells
    arcanum_lock = process_character_update(
        {
            "char_id": "arc_pdf",
            "char_name": "ArcanumLock",
            "char_class": "Warlock",
            "subclass": "Fiend Patron",
            "char_level": 15,
            "classes": [{"class_name": "Warlock", "level": 15, "subclass": "Fiend Patron"}],
            "race": "Human",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
            "spells": {
                "cantrips": ["Eldritch Blast"],
                "level_1": ["Hex"],
                "level_6": ["True Seeing"],
                "level_7": ["Forcecage"],
            },
            "prepared_spells": ["Hex"],
        }
    )
    mp = PDFMappingProvider("standard_2024")
    fields = mp.get_field_data(arcanum_lock)
    spell_checks = mp.mapping.get("spell_checks", {})
    l6_keys = mp.mapping.get("spells", {}).get("level_6", [])
    assert l6_keys and fields.get(l6_keys[0]) == "True Seeing"
    cb_key = spell_checks.get(l6_keys[0])
    assert cb_key and fields.get(cb_key) == "Yes"


def test_college_of_dance_l3_level_up_respects_equipped_shield_and_prep_cap_asi_order():
    """2024 College of Dance L3 does not drop Leather Armor when holding a Shield, and level-up applies ASI before spell prep cap."""
    mdb = mongomock.MongoClient()["audit_dance_and_prep_order"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        # 1. Fighter 1 / Bard 2 -> Bard 3 with Leather Armor + Shield keeps Leather Armor equipped (AC 15, not 14)
        fb_doc = process_character_update(
            {
                "char_id": "fb_dance",
                "owner_id": "audit_26_user",
                "char_name": "ShieldDancer",
                "char_class": "Fighter",
                "char_level": 3,
                "classes": [
                    {"class_name": "Fighter", "level": 1},
                    {"class_name": "Bard", "level": 2},
                ],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 10, "WIS": 10, "CHA": 16},
                "equipment": [
                    {"name": "Leather Armor", "equipped": True},
                    {"name": "Shield", "equipped": True},
                ],
                "version": 1,
            }
        )
        assert fb_doc["armor_class"] == 15  # 11 + DEX(2) + Shield(2)
        mdb["characters"].insert_one(dict(fb_doc))
        ana = client.post(
            "/api/v1/forge/level-up-analysis",
            json={"character": fb_doc, "user_choices": {"level_up_class": "Bard"}},
        )
        assert ana.status_code == 200, ana.text
        ana_body = ana.json()
        choices = {"level_up_class": "Bard"}
        for idx, ch in enumerate(ana_body.get("choices_required") or []):
            t = ch.get("type")
            opts = ch.get("options") or []
            if t == "subclass":
                choices[f"subclass_{idx}"] = "College of Dance"
            elif t == "spell" and opts:
                choices[f"spell_{idx}"] = opts[0]
            elif t == "expertise" and opts:
                choices[f"expertise_{idx}"] = opts[idx % len(opts)]
        applied = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "fb_dance", "analysis": ana_body, "user_choices": choices},
        )
        assert applied.status_code == 200, applied.text
        updated_fb = applied.json()
        leather_eq = next(
            e
            for e in updated_fb["equipment"]
            if str(e.get("name") or "").lower() == "leather armor"
        )
        assert leather_eq["equipped"] is True
        assert updated_fb["armor_class"] == 15

        # 2. 2014 Cleric L3->L4: spell key listed BEFORE feat (+2 WIS) key in user_choices still uses post-ASI prep cap (7)
        cleric3 = process_character_update(
            {
                "char_id": "cleric_order",
                "owner_id": "audit_26_user",
                "char_name": "OrderCleric",
                "char_class": "Cleric",
                "subclass": "Life Domain",
                "char_level": 3,
                "classes": [{"class_name": "Cleric", "level": 3, "subclass": "Life Domain"}],
                "race": "Human",
                "background": "Acolyte",
                "dnd_edition": EDITION_2014,
                "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
                "spells": {
                    "cantrips": ["Sacred Flame", "Guidance", "Thaumaturgy"],
                    "level_1": [
                        "Bless",
                        "Cure Wounds",
                        "Guiding Bolt",
                        "Healing Word",
                        "Shield of Faith",
                        "Command",
                    ],
                    "level_2": ["Lesser Restoration", "Spiritual Weapon", "Aid", "Hold Person"],
                },
                # 6 manual prepared spells (Bless, Cure Wounds, Lesser Restoration, Spiritual Weapon are Life Domain always-prepared)
                "prepared_spells": [
                    "Guiding Bolt",
                    "Healing Word",
                    "Shield of Faith",
                    "Command",
                    "Aid",
                    "Hold Person",
                ],
                "version": 1,
            }
        )
        mdb["characters"].insert_one(dict(cleric3))
        ana_c = client.post(
            "/api/v1/forge/level-up-analysis",
            json={"character": cleric3, "user_choices": {"level_up_class": "Cleric"}},
        )
        assert ana_c.status_code == 200, ana_c.text
        ana_c_body = ana_c.json()
        # Intentionally place spell choice BEFORE feat choice in dict order; at L4 with WIS 16->18,
        # pre-ASI cap is 4+3=7 vs post-ASI cap is 4+4=8. Adding a 7th spell & verifying WIS=18 + cap=8 works.
        # Add 1 more manual spell so pre-ASI cap (7) is already full before ASI raises cap to 8!
        mdb["characters"].update_one(
            {"char_id": "cleric_order"},
            {"$push": {"spells.level_1": "Detect Magic", "prepared_spells": "Detect Magic"}},
        )
        user_ch_ordered = {"level_up_class": "Cleric"}
        spell_idx = next(
            i
            for i, c in enumerate(ana_c_body["choices_required"])
            if c["type"] == "spell" and "Cantrip" not in c["label"]
        )
        cantrip_idx = next(
            i
            for i, c in enumerate(ana_c_body["choices_required"])
            if c["type"] == "spell" and "Cantrip" in c["label"]
        )
        feat_idx = next(
            i for i, c in enumerate(ana_c_body["choices_required"]) if c["type"] == "feat"
        )
        # Put spell BEFORE feat in payload.user_choices!
        picked_spell = next(
            s for s in ana_c_body["choices_required"][spell_idx]["options"] if s != "Detect Magic"
        )
        user_ch_ordered[f"spell_{spell_idx}"] = picked_spell
        user_ch_ordered[f"spell_{cantrip_idx}"] = ana_c_body["choices_required"][cantrip_idx][
            "options"
        ][0]
        user_ch_ordered[f"feat_{feat_idx}"] = "+2 to one Stat"
        user_ch_ordered[f"feat_stat1_{feat_idx}"] = "WIS"

        app_c = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "cleric_order",
                "analysis": ana_c_body,
                "user_choices": user_ch_ordered,
            },
        )
        assert app_c.status_code == 200, app_c.text
        cleric4 = app_c.json()
        assert cleric4["stats"]["WIS"] == 18
        assert cleric4["max_prepared_spells"] == 8
        assert picked_spell in cleric4["prepared_spells"]
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_unified_lineage_resolver_manual_forge_milestone_cap_and_dance_magic_armor():
    """Verify lineage consistency (resistance == spells), shared ASI/General Feat milestone cap, zero-op ASI skip, and +2 armor on Dance Bard."""
    from backend.repositories.rules_repository import RulesRepository
    from backend.services.condition_rules import compute_damage_defense_state
    from backend.services.forge.manual_forge import forge_character_manual
    from backend.services.rules_service import inject_unlocked_innate_and_base_always_spells
    from backend.services.stats.spellcasting import collect_always_prepared_spells
    from backend.services.stats_service import sync_character_stats

    repo = RulesRepository()

    # 1. Unified 2024 Tiefling lineage: unrelated Feat/Language mentioning "Abyssal" must NOT split resistance vs spells
    tief = {
        "char_name": "Malakor",
        "char_class": "Warlock",
        "char_level": 5,
        "race": "Tiefling",
        "dnd_edition": EDITION_2024,
        "spells": {},
        "prepared_spells": [],
        "features_traits": [
            {
                "name": "Fiendish Legacy",
                "description": "You have a Fiendish Legacy.",
                "source": "Race",
            },
            {"name": "Languages", "description": "You speak Common and Abyssal.", "source": "Race"},
            {"name": "Abyssal Ward", "description": "Ward against demons.", "source": "Feat"},
        ],
    }
    res_list, *_ = compute_damage_defense_state(tief, None, EDITION_2024)
    always_sp = collect_always_prepared_spells(tief, [], "Warlock", None, 5, EDITION_2024, repo)
    inject_unlocked_innate_and_base_always_spells(tief, EDITION_2024, repo=repo)
    assert "Fire" in res_list and "Poison" not in res_list
    assert set(always_sp) == {"Hellish Rebuke", "Darkness"}
    assert "Fire Bolt" in (tief["spells"].get("cantrips") or [])
    assert "Poison Spray" not in (tief["spells"].get("cantrips") or [])

    # Explicit Chthonic Fiendish Legacy aligns resistance + spells identically across all 3 modules
    tief_chthonic = {
        "char_name": "Vex",
        "char_class": "Warlock",
        "char_level": 5,
        "race": "Tiefling",
        "dnd_edition": EDITION_2024,
        "spells": {},
        "prepared_spells": [],
        "features_traits": [
            {
                "name": "Fiendish Legacy (Chthonic)",
                "description": "Chthonic lineage.",
                "source": "Race",
            },
            {"name": "Infernal Calling", "description": "Unrelated spell note.", "source": "Spell"},
        ],
    }
    res_c, *_ = compute_damage_defense_state(tief_chthonic, None, EDITION_2024)
    always_c = collect_always_prepared_spells(
        tief_chthonic, [], "Warlock", None, 5, EDITION_2024, repo
    )
    inject_unlocked_innate_and_base_always_spells(tief_chthonic, EDITION_2024, repo=repo)
    assert "Necrotic" in res_c and "Fire" not in res_c
    assert set(always_c) == {"False Life", "Ray of Enfeeblement"}
    assert "Chill Touch" in (tief_chthonic["spells"].get("cantrips") or [])

    # 2. Direct L15 manual_forge enforces shared ASI + General Feat milestone budget & skips zero-delta ASI at 20
    common = dict(alignment="Neutral", gender="M", name="Test", saving_throws=[], concept="audit")
    with patch("backend.services.forge.manual_forge.generate_ai_json", return_value={}):
        wiz15 = forge_character_manual(
            target_level=15,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 15, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=[
                "Alert",  # Origin feat -> level 1, free
                "War Caster",  # General feat -> slot 1 (level 4)
                "Resilient (CON)",  # General feat -> slot 2 (level 8)
                "Fey Touched (INT)",  # General feat -> slot 3 (level 12)
                "+2 INT",  # Exceeds 3 milestone slots -> skipped
                "+2 DEX",  # Exceeds 3 milestone slots -> skipped
            ],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        advs = [(a["type"], a["level"], a["name"]) for a in wiz15["advancements"]]
        assert not any(t == "ASI" for t, _, _ in advs)
        assert ("Feat", 1, "Alert") in advs
        assert ("Feat", 4, "War Caster") in advs
        assert ("Feat", 8, "Resilient") in advs
        assert ("Feat", 12, "Fey Touched (INT)") in advs
        assert wiz15["stats"]["DEX"] == 14  # Blocked extra +2 DEX ASI

        # 2014 Variant Human L4 gets 2 milestones (L1 bonus feat + L4 ASI)
        vhum4 = forge_character_manual(
            target_level=4,
            race="Variant Human",
            char_class="Fighter",
            background="Soldier",
            subclass="Champion",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            skill_proficiencies=["Athletics", "Perception"],
            spell_ability="",
            chosen_feats=["Polearm Master", "+2 STR"],
            auto_spells=False,
            auto_feats=False,
            edition=EDITION_2014,
            **common,
        )
        assert vhum4["stats"]["STR"] == 18
        assert ("Feat", 1, "Polearm Master") in [
            (a["type"], a["level"], a["name"]) for a in vhum4["advancements"]
        ]
        assert ("ASI", 4, "+2 STR") in [
            (a["type"], a["level"], a["name"]) for a in vhum4["advancements"]
        ]

        # Already-capped stat (+2 INT when INT == 20) must not log phantom ASI advancement
        wiz4_cap = forge_character_manual(
            target_level=4,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 20, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["+2 INT"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert wiz4_cap["stats"]["INT"] == 20
        assert not any(a["type"] == "ASI" for a in wiz4_cap["advancements"])

    # 3. 2024 College of Dance Bard with +2 Leather Armor (13 + DEX) vs CHA +2 (12 + DEX) equips +2 armor
    dance_bard = {
        "char_name": "Lyra",
        "char_class": "Bard",
        "subclass": "College of Dance",
        "char_level": 3,
        "classes": [{"class_name": "Bard", "level": 3, "subclass": "College of Dance"}],
        "dnd_edition": EDITION_2024,
        "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 14},
        "equipment": [{"name": "Leather Armor +2", "equipped": False}],
        "features_traits": [{"name": "Dazzling Footwork", "source": "Subclass"}],
    }
    synced_dance = sync_character_stats(dance_bard)
    assert synced_dance["equipment"][0]["equipped"] is True
    assert synced_dance["armor_class"] == 15  # 11 + 2 magic + 2 DEX > 10 + 2 DEX + 2 CHA (14)


def test_manual_forge_milestone_queue_variant_human_symmetric_cap_and_epic_boon_order():
    """Verify 2014 Variant Human L1 feat-only slot, symmetric ASI/General Feat cap, and L19 Epic Boon slot allocation."""
    from backend.services.forge.manual_forge import forge_character_manual

    common = dict(alignment="Neutral", gender="M", name="EdgeQA", saving_throws=[], concept="audit")
    with patch("backend.services.forge.manual_forge.generate_ai_json", return_value={}):
        # Edge Case 1a: 2014 Variant Human L1 cannot spend racial bonus feat slot on an ASI
        vh1 = forge_character_manual(
            target_level=1,
            race="Variant Human",
            char_class="Fighter",
            background="Soldier",
            subclass="",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            skill_proficiencies=["Athletics", "Perception"],
            spell_ability="",
            chosen_feats=["+2 STR"],
            auto_spells=False,
            auto_feats=False,
            edition=EDITION_2014,
            **common,
        )
        assert vh1["stats"]["STR"] == 16
        assert vh1["advancements"] == []

        # Edge Case 1b: 2014 Variant Human L4 reversed order ["+2 STR", "Polearm Master"] -> Feat@1, ASI@4 (chronological)
        vh4_rev = forge_character_manual(
            target_level=4,
            race="Variant Human",
            char_class="Fighter",
            background="Soldier",
            subclass="Champion",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            skill_proficiencies=["Athletics", "Perception"],
            spell_ability="",
            chosen_feats=["+2 STR", "Polearm Master"],
            auto_spells=False,
            auto_feats=False,
            edition=EDITION_2014,
            **common,
        )
        assert vh4_rev["stats"]["STR"] == 18
        assert [(a["type"], a["level"], a["name"]) for a in vh4_rev["advancements"]] == [
            ("Feat", 1, "Polearm Master"),
            ("ASI", 4, "+2 STR"),
        ]

        # Edge Case 1c: 2014 Variant Human L4 ["+2 STR", "+2 CON"] allows only 1 ASI (L4); cannot convert L1 feat to 2nd ASI
        vh4_dbl = forge_character_manual(
            target_level=4,
            race="Variant Human",
            char_class="Fighter",
            background="Soldier",
            subclass="Champion",
            base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            skill_proficiencies=["Athletics", "Perception"],
            spell_ability="",
            chosen_feats=["+2 STR", "+2 CON"],
            auto_spells=False,
            auto_feats=False,
            edition=EDITION_2014,
            **common,
        )
        assert vh4_dbl["stats"]["STR"] == 18
        assert vh4_dbl["stats"]["CON"] == 14
        assert [(a["type"], a["level"], a["name"]) for a in vh4_dbl["advancements"]] == [
            ("ASI", 4, "+2 STR"),
        ]

        # Edge Case 2a: 2024 L15 Wizard with ASIs first symmetrically caps overflow General Feats (no extra stat/save grants)
        wiz15_asi_first = forge_character_manual(
            target_level=15,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 15, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "+2 INT", "+2 CON", "+2 DEX", "War Caster", "Resilient (CON)"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in wiz15_asi_first["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("ASI", 4, "+2 INT"),
            ("ASI", 8, "+2 CON"),
            ("ASI", 12, "+2 DEX"),
        ]
        assert wiz15_asi_first["stats"]["INT"] == 17  # War Caster +1 INT blocked
        assert wiz15_asi_first["stats"]["CON"] == 16  # Resilient +1 CON blocked
        assert "CON" not in wiz15_asi_first["saving_throws"]

        # Edge Case 2b: 2024 L3 non-VH skips General Feats while preserving Origin Feats
        wiz3 = forge_character_manual(
            target_level=3,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "War Caster"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in wiz3["advancements"]] == [
            ("Feat", 1, "Alert"),
        ]
        assert wiz3["stats"]["INT"] == 16

        # Edge Case 3a: 2024 L19 Wizard with Epic Boon listed FIRST consumes L19 specifically -> L4/8/12/16/19 clean
        wiz19_boon_first = forge_character_manual(
            target_level=19,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=[
                "Boon of Fortitude",
                "+2 INT",
                "+2 CON",
                "War Caster",
                "Sentinel",
                "Boon of Speed",  # 2nd Epic Boon beyond single L19 slot -> skipped
            ],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in wiz19_boon_first["advancements"]] == [
            ("ASI", 4, "+2 INT"),
            ("ASI", 8, "+2 CON"),
            ("Feat", 12, "War Caster"),
            ("Feat", 16, "Sentinel"),
            ("Feat", 19, "Boon of Fortitude"),
        ]

        # Edge Case 3b: 2024 L15 Wizard cannot select an Epic Boon below Level 19
        wiz15_boon = forge_character_manual(
            target_level=15,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Boon of Fortitude", "+2 INT"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in wiz15_boon["advancements"]] == [
            ("ASI", 4, "+2 INT"),
        ]

        # P0 regression: 2024 L1 Elf capped at 1 Origin Feat (cannot stack 5 Origin Feats + Tough HP at L1)
        elf1_origin_spam = forge_character_manual(
            target_level=1,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "Tough", "Lucky", "Musician", "Healer"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in elf1_origin_spam["advancements"]] == [
            ("Feat", 1, "Alert"),
        ]
        assert elf1_origin_spam["hp_max"] == 8  # 6 + 2 CON (no Tough +2 HP)

        # P0 regression: 2024 L1 Human allows 2 Origin Feats (Versatile), blocks 3rd
        hum1_origin = forge_character_manual(
            target_level=1,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "Tough", "Lucky"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in hum1_origin["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 1, "Tough"),
        ]

        # P0 regression: 2024 L4 Elf 2nd Origin Feat overflows into L4 milestone slot (blocking War Caster)
        elf4_overflow = forge_character_manual(
            target_level=4,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "Tough", "War Caster"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in elf4_overflow["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 4, "Tough"),
        ]

        # P1 regression: default auto_feats=True injects missing L1 Background + Versatile Origin Feats
        # even when user explicitly chose a Level 4 General Feat, and sorts advancements chronologically.
        hum4_auto = forge_character_manual(
            target_level=4,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["War Caster"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        adv_levels = [int(a.get("level") or 0) for a in hum4_auto["advancements"]]
        assert adv_levels == sorted(adv_levels)
        assert adv_levels == [1, 1, 4]
        assert hum4_auto["advancements"][-1]["name"] == "War Caster"

        # 2024 L4 Elf choosing only L4 General Feat with auto_feats=True still gets L1 Background Origin Feat
        elf4_auto = forge_character_manual(
            target_level=4,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["War Caster"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in elf4_auto["advancements"]] == [
            ("Feat", 1, "Magic Initiate (Wizard)"),
            ("Feat", 4, "War Caster"),
        ]

        # 2024 L4 Human choosing Background Origin Feat + General Feat gets Versatile 2nd Origin Feat without duplicating Magic Initiate
        hum4_no_dup = forge_character_manual(
            target_level=4,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Magic Initiate", "War Caster"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in hum4_no_dup["advancements"]] == [
            ("Feat", 1, "Magic Initiate"),
            ("Feat", 1, "Skilled"),
            ("Feat", 4, "War Caster"),
        ]
        mi_traits = [
            f
            for f in hum4_no_dup["features_traits"]
            if "magic initiate" in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
        ]
        assert len(mi_traits) == 1

        # 2024 L1 Elf Warlock with Lessons of the First Ones allows 2 Origin Feats, blocks 3rd
        warlock1_lessons = forge_character_manual(
            target_level=1,
            race="Elf",
            char_class="Warlock",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
            skill_proficiencies=["Arcana", "Deception"],
            spell_ability="CHA",
            chosen_feats=["Alert", "Tough", "Lucky"],
            chosen_class_choices=["Lessons of the First Ones"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Eldritch Blast", "Hex"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in warlock1_lessons["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 1, "Tough"),
        ]

        # Major #2: Epic Boon stat increases apply after L1-L18 ASIs/General Feats regardless of input order
        for init_int, feats_boon_first, feats_boon_last in [
            (
                17,
                ["Boon of Fortitude", "+2 INT", "War Caster"],
                ["+2 INT", "War Caster", "Boon of Fortitude"],
            ),
            (18, ["Boon of Fortitude", "+2 INT"], ["+2 INT", "Boon of Fortitude"]),
            (19, ["Boon of Fortitude", "+2 INT"], ["+2 INT", "Boon of Fortitude"]),
        ]:
            boon_first = forge_character_manual(
                target_level=19,
                race="Elf",
                char_class="Wizard",
                background="Sage",
                subclass="Evoker",
                base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": init_int, "WIS": 12, "CHA": 10},
                skill_proficiencies=["Arcana", "History"],
                spell_ability="INT",
                chosen_feats=feats_boon_first,
                auto_spells=False,
                auto_feats=False,
                chosen_spells=["Fire Bolt", "Shield"],
                edition=EDITION_2024,
                **common,
            )
            boon_last = forge_character_manual(
                target_level=19,
                race="Elf",
                char_class="Wizard",
                background="Sage",
                subclass="Evoker",
                base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": init_int, "WIS": 12, "CHA": 10},
                skill_proficiencies=["Arcana", "History"],
                spell_ability="INT",
                chosen_feats=feats_boon_last,
                auto_spells=False,
                auto_feats=False,
                chosen_spells=["Fire Bolt", "Shield"],
                edition=EDITION_2024,
                **common,
            )
            assert boon_first["stats"]["INT"] == 21
            assert boon_first["stats"] == boon_last["stats"]
            assert [(a["type"], a["level"], a["name"]) for a in boon_first["advancements"]] == [
                (a["type"], a["level"], a["name"]) for a in boon_last["advancements"]
            ]

        # Adequate #4: Duplicate non-repeatable feats do not double-apply stats or waste milestones; repeatable feats allowed
        dup_wc = forge_character_manual(
            target_level=8,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["War Caster", "War Caster"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert dup_wc["stats"]["INT"] == 17
        assert [(a["type"], a["level"], a["name"]) for a in dup_wc["advancements"]] == [
            ("Feat", 4, "War Caster"),
        ]

        dup_alert_auto = forge_character_manual(
            target_level=1,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "Alert"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in dup_alert_auto["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 1, "Magic Initiate (Wizard)"),
        ]

        rep_skilled = forge_character_manual(
            target_level=1,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Skilled", "Skilled"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in rep_skilled["advancements"]] == [
            ("Feat", 1, "Skilled"),
            ("Feat", 1, "Skilled"),
        ]

        # Adequate #6: auto_feats=True honors 2024 Warlock Lessons of the First Ones (Elf=2, Human=3) & 2014 Custom Lineage / VH L4 ASI-only
        warlock4_lessons_auto = forge_character_manual(
            target_level=4,
            race="Human",
            char_class="Warlock",
            background="Sage",
            subclass="Fiend",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
            skill_proficiencies=["Arcana", "Deception"],
            spell_ability="CHA",
            chosen_feats=["War Caster"],
            chosen_class_choices=["Lessons of the First Ones"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Eldritch Blast", "Hex"],
            edition=EDITION_2024,
            **common,
        )
        assert [int(a["level"]) for a in warlock4_lessons_auto["advancements"]] == [1, 1, 1, 4]
        assert len({a["name"] for a in warlock4_lessons_auto["advancements"]}) == 4

        for race_2014, asi_label in (
            ("Variant Human", "+2 STR"),
            ("Custom Lineage", "+1 STR +1 CON"),
            ("Variant Human", "+1 STR and +1 CON"),
            ("Custom Lineage", "Ability Score Improvement: +2 STR"),
        ):
            asi_only_2014 = forge_character_manual(
                target_level=4,
                race=race_2014,
                char_class="Fighter",
                background="Soldier",
                subclass="Champion",
                base_stats={"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                skill_proficiencies=["Athletics", "Perception"],
                spell_ability="",
                chosen_feats=[asi_label],
                auto_spells=False,
                auto_feats=True,
                edition=EDITION_2014,
                **common,
            )
            assert [(a["type"], a["level"]) for a in asi_only_2014["advancements"]] == [
                ("Feat", 1),
                ("ASI", 4),
            ]

    # Minor/Major: Homonym Species trait ('Lucky', sourced or sourceless) must NOT suppress Wayfarer 'Origin Feat: Lucky'
    from backend.services.rules_service import inject_mandatory_character_grants

    for species_lucky_trait in (
        {"name": "Lucky", "description": "Reroll natural 1s.", "source": "Species"},
        {
            "name": "Lucky",
            "description": "When you roll a 1 on the d20 for an attack roll, ability check, or saving throw, you can reroll the die.",
        },
    ):
        direct_half = inject_mandatory_character_grants(
            {
                "char_name": "Pip",
                "race": "Halfling",
                "char_class": "Rogue",
                "char_level": 1,
                "background": "Wayfarer",
                "stats": {"STR": 8, "DEX": 16, "CON": 14, "INT": 10, "WIS": 12, "CHA": 14},
                "features_traits": [dict(species_lucky_trait)],
                "advancements": [],
            },
            edition=EDITION_2024,
            is_forge=True,
            auto_feats=True,
            chosen_feats=[],
        )
        assert any(
            isinstance(f, dict)
            and str(f.get("name") or "").lower() == "origin feat: lucky"
            and str(f.get("source") or "") == "Feat"
            for f in direct_half["features_traits"]
        )

    halfling_ai = {
        "features_traits": [
            {"name": "Lucky", "description": "Reroll natural 1s.", "source": "Species"}
        ]
    }
    with patch("backend.services.forge.manual_forge.generate_ai_json", return_value=halfling_ai):
        half_wl_lessons = forge_character_manual(
            target_level=1,
            race="Halfling",
            char_class="Warlock",
            background="Wayfarer",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
            skill_proficiencies=["Arcana", "Deception"],
            spell_ability="CHA",
            chosen_feats=["Alert"],
            chosen_class_choices=["Lessons of the First Ones"],
            auto_spells=False,
            auto_feats=True,
            chosen_spells=["Eldritch Blast", "Hex"],
            edition=EDITION_2024,
            **common,
        )
        assert any(
            isinstance(f, dict)
            and str(f.get("name") or "").lower() == "origin feat: lucky"
            and str(f.get("source") or "") == "Feat"
            for f in half_wl_lessons["features_traits"]
        )
        assert [(a["type"], a["level"], a["name"]) for a in half_wl_lessons["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 1, "Lucky"),
        ]

    # Major: LLM-echoed 'Origin Feat: Tough' or rejected 'Boon of Fortitude' traits must NOT bypass caps / leak HP
    ai_echo_rejected = {
        "features_traits": [
            {"name": "Origin Feat: Tough", "description": "+2 HP per level.", "source": "Feat"},
            {"name": "Boon of Fortitude", "description": "+40 HP.", "source": "Feat"},
            {"name": "Boon of Speed", "description": "+30 ft speed."},
        ]
    }
    with patch(
        "backend.services.forge.manual_forge.generate_ai_json", return_value=ai_echo_rejected
    ):
        elf1_echo = forge_character_manual(
            target_level=1,
            race="Elf",
            char_class="Wizard",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Alert", "Tough", "Lucky"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert elf1_echo["hp_max"] == 8  # 6 + 2 CON (no leaked Tough +2 HP)
        assert not any(
            "tough" in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
            for f in elf1_echo["features_traits"]
        )

        wiz15_echo = forge_character_manual(
            target_level=15,
            race="Human",
            char_class="Wizard",
            background="Sage",
            subclass="Evoker",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            skill_proficiencies=["Arcana", "History"],
            spell_ability="INT",
            chosen_feats=["Boon of Fortitude", "+2 INT"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Fire Bolt", "Shield"],
            edition=EDITION_2024,
            **common,
        )
        assert wiz15_echo["hp_max"] == 92  # 6 + 14*4 + 15*2 (no leaked Boon of Fortitude +40 HP)
        assert not any(
            "boon of " in str((f.get("name") if isinstance(f, dict) else f) or "").lower()
            for f in wiz15_echo["features_traits"]
        )

        # Adequate: inject_mandatory_character_grants sorts advancements chronologically for direct/AI callers too
        unsorted_char = inject_mandatory_character_grants(
            {
                "char_name": "Chrono",
                "race": "Elf",
                "char_class": "Wizard",
                "char_level": 4,
                "background": "Sage",
                "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
                "features_traits": [],
                "advancements": [{"level": 4, "type": "Feat", "name": "War Caster"}],
            },
            edition=EDITION_2024,
            is_forge=True,
            auto_feats=True,
        )
        assert [int(a["level"]) for a in unsorted_char["advancements"]] == [1, 4]

    # Major #3: LLM hallucinating Lessons of the First Ones neither grants unauthorized Origin slots nor double-counts
    hallucinated_ai = {
        "features_traits": [
            {
                "name": "Eldritch Invocation: Lessons of the First Ones",
                "description": "Hallucinated",
            }
        ]
    }
    with patch(
        "backend.services.forge.manual_forge.generate_ai_json", return_value=hallucinated_ai
    ):
        no_lessons_wl = forge_character_manual(
            target_level=1,
            race="Elf",
            char_class="Warlock",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
            skill_proficiencies=["Arcana", "Deception"],
            spell_ability="CHA",
            chosen_feats=["Alert", "Tough"],
            chosen_class_choices=["Pact of the Blade"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Eldritch Blast", "Hex"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in no_lessons_wl["advancements"]] == [
            ("Feat", 1, "Alert"),
        ]

        valid_lessons_wl = forge_character_manual(
            target_level=1,
            race="Elf",
            char_class="Warlock",
            background="Sage",
            subclass="",
            base_stats={"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 16},
            skill_proficiencies=["Arcana", "Deception"],
            spell_ability="CHA",
            chosen_feats=["Alert", "Tough", "Lucky"],
            chosen_class_choices=["Lessons of the First Ones"],
            auto_spells=False,
            auto_feats=False,
            chosen_spells=["Eldritch Blast", "Hex"],
            edition=EDITION_2024,
            **common,
        )
        assert [(a["type"], a["level"], a["name"]) for a in valid_lessons_wl["advancements"]] == [
            ("Feat", 1, "Alert"),
            ("Feat", 1, "Tough"),
        ]
