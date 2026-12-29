"""Regression tests covering bugs found by live Level 1-20 QA agents (2014 & 2024)."""

import mongomock
from fastapi.testclient import TestClient

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.services.forge.level_up_analysis import analyze_level_up
from backend.services.forge.manual_forge import process_character_update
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
        "id": "qa_reg_user",
        "username": "qa_reg",
        "name": "QA Reg",
        "role": "player",
        "is_admin": False,
    }
    app.dependency_overrides[get_database] = lambda: _AsyncDB(mdb)
    return TestClient(app), orig_overrides, orig_limiter


def test_wizard_2024_scholar_expertise_apply_and_cantrip_not_prepared():
    """2024 Wizard Lv 2 emits expertise_1 (must apply 200) and never adds cantrips to prepared_spells."""
    mdb = mongomock.MongoClient()["qa_reg_wiz24"]
    wiz = process_character_update(
        {
            "char_id": "wiz24_test",
            "owner_id": "qa_reg_user",
            "char_name": "Lyra",
            "char_class": "Wizard",
            "char_level": 1,
            "classes": [{"class_name": "Wizard", "level": 1}],
            "race": "Elf",
            "background": "Sage",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            "skill_proficiencies": ["Arcana", "History", "Investigation"],
            "spells": {"cantrips": ["Fire Bolt"], "level_1": ["Magic Missile", "Shield"]},
            "prepared_spells": ["Magic Missile", "Shield"],
        }
    )
    mdb["characters"].insert_one(dict(wiz))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(wiz, {"level_up_class": "Wizard"})
        exp_choices = [
            c for c in analysis["choices_required"] if str(c["type"]).startswith("expertise")
        ]
        assert len(exp_choices) == 1
        # Only proficient academic skills offered
        assert set(exp_choices[0]["options"]) == {"Arcana", "History", "Investigation"}

        user_choices = {"level_up_class": "Wizard", "hp_method": "average"}
        for idx, ch in enumerate(analysis["choices_required"]):
            user_choices[f"{ch['type']}_{idx}"] = ch["options"][0]

        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "wiz24_test", "analysis": analysis, "user_choices": user_choices},
        )
        assert resp.status_code == 200, resp.text
        updated = resp.json()
        assert updated["char_level"] == 2
        assert "Arcana" in updated["skill_expertise"]
        assert "Fire Bolt" not in (updated.get("prepared_spells") or [])
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_rogue_2014_lv6_expertise_filters_proficient_and_applies():
    """2014 Rogue Lv 6 offers only proficient skills without existing expertise and applies both."""
    mdb = mongomock.MongoClient()["qa_reg_rog14"]
    rog = process_character_update(
        {
            "char_id": "rog14_test",
            "owner_id": "qa_reg_user",
            "char_name": "Vex",
            "char_class": "Rogue",
            "subclass": "Thief",
            "char_level": 5,
            "classes": [{"class_name": "Rogue", "level": 5, "subclass": "Thief"}],
            "race": "Halfling",
            "background": "Criminal",
            "dnd_edition": EDITION_2014,
            "stats": {"STR": 8, "DEX": 18, "CON": 14, "INT": 12, "WIS": 12, "CHA": 12},
            "skill_proficiencies": ["Stealth", "Acrobatics", "Perception", "Sleight of Hand"],
            "skill_expertise": ["Stealth"],
        }
    )
    mdb["characters"].insert_one(dict(rog))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(rog, {"level_up_class": "Rogue"})
        exp_choices = [
            c for c in analysis["choices_required"] if str(c["type"]).startswith("expertise")
        ]
        assert len(exp_choices) == 2
        for ch in exp_choices:
            assert "Animal Handling" not in ch["options"]
            assert "Stealth" not in ch["options"]
            assert set(ch["options"]) == {"Acrobatics", "Perception", "Sleight of Hand"}

        user_choices = {"level_up_class": "Rogue", "hp_method": "average"}
        for idx, ch in enumerate(analysis["choices_required"]):
            user_choices[f"{ch['type']}_{idx}"] = ch["options"][idx % len(ch["options"])]

        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "rog14_test", "analysis": analysis, "user_choices": user_choices},
        )
        assert resp.status_code == 200, resp.text
        updated = resp.json()
        assert updated["char_level"] == 6
        assert {"Stealth", "Acrobatics", "Perception"}.issubset(set(updated["skill_expertise"]))
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_asi_cap_20_rejected_for_both_editions_including_2024_lv19():
    """Generic +2 / +1+1 ASIs must reject stats already at 20 in both 2014 and 2024 Lv 19."""
    for edition, lvl, cid in [
        (EDITION_2014, 7, "asi_2014"),
        (EDITION_2024, 18, "asi_2024_lv19"),
    ]:
        mdb = mongomock.MongoClient()[f"qa_reg_{cid}"]
        hero = process_character_update(
            {
                "char_id": cid,
                "owner_id": "qa_reg_user",
                "char_name": "Hero",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": lvl,
                "classes": [{"class_name": "Fighter", "level": lvl, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": edition,
                "stats": {"STR": 20, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
            }
        )
        mdb["characters"].insert_one(dict(hero))
        client, orig_ov, orig_lim = _make_client(mdb)
        try:
            analysis = analyze_level_up(hero, {"level_up_class": "Fighter"})
            feat_idx = next(
                i for i, c in enumerate(analysis["choices_required"]) if c["type"] == "feat"
            )
            resp = client.post(
                "/api/v1/forge/level-up-apply",
                json={
                    "character_id": cid,
                    "analysis": analysis,
                    "user_choices": {
                        "level_up_class": "Fighter",
                        "hp_method": "average",
                        f"feat_{feat_idx}": "+2 to one Stat",
                        f"feat_stat1_{feat_idx}": "STR",
                    },
                },
            )
            assert resp.status_code == 400, (
                f"{edition}: expected 400, got {resp.status_code} {resp.text}"
            )
            assert "cap (20)" in resp.json()["detail"]
        finally:
            app.dependency_overrides = orig_ov
            limiter.enabled = orig_lim


def test_dwarf_2024_dwarven_toughness_applies_without_double_count():
    """2024 Dwarf gets +1 HP/level even when features_traits omits Dwarven Toughness, without double-counting."""
    d_without = process_character_update(
        {
            "char_id": "dwarf_a",
            "char_name": "Sera A",
            "char_class": "Cleric",
            "char_level": 1,
            "classes": [{"class_name": "Cleric", "level": 1}],
            "race": "Dwarf",
            "background": "Acolyte",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 16, "CHA": 12},
            "hp_max": None,
        }
    )
    assert d_without["hp_max"] == 11  # 8 + CON(2) + Dwarven Toughness(1)

    d_with = process_character_update(
        {
            "char_id": "dwarf_b",
            "char_name": "Sera B",
            "char_class": "Cleric",
            "char_level": 1,
            "classes": [{"class_name": "Cleric", "level": 1}],
            "race": "Dwarf",
            "background": "Acolyte",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 16, "CHA": 12},
            "features_traits": [{"name": "Dwarven Toughness", "description": "+1 HP per level"}],
            "hp_max": None,
        }
    )
    assert d_with["hp_max"] == 11  # No double counting


def test_multiclass_champion_and_bard_do_not_leak_from_total_char_level():
    """Remarkable Athlete (2014 Fighter 7+) & Jack of All Trades (Bard 2+) must use class level, not total level."""
    from backend.services.stats.skills_saves import has_jack_of_all_trades, has_remarkable_athlete

    fight5_wiz15 = {
        "char_class": "Fighter",
        "subclass": "Champion",
        "char_level": 20,
        "dnd_edition": EDITION_2014,
        "classes": [
            {"class_name": "Fighter", "level": 5, "subclass": "Champion"},
            {"class_name": "Wizard", "level": 15, "subclass": "School of Abjuration"},
        ],
    }
    assert has_remarkable_athlete(fight5_wiz15, EDITION_2014) is False
    # In 2024, Champion Remarkable Athlete unlocks at Fighter level 3
    assert has_remarkable_athlete(fight5_wiz15, EDITION_2024) is True

    bard1_fight5 = {
        "char_class": "Bard",
        "char_level": 6,
        "dnd_edition": EDITION_2014,
        "classes": [
            {"class_name": "Bard", "level": 1},
            {"class_name": "Fighter", "level": 5},
        ],
    }
    assert has_jack_of_all_trades(bard1_fight5) is False

    # Legacy single-class Fighter with subclass only at top-level still resolves Champion
    legacy_champ = {
        "char_class": "Fighter",
        "subclass": "Champion",
        "char_level": 7,
        "dnd_edition": EDITION_2014,
        "classes": [{"class_name": "Fighter", "level": 7}],
    }
    assert has_remarkable_athlete(legacy_champ, EDITION_2014) is True


def test_subclass_bonus_cantrip_not_added_to_prepared_spells():
    """2024 Aberrant Sorcery bonus cantrip Mind Sliver must go into spells.cantrips, NOT prepared_spells."""
    from backend.services.rules_service import grant_subclass_bonus_spells

    char = {
        "char_class": "Sorcerer",
        "subclass": "Aberrant Sorcery",
        "char_level": 3,
        "dnd_edition": EDITION_2024,
        "classes": [{"class_name": "Sorcerer", "level": 3, "subclass": "Aberrant Sorcery"}],
        "spells": {"cantrips": [], "level_1": []},
        "prepared_spells": [],
    }
    grant_subclass_bonus_spells(char, "Sorcerer", "Aberrant Sorcery", 3, EDITION_2024)
    assert "Mind Sliver" in char["spells"]["cantrips"]
    assert "Mind Sliver" not in char["prepared_spells"]


def test_wizard_lv4_cantrip_not_added_to_prepared_spells_on_apply():
    """Wizard Lv 3->4 grants a real cantrip choice; applying it must NOT add the cantrip to prepared_spells."""
    mdb = mongomock.MongoClient()["qa_reg_wiz_cantrip"]
    wiz = process_character_update(
        {
            "char_id": "wiz_lv3",
            "owner_id": "qa_reg_user",
            "char_name": "Lyra",
            "char_class": "Wizard",
            "subclass": "Abjurer",
            "char_level": 3,
            "classes": [{"class_name": "Wizard", "level": 3, "subclass": "Abjurer"}],
            "race": "Elf",
            "background": "Sage",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 16, "WIS": 12, "CHA": 10},
            "spells": {"cantrips": ["Fire Bolt"], "level_1": ["Shield", "Magic Missile"]},
            "prepared_spells": ["Shield", "Magic Missile"],
        }
    )
    mdb["characters"].insert_one(dict(wiz))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(wiz, {"level_up_class": "Wizard"})
        cantrip_idx = next(
            i for i, c in enumerate(analysis["choices_required"]) if "cantrip" in c["label"].lower()
        )
        chosen_cantrip = analysis["choices_required"][cantrip_idx]["options"][0]
        user_choices = {"level_up_class": "Wizard", "hp_method": "average"}
        for idx, ch in enumerate(analysis["choices_required"]):
            if ch["type"] == "feat":
                user_choices[f"feat_{idx}"] = "+2 to one Stat"
                user_choices[f"feat_stat1_{idx}"] = "INT"
            else:
                user_choices[f"{ch['type']}_{idx}"] = ch["options"][0]

        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "wiz_lv3", "analysis": analysis, "user_choices": user_choices},
        )
        assert resp.status_code == 200, resp.text
        updated = resp.json()
        assert chosen_cantrip in updated["spells"]["cantrips"]
        assert chosen_cantrip not in (updated.get("prepared_spells") or [])
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_asi_plus_one_two_stats_rejects_capped_20_in_both_editions():
    """+1 to two Stats must reject any stat already at 20 in both 2014 and 2024 Lv 19."""
    for edition, lvl, cid in [
        (EDITION_2014, 7, "asi11_2014"),
        (EDITION_2024, 18, "asi11_2024_lv19"),
    ]:
        mdb = mongomock.MongoClient()[f"qa_reg_{cid}"]
        hero = process_character_update(
            {
                "char_id": cid,
                "owner_id": "qa_reg_user",
                "char_name": "Hero",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": lvl,
                "classes": [{"class_name": "Fighter", "level": lvl, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": edition,
                "stats": {"STR": 20, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
            }
        )
        mdb["characters"].insert_one(dict(hero))
        client, orig_ov, orig_lim = _make_client(mdb)
        try:
            analysis = analyze_level_up(hero, {"level_up_class": "Fighter"})
            feat_idx = next(
                i for i, c in enumerate(analysis["choices_required"]) if c["type"] == "feat"
            )
            resp = client.post(
                "/api/v1/forge/level-up-apply",
                json={
                    "character_id": cid,
                    "analysis": analysis,
                    "user_choices": {
                        "level_up_class": "Fighter",
                        "hp_method": "average",
                        f"feat_{feat_idx}": "+1 to two Stats",
                        f"feat_stat1_{feat_idx}": "STR",
                        f"feat_stat2_{feat_idx}": "CON",
                    },
                },
            )
            assert resp.status_code == 400, f"{edition}: {resp.status_code} {resp.text}"
            assert "cap (20)" in resp.json()["detail"]
        finally:
            app.dependency_overrides = orig_ov
            limiter.enabled = orig_lim


def test_expertise_widens_single_skill_pool_and_rejects_duplicate_payload():
    """2-slot Expertise widens pool if only 1 proficient skill remains, and rejects duplicate picks with 400."""
    mdb = mongomock.MongoClient()["qa_reg_exp_edge"]
    rog = process_character_update(
        {
            "char_id": "rog_edge",
            "owner_id": "qa_reg_user",
            "char_name": "Vex",
            "char_class": "Rogue",
            "subclass": "Thief",
            "char_level": 5,
            "classes": [{"class_name": "Rogue", "level": 5, "subclass": "Thief"}],
            "race": "Halfling",
            "background": "Criminal",
            "dnd_edition": EDITION_2014,
            "stats": {"STR": 8, "DEX": 18, "CON": 14, "INT": 12, "WIS": 12, "CHA": 12},
            "skill_proficiencies": ["Stealth", "Acrobatics"],
            "skill_expertise": ["Stealth"],
        }
    )
    mdb["characters"].insert_one(dict(rog))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(rog, {"level_up_class": "Rogue"})
        exp_choices = [
            c for c in analysis["choices_required"] if str(c["type"]).startswith("expertise")
        ]
        assert len(exp_choices) == 2
        assert len(exp_choices[0]["options"]) >= 2
        assert exp_choices[0]["options"][0] == "Acrobatics"  # Proficient skill stays first

        user_choices = {
            "level_up_class": "Rogue",
            "hp_method": "average",
            "expertise_1_0": "Acrobatics",
            "expertise_2_1": "Acrobatics",
        }
        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "rog_edge", "analysis": analysis, "user_choices": user_choices},
        )
        assert resp.status_code == 400, resp.text
        assert "Duplicate Expertise" in resp.json()["detail"]
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_dwarf_2024_and_2014_hill_dwarf_level_up_hp_and_no_stat_downgrade():
    """2024 Dwarf Lv 1->2 gains +1 HP from Dwarven Toughness, 2014 Hill Dwarf parity, and general half-feat never lowers stat > 20."""
    mdb = mongomock.MongoClient()["qa_reg_dwarf_lvl"]
    dwarf24 = process_character_update(
        {
            "char_id": "d24_lvl",
            "owner_id": "qa_reg_user",
            "char_name": "Bram",
            "char_class": "Cleric",
            "char_level": 1,
            "classes": [{"class_name": "Cleric", "level": 1}],
            "race": "Dwarf",
            "background": "Acolyte",
            "dnd_edition": EDITION_2024,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 16, "CHA": 12},
            "hp_max": None,
        }
    )
    assert dwarf24["hp_max"] == 11
    mdb["characters"].insert_one(dict(dwarf24))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(dwarf24, {"level_up_class": "Cleric"})
        assert analysis["hp_increase"] == 8  # d8 avg 5 + CON 2 + DT 1
        user_choices = {"level_up_class": "Cleric", "hp_method": "average"}
        for idx, ch in enumerate(analysis["choices_required"]):
            user_choices[f"{ch['type']}_{idx}"] = ch["options"][0]
        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "d24_lvl", "analysis": analysis, "user_choices": user_choices},
        )
        assert resp.status_code == 200, resp.text
        updated = resp.json()
        assert updated["hp_max"] == 19
        assert updated["total_hp_max"] == 19

        # 2014 Hill Dwarf parity (d8 + CON 2 + Dwarven Toughness 1 = 11)
        hill14 = process_character_update(
            {
                "char_id": "hd14",
                "char_name": "Dori",
                "char_class": "Cleric",
                "char_level": 1,
                "classes": [{"class_name": "Cleric", "level": 1}],
                "race": "Hill Dwarf",
                "background": "Acolyte",
                "dnd_edition": EDITION_2014,
                "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 16, "CHA": 12},
                "features_traits": [
                    {"name": "Dwarven Toughness", "description": "+1 HP per level"}
                ],
                "hp_max": None,
            }
        )
        assert hill14["hp_max"] == 11

        # Stat already > 20 (e.g. 21 from Epic Boon) must NOT be lowered to 20 by a general half-feat
        high_hero = process_character_update(
            {
                "char_id": "high21",
                "owner_id": "qa_reg_user",
                "char_name": "Aurelia",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": 18,
                "classes": [{"class_name": "Fighter", "level": 18, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 21, "DEX": 14, "CON": 16, "INT": 10, "WIS": 12, "CHA": 10},
                "base_stats": {"STR": 21, "DEX": 14, "CON": 16, "INT": 10, "WIS": 12, "CHA": 10},
            }
        )
        mdb["characters"].insert_one(dict(high_hero))
        hi_analysis = analyze_level_up(high_hero, {"level_up_class": "Fighter"})
        feat_idx = next(
            i for i, c in enumerate(hi_analysis["choices_required"]) if c["type"] == "feat"
        )
        hi_resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "high21",
                "analysis": hi_analysis,
                "user_choices": {
                    "level_up_class": "Fighter",
                    "hp_method": "average",
                    f"feat_{feat_idx}": "Resilient",
                    f"feat_stat1_{feat_idx}": "STR",
                },
            },
        )
        assert hi_resp.status_code == 200, hi_resp.text
        assert hi_resp.json()["stats"]["STR"] == 21
        assert "STR" in hi_resp.json()["saving_throws"]
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_2024_blessed_strikes_and_elemental_fury_and_fighter_tier_replace():
    """2024 Cleric/Druid Lv 7 emit Blessed Strikes/Elemental Fury choices, and Fighter replaces older Extra Attack tiers."""
    mdb = mongomock.MongoClient()["qa_reg_bonus_b"]
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        cleric = process_character_update(
            {
                "char_id": "clr7",
                "owner_id": "qa_reg_user",
                "char_name": "Sera",
                "char_class": "Cleric",
                "subclass": "Life Domain",
                "char_level": 6,
                "classes": [{"class_name": "Cleric", "level": 6, "subclass": "Life Domain"}],
                "race": "Human",
                "background": "Acolyte",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 18, "CHA": 12},
            }
        )
        mdb["characters"].insert_one(dict(cleric))
        c_analysis = analyze_level_up(cleric, {"level_up_class": "Cleric"})
        bs_choices = [c for c in c_analysis["choices_required"] if c["type"] == "blessed_strikes"]
        assert len(bs_choices) == 1
        c_choices = {"level_up_class": "Cleric", "hp_method": "average"}
        for idx, ch in enumerate(c_analysis["choices_required"]):
            c_choices[f"{ch['type']}_{idx}"] = ch["options"][0]
        c_resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "clr7", "analysis": c_analysis, "user_choices": c_choices},
        )
        assert c_resp.status_code == 200, c_resp.text
        assert any(
            "Blessed Strikes:" in (f.get("name") or "") for f in c_resp.json()["features_traits"]
        )

        druid = process_character_update(
            {
                "char_id": "drd7",
                "owner_id": "qa_reg_user",
                "char_name": "Sylvie",
                "char_class": "Druid",
                "subclass": "Circle of the Land",
                "char_level": 6,
                "classes": [{"class_name": "Druid", "level": 6, "subclass": "Circle of the Land"}],
                "race": "Human",
                "background": "Hermit",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 12, "WIS": 18, "CHA": 10},
            }
        )
        mdb["characters"].insert_one(dict(druid))
        d_analysis = analyze_level_up(druid, {"level_up_class": "Druid"})
        ef_choices = [c for c in d_analysis["choices_required"] if c["type"] == "elemental_fury"]
        assert len(ef_choices) == 1
        d_choices = {"level_up_class": "Druid", "hp_method": "average"}
        for idx, ch in enumerate(d_analysis["choices_required"]):
            d_choices[f"{ch['type']}_{idx}"] = ch["options"][0]
        d_resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={"character_id": "drd7", "analysis": d_analysis, "user_choices": d_choices},
        )
        assert d_resp.status_code == 200, d_resp.text
        assert any(
            "Elemental Fury:" in (f.get("name") or "") for f in d_resp.json()["features_traits"]
        )

        # Fighter Extra Attack (2) replaces older Extra Attack
        fighter = process_character_update(
            {
                "char_id": "ftr10",
                "owner_id": "qa_reg_user",
                "char_name": "Gareth",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": 10,
                "classes": [{"class_name": "Fighter", "level": 10, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": EDITION_2014,
                "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
                "features_traits": [
                    {"name": "Extra Attack", "description": "Attack twice."},
                ],
            }
        )
        mdb["characters"].insert_one(dict(fighter))
        f_analysis = analyze_level_up(fighter, {"level_up_class": "Fighter"})
        f_resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "ftr10",
                "analysis": f_analysis,
                "user_choices": {"level_up_class": "Fighter", "hp_method": "average"},
            },
        )
        assert f_resp.status_code == 200, f_resp.text
        ft_names = [f.get("name") for f in f_resp.json()["features_traits"]]
        assert "Extra Attack" not in ft_names
        assert any("Extra Attack (" in n for n in ft_names if n)

        # 2024 Fighter Extra Attack tiers: Two Extra Attacks (L11) & Three Extra Attacks (L20)
        ftr24_l10 = process_character_update(
            {
                "char_id": "ftr24_10",
                "owner_id": "qa_reg_user",
                "char_name": "Kael",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": 10,
                "classes": [{"class_name": "Fighter", "level": 10, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
                "features_traits": [
                    {"name": "Extra Attack", "description": "Attack twice."},
                ],
            }
        )
        mdb["characters"].insert_one(dict(ftr24_l10))
        f24_l11_an = analyze_level_up(ftr24_l10, {"level_up_class": "Fighter"})
        f24_l11 = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "ftr24_10",
                "analysis": f24_l11_an,
                "user_choices": {"level_up_class": "Fighter", "hp_method": "average"},
            },
        )
        assert f24_l11.status_code == 200, f24_l11.text
        l11_names = [f.get("name") for f in f24_l11.json()["features_traits"]]
        assert "Extra Attack" not in l11_names
        assert "Two Extra Attacks" in l11_names

        ftr24_l19 = process_character_update(
            {
                "char_id": "ftr24_19",
                "owner_id": "qa_reg_user",
                "char_name": "Kael",
                "char_class": "Fighter",
                "subclass": "Champion",
                "char_level": 19,
                "classes": [{"class_name": "Fighter", "level": 19, "subclass": "Champion"}],
                "race": "Human",
                "background": "Soldier",
                "dnd_edition": EDITION_2024,
                "stats": {"STR": 20, "DEX": 12, "CON": 16, "INT": 10, "WIS": 12, "CHA": 10},
                "features_traits": [
                    {"name": "Two Extra Attacks", "description": "Attack three times."},
                ],
            }
        )
        mdb["characters"].insert_one(dict(ftr24_l19))
        f24_l20_an = analyze_level_up(ftr24_l19, {"level_up_class": "Fighter"})
        f24_l20 = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "ftr24_19",
                "analysis": f24_l20_an,
                "user_choices": {"level_up_class": "Fighter", "hp_method": "average"},
            },
        )
        assert f24_l20.status_code == 200, f24_l20.text
        l20_names = [f.get("name") for f in f24_l20.json()["features_traits"]]
        assert "Two Extra Attacks" not in l20_names
        assert "Extra Attack" not in l20_names
        assert "Three Extra Attacks" in l20_names
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim


