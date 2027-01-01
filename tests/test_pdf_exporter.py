import os

import pytest

from backend.utils.pdf_exporter import PDFMappingProvider, export_character_to_pdf


@pytest.fixture
def sample_char_data():
    return {
        "char_name": "Grog",
        "char_class": "Barbarian",
        "char_level": 5,
        "race": "Goliath",
        "background": "Outlander",
        "alignment": "Chaotic Neutral",
        "stats": {"STR": 18, "DEX": 12, "CON": 16, "INT": 8, "WIS": 10, "CHA": 8},
        "proficiency_bonus": 3,
        "hp_max": 65,
        "armor_class": 14,
        "skills": {"Athletics": 7, "Perception": 3},
        "skill_proficiencies": ["Athletics", "Perception"],
        "saving_throws": ["STR", "CON"],
        "weapons": [{"name": "Greatsword", "attack_bonus": "+7", "damage": "2d6 + 4"}],
        "equipment": ["Explorer's Pack", "Javelin (5)"],
        "features_traits": [
            {"name": "Rage", "description": "You can enter a rage as a bonus action."}
        ],
    }


def test_pdf_mapping_provider_load():
    # Test standard 5e mapping
    provider = PDFMappingProvider("standard_5e")
    assert provider.mapping != {}
    assert "identity" in provider.mapping
    assert provider.mapping["identity"]["CharacterName"] == "char_name"


def test_get_field_data(sample_char_data):
    provider = PDFMappingProvider("standard_5e")
    field_data = provider.get_field_data(sample_char_data)

    # Check Identity
    assert field_data["CharacterName"] == "Grog"
    assert field_data["ClassLevel"] == "Barbarian 5"
    assert field_data["ProfBonus"] == "+3"

    # Check Stats
    assert field_data["STR"] == "18"
    assert field_data["STRmod"] == "+4"
    assert field_data["INTmod"] == "-1"

    # Check Skills (formatted with explicit sign)
    assert field_data["Athletics"] == "+7"
    assert field_data["Check Box 26"] == "Yes"  # Athletics prof check
    assert field_data["Check Box 34"] == "Yes"  # Perception prof check
    assert field_data["Check Box 23"] == "/Off"  # Acrobatics (not prof)

    # Check Saving Throws (STR=11, DEX=18, CON=19, INT=20, WIS=21, CHA=22; Death Saves are 12-17)
    assert field_data["ST Strength"] == "+7"  # 4 (mod) + 3 (prof)
    assert field_data["ST Dexterity"] == "+1"  # non-proficient fallback mod
    assert field_data["ST Constitution"] == "+6"  # 3 (mod) + 3 (prof)
    assert field_data["Check Box 11"] == "Yes"  # STR save
    assert field_data["Check Box 18"] == "/Off"  # DEX save
    assert field_data["Check Box 19"] == "Yes"  # CON save
    for death_cb in (
        "Check Box 12",
        "Check Box 13",
        "Check Box 14",
        "Check Box 15",
        "Check Box 16",
        "Check Box 17",
    ):
        assert death_cb not in field_data

    # Non-spellcaster Barbarian must NOT populate Page 3 Spellcasting header
    assert "Spellcasting Class 2" not in field_data
    assert "SpellcastingAbility 2" not in field_data
    assert "SpellSaveDC  2" not in field_data
    assert "SpellAtkBonus 2" not in field_data
    assert "Spellcasting:" not in field_data.get("AttacksSpellcasting", "")

    # Check Weapons
    assert field_data["Wpn Name"] == "Greatsword"
    assert field_data["Wpn1 AtkBonus"] == "+7"
    assert field_data["Wpn1 Damage"] == "2d6 + 4"


def test_export_to_pdf_missing_template(sample_char_data):
    # Should return None if template doesn't exist
    result = export_character_to_pdf(sample_char_data, "non_existent_template.pdf")
    assert result is None


def test_pdf_export_spells_mapping_and_attacks_spellcasting():
    provider = PDFMappingProvider("standard_5e")
    char_data = {
        "char_name": "Ulad Bhor",
        "char_class": "Ranger",
        "char_level": 11,
        "stats": {"STR": 8, "DEX": 20, "CON": 14, "INT": 10, "WIS": 14, "CHA": 12},
        "proficiency_bonus": 4,
        "features_traits": ["Fighting Style: Archery", "Planar Warrior (Horizon Walker)"],
        "weapons": [{"name": "Longbow +1", "attack_bonus": "+12", "damage": "1d8 + 6"}],
        "spells": {
            "level_1": ["Cure Wounds", "Speak with Animals"],
            "level_2": ["Misty Step", "Silence"],
            "level_3": ["Haste", "Lightning Arrow"],
        },
        "spell_slots": {
            "level_1": {"max": 4, "used": 0},
            "level_2": {"max": 3, "used": 0},
            "level_3": {"max": 3, "used": 0},
        },
    }

    fields = provider.get_field_data(char_data)

    # Attacks & Spellcasting on Page 1
    assert "AttacksSpellcasting" in fields
    assert "Spellcasting: Ranger (WIS)" in fields["AttacksSpellcasting"]
    assert "Haste" in fields["AttacksSpellcasting"]
    assert "Planar Warrior" in fields["AttacksSpellcasting"]

    # Level 2 spells: Row 1 is Spells 1046 (Misty Step), Row 2 is Spells 1034 (Silence)
    assert fields["Spells 1046"] == "Misty Step"
    assert fields["Spells 1034"] == "Silence"
    assert fields["Check Box 313"] == "Yes"  # Checkbox for Misty Step (Spells 1046)

    # Level 3 spells: Row 1 is Spells 1048 (Haste), Row 2 is Spells 1047 (Lightning Arrow)
    assert fields["Spells 1048"] == "Haste"
    assert fields["Spells 1047"] == "Lightning Arrow"
    assert fields["Check Box 315"] == "Yes"  # Checkbox for Haste (Spells 1048)

    # Weapons
    assert fields["Wpn Name"] == "Longbow +1"
    assert fields["Wpn1 AtkBonus"] == "+12"


def _resolve_test_template_pdf(tmp_path) -> tuple[str, bool]:
    """Return (template_path, is_real_template). Builds a 3-page AcroForm stub in CI when WotC PDF is absent."""
    real_path = "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf"
    if os.path.exists(real_path):
        return real_path, True

    from pypdf import PdfWriter, generic

    writer = PdfWriter()
    p1 = writer.add_blank_page(width=612, height=792)
    writer.add_blank_page(width=612, height=792)
    p3 = writer.add_blank_page(width=612, height=792)

    def _add_widget(page, name: str, ft: str, rect: list[int], da: str = "/Helv 10 Tf 0 g"):
        annot_dict = {
            generic.NameObject("/Type"): generic.NameObject("/Annot"),
            generic.NameObject("/Subtype"): generic.NameObject("/Widget"),
            generic.NameObject("/FT"): generic.NameObject(ft),
            generic.NameObject("/T"): generic.TextStringObject(name),
            generic.NameObject("/DA"): generic.TextStringObject(da),
            generic.NameObject("/Rect"): generic.ArrayObject(
                [generic.NumberObject(n) for n in rect]
            ),
        }
        if ft == "/Btn":
            empty_stream_yes = writer._add_object(generic.StreamObject())
            empty_stream_off = writer._add_object(generic.StreamObject())
            annot_dict[generic.NameObject("/AP")] = generic.DictionaryObject(
                {
                    generic.NameObject("/N"): generic.DictionaryObject(
                        {
                            generic.NameObject("/Yes"): empty_stream_yes,
                            generic.NameObject("/Off"): empty_stream_off,
                        }
                    )
                }
            )
        annot = generic.DictionaryObject(annot_dict)
        ref = writer._add_object(annot)
        page.setdefault(generic.NameObject("/Annots"), generic.ArrayObject()).append(ref)
        return ref

    refs = [
        _add_widget(p1, "Check Box 22", "/Btn", [50, 500, 60, 510]),
        _add_widget(p1, "Check Box 12", "/Btn", [350, 500, 360, 510]),
        _add_widget(p1, "ProficienciesLang", "/Tx", [50, 200, 200, 300]),
        _add_widget(p1, "Wpn Name", "/Tx", [220, 400, 300, 420], "/Helv 12 Tf 0 g"),
        _add_widget(p1, "Wpn1 Damage", "/Tx", [310, 400, 400, 420], "/Helv 12 Tf 0 g"),
        _add_widget(p3, "Spellcasting Class 2", "/Tx", [50, 700, 200, 720]),
    ]
    writer._root_object[generic.NameObject("/AcroForm")] = writer._add_object(
        generic.DictionaryObject({generic.NameObject("/Fields"): generic.ArrayObject(refs)})
    )
    stub_path = tmp_path / "stub_5e_sheet.pdf"
    with open(stub_path, "wb") as f:
        writer.write(f)
    return str(stub_path), False


@pytest.mark.parametrize("mapping_name", ["standard_5e", "standard_2024"])
def test_pdf_mapping_coordinates_align_with_official_template(mapping_name):
    """Guard against Death Save checkbox bleed & wrong AcroForm field names on 2014 & 2024 mappings."""
    from pypdf import PdfReader

    template_path = "data/pdf_mappings/5E_CharacterSheet_Fillable.pdf"
    if not os.path.exists(template_path):
        pytest.skip("Official 5E_CharacterSheet_Fillable.pdf not present in workspace")
    reader = PdfReader(template_path)
    p1_rects = {}
    for annot in reader.pages[0].get("/Annots") or []:
        obj = annot.get_object()
        t = obj.get("/T")
        if t:
            p1_rects[str(t)] = [float(x) for x in obj.get("/Rect")]
    all_fields = {
        str(a.get_object().get("/T"))
        for page in reader.pages
        for a in (page.get("/Annots") or [])
        if a.get_object().get("/T")
    }

    provider = PDFMappingProvider(mapping_name)
    mapping = provider.mapping

    # Every saving throw checkbox sits on the exact same row (|dy| < 3pt) in the left column (x < 120),
    # never colliding with Death Saves (Check Box 12-17 at x > 340).
    for stat, tx_field in mapping["saving_throws"].items():
        cb_field = mapping["save_checks"][stat]
        assert cb_field in p1_rects, f"{cb_field} missing on Page 1"
        assert tx_field in p1_rects, f"{tx_field} missing on Page 1"
        assert abs(p1_rects[tx_field][1] - p1_rects[cb_field][1]) < 3.0
        assert abs(p1_rects[tx_field][0] - p1_rects[cb_field][0]) < 20.0

    # Every skill checkbox aligns with its skill value box.
    for skill, tx_field in mapping["skills"].items():
        cb_field = mapping["skill_checks"][skill]
        assert abs(p1_rects[tx_field][1] - p1_rects[cb_field][1]) < 3.0
        assert abs(p1_rects[tx_field][0] - p1_rects[cb_field][0]) < 20.0

    # Critical block targets exist in the actual PDF template.
    assert mapping["blocks"]["Proficiencies and Languages"] == "ProficienciesLang"
    assert mapping["blocks"]["Additional Features and Traits"] == "Feat+Traits"
    for block_field in mapping["blocks"].values():
        assert block_field in all_fields


@pytest.mark.parametrize(
    "edition,subclass,expected_dc_label,expected_ma_die,l14_feature",
    [
        ("2014 Edition", "Way of the Open Hand", "Ki Save DC: 18 (WIS)", "1d8", "Diamond Soul"),
        (
            "2024 Revision (5.5e)",
            "Warrior of the Open Hand",
            "Focus Save DC: 18 (WIS)",
            "1d10",
            "Disciplined Survivor",
        ),
    ],
)
def test_monk_15_pdf_export_both_editions_saves_proficiencies_dedup_and_no_spellcasting(
    edition, subclass, expected_dc_label, expected_ma_die, l14_feature, tmp_path
):
    """End-to-end Monk 15 regression for both 2014 (Diamond Soul) & 2024 (Disciplined Survivor)."""
    import io

    from pypdf import PdfReader

    from backend.services.stats_service import sync_character_stats

    monk_data = {
        "char_name": "Azrael",
        "dnd_edition": edition,
        "char_class": "Monk",
        "subclass": subclass,
        "char_level": 15,
        "race": "Human",
        "background": "Hermit",
        "alignment": "Chaotic Good",
        "stats": {"STR": 11, "DEX": 20, "CON": 15, "INT": 4, "WIS": 20, "CHA": 13},
        "saving_throws": ["STR", "DEX"],
        "skill_proficiencies": ["Acrobatics", "Insight", "Medicine", "Religion", "Stealth"],
        "languages": ["Common", "Celestial", "Sylvan"],
        "tool_proficiencies": ["Herbalism Kit", "Painter's Supplies"],
        "currency": {"gp": 45, "sp": 12},
        # Deliberately seed stale AI-hallucinated spell_ability on a non-caster Monk
        "spell_ability": "WIS",
        "spells": {},
        "weapons": [
            {"name": "Quarterstaff", "damage_dice": "1d8 bludgeoning"},
            # Seed hallucinated 1d10 on Unarmed Strike to verify deterministic Martial Arts die snapping
            {"name": "Unarmed Strike", "damage_dice": "1d10 bludgeoning"},
        ],
        "features_traits": [
            {"name": "Ki-Empowered Strikes", "description": "Short AI summary."},
            {
                "name": "Ki Empowered Strikes",
                "description": "Starting at 6th level, your unarmed strikes count as magical.",
            },
            {"name": l14_feature, "description": "Proficiency in all saving throws."},
            *[
                {
                    "name": f"Monk Feature {i}",
                    "description": "Detailed martial arts discipline description " * 5,
                }
                for i in range(1, 15)
            ],
        ],
    }

    synced = sync_character_stats(monk_data)

    # 1. Stale spellcasting fields cleared for pure non-caster Monk
    assert synced["spell_ability"] is None
    assert synced["spell_save_dc"] is None
    assert synced["spell_attack_bonus"] is None

    # 2. All 6 saving throws proficient at L15 (INT 4 = -3 + 5 = +2)
    assert set(synced["saving_throws"]) == {"STR", "DEX", "CON", "INT", "WIS", "CHA"}
    assert synced["saving_throw_values"] == {
        "STR": 5,
        "DEX": 10,
        "CON": 7,
        "INT": 2,
        "WIS": 10,
        "CHA": 6,
    }

    # 2b. Unarmed Strike deterministically snaps to exact edition Martial Arts die (2014 L15=1d8, 2024 L15=1d10)
    unarmed = next(w for w in synced["weapons"] if w["name"] == "Unarmed Strike")
    assert unarmed["damage_dice"] == f"{expected_ma_die} bludgeoning"
    assert unarmed["damage"] == f"{expected_ma_die} + 5 bludgeoning"

    mapping_name = "standard_2024" if "2024" in edition else "standard_5e"
    fields = PDFMappingProvider(mapping_name).get_field_data(synced)

    # 3. All 6 Save checkboxes filled; Death Saves untouched
    for cb in (
        "Check Box 11",
        "Check Box 18",
        "Check Box 19",
        "Check Box 20",
        "Check Box 21",
        "Check Box 22",
    ):
        assert fields[cb] == "Yes"
    for death_cb in (
        "Check Box 12",
        "Check Box 13",
        "Check Box 14",
        "Check Box 15",
        "Check Box 16",
        "Check Box 17",
    ):
        assert death_cb not in fields

    # 4. Signed skills + ProficienciesLang populated + Currency populated
    assert fields["Acrobatics"] == "+10"
    assert fields["Arcana"] == "-3"
    assert fields["Athletics"] == "+0"
    assert fields["Religion"] == "+2"
    assert "Common, Celestial, Sylvan" in fields["ProficienciesLang"]
    assert "Herbalism Kit" in fields["ProficienciesLang"]
    assert fields["GP"] == "45"
    assert fields["SP"] == "12"
    assert "CP" not in fields

    # 5. Page 3 Spellcasting blank, Page 1 shows Ki/Focus Save DC + Martial Arts die
    assert "Spellcasting Class 2" not in fields
    assert "SpellcastingAbility 2" not in fields
    assert "SpellSaveDC  2" not in fields
    assert "SpellAtkBonus 2" not in fields
    assert expected_dc_label in fields["AttacksSpellcasting"]
    assert f"Martial Arts: {expected_ma_die}" in fields["AttacksSpellcasting"]
    assert "Spellcasting:" not in fields["AttacksSpellcasting"]

    # 6. Deduplicated hyphenated features + Page 2 overflow
    combined_features = fields["Features and Traits"] + "\n" + fields.get("Feat+Traits", "")
    assert combined_features.lower().count("empowered strikes") == 1
    assert "Starting at 6th level" in combined_features
    assert "Feat+Traits" in fields and fields["Feat+Traits"].strip()
    assert "Continued on Page 2" in fields["Features and Traits"]

    # 7. Actual PDF bytes export: omits blank Page 3 (2-page sheet), auto-fit weapon /DA, clean Death Saves
    tpl_path, is_real_tpl = _resolve_test_template_pdf(tmp_path)
    pdf_bytes = export_character_to_pdf(synced, tpl_path)
    assert pdf_bytes and len(pdf_bytes) > (50000 if is_real_tpl else 500)
    reader = PdfReader(io.BytesIO(pdf_bytes))
    assert len(reader.pages) == 2
    pdf_fields = reader.get_fields()
    assert pdf_fields["Check Box 22"].get("/V") == "/Yes"  # CHA save checked
    assert pdf_fields["Check Box 12"].get("/V") is None  # Death save 1 untouched
    assert pdf_fields["ProficienciesLang"].get("/V") is not None
    assert "Spellcasting Class 2" not in pdf_fields
    # Auto-fit /DA set on weapon fields
    p1_annots = {
        str(a.get_object().get("/T")): a.get_object()
        for a in (reader.pages[0].get("/Annots") or [])
    }
    assert str(p1_annots["Wpn Name"].get("/DA")) == "/Helv 0 Tf 0 g"
    assert str(p1_annots["Wpn1 Damage"].get("/DA")) == "/Helv 0 Tf 0 g"


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_caster_retains_spellcasting_and_pdf_page3_both_editions(edition, tmp_path):
    """True spellcasters keep spell_ability & export the full 3-page PDF including Page 3 spellcasting."""
    import io

    from pypdf import PdfReader

    from backend.services.stats_service import sync_character_stats

    cleric = sync_character_stats(
        {
            "char_name": "Elowen",
            "dnd_edition": edition,
            "char_class": "Cleric",
            "char_level": 5,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 18, "CHA": 12},
            "spells": {"cantrips": ["Sacred Flame"], "level_1": ["Bless"]},
        }
    )
    assert cleric["spell_ability"] == "WIS"
    assert cleric["spell_save_dc"] == 15
    assert cleric["spell_attack_bonus"] == "+7"

    mapping_name = "standard_2024" if "2024" in edition else "standard_5e"
    fields = PDFMappingProvider(mapping_name).get_field_data(cleric)
    assert fields["Spellcasting Class 2"] == "Cleric"
    assert fields["SpellcastingAbility 2"] == "WIS"
    assert fields["SpellSaveDC  2"] == "15"
    assert fields["SpellAtkBonus 2"] == "+7"

    tpl_path, _ = _resolve_test_template_pdf(tmp_path)
    pdf_bytes = export_character_to_pdf(cleric, tpl_path)
    assert pdf_bytes
    reader = PdfReader(io.BytesIO(pdf_bytes))
    assert len(reader.pages) == 3
    assert reader.get_fields()["Spellcasting Class 2"].get("/V") == "Cleric"


def test_non_caster_subclasses_with_psionic_or_telepathic_prose_are_not_marked_casters():
    """Astral Self Monk & Psi Warrior Fighter prose must not false-positive as Telepathic/Telekinetic feats."""
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats_service import sync_character_stats

    astral_monk = inject_mandatory_character_grants(
        {
            "char_name": "Kora",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "subclass": "Way of the Astral Self",
            "char_level": 6,
            "race": "Human",
            "background": "Hermit",
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 18, "CHA": 10},
        },
        edition="2014 Edition",
        is_forge=True,
    )
    astral_synced = sync_character_stats(astral_monk)
    assert astral_synced["spell_ability"] is None
    assert astral_synced["spell_save_dc"] is None
    assert astral_synced["spell_attack_bonus"] is None

    for edition in ("2014 Edition", "2024 Revision (5.5e)"):
        psi = inject_mandatory_character_grants(
            {
                "char_name": "Vex",
                "dnd_edition": edition,
                "char_class": "Fighter",
                "subclass": "Psi Warrior",
                "char_level": 7,
                "race": "Human",
                "background": "Soldier",
                "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 16, "WIS": 10, "CHA": 8},
            },
            edition=edition,
            is_forge=True,
        )
        psi_synced = sync_character_stats(psi)
        assert psi_synced["spell_ability"] is None
        assert psi_synced["spell_save_dc"] is None
        assert psi_synced["spell_attack_bonus"] is None


def test_innate_and_subclass_always_prepared_spells_sync_idempotently():
    """sync_character_stats must be idempotent on pass #1 vs #2 and honor Tiefling CHA innate casting."""
    from backend.services.stats_service import sync_character_stats

    tiefling_barb = {
        "char_name": "Mordai",
        "dnd_edition": "2014 Edition",
        "char_class": "Barbarian",
        "char_level": 5,
        "race": "Tiefling",
        "stats": {"STR": 18, "DEX": 14, "CON": 16, "INT": 16, "WIS": 10, "CHA": 12},
        "spells": {},
    }
    pass1 = sync_character_stats(dict(tiefling_barb))
    pass2 = sync_character_stats(dict(pass1))
    assert pass1["spell_ability"] == "CHA"
    assert pass1["spell_save_dc"] == 12  # 8 + 3 PB + 1 CHA
    assert pass1["spell_attack_bonus"] == "+4"
    assert pass2["spell_ability"] == pass1["spell_ability"]
    assert pass2["spell_save_dc"] == pass1["spell_save_dc"]
    assert pass2["spell_attack_bonus"] == pass1["spell_attack_bonus"]

    wild_heart_2024 = {
        "char_name": "Bryn",
        "dnd_edition": "2024 Revision (5.5e)",
        "char_class": "Barbarian",
        "subclass": "Path of the Wild Heart",
        "char_level": 3,
        "race": "Human",
        # INT > WIS ensures Wild Heart resolves WIS from subclass spec, not max mental stat.
        "stats": {"STR": 16, "DEX": 14, "CON": 16, "INT": 14, "WIS": 12, "CHA": 10},
        "spells": {},
    }
    wh1 = sync_character_stats(dict(wild_heart_2024))
    wh2 = sync_character_stats(dict(wh1))
    assert wh1["spell_ability"] == "WIS"
    assert wh1["spell_save_dc"] == 11  # 8 + 2 PB + 1 WIS
    assert wh1["spell_ability"] == wh2["spell_ability"]
    assert wh1["spell_save_dc"] == wh2["spell_save_dc"]

    # 2024 L18 Psi Warrior grants Telekinesis using INT even when CHA is higher (L10 stays non-caster).
    psi_warrior_18 = {
        "char_name": "Kaelen",
        "dnd_edition": "2024 Revision (5.5e)",
        "char_class": "Fighter",
        "subclass": "Psi Warrior",
        "char_level": 18,
        "stats": {"STR": 20, "DEX": 14, "CON": 16, "INT": 16, "WIS": 10, "CHA": 18},
        "spells": {},
    }
    pw18 = sync_character_stats(dict(psi_warrior_18))
    assert "Telekinesis" in pw18["always_prepared_spells"]
    assert pw18["spell_ability"] == "INT"
    assert pw18["spell_save_dc"] == 17  # 8 + 6 PB + 3 INT (NOT CHA DC 18)

    totem_2014_empty = {
        "char_name": "Tor",
        "dnd_edition": "2014 Edition",
        "char_class": "Barbarian",
        "subclass": "Path of the Totem Warrior",
        "char_level": 3,
        "stats": {"STR": 16, "DEX": 14, "CON": 16, "INT": 14, "WIS": 12, "CHA": 10},
        "spells": {},
    }
    tw14_empty = sync_character_stats(dict(totem_2014_empty))
    assert tw14_empty.get("spell_ability") is None

    totem_2014_ritual = {
        **totem_2014_empty,
        "spells": {"level_1": ["Speak with Animals"]},
    }
    tw14_ritual = sync_character_stats(dict(totem_2014_ritual))
    assert tw14_ritual["spell_ability"] == "WIS"