def test_asi_checks_innate_base_stats_not_equipment_boosted_stats():
    """A hero with base_stats.STR=16 and Belt of Hill Giant Strength (stats.STR=21) may still take +2 STR."""
    mdb = mongomock.MongoClient()["qa_reg_belt_asi"]
    belt_hero = {
        "char_id": "belt_ftr",
        "owner_id": "qa_reg_user",
        "char_name": "Brawn",
        "char_class": "Fighter",
        "subclass": "Champion",
        "char_level": 3,
        "classes": [{"class_name": "Fighter", "level": 3, "subclass": "Champion"}],
        "race": "Human",
        "background": "Soldier",
        "dnd_edition": EDITION_2024,
        "base_stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
        "stats": {"STR": 21, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
        "equip_stat_bonuses": {"STR": 5, "DEX": 0, "CON": 0, "INT": 0, "WIS": 0, "CHA": 0},
        "equipment": [
            {
                "name": "Belt of Hill Giant Strength",
                "type": "Wondrous Item",
                "equipped": True,
                "attuned": True,
            }
        ],
        "hp_max": 28,
        "hp_current": 28,
    }
    mdb["characters"].insert_one(dict(belt_hero))
    client, orig_ov, orig_lim = _make_client(mdb)
    try:
        analysis = analyze_level_up(belt_hero, {"level_up_class": "Fighter"})
        feat_idx = next(
            i for i, c in enumerate(analysis["choices_required"]) if c["type"] == "feat"
        )
        resp = client.post(
            "/api/v1/forge/level-up-apply",
            json={
                "character_id": "belt_ftr",
                "analysis": analysis,
                "user_choices": {
                    "level_up_class": "Fighter",
                    "hp_method": "average",
                    f"feat_{feat_idx}": "+2 to one Stat",
                    f"feat_stat1_{feat_idx}": "STR",
                },
            },
        )
        assert resp.status_code == 200, resp.text
        updated = resp.json()
        assert updated["base_stats"]["STR"] == 18
        assert updated["stats"]["STR"] == 21
    finally:
        app.dependency_overrides = orig_ov
        limiter.enabled = orig_lim