@pytest.mark.parametrize("char_class,expected_ab", [("Paladin", "CHA"), ("Ranger", "WIS")])
def test_paladin_ranger_level_1_spellcasting_2014_vs_2024(char_class, expected_ab):
    """2014 L1 Paladin/Ranger have no Spellcasting until L2; 2024 L1 Paladin/Ranger cast at L1."""
    from backend.services.stats_service import sync_character_stats

    base = {
        "char_name": "Scout",
        "char_class": char_class,
        "char_level": 1,
        "stats": {"STR": 16, "DEX": 14, "CON": 14, "INT": 10, "WIS": 14, "CHA": 14},
    }
    c2014 = sync_character_stats({**base, "dnd_edition": "2014 Edition"})
    assert c2014["spell_ability"] is None
    assert "Spellcasting Class 2" not in PDFMappingProvider("standard_5e").get_field_data(c2014)

    c2024 = sync_character_stats({**base, "dnd_edition": "2024 Revision (5.5e)"})
    assert c2024["spell_ability"] == expected_ab
    assert (
        PDFMappingProvider("standard_2024").get_field_data(c2024)["Spellcasting Class 2"]
        == char_class
    )


def test_pdf_exporter_con_casting_numeric_atk_empty_dc_and_none_edition(tmp_path):
    """Supports CON innate casting, numeric/empty spell DC/attack formatting, and None dnd_edition."""
    provider = PDFMappingProvider("standard_2024")
    genasi = {
        "char_name": "Cinder",
        "dnd_edition": None,
        "ruleset_version": "2024 Revision (5.5e)",
        "char_class": "Fighter",
        "char_level": 5,
        "stats": {"STR": 16, "DEX": 12, "CON": 18, "INT": 10, "WIS": 10, "CHA": 8},
        "proficiency_bonus": 3,
        "spell_ability": "CON",
        "spell_save_dc": "",
        "spell_attack_bonus": 7,
        "spells": {"cantrips": ["Produce Flame"]},
    }
    fields = provider.get_field_data(genasi)
    assert fields["SpellcastingAbility 2"] == "CON"
    assert fields["SpellSaveDC  2"] == "15"  # 8 + 4 CON + 3 PB (empty string falls back)
    assert fields["SpellAtkBonus 2"] == "+7"  # int normalized with explicit sign

    tpl_path, is_real_tpl = _resolve_test_template_pdf(tmp_path)
    pdf_bytes = export_character_to_pdf(genasi, tpl_path)
    assert pdf_bytes and len(pdf_bytes) > (50000 if is_real_tpl else 500)


@pytest.mark.parametrize(
    "edition,feat_name",
    [
        ("2014 Edition", "Diamond Soul"),
        ("2024 Revision (5.5e)", "Disciplined Survivor"),
    ],
)
def test_monk_save_proficiency_feature_branch_below_level_14(edition, feat_name):
    """Exercises the feature-name branch of Diamond Soul (2014) / Disciplined Survivor (2024) at level < 14."""
    from backend.services.stats_service import sync_character_stats

    synced = sync_character_stats(
        {
            "char_name": "Initiate",
            "dnd_edition": edition,
            "char_class": "Monk",
            "char_level": 10,
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "saving_throws": ["STR", "DEX"],
            "features_traits": [{"name": feat_name, "description": "Proficiency in all saves."}],
        }
    )
    assert set(synced["saving_throws"]) == {"STR", "DEX", "CON", "INT", "WIS", "CHA"}


def test_rules_service_deduplicates_hyphenated_class_features():
    """inject_mandatory_character_grants collapses hyphen vs space duplicates (e.g. Ki-Empowered Strikes)."""
    from backend.services.rules_service import inject_mandatory_character_grants

    char_data = {
        "char_name": "Azrael",
        "dnd_edition": "2014 Edition",
        "char_class": "Monk",
        "subclass": "Way of the Open Hand",
        "char_level": 6,
        "race": "Human",
        "background": "Hermit",
        "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
        "features_traits": [
            {
                "name": "Ki-Empowered Strikes",
                "description": "Your unarmed strikes count as magical.",
            }
        ],
    }
    enriched = inject_mandatory_character_grants(char_data, edition="2014 Edition", is_forge=True)
    empowered = [
        f
        for f in enriched["features_traits"]
        if "empowered strikes" in str(f.get("name") or "").lower()
    ]
    assert len(empowered) == 1


@pytest.mark.parametrize(
    "edition,subclass,future_class_feat",
    [
        ("2014 Edition", "Way of the Open Hand", "Empty Body"),
        ("2024 Revision (5.5e)", "Warrior of the Open Hand", "Superior Defense"),
    ],
)
def test_forge_strips_future_level_features_and_canonicalizes_class_prose(
    edition, subclass, future_class_feat
):
    """AI Forge must strip hallucinated future-level features (L17 Quivering Palm, L18 Empty Body)
    and replace hallucinated class prose (e.g. '1d10' in 2014 Martial Arts) with canonical static JSON."""
    from backend.services.rules_service import inject_mandatory_character_grants

    forged = inject_mandatory_character_grants(
        {
            "char_name": "Azrael",
            "dnd_edition": edition,
            "char_class": "Monk",
            "subclass": subclass,
            "char_level": 15,
            "race": "Variant Human" if "2014" in edition else "Human",
            "background": "Hermit",
            "stats": {"STR": 11, "DEX": 20, "CON": 14, "INT": 8, "WIS": 19, "CHA": 13},
            "features_traits": [
                {
                    "name": "Ability Score Increase (Variant Human)",
                    "description": "Increases DEX and WIS by 1.",
                },
                {
                    "name": "Martial Arts",
                    "description": "Hallucinated AI prose claiming your unarmed damage die is 1d10.",
                },
                {
                    "name": "Quivering Palm",
                    "description": "Hallucinated L17 feature on a L15 Monk.",
                },
                {
                    "name": future_class_feat,
                    "description": "Hallucinated L18 feature on a L15 Monk.",
                },
            ],
        },
        edition=edition,
        is_forge=True,
    )

    names_low = [str(f.get("name") or "").lower() for f in forged["features_traits"]]
    assert not any("quivering palm" in n for n in names_low)
    assert not any(future_class_feat.lower() in n for n in names_low)
    assert not any(n.startswith("ability score increase") for n in names_low)

    ma = next(f for f in forged["features_traits"] if f.get("name") == "Martial Arts")
    assert "Hallucinated AI prose" not in ma["description"]
    assert "1d10" not in ma["description"]

    # Multiclass safety: Fighter 5 / Barbarian 3 keeps Extra Attack (unlocked by Fighter 5, future for Barbarian 3)
    mc = inject_mandatory_character_grants(
        {
            "char_name": "Kael",
            "dnd_edition": edition,
            "char_class": "Fighter",
            "char_level": 8,
            "classes": [
                {"class_name": "Fighter", "level": 5, "subclass": "Champion"},
                {"class_name": "Barbarian", "level": 3, "subclass": "Path of the Berserker"},
            ],
            "race": "Human",
            "background": "Soldier",
            "stats": {"STR": 18, "DEX": 14, "CON": 16, "INT": 8, "WIS": 10, "CHA": 10},
            "features_traits": [
                {"name": "Extra Attack", "description": "Attack twice."},
                {"name": "Feral Instinct", "description": "Hallucinated L7 Barbarian feature."},
            ],
        },
        edition=edition,
        is_forge=True,
    )
    mc_names = [str(f.get("name") or "").lower() for f in mc["features_traits"]]
    assert any("extra attack" in n for n in mc_names)
    assert not any("feral instinct" in n for n in mc_names)


def test_forge_preserves_fighting_style_2024_multi_level_descriptions_and_strips_parenthetical_future_features():
    """Preserves AI-chosen Fighting Style (Archery), 2024 L1/L2 full feature prose, and strips
    parenthetical future features & premature L3 subclass features on 2024 L1-2 characters."""
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats_service import sync_character_stats

    # 1. Forged Fighter L5 preserves Fighting Style Archery (+2 ranged attack bonus)
    fighter = inject_mandatory_character_grants(
        {
            "char_name": "Kaelen",
            "dnd_edition": "2014 Edition",
            "char_class": "Fighter",
            "subclass": "Champion",
            "char_level": 5,
            "race": "Human",
            "background": "Soldier",
            "stats": {"STR": 12, "DEX": 18, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            "weapons": [{"name": "Longbow", "damage_dice": "1d8 piercing"}],
            "features_traits": [
                {
                    "name": "Fighting Style",
                    "description": "Archery: You gain a +2 bonus to attack rolls you make with ranged weapons.",
                }
            ],
        },
        edition="2014 Edition",
        is_forge=True,
    )
    fs = next(f for f in fighter["features_traits"] if f.get("name") == "Fighting Style")
    assert "Archery" in fs["description"]
    fighter_synced = sync_character_stats(fighter)
    longbow = next(w for w in fighter_synced["weapons"] if w["name"] == "Longbow")
    assert longbow["attack_bonus"] == "+9"  # +4 DEX + 3 PB + 2 Archery

    # 2. 2024 Warlock L5 keeps full L1 Eldritch Invocations text (not overwritten by L2 stub)
    warlock = inject_mandatory_character_grants(
        {
            "char_name": "Malakor",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Warlock",
            "subclass": "Fiend Patron",
            "char_level": 5,
            "race": "Human",
            "background": "Sage",
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 12, "WIS": 10, "CHA": 18},
        },
        edition="2024 Revision (5.5e)",
        is_forge=True,
    )
    inv = next(f for f in warlock["features_traits"] if f.get("name") == "Eldritch Invocations")
    assert "You gain another Eldritch Invocation." != inv["description"].strip()
    assert len(inv["description"]) > 40

    # 3. Parenthetical future feature ("Quivering Palm (17th Level)") & premature 2024 L2 subclass feature stripped
    monk15 = inject_mandatory_character_grants(
        {
            "char_name": "Azrael",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "subclass": "Way of the Open Hand",
            "char_level": 15,
            "race": "Human",
            "background": "Hermit",
            "stats": {"STR": 10, "DEX": 20, "CON": 14, "INT": 8, "WIS": 18, "CHA": 10},
            "features_traits": [
                {"name": "Quivering Palm (17th Level)", "description": "Hallucinated future."}
            ],
        },
        edition="2014 Edition",
        is_forge=True,
    )
    assert not any(
        "quivering palm" in str(f.get("name") or "").lower() for f in monk15["features_traits"]
    )

    monk2_2024 = inject_mandatory_character_grants(
        {
            "char_name": "Novice",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Monk",
            "subclass": "Warrior of the Open Hand",
            "char_level": 2,
            "race": "Human",
            "background": "Hermit",
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 8},
            "features_traits": [
                {"name": "Open Hand Technique", "description": "Premature L3 subclass feature."}
            ],
        },
        edition="2024 Revision (5.5e)",
        is_forge=True,
    )
    assert not any(
        "open hand technique" in str(f.get("name") or "").lower()
        for f in monk2_2024["features_traits"]
    )


def test_spell_ability_validation_multiclass_level_gates_and_party_sync():
    """Validates spell_ability normalization, L1-2 subclass / 2014 multiclass gates, Unarmed Fighting, and WS payload."""
    from backend.services.campaign_service import build_party_update_payload
    from backend.services.stats_service import sync_character_stats
    from server.routers.campaign.party_state import _SYNCED_CHAR_FIELDS

    # 1. Garbage/prose or full-name spell_ability normalizes cleanly (never silent +0)
    wiz_prose = sync_character_stats(
        {
            "char_name": "Elminster",
            "dnd_edition": "2014 Edition",
            "char_class": "Wizard",
            "char_level": 3,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 18, "WIS": 12, "CHA": 10},
            "spell_ability": "INT (or null for non-spellcasters)",
        }
    )
    assert wiz_prose["spell_ability"] == "INT"
    assert wiz_prose["spell_save_dc"] == 14
    assert wiz_prose["spell_attack_bonus"] == "+6"

    wiz_full = sync_character_stats(
        {
            "char_name": "Elminster",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Wizard",
            "char_level": 3,
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 18, "WIS": 12, "CHA": 10},
            "spell_ability": "Intelligence",
        }
    )
    assert wiz_full["spell_ability"] == "INT"
    assert wiz_full["spell_save_dc"] == 14

    # 2. 2014 multiclass Paladin 1 / Fighter 4 stays non-caster in both stats_service & PDF exporter
    pal1_fig4 = sync_character_stats(
        {
            "char_name": "Garrick",
            "dnd_edition": "2014 Edition",
            "char_class": "Paladin",
            "char_level": 5,
            "classes": [
                {"class_name": "Paladin", "level": 1},
                {"class_name": "Fighter", "level": 4, "subclass": "Champion"},
            ],
            "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 14},
        }
    )
    assert pal1_fig4["spell_ability"] is None
    assert "Spellcasting Class 2" not in PDFMappingProvider("standard_5e").get_field_data(pal1_fig4)

    # 3. L2 Fighter (Eldritch Knight) & 2024 L2 Monk (Warrior of Shadow) are not casters until L3
    for hero_cfg, map_name in (
        (
            {
                "char_name": "Cadet",
                "dnd_edition": "2014 Edition",
                "char_class": "Fighter",
                "subclass": "Eldritch Knight",
                "char_level": 2,
                "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 14, "WIS": 10, "CHA": 10},
            },
            "standard_5e",
        ),
        (
            {
                "char_name": "Shade",
                "dnd_edition": "2024 Revision (5.5e)",
                "char_class": "Monk",
                "subclass": "Warrior of Shadow",
                "char_level": 2,
                "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 8},
            },
            "standard_2024",
        ),
    ):
        synced_h = sync_character_stats(hero_cfg)
        assert synced_h["spell_ability"] is None
        assert "Spellcasting Class 2" not in PDFMappingProvider(map_name).get_field_data(synced_h)

    # 4. Unarmed Fighting Style preserves 1d8 unarmed strike on a 2014 L2 Monk (does not downgrade to 1d4)
    brawler_monk = sync_character_stats(
        {
            "char_name": "Brawler",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "char_level": 2,
            "stats": {"STR": 14, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 8},
            "weapons": [{"name": "Unarmed Strike", "damage_dice": "1d8 bludgeoning"}],
            "features_traits": [
                {
                    "name": "Fighting Style: Unarmed Fighting",
                    "description": "Unarmed strikes deal 1d8.",
                }
            ],
        }
    )
    assert brawler_monk["weapons"][0]["damage_dice"] == "1d8 bludgeoning"

    # 5. spell_ability synced to DB & WS party_update payload (including explicit None)
    assert "spell_ability" in _SYNCED_CHAR_FIELDS
    ws_payload = build_party_update_payload(pal1_fig4, source="dm")
    assert "spell_ability" in ws_payload
    assert ws_payload["spell_ability"] is None


def test_forge_preserves_totem_bear_aspect_and_2024_blessed_strikes_and_strips_racial_asi():
    """Choice-bearing features (Totem Bear Aspect, 2024 Blessed Strikes/Elemental Fury) preserve choices;
    racial ASI boilerplate is stripped even when source=='Race'."""
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats_service import sync_character_stats

    totem_barb = inject_mandatory_character_grants(
        {
            "char_name": "Krag",
            "dnd_edition": "2014 Edition",
            "char_class": "Barbarian",
            "subclass": "Path of the Totem Warrior",
            "char_level": 6,
            "race": "Human",
            "background": "Outlander",
            "stats": {"STR": 16, "DEX": 14, "CON": 16, "INT": 8, "WIS": 12, "CHA": 8},
            "features_traits": [
                {
                    "name": "Ability Score Increase (Variant Human)",
                    "description": "+1 STR, +1 CON",
                    "source": "Race",
                },
                {
                    "name": "Aspect of the Beast",
                    "description": "Bear: Your carrying capacity (including maximum load and maximum lift) is doubled.",
                    "source": "Subclass",
                },
            ],
        },
        edition="2014 Edition",
        is_forge=True,
    )
    assert not any(
        "ability score increase" in str(f.get("name") or "").lower()
        for f in totem_barb["features_traits"]
    )
    aspect = next(
        f for f in totem_barb["features_traits"] if f.get("name") == "Aspect of the Beast"
    )
    assert "Bear:" in aspect["description"]
    synced_barb = sync_character_stats(totem_barb)
    assert synced_barb["carrying_capacity_lb"] == 480.0  # 15 * 16 STR * 2 Bear

    cleric24 = inject_mandatory_character_grants(
        {
            "char_name": "Sera",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Cleric",
            "subclass": "Life Domain",
            "char_level": 7,
            "race": "Human",
            "background": "Acolyte",
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 18, "CHA": 12},
            "features_traits": [
                {
                    "name": "Blessed Strikes",
                    "description": "Potent Spellcasting: Add your Wisdom modifier to Cleric cantrip damage.",
                }
            ],
        },
        edition="2024 Revision (5.5e)",
        is_forge=True,
    )
    bs = next(f for f in cleric24["features_traits"] if f.get("name") == "Blessed Strikes")
    assert "Potent Spellcasting" in bs["description"]


def test_unarmed_strike_edge_cases_and_pdf_resolver_parity():
    """Word-boundary natural weapon matching ('Crown of Thorns' != 'horns'), multi-dice preservation,
    flat '1 bludgeoning' upgrade, and PDF resolver full-name/top-subclass/Magic Initiate parity."""
    from backend.services.stats_service import sync_character_stats

    # 1. 'Crown of Thorns' does not false-match 'horns'; multi-dice 2d10 preserved; flat '1 bludgeoning' upgrades to 1d8
    monk15 = sync_character_stats(
        {
            "char_name": "Azrael",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "char_level": 15,
            "stats": {"STR": 10, "DEX": 20, "CON": 14, "INT": 8, "WIS": 18, "CHA": 10},
            "features_traits": [{"name": "Crown of Thorns", "description": "Decorative relic."}],
            "weapons": [
                {"name": "Unarmed Strike", "damage_dice": "1d10 bludgeoning"},
                {"name": "Unarmed Strike (Gloves)", "damage_dice": "2d10 force"},
                {"name": "Unarmed Strike (Raw)", "damage_dice": "1 bludgeoning"},
            ],
        }
    )
    assert monk15["weapons"][0]["damage_dice"] == "1d8 bludgeoning"
    assert monk15["weapons"][1]["damage_dice"] == "2d10 force"
    assert monk15["weapons"][2]["damage_dice"] == "1d8 bludgeoning"
    assert monk15["weapons"][2]["damage"] == "1d8 + 5 bludgeoning"

    # 2. PDF resolver handles full ability name ('Wisdom'), classes lacking per-entry subclass, and Magic Initiate
    ek_top_sub = {
        "char_name": "Kael",
        "dnd_edition": "2014 Edition",
        "char_class": "Fighter",
        "subclass": "Eldritch Knight",
        "char_level": 5,
        "classes": [{"class_name": "Fighter", "level": 5}],
        "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 16, "WIS": 10, "CHA": 10},
        "proficiency_bonus": 3,
        "spell_ability": "Wisdom",
    }
    ek_fields = PDFMappingProvider("standard_5e").get_field_data(ek_top_sub)
    assert ek_fields["Spellcasting Class 2"] == "Fighter"
    assert ek_fields["SpellcastingAbility 2"] == "WIS"

    magic_init_fighter = {
        "char_name": "Talia",
        "dnd_edition": "2024 Revision (5.5e)",
        "char_class": "Fighter",
        "char_level": 2,
        "stats": {"STR": 16, "DEX": 14, "CON": 14, "INT": 14, "WIS": 10, "CHA": 10},
        "proficiency_bonus": 2,
        "features_traits": [
            {"name": "Origin Feat: Magic Initiate (Wizard)", "description": "Wizard spells."}
        ],
        "spells": {},
    }
    mi_synced = sync_character_stats(magic_init_fighter)
    assert mi_synced["spell_ability"] == "INT"
    mi_fields = PDFMappingProvider("standard_2024").get_field_data(mi_synced)
    assert mi_fields["SpellcastingAbility 2"] == "INT"


def test_flat_unarmed_with_bonus_multiclass_pdf_priority_and_choice_features():
    """Verify flat unarmed strikes with damage_bonus/inline +N upgrade in 2014 & 2024,
    multiclass PDF resolver prioritizes standard casting classes & advancements feats,
    and forge preserves choice-bearing features (Deft Explorer, Disciple of the Elements, Rune Carver)."""
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats_service import sync_character_stats

    # 1. Flat unarmed strikes with existing damage_bonus or inline +N upgrade cleanly in 2014 (1d4) & 2024 (1d6)
    for edition, expected_die in [("2014 Edition", "1d4"), ("2024 Revision (5.5e)", "1d6")]:
        mc_monk = sync_character_stats(
            {
                "char_name": "Vex",
                "dnd_edition": edition,
                "char_class": "Fighter",
                "char_level": 2,
                "classes": [
                    {"class_name": "Fighter", "level": 1},
                    {"class_name": "Monk", "level": 1},
                ],
                "stats": {"STR": 16, "DEX": 16, "CON": 14, "INT": 10, "WIS": 14, "CHA": 10},
                "weapons": [
                    {
                        "name": "Unarmed Strike",
                        "damage_dice": "1 bludgeoning",
                        "damage_bonus": "+3",
                    },
                    {
                        "name": "Unarmed Strike (Inline)",
                        "damage": "1 + 3 bludgeoning",
                    },
                ],
            }
        )
        assert mc_monk["weapons"][0]["damage_dice"] == f"{expected_die} bludgeoning"
        assert mc_monk["weapons"][0]["damage"] == f"{expected_die} + 3 bludgeoning"
        assert mc_monk["weapons"][1]["damage_dice"] == f"{expected_die} bludgeoning"
        assert mc_monk["weapons"][1]["damage"] == f"{expected_die} + 3 bludgeoning"

    # 2. Multiclass PDF priority: standard casting class (Cleric / Wizard) wins over earlier subclass caster (EK / Shadow Monk)
    ek_cleric = sync_character_stats(
        {
            "char_name": "Valen",
            "dnd_edition": "2014 Edition",
            "char_class": "Fighter",
            "char_level": 7,
            "classes": [
                {"class_name": "Fighter", "level": 5, "subclass": "Eldritch Knight"},
                {"class_name": "Cleric", "level": 2, "subclass": "Life Domain"},
            ],
            "stats": {"STR": 16, "DEX": 10, "CON": 14, "INT": 14, "WIS": 16, "CHA": 10},
        }
    )
    ek_cleric_fields = PDFMappingProvider("standard_5e").get_field_data(ek_cleric)
    assert ek_cleric_fields["Spellcasting Class 2"] == "Cleric"
    assert ek_cleric_fields["SpellcastingAbility 2"] == "WIS"

    shadow_wiz_2024 = sync_character_stats(
        {
            "char_name": "Nyx",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Monk",
            "char_level": 7,
            "classes": [
                {"class_name": "Monk", "level": 5, "subclass": "Warrior of Shadow"},
                {"class_name": "Wizard", "level": 2},
            ],
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 16, "WIS": 14, "CHA": 10},
        }
    )
    sw_fields = PDFMappingProvider("standard_2024").get_field_data(shadow_wiz_2024)
    assert sw_fields["Spellcasting Class 2"] == "Wizard"
    assert sw_fields["SpellcastingAbility 2"] == "INT"

    # 3. Spell-granting feat stored in advancements (2024 Fey Touched) & 2014 Magic Initiate (Wizard) trigger Page 3
    adv_feat_fighter = {
        "char_name": "Lira",
        "dnd_edition": "2024 Revision (5.5e)",
        "char_class": "Fighter",
        "char_level": 4,
        "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 14, "CHA": 10},
        "proficiency_bonus": 2,
        "advancements": [{"level": 4, "type": "feat", "name": "Fey Touched"}],
        "features_traits": [],
        "spells": {},
    }
    adv_fields = PDFMappingProvider("standard_2024").get_field_data(adv_feat_fighter)
    assert adv_fields["SpellcastingAbility 2"] == "WIS"

    mi_2014_fighter = sync_character_stats(
        {
            "char_name": "Dorn",
            "dnd_edition": "2014 Edition",
            "char_class": "Fighter",
            "char_level": 4,
            "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 14, "WIS": 10, "CHA": 10},
            "features_traits": [{"name": "Magic Initiate (Wizard)", "source": "Feat"}],
            "spells": {},
        }
    )
    assert mi_2014_fighter["spell_ability"] == "INT"

    # 4. Forge canonicalization preserves AI-selected specifics on Deft Explorer (2024) & Rune Carver (2014)
    ranger24 = inject_mandatory_character_grants(
        {
            "char_name": "Elowen",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Ranger",
            "char_level": 2,
            "race": "Human",
            "background": "Guide",
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "features_traits": [
                {
                    "name": "Deft Explorer",
                    "description": "Expertise in Stealth; bonus languages: Elvish and Sylvan.",
                    "source": "Class",
                }
            ],
        },
        edition="2024 Revision (5.5e)",
        is_forge=True,
    )
    deft = next(f for f in ranger24["features_traits"] if f.get("name") == "Deft Explorer")
    assert "Stealth" in deft["description"] and "Sylvan" in deft["description"]

    rune_knight14 = inject_mandatory_character_grants(
        {
            "char_name": "Bram",
            "dnd_edition": "2014 Edition",
            "char_class": "Fighter",
            "subclass": "Rune Knight",
            "char_level": 3,
            "race": "Human",
            "background": "Soldier",
            "stats": {"STR": 16, "DEX": 12, "CON": 16, "INT": 10, "WIS": 10, "CHA": 10},
            "features_traits": [
                {
                    "name": "Bonus Proficiencies, Rune Carver & Giant's Might",
                    "description": "Chosen Runes: Cloud Rune and Fire Rune.",
                    "source": "Subclass",
                }
            ],
        },
        edition="2014 Edition",
        is_forge=True,
    )
    rc = next(f for f in rune_knight14["features_traits"] if "Rune Carver" in (f.get("name") or ""))
    assert "Cloud Rune" in rc["description"] and "Fire Rune" in rc["description"]


def test_narud_arcane_archer_fixes_and_code_review_edge_cases(tmp_path):
    """Verify:
    1. Regular character HPCurrent (injured=42 & unconscious=0) exports accurately.
    2. Backend weapons.py preserves damage_type on trailing-bonus formulas ('1d8 bludgeoning + 5').
    3. Forge strips future features WITHOUT deleting L3 Four Elements 'Elemental Disciplines' or L2 2024 Ranger 'Expertise'.
    4. Forge & PDF dedupe scaling-tier ('Action Surge'/'(1 use)'), generic choice parent ('Fighting Style'),
       combined 'A & B' subclass features, and Variant Human creation placeholders.
    5. Arcane Archer Fighter gets DEX/INT/CON stat priority, preserves/injects Variant Human L1 feat alongside L14 Alert,
       omits blank Page 3 when cantrip-only (Prestidigitation), and renders Arcane Shot Save DC on Page 1
       (while retaining Page 3 if Arcane Archer also has Magic Initiate).
    """
    import io

    from pypdf import PdfReader

    from backend.repositories.rules_repository import RulesRepository
    from backend.services.forge.ai_forge import _enforce_deterministic_forge_stats
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats_service import sync_character_stats
    from backend.utils.pdf_exporter import export_character_to_pdf

    # 1. Injured & 0-HP regular characters export exact HPCurrent
    for hp_curr, expected in [(42, "42"), (0, "0")]:
        hp_fields = PDFMappingProvider("standard_5e").get_field_data(
            {
                "char_name": "Wounded",
                "char_class": "Fighter",
                "char_level": 5,
                "hp_max": 100,
                "hp_current": hp_curr,
                "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
            }
        )
        assert hp_fields["HPMax"] == "100"
        assert hp_fields["HPCurrent"] == expected

    # 2. Trailing-bonus weapon formula ('1d8 bludgeoning + 5') preserves damage type on backend
    monk_trailing = sync_character_stats(
        {
            "char_name": "Kira",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "char_level": 15,
            "stats": {"STR": 10, "DEX": 20, "CON": 14, "INT": 8, "WIS": 18, "CHA": 10},
            "weapons": [{"name": "Unarmed Strike", "damage": "1d8 bludgeoning + 5"}],
        }
    )
    assert monk_trailing["weapons"][0]["damage_dice"] == "1d8 bludgeoning"
    assert monk_trailing["weapons"][0]["damage"] == "1d8 + 5 bludgeoning"

    # 3. L3 2014 Four Elements Monk 'Elemental Disciplines' & L2 2024 Ranger 'Expertise' survive forge stripping
    four_elem = inject_mandatory_character_grants(
        {
            "char_name": "Aang",
            "dnd_edition": "2014 Edition",
            "char_class": "Monk",
            "subclass": "Way of the Four Elements",
            "char_level": 3,
            "race": "Human",
            "background": "Hermit",
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "features_traits": [
                {
                    "name": "Elemental Disciplines",
                    "description": "Chosen: Fangs of the Fire Snake.",
                    "source": "Subclass",
                },
                {
                    "name": "Elemental Disciplines (6th Level)",
                    "description": "Hallucinated future L6 upgrade.",
                    "source": "Subclass",
                },
            ],
        },
        edition="2014 Edition",
        is_forge=True,
    )
    fe_names = [f.get("name") for f in four_elem["features_traits"]]
    assert "Elemental Disciplines" in fe_names
    assert "Elemental Disciplines (6th Level)" not in fe_names

    ranger_l2_2024 = inject_mandatory_character_grants(
        {
            "char_name": "Syl",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Ranger",
            "char_level": 2,
            "race": "Human",
            "background": "Guide",
            "stats": {"STR": 10, "DEX": 16, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "features_traits": [
                {
                    "name": "Expertise (Stealth)",
                    "description": "Doubled proficiency bonus for Stealth.",
                    "source": "Class",
                }
            ],
        },
        edition="2024 Revision (5.5e)",
        is_forge=True,
    )
    assert any(f.get("name") == "Expertise (Stealth)" for f in ranger_l2_2024["features_traits"])

    # 4 & 5. Arcane Archer Fighter 15 (Variant Human, 2014): DEX>INT>CON ASIs, L1 feat preserved/injected,
    # no duplicate Action Surge/Extra Attack/Indomitable/Fighting Style/combined A & B, and 2-page PDF.
    repo = RulesRepository()
    narud = {
        "char_name": "Narud",
        "dnd_edition": "2014 Edition",
        "char_class": "Fighter",
        "subclass": "Arcane Archer",
        "char_level": 15,
        "classes": [{"class_name": "Fighter", "level": 15, "subclass": "Arcane Archer"}],
        "race": "Variant Human",
        "background": "Outlander",
        "stats": {"STR": 10, "DEX": 15, "CON": 13, "INT": 14, "WIS": 12, "CHA": 8},
        "advancements": [{"level": 14, "type": "Feat", "name": "Alert"}],
        "features_traits": [
            {
                "name": "Fighting Style: Archery",
                "description": "+2 bonus to ranged weapon attacks.",
            },
            {"name": "Action Surge", "description": "Take one additional action."},
            {"name": "Extra Attack (2)", "description": "Attack three times."},
            {"name": "Indomitable (2 uses)", "description": "Reroll a failed saving throw twice."},
            {"name": "Arcane Archer Lore", "description": "Gain Arcana and Prestidigitation."},
            {"name": "Arcane Shot", "description": "Banishing, Bursting, Grasping, Seeking Arrow."},
            {"name": "Magic Arrow", "description": "Arrows count as magical."},
            {"name": "Curving Shot", "description": "Bonus action redirect missed arrow."},
        ],
        "spells": {"cantrips": ["Prestidigitation"]},
        "prepared_spells": ["Prestidigitation"],
        "weapons": [{"name": "Longbow", "damage_dice": "1d8 piercing"}],
        "equipment": [{"name": "Studded Leather Armor", "equipped": True}],
    }
    _enforce_deterministic_forge_stats(
        char_data=narud,
        char_class="Fighter",
        race="Variant Human",
        background="Outlander",
        target_level=15,
        edition="2014 Edition",
        stats_mode="standard",
        rolled_stats=None,
        auto_feats=True,
        repo=repo,
    )
    narud = inject_mandatory_character_grants(
        narud, edition="2014 Edition", auto_feats=True, is_forge=True
    )
    narud = sync_character_stats(narud)

    # DEX maxed to 20 (NOT STR!), INT boosted, Longbow = +12 (5 DEX + 5 PB + 2 Archery), 1d8 + 5
    assert narud["stats"]["DEX"] == 20
    assert narud["stats"]["STR"] <= 12
    assert narud["stats"]["INT"] >= 16
    assert narud["weapons"][0]["attack_bonus"] == "+12"
    assert narud["weapons"][0]["damage"] == "1d8 + 5 piercing"

    # Variant Human gets mandatory L1 feat (Sharpshooter) alongside L14 Alert
    adv_levels_and_feats = [
        (a.get("level"), a.get("name"))
        for a in narud["advancements"]
        if str(a.get("type") or "").lower() == "feat"
    ]
    assert (1, "Sharpshooter") in adv_levels_and_feats
    assert (14, "Alert") in adv_levels_and_feats

    # No duplicate Action Surge, Extra Attack, Indomitable, generic Fighting Style, combined A & B, or VH placeholders
    f_names = [f.get("name") for f in narud["features_traits"]]
    assert sum("action surge" in n.lower() for n in f_names) == 1
    assert sum("extra attack" in n.lower() for n in f_names) == 1
    assert sum("indomitable" in n.lower() for n in f_names) == 1
    assert "Fighting Style" not in f_names
    assert "Fighting Style: Archery" in f_names
    assert "Arcane Archer Lore & Arcane Shot" not in f_names
    assert "Magic Arrow & Curving Shot" not in f_names
    assert "Bonus Feat" not in f_names
    assert "Skills" not in f_names

    # PDF export omits blank Page 3 Spellcasting Sheet and displays Arcane Shot Save DC + Prestidigitation on Page 1
    tpl_path, _ = _resolve_test_template_pdf(tmp_path)
    pdf_bytes = export_character_to_pdf(narud, tpl_path)
    reader = PdfReader(io.BytesIO(pdf_bytes))
    assert len(reader.pages) == 2
    fields = PDFMappingProvider("standard_5e").get_field_data(narud)
    assert "Spellcasting Class 2" not in fields
    expected_aa_dc = 8 + 5 + (narud["stats"]["INT"] - 10) // 2
    assert f"Arcane Shot Save DC: {expected_aa_dc} (INT)" in fields["AttacksSpellcasting"]
    assert "Cantrips: Prestidigitation" in fields["AttacksSpellcasting"]
    assert "Spellcasting:" not in fields["AttacksSpellcasting"]

    # Arcane Archer who ALSO took Magic Initiate keeps Page 3
    narud_mi = dict(narud)
    narud_mi["features_traits"] = list(narud["features_traits"]) + [
        {"name": "Magic Initiate (Wizard)", "source": "Feat", "description": "Wizard spells."}
    ]
    mi_pdf_bytes = export_character_to_pdf(narud_mi, tpl_path)
    assert len(PdfReader(io.BytesIO(mi_pdf_bytes)).pages) == 3

    # Legacy DB character with pre-existing duplicate features still exports cleanly deduplicated on PDF
    legacy_narud = dict(narud)
    legacy_narud["features_traits"] = [
        {"name": "Fighting Style: Archery", "description": "+2 ranged."},
        {"name": "Fighting Style", "description": "Choose one of the following options."},
        {"name": "Action Surge", "description": "Extra action."},
        {
            "name": "Action Surge (1 use)",
            "description": "Starting at 2nd level, take extra action.",
        },
        {"name": "Indomitable (1 use)", "description": "Reroll once."},
        {"name": "Indomitable (2 uses)", "description": "Reroll twice."},
        {"name": "Arcane Archer Lore", "description": "Arcana + Prestidigitation."},
        {"name": "Arcane Shot", "description": "4 options."},
        {"name": "Arcane Archer Lore & Arcane Shot", "description": "Combined summary."},
    ]
    legacy_fields = PDFMappingProvider("standard_5e").get_field_data(legacy_narud)
    combined_pdf_feats = (
        legacy_fields["Features and Traits"] + "\n" + legacy_fields.get("Feat+Traits", "")
    )
    assert "Action Surge (1 use):" in combined_pdf_feats
    assert "Action Surge:" not in combined_pdf_feats
    assert "Indomitable (2 uses):" in combined_pdf_feats
    assert "Indomitable (1 use):" not in combined_pdf_feats
    assert "Fighting Style: Archery: +2 ranged." in combined_pdf_feats
    assert "Fighting Style: Choose one" not in combined_pdf_feats
    assert "Arcane Archer Lore & Arcane Shot:" not in combined_pdf_feats
    assert legacy_fields["AttacksSpellcasting"].count("Action Surge") == 1

    # Variant Human explicit L1 feat in advancements is preserved (not dropped) by _enforce_deterministic_forge_stats
    vh_explicit = {
        "char_name": "Kestrel",
        "dnd_edition": "2014 Edition",
        "char_class": "Fighter",
        "subclass": "Arcane Archer",
        "char_level": 6,
        "race": "Variant Human",
        "background": "Outlander",
        "stats": {"STR": 10, "DEX": 15, "CON": 13, "INT": 14, "WIS": 12, "CHA": 8},
        "advancements": [
            {"level": 1, "type": "Feat", "name": "Crossbow Expert"},
            {"level": 4, "type": "Feat", "name": "Alert"},
        ],
        "features_traits": [{"name": "Fighting Style: Archery", "description": "+2 ranged."}],
    }
    _enforce_deterministic_forge_stats(
        char_data=vh_explicit,
        char_class="Fighter",
        race="Variant Human",
        background="Outlander",
        target_level=6,
        edition="2014 Edition",
        stats_mode="standard",
        rolled_stats=None,
        auto_feats=True,
        repo=repo,
    )
    vh_feat_advs = [
        (a.get("level"), a.get("name"))
        for a in vh_explicit["advancements"]
        if str(a.get("type") or "").lower() == "feat"
    ]
    assert (1, "Crossbow Expert") in vh_feat_advs
    assert (4, "Alert") in vh_feat_advs


def test_all_13_classes_l15_2014_and_2024_rules_parity(tmp_path):
    """Verify key cross-class rules fixed by the 13-class Level 15 audit:
    - Battle Smith Artificer 'Battle Ready' uses INT on magic weapons (2014 & 2024) and tracks Arcane Jolt + Spell-Storing Item.
    - 2014 Totem Warrior Barbarian (no bonus_spells) omits blank Page 3; 2024 Wild Heart keeps Page 3.
    - Destroy Undead (CR or below), Wild Shape (CR, no fly/swim), Favored Enemy, Natural Explorer, Divine Strike,
      Improved Critical, and Channel Divinity collapse cleanly without duplicates.
    - Lore Bard L15 gets +3 skills (10 total) & 21 spells; Sorcerer caps at 14 class spells; Warlock gets 13 Pact + 3 Arcanum;
      High Elf Wizard gets 6 cantrips; Open Hand Monk gets Wholeness of Body; Paladin gets Cleansing Touch.
    """
    import io

    from pypdf import PdfReader

    from backend.repositories.rules_repository import RulesRepository
    from backend.services.forge.ai_forge import _enforce_deterministic_forge_stats
    from backend.services.rules_service import inject_mandatory_character_grants
    from backend.services.stats.core import feature_scaling_base_key
    from backend.services.stats_service import sync_character_stats
    from backend.utils.pdf_exporter import export_character_to_pdf

    repo = RulesRepository()

    def _build_l15(cls: str, sub: str, race: str, bg: str, ed: str, weps=None):
        c = {
            "char_name": f"{cls}15",
            "dnd_edition": ed,
            "char_class": cls,
            "subclass": sub,
            "char_level": 15,
            "classes": [{"class_name": cls, "level": 15, "subclass": sub}],
            "race": race,
            "background": bg,
            "stats": {"STR": 12, "DEX": 12, "CON": 12, "INT": 12, "WIS": 12, "CHA": 12},
            "weapons": weps or [],
            "spells": {},
        }
        _enforce_deterministic_forge_stats(c, cls, race, bg, 15, ed, "standard", None, True, repo)
        c = inject_mandatory_character_grants(c, edition=ed, auto_feats=True, is_forge=True)
        return sync_character_stats(c)

    # 1. Artificer Battle Smith: Battle Ready uses INT on +1 Longsword in both 2014 & 2024
    for ed in ("2014 Edition", "2024 Revision (5.5e)"):
        art = _build_l15(
            "Artificer",
            "Battle Smith",
            "Rock Gnome",
            "Guild Artisan",
            ed,
            weps=[{"name": "Longsword", "damage_dice": "1d8 slashing", "magic_bonus": 1}],
        )
        int_mod = (art["stats"]["INT"] - 10) // 2
        assert art["weapons"][0]["attack_bonus"] == f"+{int_mod + 5 + 1}"
        assert art["weapons"][0]["damage"] == f"1d8 + {int_mod + 1} slashing"
        if ed == "2014 Edition":
            res_names = {r["name"] for r in art["class_resources"]}
            assert {"Flash of Genius", "Arcane Jolt", "Spell-Storing Item"}.issubset(res_names)

    # 2. 2014 Totem Warrior omits blank Page 3; 2024 Wild Heart keeps Page 3
    tpl_path, _ = _resolve_test_template_pdf(tmp_path)
    totem14 = _build_l15(
        "Barbarian", "Path of the Totem Warrior", "Half-Orc", "Outlander", "2014 Edition"
    )
    assert totem14.get("spell_ability") is None
    assert len(PdfReader(io.BytesIO(export_character_to_pdf(totem14, tpl_path))).pages) == 2
    wild24 = _build_l15(
        "Barbarian", "Path of the Wild Heart", "Half-Orc", "Outlander", "2024 Revision (5.5e)"
    )
    assert wild24.get("spell_ability") == "WIS"
    assert len(PdfReader(io.BytesIO(export_character_to_pdf(wild24, tpl_path))).pages) == 3

    # 3. Scaling-tier & parent collapse across Cleric, Druid, Fighter, Paladin, Ranger (zero duplicate base keys)
    for cls, sub, race, bg in [
        ("Cleric", "Life Domain", "Hill Dwarf", "Acolyte"),
        ("Druid", "Circle of the Moon", "Wood Elf", "Hermit"),
        ("Fighter", "Champion", "Variant Human", "Soldier"),
        ("Paladin", "Oath of Devotion", "Dragonborn", "Noble"),
        ("Ranger", "Hunter", "Wood Elf", "Outlander"),
    ]:
        built = _build_l15(cls, sub, race, bg, "2014 Edition")
        bases = [
            feature_scaling_base_key(f.get("name"))
            for f in built["features_traits"]
            if isinstance(f, dict)
        ]
        dups = [b for b in bases if b and bases.count(b) > 1]
        assert not dups, f"{cls} has duplicate feature base keys: {dups}"

    # 4. Lore Bard (10 skills, 21 spells), Warlock (13 Pact + 3 Arcanum + Fiend resources),
    #    Sorcerer (14 class spells + 2 Tiefling = 16), High Elf Wizard (6 cantrips),
    #    Open Hand Monk (Wholeness of Body), Devotion Paladin (Cleansing Touch)
    bard = _build_l15("Bard", "College of Lore", "Half-Elf", "Entertainer", "2014 Edition")
    assert len(bard["skill_proficiencies"]) == 10
    assert sum(len(bard["spells"].get(f"level_{t}") or []) for t in range(1, 10)) == 21

    warlock = _build_l15("Warlock", "The Fiend", "Tiefling", "Charlatan", "2014 Edition")
    assert (
        sum(len(warlock["spells"].get(f"level_{t}") or []) for t in range(1, 6)) == 15
    )  # 13 + 2 racial
    assert sum(len(warlock["spells"].get(f"level_{t}") or []) for t in range(6, 9)) == 3
    w_res = {r["name"] for r in warlock["class_resources"]}
    assert {
        "Dark One's Own Luck",
        "Hurl Through Hell",
        "Mystic Arcanum (6th-Level)",
        "Mystic Arcanum (7th-Level)",
        "Mystic Arcanum (8th-Level)",
    }.issubset(w_res)
    assert "Mystic Arcanum (9th-Level)" not in w_res

    sorc = _build_l15("Sorcerer", "Draconic Bloodline", "Tiefling", "Charlatan", "2014 Edition")
    assert (
        sum(len(sorc["spells"].get(f"level_{t}") or []) for t in range(1, 10)) == 16
    )  # 14 + 2 racial

    wiz = _build_l15("Wizard", "School of Evocation", "High Elf", "Sage", "2014 Edition")
    assert len(wiz["spells"].get("cantrips") or []) == 6

    monk = _build_l15("Monk", "Way of the Open Hand", "Variant Human", "Hermit", "2014 Edition")
    assert "Wholeness of Body" in {r["name"] for r in monk["class_resources"]}

    paladin = _build_l15("Paladin", "Oath of Devotion", "Dragonborn", "Noble", "2014 Edition")
    assert "Cleansing Touch" in {r["name"] for r in paladin["class_resources"]}


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_vector_pdf_sheet_exporter_non_caster_caster_and_overflow(edition):
    """Verify Clean Vector 5e/2024 PDF layout:
    - Non-caster Monk exports 2 pages with selectable text, edition-accurate labels, and no blank Page 3.
    - Spellcaster Cleric exports 3 pages with Spell Save DC, Slots, and prepared spells.
    - Long feature lists reflow across Page 2's full 2-column width and overflow cleanly with edition label.
    """
    import io

    import pdfplumber

    from backend.services.stats_service import sync_character_stats

    is_2024 = "2024" in edition
    monk = sync_character_stats(
        {
            "char_name": "Azrael",
            "dnd_edition": edition,
            "char_class": "Monk",
            "subclass": "Warrior of the Open Hand" if is_2024 else "Way of the Open Hand",
            "char_level": 15,
            "race": "Human",
            "background": "Hermit",
            "stats": {"STR": 10, "DEX": 20, "CON": 14, "INT": 8, "WIS": 20, "CHA": 10},
            "weapons": [{"name": "Unarmed Strike", "damage_dice": "1d4 bludgeoning"}],
        }
    )
    monk_pdf = export_character_to_pdf(monk, layout="vector")
    assert monk_pdf and len(monk_pdf) > 2000
    with pdfplumber.open(io.BytesIO(monk_pdf)) as pdf:
        assert len(pdf.pages) == 2
        p1_text = pdf.pages[0].extract_text() or ""
        assert "Azrael" in p1_text
        assert "20" in p1_text  # Unarmored Defense AC = 10 + 5 DEX + 5 WIS
        assert "+5" in p1_text  # PB / DEX mod
        if is_2024:
            assert "SPECIES" in p1_text
            assert "HEROIC INSPIRATION" in p1_text
            assert "1d10" in p1_text
        else:
            assert "RACE" in p1_text
            assert "INSPIRATION" in p1_text
            assert "HEROIC INSPIRATION" not in p1_text
            assert "1d8" in p1_text

    cleric = sync_character_stats(
        {
            "char_name": "Elowen",
            "dnd_edition": edition,
            "char_class": "Cleric",
            "subclass": "Life Domain",
            "char_level": 5,
            "stats": {"STR": 14, "DEX": 10, "CON": 14, "INT": 10, "WIS": 18, "CHA": 12},
            "spells": {"cantrips": ["Sacred Flame"], "level_1": ["Bless"], "level_2": ["Aid"]},
        }
    )
    cleric_pdf = export_character_to_pdf(cleric, layout="vector")
    assert cleric_pdf
    with pdfplumber.open(io.BytesIO(cleric_pdf)) as pdf:
        assert len(pdf.pages) == 3
        p3_text = pdf.pages[2].extract_text() or ""
        assert "Sacred Flame" in p3_text
        assert "Bless" in p3_text
        assert "Aid" in p3_text

    # Overflow continuation test: Page 2 Additional Features & Traits must reflow across wide box (>430pt)
    long_monk = dict(monk)
    long_monk["features_traits"] = [
        {"name": f"Discipline {i}", "description": "Detailed martial technique " * 14}
        for i in range(1, 26)
    ]
    overflow_pdf = export_character_to_pdf(long_monk, layout="vector")
    with pdfplumber.open(io.BytesIO(overflow_pdf)) as pdf:
        assert len(pdf.pages) >= 3
        p2_words = pdf.pages[1].extract_words()
        # Wide box on Page 2 spans x=[222..583]; reflowed text must extend well past 430pt
        wide_words = [w for w in p2_words if w["top"] > 310 and w["bottom"] < 650 and w["x1"] > 430]
        assert wide_words, "Page 2 Additional Features & Traits did not reflow across full width"
        p3_text = pdf.pages[2].extract_text() or ""
        expected_fmt = "Clean Vector 5.5e (2024)" if is_2024 else "Clean Vector 5e"
        assert expected_fmt in p3_text
        all_txt = "\n".join(p.extract_text() or "" for p in pdf.pages)
        assert "Discipline 25" in all_txt


def test_vector_pdf_sheet_companion_multiclass_pact_and_guards(monkeypatch):
    """Verify companion skills/Hit Dice, multiclass spent HD + Death Saves, Warlock Pact slots,
    large spellbook overflow indicator, corrupted portrait fallback, DoS page cap, and fail-closed guards.
    """
    import io

    import pdfplumber

    from backend.services.stats_service import sync_character_stats
    from backend.utils.pdf_exporter import export_companion_to_pdf
    from backend.utils.vector_pdf_sheet import MAX_OVERFLOW_PAGES, render_vector_character_sheet

    # 1. Companion / Wild Shape derives skills from stats and does not fabricate '1d8' Hit Dice
    owner = sync_character_stats(
        {
            "char_name": "Sylva",
            "dnd_edition": "2024 Revision (5.5e)",
            "char_class": "Druid",
            "char_level": 8,
            "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 12, "WIS": 18, "CHA": 10},
        }
    )
    beast = {
        "name": "Dire Wolf",
        "kind": "wild_shape",
        "creature_type": "Beast",
        "ac": 14,
        "hp_max": 37,
        "hp_current": 37,
        "speed": "50 ft.",
        "stats": {"STR": 17, "DEX": 15, "CON": 15, "INT": 3, "WIS": 12, "CHA": 7},
        "attacks": [
            {
                "name": "Bite",
                "kind": "attack",
                "attack_bonus": 5,
                "damage": "2d6+3",
                "damage_type": "piercing",
            }
        ],
    }
    comp_pdf = export_companion_to_pdf(owner, beast, is_wild_shape=False, layout="vector")
    assert comp_pdf
    with pdfplumber.open(io.BytesIO(comp_pdf)) as pdf:
        p1_text = pdf.pages[0].extract_text() or ""
        assert "+3 Athletics (Str)" in p1_text
        assert "-4 Arcana (Int)" in p1_text
        assert "1d8" not in p1_text

    # 2. 3-class multiclass: banner, spent Hit Dice, live Death Saves, Hit Dice width fit
    multi = sync_character_stats(
        {
            "char_name": "Vex",
            "dnd_edition": "2014 Edition",
            "char_class": "Fighter",
            "char_level": 15,
            "classes": [
                {"class_name": "Fighter", "level": 10},
                {"class_name": "Wizard", "level": 3},
                {"class_name": "Rogue", "level": 2},
            ],
            "hit_dice": "10d10, 3d6, 2d8",
            "hit_dice_used_by_size": {"d10": 2, "d6": 1},
            "death_saves": {"successes": 2, "failures": 1},
            "skill_expertise": ["Stealth"],
            "stats": {"STR": 16, "DEX": 18, "CON": 14, "INT": 14, "WIS": 10, "CHA": 10},
        }
    )
    multi_pdf = export_character_to_pdf(multi, layout="vector")
    assert multi_pdf
    with pdfplumber.open(io.BytesIO(multi_pdf)) as pdf:
        p1_text = pdf.pages[0].extract_text() or ""
        assert "Fighter 10 / Wizard 3 / Rogue 2" in p1_text
        assert "8d10" in p1_text
        # Verify Hit Dice Total text stays inside Hit Dice box right edge (~303pt)
        hd_words = [w for w in pdf.pages[0].extract_words() if "10d10" in w["text"]]
        assert hd_words and all(w["x1"] <= 303.0 for w in hd_words)

    # 3. Multiclass Sorcerer 5 / Warlock 5: Pact Magic slots + >12 L1 spells indicator
    sorlock = sync_character_stats(
        {
            "char_name": "Malakor",
            "dnd_edition": "2014 Edition",
            "char_class": "Sorcerer",
            "char_level": 10,
            "classes": [
                {"class_name": "Sorcerer", "level": 5},
                {"class_name": "Warlock", "level": 5},
            ],
            "stats": {"STR": 8, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 20},
            "spell_slots": {
                "level_1": {"max": 4, "used": 1},
                "level_3": {"max": 2, "used": 0},
                "pact": {"level": 3, "max": 2, "used": 1},
            },
            "spells": {
                "cantrips": [f"Cantrip {i}" for i in range(1, 11)],
                "level_1": [f"Arcane Bolt {i}" for i in range(1, 17)],
            },
        }
    )
    sorlock_pdf = export_character_to_pdf(sorlock, layout="vector")
    assert sorlock_pdf
    with pdfplumber.open(io.BytesIO(sorlock_pdf)) as pdf:
        assert len(pdf.pages) == 3
        p3_text = pdf.pages[2].extract_text() or ""
        assert "PACT" in p3_text
        assert "more prepared/known" in p3_text

    # 4. DoS overflow page cap & corrupted portrait stream fallback
    huge = dict(owner)
    huge["features_traits"] = [
        {"name": f"Epic {i}", "description": "Very long lore text " * 50} for i in range(1, 180)
    ]
    mp = PDFMappingProvider("standard_2024")
    huge_pdf = render_vector_character_sheet(
        huge,
        mp.get_field_data(huge),
        mp.mapping,
        has_page3_content=False,
        portrait_stream=io.BytesIO(b"not-a-valid-image"),
    )
    with pdfplumber.open(io.BytesIO(huge_pdf)) as pdf:
        assert len(pdf.pages) <= 2 + MAX_OVERFLOW_PAGES
        p2_text = pdf.pages[1].extract_text() or ""
        assert "[Character Portrait]" in p2_text
        last_text = pdf.pages[-1].extract_text() or ""
        assert "truncated" in last_text.lower()

    # 5. Fail-closed on missing mapping & reject invalid layout
    with pytest.raises(ValueError, match="Unsupported PDF layout"):
        export_character_to_pdf(owner, layout="bogus")

    monkeypatch.setattr(PDFMappingProvider, "_load_mapping", lambda self: {})
    assert export_character_to_pdf(owner, layout="vector") is None


def test_export_pdf_router_layout_query_param(monkeypatch):
    """Verify character, companion, and wild-shape /export-pdf endpoints default to vector,
    forward layout=fillable cleanly, and reject invalid layout with 422.
    """
    import io

    import pdfplumber
    from fastapi.testclient import TestClient
    from pypdf import PdfReader

    from server.db_async import get_database
    from server.dependencies.auth import get_current_user
    from server.main import app
    from server.rate_limiter import limiter

    char_doc = {
        "char_id": "vec-router-1",
        "owner_id": "u-vec",
        "char_name": "Kaelen",
        "dnd_edition": "2024 Revision (5.5e)",
        "char_class": "Fighter",
        "char_level": 5,
        "race": "Human",
        "background": "Soldier",
        "inspiration": True,
        "stats": {"STR": 16, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
        "wild_shape": {
            "active": True,
            "beast_name": "Brown Bear",
            "beast_hp": 34,
            "beast_hp_max": 34,
            "beast_ac": 11,
            "beast_speed": "40 ft.",
            "beast_stats": {"STR": 19, "DEX": 10, "CON": 16, "INT": 2, "WIS": 13, "CHA": 7},
            "beast_attacks": [],
        },
        "companions": [
            {
                "id": "comp-1",
                "name": "Fenris",
                "kind": "familiar",
                "creature_type": "Beast",
                "ac": 13,
                "hp_max": 20,
                "hp_current": 20,
                "speed": "40 ft.",
                "stats": {"STR": 14, "DEX": 15, "CON": 12, "INT": 4, "WIS": 12, "CHA": 6},
                "attacks": [],
            }
        ],
    }

    class _FakeColl:
        async def find_one(self, query):
            if query.get("char_id") == "vec-router-1" or query.get("id") == "comp-1":
                return (
                    dict(char_doc["companions"][0])
                    if query.get("id") == "comp-1"
                    else dict(char_doc)
                )
            return None

    class _FakeDB:
        def __getitem__(self, name):
            return _FakeColl()

    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: _FakeDB()
    app.dependency_overrides[get_current_user] = lambda: {"id": "u-vec", "username": "player"}
    try:
        client = TestClient(app)
        # 1. Default (vector) returns clean non-AcroForm PDF with selectable 2024 text
        r_vec = client.post("/api/v1/characters/vec-router-1/export-pdf")
        assert r_vec.status_code == 200
        assert r_vec.headers["content-type"] == "application/pdf"
        assert r_vec.content.startswith(b"%PDF")
        assert not PdfReader(io.BytesIO(r_vec.content)).get_fields()
        with pdfplumber.open(io.BytesIO(r_vec.content)) as pdf:
            p1_txt = pdf.pages[0].extract_text() or ""
            assert "Kaelen" in p1_txt
            assert "SPECIES" in p1_txt
            assert "HEROIC INSPIRATION" in p1_txt

        # 2. Companion & Wild Shape default vector endpoints work cleanly
        r_comp = client.post("/api/v1/characters/vec-router-1/companions/comp-1/export-pdf")
        assert r_comp.status_code == 200
        assert r_comp.content.startswith(b"%PDF")
        r_ws = client.post("/api/v1/characters/vec-router-1/wild-shape/export-pdf")
        assert r_ws.status_code == 200
        assert r_ws.content.startswith(b"%PDF")

        # 3. Explicit ?layout=fillable forwards layout='fillable'
        seen_layouts = []

        def _fake_export(char_data, template_path=None, *, layout="fillable"):
            seen_layouts.append(layout)
            return b"%PDF-1.4\n%%EOF\n"

        monkeypatch.setattr("server.routers.character_router.export_character_to_pdf", _fake_export)
        r_fill = client.post("/api/v1/characters/vec-router-1/export-pdf?layout=fillable")
        assert r_fill.status_code == 200
        assert seen_layouts == ["fillable"]

        # 4. Invalid layout returns 422 on all 3 endpoints
        for url in (
            "/api/v1/characters/vec-router-1/export-pdf?layout=invalid",
            "/api/v1/characters/vec-router-1/companions/comp-1/export-pdf?layout=invalid",
            "/api/v1/characters/vec-router-1/wild-shape/export-pdf?layout=invalid",
        ):
            assert client.post(url).status_code == 422
    finally:
        app.dependency_overrides = orig
        limiter.reset()


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_l15_all_classes_audit_regression_fixes(edition, monkeypatch):
    """Regression suite covering systemic L15 rules & PDF parity fixes across 2014 and 2024."""
    import io

    import pdfplumber
    from fastapi import HTTPException

    from backend.services.forge.manual_forge import forge_character_manual
    from backend.services.stats_service import sync_character_stats

    is_2024 = "2024" in edition

    # 1. Gloom Stalker L7 Iron Mind (WIS save) + L3 Dread Ambusher (+WIS Init) + 2024 Roving (+10 ft)
    gloom = sync_character_stats(
        {
            "char_name": "Kael",
            "dnd_edition": edition,
            "char_class": "Ranger",
            "subclass": "Gloom Stalker",
            "char_level": 15,
            "race": "Elf" if is_2024 else "Wood Elf",
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 16, "CHA": 10},
            "saving_throws": ["STR", "DEX"],
            "equipment": [{"name": "Studded Leather Armor", "equipped": True}],
        }
    )
    assert "WIS" in gloom["saving_throws"]
    assert gloom["saving_throw_values"]["WIS"] == 8  # +3 WIS + 5 PB
    assert gloom["initiative_modifier"] == 7  # +4 DEX + 3 WIS
    if is_2024:
        assert gloom["speed"] == 40  # 30 base + 10 Roving

    # 2. 2024 Assassin Init Advantage & Weapon Mastery cap (3rd weapon not tagged)
    rogue = sync_character_stats(
        {
            "char_name": "Vex",
            "dnd_edition": edition,
            "char_class": "Rogue",
            "subclass": "Assassin",
            "char_level": 15,
            "stats": {"STR": 8, "DEX": 18, "CON": 14, "INT": 12, "WIS": 12, "CHA": 12},
            "weapons": [
                {"name": "Dagger", "damage_dice": "1d4 piercing"},
                {"name": "Shortbow", "damage_dice": "1d6 piercing"},
                {"name": "Shortsword", "damage_dice": "1d6 piercing"},
            ],
        }
    )
    if is_2024:
        assert rogue["initiative_advantage"] is True
        assert len(rogue.get("weapon_masteries") or []) == 2
        mastery_tagged = [
            w for w in rogue["weapons"] if "mastery" in str(w.get("properties") or "").lower()
        ]
        assert len(mastery_tagged) == 2

    # 3. Infused Armor + Infused Shield AC, Paladin Defense in description, Origin Feat (Tough) +30 HP
    art = sync_character_stats(
        {
            "char_name": "Tink",
            "dnd_edition": edition,
            "char_class": "Artificer",
            "subclass": "Battle Smith",
            "char_level": 15,
            "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": 18, "WIS": 10, "CHA": 10},
            "equipment": [
                {"name": "Half Plate Armor (+1 Infused: Enhanced Defense)", "equipped": True},
                {"name": "Shield (+1 Infused: Repulsion Shield)", "equipped": True},
            ],
            "features_traits": [
                {"name": "Origin Feat (Tough)", "source": "Farmer", "description": "+2 HP/level"},
                {
                    "name": "Fighting Style",
                    "source": "Class",
                    "description": "You adopt Defense (+1 AC while wearing armor).",
                },
            ],
        }
    )
    assert art["armor_class"] == 22  # Half Plate 15 + 1 + DEX 2 + Shield 2 + 1 + Defense 1
    assert art["feat_hp_bonus"] == 30
    assert art["hp_max"] == 138  # 108 base + 30 Tough

    # 4. Battle Master Superiority Dice (6, short) + 2024 Monk Wholeness of Body WIS mod
    bm = sync_character_stats(
        {
            "char_name": "Garrick",
            "dnd_edition": edition,
            "char_class": "Fighter",
            "subclass": "Battle Master",
            "char_level": 15,
            "stats": {"STR": 18, "DEX": 14, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
        }
    )
    res_map = {r["name"]: r for r in bm["class_resources"]}
    assert "Superiority Dice" in res_map
    assert res_map["Superiority Dice"]["max"] == 6
    assert res_map["Superiority Dice"]["recharge"] == "short"

    monk = sync_character_stats(
        {
            "char_name": "Kira",
            "dnd_edition": edition,
            "char_class": "Monk",
            "subclass": "Warrior of the Open Hand" if is_2024 else "Way of the Open Hand",
            "char_level": 15,
            "stats": {"STR": 10, "DEX": 18, "CON": 14, "INT": 10, "WIS": 18, "CHA": 10},
        }
    )
    m_res = {r["name"]: r for r in monk["class_resources"]}
    assert m_res["Wholeness of Body"]["max"] == (4 if is_2024 else 1)

    # 5. Barbarian Totem Warrior exports 2-page PDF without Spellcasting Page 3
    barb = sync_character_stats(
        {
            "char_name": "Grog",
            "dnd_edition": edition,
            "char_class": "Barbarian",
            "subclass": "Path of the Totem Warrior",
            "char_level": 15,
            "stats": {"STR": 18, "DEX": 14, "CON": 16, "INT": 8, "WIS": 12, "CHA": 10},
            "spells": {"level_1": ["Speak with Animals"], "level_2": ["Beast Sense"]},
        }
    )
    barb_pdf = export_character_to_pdf(barb, layout="vector")
    assert barb_pdf
    with pdfplumber.open(io.BytesIO(barb_pdf)) as pdf:
        assert len(pdf.pages) == 2

    # 6. forge_character_manual falls back deterministically on HTTP 503 and seeds class expertise
    def _raise_503(_prompt):
        raise HTTPException(status_code=503, detail="The AI is currently experiencing high demand.")

    monkeypatch.setattr("backend.services.forge.manual_forge.generate_ai_json", _raise_503)
    built_rogue = forge_character_manual(
        target_level=15,
        race="Halfling" if is_2024 else "Lightfoot Halfling",
        char_class="Rogue",
        background="Criminal",
        subclass="Assassin",
        alignment="Neutral",
        gender="Neutral",
        name="Shadow",
        base_stats={"STR": 8, "DEX": 16, "CON": 14, "INT": 12, "WIS": 12, "CHA": 12},
        skill_proficiencies=["Acrobatics", "Deception", "Perception", "Stealth"],
        saving_throws=[],
        spell_ability=None,
        concept="Level 15 Assassin",
        edition=edition,
    )
    assert len(built_rogue["skill_expertise"]) == 4
    assert built_rogue["tool_proficiencies"]


def test_vector_pdf_ability_box_puts_score_above_modifier():
    """Vector PDF ability boxes render the raw score in the main box and the modifier in the bottom oval."""
    from unittest.mock import MagicMock

    from backend.utils.vector_pdf_sheet import _draw_ability_box

    mock_canvas = MagicMock()
    _draw_ability_box(
        mock_canvas, x=20.0, y=100.0, w=50.0, h=60.0, label="DEXTERITY", mod="+5", score="20"
    )

    drawn = [(call.args[1], call.args[2]) for call in mock_canvas.drawCentredString.call_args_list]
    by_text = {text: y for y, text in drawn}
    assert "DEXTERITY" in by_text
    assert "20" in by_text
    assert "+5" in by_text
    # Label at top, score in main box below label, modifier in bottom oval below score
    assert by_text["DEXTERITY"] > by_text["20"] > by_text["+5"]
