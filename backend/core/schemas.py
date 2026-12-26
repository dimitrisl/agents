import math
import re
import uuid
from builtins import int as BuiltinInt
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, Field, computed_field, field_validator, model_validator


def _parse_weight_field(v: Any) -> Optional[float]:
    if v is None or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        val = float(v)
        return max(0.0, val) if math.isfinite(val) else None
    text = str(v).strip()
    if not text:
        return None
    if re.match(r"^\s*-", text):
        return 0.0
    mixed = re.search(r"(\d+)\s+(\d+)\s*/\s*(\d+)", text)
    if mixed and BuiltinInt(mixed.group(3)) != 0:
        return max(
            0.0,
            float(
                BuiltinInt(mixed.group(1)) + BuiltinInt(mixed.group(2)) / BuiltinInt(mixed.group(3))
            ),
        )
    frac = re.search(r"(\d+)\s*/\s*(\d+)", text)
    if frac and BuiltinInt(frac.group(2)) != 0:
        return max(0.0, float(BuiltinInt(frac.group(1)) / BuiltinInt(frac.group(2))))
    match = re.search(r"(\d+(?:\.\d+)?|\.\d+)", text)
    return max(0.0, float(match.group(1))) if match else None


class StatBlock(BaseModel):
    STR: int = 10
    DEX: int = 10
    CON: int = 10
    INT: int = 10
    WIS: int = 10
    CHA: int = 10

    @field_validator("STR", "DEX", "CON", "INT", "WIS", "CHA")
    @classmethod
    def validate_stats(cls, v):
        if v in range(1, 31):
            return v
        else:
            raise ValueError("invalid stat.")


class DmModifiersSchema(BaseModel):
    """DM-controlled flat bonuses/penalties applied per character in campaigns."""

    attack_bonus: int = Field(default=0, ge=-100, le=100)
    damage_bonus: int = Field(default=0, ge=-100, le=100)
    ac_bonus: int = Field(default=0, ge=-100, le=100)
    speed_bonus: int = Field(default=0, ge=-300, le=300)
    hp_max_bonus: int = Field(default=0, ge=-500, le=500)
    initiative_bonus: int = Field(default=0, ge=-100, le=100)
    saving_throws_bonus: int = Field(default=0, ge=-100, le=100)
    ability_checks_bonus: int = Field(default=0, ge=-100, le=100)
    spell_save_dc_bonus: int = Field(default=0, ge=-100, le=100)
    passive_perception_bonus: int = Field(default=0, ge=-100, le=100)
    note: str = Field(default="", max_length=500)

    @field_validator("note", mode="before")
    @classmethod
    def coerce_note_str(cls, v):
        return "" if v is None else str(v)


class WeaponEffect(BaseModel):
    """A situational bonus on a weapon, e.g. "vs Undead" +1d6 radiant.

    Dice/bonuses are added to rolls only when the player switches the effect on;
    a note-only effect (e.g. "instant death on a finishing hit") is just shown.
    """

    label: str
    dice: str = ""
    damage_bonus: int = 0
    attack_bonus: int = 0
    damage_type: str = ""
    note: str = ""

    @field_validator("damage_bonus", "attack_bonus", mode="before")
    @classmethod
    def parse_signed_int(cls, v):
        # AI imports and hand edits send "+2", "2 ", "" or null.
        if v is None or (isinstance(v, str) and not v.strip()):
            return 0
        if isinstance(v, str):
            match = re.search(r"[+-]?\s*\d+", v)
            return int(match.group(0).replace(" ", "")) if match else 0
        return v

    @field_validator("dice", "damage_type", "note", mode="before")
    @classmethod
    def none_to_empty(cls, v):
        return "" if v is None else v


class Weapon(BaseModel):
    name: str
    attack_bonus: str = "+0"
    damage_dice: str = ""
    damage_bonus: str = "+0"
    range: Optional[str] = None
    properties: Optional[str] = None
    is_custom: bool = False
    magic_bonus: int = 0
    ability_modifier: Optional[str] = None  # Explicit scaling stat (e.g., 'STR', 'DEX')
    damage: Optional[str] = None  # Added for legacy support/internal formula storage
    description: Optional[str] = ""
    proficient: Optional[bool] = True
    misc_attack_bonus: Optional[int] = 0
    misc_damage_bonus: Optional[int] = 0
    damage_type: Optional[str] = ""
    conditional_effects: List[WeaponEffect] = Field(default_factory=list)
    exhaustion_attack_penalty_applied: int = 0
    dm_attack_bonus_applied: int = 0
    dm_damage_bonus_applied: int = 0
    global_attack_bonus_applied: int = 0
    global_damage_bonus_applied: int = 0
    magic_bonus_suppressed_applied: int = 0
    ammo_count: Optional[int] = None
    ammo_max: Optional[int] = None
    weight: Optional[float] = None
    resolved_weight_lb: Optional[float] = None
    weight_ignored: bool = False

    @field_validator("ammo_count", "ammo_max", mode="before")
    @classmethod
    def validate_non_negative_ammo(cls, v: Any) -> Optional[int]:
        if v is None or isinstance(v, bool) or (isinstance(v, str) and not v.strip()):
            return None
        try:
            return max(0, BuiltinInt(v))
        except (ValueError, TypeError):
            return None

    @field_validator("weight", "resolved_weight_lb", mode="before")
    @classmethod
    def validate_weapon_weight(cls, v: Any) -> Optional[float]:
        return _parse_weight_field(v)

    @field_validator("properties", "range", mode="before")
    @classmethod
    def convert_list_to_str(cls, v):
        if isinstance(v, list):
            return ", ".join(str(item) for item in v if item is not None)
        return v

    @classmethod
    def normalize_dict(cls, data: Dict[str, Any]) -> Dict[str, Any]:
        """Maps UI labels to backend field names and provides defaults."""
        field_map = {
            "Weapon Name": "name",
            "To Hit": "attack_bonus",
            "Damage Dice": "damage_dice",
            "Dmg Bonus": "damage_bonus",
            "Custom": "is_custom",
            "Properties": "properties",
            "Range": "range",
            "+X": "magic_bonus",
        }
        normalized = {}
        for k, v in data.items():
            normalized[field_map.get(k, k)] = v

        # Ensure core combat fields trigger is_custom if they don't look standard
        # (This logic is moved from mechanics_service to here)
        if not normalized.get("is_custom"):
            atk = str(normalized.get("attack_bonus", "+0")).replace(" ", "")
            dmg_b = str(normalized.get("damage_bonus", "+0")).replace(" ", "")

            # If any core combat field was edited, we often want to lock it
            core_combat_fields = {
                "attack_bonus",
                "damage_dice",
                "damage_bonus",
                "damage",
            }
            if any(k in core_combat_fields for k in normalized):
                if (
                    not re.match(r"^[+-]?\d+$", atk)
                    or not re.match(r"^[+-]?\d+$", dmg_b)
                    or "damage" in normalized
                ):
                    normalized["is_custom"] = True
                elif normalized.get("attack_bonus") not in [None, "+0", "0", 0]:
                    normalized["is_custom"] = True

        return normalized

    @model_validator(mode="before")
    @classmethod
    def parse_damage_field(cls, data: Any) -> Any:
        if isinstance(data, dict):
            # Apply normalization first if it looks like UI data
            if any(k in data for k in ["Weapon Name", "To Hit", "Dmg Bonus"]):
                data = cls.normalize_dict(data)

            dmg = data.get("damage")
            if dmg and not data.get("damage_dice"):
                dice_match = re.match(r"^\s*(\d*d\d+)", str(dmg), re.I)
                if dice_match:
                    dice_part = dice_match.group(1)
                    type_match = re.search(r"([a-zA-Z][a-zA-Z\s]*)$", str(dmg))
                    dmg_type = type_match.group(1).strip() if type_match else ""
                    data["damage_dice"] = f"{dice_part} {dmg_type}".strip()

                    bonus_match = re.search(r"([+-]\s*\d+)", str(dmg))
                    if bonus_match:
                        data["damage_bonus"] = bonus_match.group(1).replace(" ", "")
                    else:
                        data["damage_bonus"] = "+0"
        return data


class CurrencySchema(BaseModel):
    cp: int = 0
    sp: int = 0
    ep: int = 0
    gp: int = 0
    pp: int = 0

    @field_validator("cp", "sp", "ep", "gp", "pp", mode="before")
    @classmethod
    def validate_non_negative(cls, v: Any) -> int:
        if v is None:
            return 0
        try:
            val = int(v)
            return max(0, val)
        except (ValueError, TypeError):
            return 0


class ClassResourceSchema(BaseModel):
    name: str
    current: int = 0
    max: int = 1
    recharge: str = "long"  # "short" or "long"
    # Filled in from data/rules/class_resources.json on save; hand-made pools are False.
    auto: bool = False
    # Extra uses on top of the rules (item, feat, house rule); included in max.
    bonus: int = 0

    @model_validator(mode="before")
    @classmethod
    def normalize_resource(cls, data: Any) -> Any:
        if isinstance(data, dict):
            raw_max = data.get("max")
            try:
                max_val = max(1, int(raw_max if raw_max is not None else 1))
            except (ValueError, TypeError):
                max_val = 1

            raw_cur = data.get("current")
            try:
                cur_val = max(0, min(max_val, int(raw_cur if raw_cur is not None else max_val)))
            except (ValueError, TypeError):
                cur_val = max_val

            data["max"] = max_val
            data["current"] = cur_val
            recharge_val = str(data.get("recharge") or "long").lower()
            data["recharge"] = "short" if recharge_val == "short" else "long"
        return data


class EquipmentItem(BaseModel):
    name: str
    quantity: int = 1
    equipped: bool = False
    attuned: bool = False
    ac_bonus: int = 0
    save_bonus: int = 0
    ability_check_bonus: int = 0
    spell_attack_bonus: int = 0
    spell_save_dc_bonus: int = 0
    bow_damage_bonus: int = 0
    mod1: str = "None"
    val1: int = 0
    mod2: str = "None"
    val2: int = 0
    description: Optional[str] = ""
    weight: Optional[float] = None
    resolved_weight_lb: Optional[float] = None
    weight_ignored: bool = False
    uses_current: Optional[int] = None
    uses_max: Optional[int] = None

    @field_validator("quantity", mode="before")
    @classmethod
    def validate_quantity(cls, v: Any) -> int:
        if v is None:
            return 1
        try:
            val = int(v)
            return max(0, val)
        except (ValueError, TypeError):
            return 1

    @field_validator("weight", "resolved_weight_lb", mode="before")
    @classmethod
    def validate_item_weight(cls, v: Any) -> Optional[float]:
        return _parse_weight_field(v)

    @field_validator("uses_current", "uses_max", mode="before")
    @classmethod
    def validate_uses_field(cls, v: Any) -> Optional[int]:
        if v is None or isinstance(v, bool) or (isinstance(v, str) and not v.strip()):
            return None
        try:
            return max(0, BuiltinInt(v))
        except (ValueError, TypeError):
            return None


class FeatureTrait(BaseModel):
    name: str
    description: str
    source: Optional[str] = None


class Advancement(BaseModel):
    level: int
    type: str  # Feat, Origin Feat, ASI
    name: str
    description: str


class SpellList(BaseModel):
    cantrips: List[str] = Field(default_factory=list)
    level_1: List[str] = Field(default_factory=list)
    level_2: List[str] = Field(default_factory=list)
    level_3: List[str] = Field(default_factory=list)
    level_4: List[str] = Field(default_factory=list)
    level_5: List[str] = Field(default_factory=list)
    level_6: List[str] = Field(default_factory=list)
    level_7: List[str] = Field(default_factory=list)
    level_8: List[str] = Field(default_factory=list)
    level_9: List[str] = Field(default_factory=list)

    @model_validator(mode="before")
    @classmethod
    def clean_spell_lists(cls, data: Any) -> Any:
        if isinstance(data, list):
            cleaned = {f"level_{i}": [] for i in range(1, 10)}
            cleaned["cantrips"] = []
            try:
                from backend.repositories.rules_repository import RulesRepository

                repo = RulesRepository()
                all_spells = list(repo.get_all_spells("2014")) + list(repo.get_all_spells("2024"))
                spell_lvl_map = {
                    s["name"].lower(): s.get("level", 1)
                    for s in all_spells
                    if isinstance(s, dict) and "name" in s
                }
            except Exception:
                spell_lvl_map = {}

            for item in data:
                if isinstance(item, dict):
                    name = (item.get("name") or item.get("spell_name") or "").strip()
                    lvl = item.get("level")
                elif item is not None:
                    name = str(item).strip()
                    lvl = None
                else:
                    continue

                if not name:
                    continue

                if lvl is None:
                    lvl = spell_lvl_map.get(name.lower(), 1)

                if lvl == 0 or str(lvl).lower() == "cantrip":
                    cleaned["cantrips"].append(name)
                elif isinstance(lvl, int) and 1 <= lvl <= 9:
                    cleaned[f"level_{lvl}"].append(name)
                else:
                    cleaned["level_1"].append(name)
            return cleaned
        if not isinstance(data, dict):
            return data
        cleaned = {}
        levels = [f"level_{i}" for i in range(1, 10)] + ["cantrips"]
        for lvl in levels:
            val = data.get(lvl)
            if val is None or not isinstance(val, list):
                cleaned[lvl] = []
            else:
                clean_lvl = []
                for item in val:
                    if isinstance(item, dict):
                        name = item.get("name") or item.get("spell_name")
                        if name:
                            clean_lvl.append(str(name))
                    elif item is not None:
                        clean_lvl.append(str(item))
                cleaned[lvl] = clean_lvl
        return cleaned


class DeathSavesSchema(BaseModel):
    successes: int = 0
    failures: int = 0


class ClassEntry(BaseModel):
    class_name: str
    level: int = 1
    subclass: Optional[str] = None
    caster_type: Optional[str] = None


def _safe_int(v: Any, default: int) -> int:
    if v is None or isinstance(v, bool):
        return default
    try:
        return int(v)
    except (ValueError, TypeError):
        return default


def _normalize_stat_block_dict(v: Any) -> Any:
    if isinstance(v, dict):
        upper_map = {str(k).upper(): val for k, val in v.items() if val is not None}
        return {
            k: max(1, min(30, _safe_int(upper_map.get(k), 10)))
            for k in ("STR", "DEX", "CON", "INT", "WIS", "CHA")
        }
    return v


class CompanionAttackSchema(BaseModel):
    name: str = "Strike"
    kind: Literal["attack", "save", "utility"] = "attack"
    attack_bonus: int = 0
    base_attack_bonus: Optional[int] = None
    damage: str = "1d4"
    damage_type: str = "bludgeoning"
    notes: Optional[str] = ""

    @field_validator("attack_bonus", mode="before")
    @classmethod
    def coerce_attack_bonus(cls, v: Any) -> int:
        if v is None or isinstance(v, bool):
            return 0
        try:
            return int(str(v).strip().lstrip("+"))
        except (ValueError, TypeError):
            return 0


SidekickClassType = Literal["warrior", "expert", "spellcaster"]
SidekickRoleType = Literal["attacker", "defender", "mage", "healer", "prodigy"]


class CompanionSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    owner_id: Optional[str] = None
    char_id: Optional[str] = None
    campaign_name: Optional[str] = None
    name: str = "Companion"
    kind: Literal[
        "beast_form",
        "familiar",
        "primal_companion",
        "steel_defender",
        "eldritch_cannon",
        "drake_companion",
        "steed",
        "summon",
        "sidekick",
        "custom",
    ] = "custom"
    template_id: Optional[str] = None
    auto_scale: bool = False
    sidekick_class: Optional[SidekickClassType] = None
    sidekick_subclass: Optional[SidekickRoleType] = None
    sidekick_level: Optional[int] = Field(default=None, ge=1, le=20)
    hit_die: Optional[int] = Field(default=None, ge=4, le=20)
    base_hp_max: Optional[int] = Field(default=None, ge=1)
    base_ac: Optional[int] = Field(default=None, ge=1, le=35)
    base_stats: Optional[StatBlock] = None
    creature_type: str = "Beast"
    size: str = "Medium"
    cr: Optional[str] = None
    ac: int = Field(default=12, ge=1, le=35)
    hp_current: int = Field(default=10, ge=0)
    hp_max: int = Field(default=10, ge=1)
    hp_temp: int = Field(default=0, ge=0)
    speed: str = "30 ft."
    stats: StatBlock = Field(default_factory=StatBlock)
    saving_throws: List[str] = Field(default_factory=list)
    senses: List[str] = Field(default_factory=list)
    attacks: List[CompanionAttackSchema] = Field(default_factory=list)
    traits: List[FeatureTrait] = Field(default_factory=list)
    spells: List[str] = Field(default_factory=list)
    spell_slots: Dict[str, Dict[str, int]] = Field(default_factory=dict)
    spell_ability: Optional[str] = None
    spell_save_dc: Optional[int] = None
    is_active: bool = True
    notes: Optional[str] = ""
    version: int = Field(default=1, ge=1)
    updated_at: Optional[str] = None

    @field_validator("stats", mode="before")
    @classmethod
    def normalize_stats(cls, v: Any) -> Any:
        return _normalize_stat_block_dict(v)

    @field_validator("base_stats", mode="before")
    @classmethod
    def normalize_base_stats(cls, v: Any) -> Any:
        if v is None:
            return None
        return _normalize_stat_block_dict(v)

    @field_validator("hp_current", mode="before")
    @classmethod
    def clamp_hp_current(cls, v: Any) -> int:
        return max(0, _safe_int(v, 0))

    @field_validator("hp_max", mode="before")
    @classmethod
    def clamp_hp_max(cls, v: Any) -> int:
        return max(1, _safe_int(v, 1))


class WildShapeStateSchema(BaseModel):
    active: bool = False
    beast_id: Optional[str] = None
    beast_name: str = ""
    cr: Optional[str] = None
    beast_ac: int = Field(default=10, ge=1, le=35)
    beast_hp_current: int = Field(default=1, ge=0)
    beast_hp_max: int = Field(default=1, ge=1)
    beast_speed: str = "30 ft."
    beast_stats: StatBlock = Field(default_factory=StatBlock)
    beast_senses: List[str] = Field(default_factory=list)
    attacks: List[CompanionAttackSchema] = Field(default_factory=list)
    traits: List[FeatureTrait] = Field(default_factory=list)
    temp_hp_granted: int = Field(default=0, ge=0)
    edition_mode: Literal["2014", "2024"] = "2014"

    @field_validator("beast_stats", mode="before")
    @classmethod
    def normalize_beast_stats(cls, v: Any) -> Any:
        return _normalize_stat_block_dict(v)


class CharacterSchema(BaseModel):
    char_id: Optional[str] = None
    owner_id: Optional[str] = None
    char_name: str
    is_npc: bool = False
    gender: Optional[str] = "Unknown"
    char_class: str
    subclass: Optional[str] = None
    char_level: int = 1
    classes: List[ClassEntry] = Field(default_factory=list)
    race: str
    background: str
    alignment: Optional[str] = "Neutral"
    backstory: Optional[str] = ""
    armor_class: int = 10
    ac_breakdown: Optional[Dict[str, Any]] = None
    hp_max: int = 10
    hp_current: Optional[int] = None
    hp_temp: int = 0
    death_saves: DeathSavesSchema = Field(default_factory=DeathSavesSchema)
    hit_dice_used: int = 0
    hit_dice_used_by_size: Dict[str, int] = Field(default_factory=dict)
    speed: int = 30
    base_speed: Optional[int] = None
    heavy_armor_speed_penalty: Optional[int] = 0
    base_hp_max: Optional[int] = None
    pre_dm_hp_max: Optional[int] = None
    proficiency_bonus: int = 2
    base_stats: Optional[StatBlock] = None
    stats: StatBlock
    equip_stat_bonuses: Dict[str, int] = Field(default_factory=dict)
    equip_hp_bonus: int = 0
    feat_hp_bonus: int = 0
    con_mod_applied: Optional[int] = None
    global_attack_bonus: int = 0
    global_damage_bonus: int = 0
    initiative_bonus: int = 0
    saving_throws: List[str] = Field(default_factory=list)
    skills: Dict[str, int] = Field(default_factory=dict)
    skill_proficiencies: List[str] = Field(default_factory=list)
    skill_expertise: List[str] = Field(default_factory=list)
    weapon_proficiencies: List[str] = Field(default_factory=list)
    senses: List[str] = Field(default_factory=list)
    damage_resistances: List[str] = Field(default_factory=list)
    damage_immunities: List[str] = Field(default_factory=list)
    damage_vulnerabilities: List[str] = Field(default_factory=list)
    derived_damage_resistances: List[str] = Field(default_factory=list)
    derived_damage_immunities: List[str] = Field(default_factory=list)
    save_advantages: List[str] = Field(default_factory=list)
    weapon_masteries: List[str] = Field(default_factory=list)
    weapons: List[Weapon] = Field(default_factory=list)
    version: int = 0
    equipment: List[EquipmentItem] = Field(default_factory=list)
    features_traits: List[FeatureTrait] = Field(default_factory=list)
    spells: SpellList = Field(default_factory=SpellList)
    prepared_spells: List[str] = Field(default_factory=list)
    always_prepared_spells: List[str] = Field(default_factory=list)
    max_prepared_spells: Optional[int] = None
    spell_slots: Dict[str, Dict[str, int]] = Field(default_factory=dict)
    concentrating_on: Optional[str] = None
    conditions: List[str] = Field(default_factory=list)
    spell_ability: Optional[str] = None
    spell_save_dc: Optional[int] = None
    spell_attack_bonus: Optional[str] = None
    hit_dice: Optional[str] = ""
    passive_perception: int = 10
    saving_throw_values: Dict[str, int] = Field(default_factory=dict)
    initiative_modifier: int = 0
    initiative_advantage: bool = False
    athletics_advantage: bool = False
    advancements: List[Advancement] = Field(default_factory=list)
    personality_traits: Optional[str] = ""
    ideals: Optional[str] = ""
    bonds: Optional[str] = ""
    flaws: Optional[str] = ""
    languages: List[str] = Field(default_factory=list)
    tool_proficiencies: List[str] = Field(default_factory=list)
    char_portrait: Optional[str] = None
    playstyle_guide: Optional[str] = ""
    dnd_edition: str = "2014 Edition"
    active_campaign: Optional[str] = None
    inspiration: bool = False
    exhaustion_level: int = Field(default=0, ge=0, le=6)
    exhaustion_bypass: bool = False
    magic_items_suppressed: bool = False
    dm_modifiers: DmModifiersSchema = Field(default_factory=DmModifiersSchema)
    dm_short_rest_unlocked: bool = False
    dm_long_rest_unlocked: bool = False
    dm_level_up_unlocked: bool = False
    dm_hp_bonus_applied: Optional[int] = 0
    currency: CurrencySchema = Field(default_factory=CurrencySchema)
    class_resources: List[ClassResourceSchema] = Field(default_factory=list)
    companions: List[CompanionSchema] = Field(default_factory=list, max_length=50)
    wild_shape: Optional[WildShapeStateSchema] = None
    total_weight_lb: float = 0.0
    carrying_capacity_lb: float = 150.0
    encumbrance_status: str = "unencumbered"
    weight_breakdown: Optional[Dict[str, Any]] = None

    @field_validator("total_weight_lb", mode="before")
    @classmethod
    def coerce_total_weight(cls, v: Any) -> float:
        if v is None or isinstance(v, bool):
            return 0.0
        try:
            return max(0.0, round(float(v), 2))
        except (ValueError, TypeError):
            return 0.0

    @field_validator("carrying_capacity_lb", mode="before")
    @classmethod
    def coerce_carrying_capacity(cls, v: Any) -> float:
        if v is None or isinstance(v, bool):
            return 150.0
        try:
            return max(0.0, round(float(v), 1))
        except (ValueError, TypeError):
            return 150.0

    @field_validator("encumbrance_status", mode="before")
    @classmethod
    def coerce_encumbrance_status(cls, v: Any) -> str:
        allowed = {"unencumbered", "encumbered", "heavily_encumbered", "over_capacity"}
        s = str(v or "unencumbered").strip().lower()
        return s if s in allowed else "unencumbered"

    @field_validator("currency", mode="before")
    @classmethod
    def normalize_currency(cls, v: Any) -> Any:
        if v is None:
            return CurrencySchema()
        if isinstance(v, dict):
            return CurrencySchema(**v)
        return v

    @field_validator(
        "damage_resistances",
        "damage_immunities",
        "damage_vulnerabilities",
        "derived_damage_resistances",
        "derived_damage_immunities",
        mode="before",
    )
    @classmethod
    def normalize_damage_defenses(cls, v: Any) -> List[str]:
        if not isinstance(v, (list, tuple, set)):
            return []
        out: List[str] = []
        seen = set()
        for item in v:
            clean = str(item or "").strip()
            low = clean.lower()
            if clean and low not in seen:
                seen.add(low)
                out.append(clean)
        return out

    @field_validator("class_resources", mode="before")
    @classmethod
    def normalize_class_resources(cls, v: Any) -> List[Any]:
        if not isinstance(v, list):
            return []
        return v

    @field_validator("companions", mode="before")
    @classmethod
    def normalize_companions(cls, v: Any) -> List[Any]:
        if not isinstance(v, list):
            return []
        return v

    @computed_field
    @property
    def total_hp_max(self) -> int:
        return self.hp_max

    @field_validator("spell_slots", mode="before")
    @classmethod
    def normalize_spell_slots(cls, v: Any) -> Dict[str, Dict[str, int]]:
        if not isinstance(v, dict):
            return {}
        normalized = {}
        for key, val in v.items():
            if isinstance(val, dict):
                max_val = int(val.get("max", val.get("total", 0)))
                used_val = int(val.get("used", 0))
                entry: Dict[str, int] = {"max": max_val, "used": used_val}
                for extra_key in ("level", "pact_max", "pact_used"):
                    if extra_key in val and val[extra_key] is not None:
                        entry[extra_key] = int(val[extra_key])
                normalized[key] = entry
            elif isinstance(val, (int, float)):
                normalized[key] = {"max": int(val), "used": 0}
            else:
                normalized[key] = {"max": 0, "used": 0}
        return normalized

    @field_validator("equipment", mode="before")
    @classmethod
    def convert_strings_to_items(cls, v):
        if isinstance(v, list):
            return [{"name": item} if isinstance(item, str) else item for item in v]
        return v

    @field_validator("features_traits", mode="before")
    @classmethod
    def convert_strings_to_features(cls, v):
        if isinstance(v, list):
            return [
                {"name": item, "description": "Imported feature"} if isinstance(item, str) else item
                for item in v
            ]
        return v

    @model_validator(mode="before")
    @classmethod
    def sanitize_class_subclass_and_spells(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data

        # 0. Legacy NPC Fallbacks
        if data.get("is_npc"):
            if not data.get("char_class"):
                data["char_class"] = "Monster"
            if not data.get("race"):
                data["race"] = "Unknown"
            if not data.get("background"):
                data["background"] = "None"

        # 1. Base class and Subclass splitting (only for single-class "Class Subclass" strings,
        # never multiclass "Fighter 5 / Wizard 3" or "Fighter 5" strings with levels)
        char_class = data.get("char_class")
        subclass = data.get("subclass")
        if isinstance(char_class, str):
            stripped_class = char_class.strip()
            if stripped_class != char_class:
                char_class = stripped_class
                data["char_class"] = stripped_class
            if stripped_class and " " in stripped_class and "/" not in stripped_class:
                parts = [p.strip() for p in stripped_class.split() if p.strip()]
                if len(parts) >= 2:
                    from backend.core.constants import SUBCLASSES_2014, SUBCLASSES_2024

                    known_classes = {
                        c.lower()
                        for c in list(SUBCLASSES_2014.keys()) + list(SUBCLASSES_2024.keys())
                    }
                    if parts[0].lower() in known_classes and not parts[1][:1].isdigit():
                        data["char_class"] = parts[0]
                        if not subclass:
                            data["subclass"] = " ".join(parts[1:])

        # 2. Spells type correction (e.g. from null/invalid type to dict)
        spells = data.get("spells")
        if spells is not None and not isinstance(spells, (dict, list, SpellList)):
            data["spells"] = {}

        return data


class MonsterEncounter(BaseModel):
    name: str
    hp: int
    ac: int
    dex: int = 10
    quantity: int = 1
    statblock_summary: Optional[str] = ""

    @field_validator("dex", "quantity", mode="before")
    @classmethod
    def default_missing_number(cls, v, info):
        """
        A generated statblock sometimes comes back with `"dex": null`. Without
        this the whole encounter fails validation and the caller falls back to
        the raw model output, which then rolls initiative on `None`.
        """
        if v is None or v == "":
            return 10 if info.field_name == "dex" else 1
        return v


class EncounterSchema(BaseModel):
    encounter_text: str
    monsters: List[MonsterEncounter] = Field(default_factory=list)


class LevelUpFeatMetadata(BaseModel):
    has_stat_choice: bool = False
    stat_choice_options: List[str] = Field(default_factory=list)
    stat_bonus: Dict[str, int] = Field(default_factory=dict)
    hp_bonus_per_level: int = 0
    flat_hp_bonus: int = 0
    category: str = ""


class LevelUpChoice(BaseModel):
    type: str  # subclass|feat|spell|other
    label: str
    options: List[str] = Field(default_factory=list)
    ai_recommendation: Optional[str] = None
    feat_metadata: Optional[Dict[str, LevelUpFeatMetadata]] = None


class MulticlassOptionSchema(BaseModel):
    class_name: str
    is_existing: bool = False
    current_level: int = 0
    target_level: int = 1
    hit_die: int = 8
    eligible: bool = True
    prerequisite_summary: str = ""
    missing_prerequisites: List[str] = Field(default_factory=list)
    granted_proficiencies: List[str] = Field(default_factory=list)


class LevelUpAnalysisSchema(BaseModel):
    automatic_changes: List[FeatureTrait] = Field(default_factory=list)
    hp_increase: int
    hp_bonus_per_level: int = 0
    new_total_hp: int
    choices_required: List[LevelUpChoice] = Field(default_factory=list)
    replaceable_spells: List[str] = Field(default_factory=list)
    spell_swap_options: List[str] = Field(default_factory=list)
    multiclass_options: List[MulticlassOptionSchema] = Field(default_factory=list)
    updated_proficiency_bonus: Optional[int] = None
    updated_spell_slots: Optional[Dict[str, int]] = None
    new_spells_known: List[str] = Field(default_factory=list)

    @computed_field
    @property
    def new_features(self) -> List[FeatureTrait]:
        """Alias for automatic_changes — kept for frontend compatibility."""
        return self.automatic_changes


class LevelUpApplyRequest(BaseModel):
    character_id: str
    analysis: LevelUpAnalysisSchema
    user_choices: Optional[Dict[str, Any]] = None


class LevelUpBuildRecommendation(BaseModel):
    build_name: str
    theme: str
    playstyle_summary: str
    personal_rationale: Optional[str] = None
    synergy_tags: List[str] = Field(default_factory=list)
    pros: List[str] = Field(default_factory=list)
    cons: List[str] = Field(default_factory=list)
    recommended_subclass: Optional[str] = None
    recommended_feat_or_asi: Optional[str] = None
    recommended_spells: List[str] = Field(default_factory=list)
    key_tactics: List[str] = Field(default_factory=list)
    future_milestones: List[str] = Field(default_factory=list)


class LevelUpRecommendationsRequest(BaseModel):
    character: CharacterSchema
    target_class: Optional[str] = None
    target_level: Optional[int] = None
    player_goal: Optional[str] = Field(default=None, max_length=300)
    force_refresh: bool = False


class LevelUpRecommendationsResponse(BaseModel):
    character_name: str
    target_class: str
    target_level: int
    builds: List[LevelUpBuildRecommendation] = Field(default_factory=list)
    cached: bool = False


class BuildValidationSchema(BaseModel):
    is_valid: bool
    issues: List[str] = Field(default_factory=list)
    suggestions: List[str] = Field(default_factory=list)
    corrections: Optional[Dict[str, Any]] = Field(default_factory=dict)


class UserSchema(BaseModel):
    username: str
    password_hash: str
    email: Optional[str] = None
    name: Optional[str] = None
    has_completed_tutorial: bool = False
    is_admin: bool = False
    created_at: Optional[str] = None


class WhisperSchema(BaseModel):
    id: str
    campaign_name: Optional[str] = None
    sender: str
    recipient: str
    message: str
    timestamp: str
    sender_user_id: Optional[str] = None
    sender_username: Optional[str] = None
    sender_character_id: Optional[str] = None
    sender_character_name: Optional[str] = None
    recipient_user_id: Optional[str] = None
    recipient_username: Optional[str] = None
    recipient_character_id: Optional[str] = None
    recipient_character_name: Optional[str] = None
    created_at: Optional[datetime] = None
    archived_at: Optional[datetime] = None
    has_open_report: bool = False
    sender_deleted: bool = False
    recipient_deleted: bool = False


class AdminUserSchema(BaseModel):
    id: str
    username: str
    email: Optional[str] = None
    name: Optional[str] = None
    created_at: Optional[str] = None
    is_admin: bool = False
    is_online: bool = False
    is_demo: bool = False
    must_change_password: bool = False
    character_count: int = 0
    dm_campaign_count: int = 0
    member_campaign_count: int = 0


class AdminPasswordResetResponse(BaseModel):
    user_id: str
    username: str
    temporary_password: str
    must_change_password: bool = True


class UserDeletionPreview(BaseModel):
    user_id: str
    username: str
    characters_to_delete: int = 0
    portraits_to_delete: int = 0
    user_maps_to_delete: int = 0
    map_images_to_delete: int = 0
    dm_campaigns_to_delete: int = 0
    dm_campaign_names: List[str] = Field(default_factory=list)
    player_characters_to_detach: int = 0
    memberships_to_remove: int = 0
    roll_requests_to_delete: int = 0
    whispers_to_archive: int = 0
    can_delete: bool = True
    blocking_reasons: List[str] = Field(default_factory=list)


class UserDeletionReport(UserDeletionPreview):
    deleted: bool = True


class WhisperReportCreateRequest(BaseModel):
    reason: str


class WhisperReportUpdateRequest(BaseModel):
    status: str  # "open" | "resolved" | "dismissed"
    resolution_note: Optional[str] = None


class WhisperReportSchema(BaseModel):
    report_id: str
    whisper_id: str
    campaign_name: str
    reported_by_user_id: str
    reported_by_username: Optional[str] = None
    reason: str
    created_at: datetime
    status: str = "open"
    resolution_note: Optional[str] = None
    resolved_at: Optional[datetime] = None
    resolved_by_user_id: Optional[str] = None
    whisper: Optional[Dict[str, Any]] = None
    context_whispers: List[Dict[str, Any]] = Field(default_factory=list)


# ==========================================
# API Response Schemas
# ==========================================
class SuccessResponseSchema(BaseModel):
    success: bool
    message: str


class EncounterSyncResponseSchema(SuccessResponseSchema):
    danger_indicator: Optional[str] = None


class NpcResponse(BaseModel):
    npc_markdown: str


class RiddleResponse(BaseModel):
    riddle_markdown: str


class SessionPrepResponse(BaseModel):
    session_markdown: str


class PlaystyleGuideResponse(BaseModel):
    guide_markdown: str


class PortraitResponse(BaseModel):
    success: bool
    portrait_url: str
    version: Optional[int] = None


class InviteCodeResponse(BaseModel):
    invite_code: str


class RulesQueryResponse(BaseModel):
    answer_markdown: str


class RulesCompareResponse(BaseModel):
    comparison_markdown: str


class RulesValidationResult(BaseModel):
    is_valid: bool
    issues: List[str]
    suggestions: List[str]
    corrections: Dict[str, Any]


class RulesValidationResponse(BaseModel):
    validation_result: RulesValidationResult


class RulesAutofixResponse(BaseModel):
    validation_result: Optional[RulesValidationResult] = None
    character: Dict[str, Any]


class CampaignMemberSchema(BaseModel):
    campaign_id: str
    user_id: str
    role: str  # "dm" or "player"
    character_id: Optional[str] = None
    joined_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


class CombatantConditionSchema(BaseModel):
    name: str
    expiresAtRound: Optional[int] = None


class InitiativeCombatantSchema(BaseModel):
    id: str
    char_id: Optional[str] = None
    name: str
    initiative: int
    hp: Optional[int] = None
    max_hp: Optional[int] = None
    ac: Optional[int] = None
    health_status: Optional[str] = None
    dex: int
    is_player: bool
    portrait: Optional[str] = None
    statblock: Optional[str] = None
    stats: Optional[Dict[str, Any]] = None
    traits: Optional[List[Dict[str, Any]]] = None
    actions: Optional[List[Dict[str, Any]]] = None
    legendary_actions: Optional[List[Dict[str, Any]]] = None
    size: Optional[Union[str, int]] = "Medium"
    cr: Optional[Union[str, float, int]] = None
    xp: Optional[int] = None
    conditions: List[CombatantConditionSchema] = Field(default_factory=list)
    deathSaves: Optional[DeathSavesSchema] = None


class EncounterStateSchema(BaseModel):
    round: int = 0
    activeCombatantId: Optional[str] = None
    combatants: List[InitiativeCombatantSchema] = Field(default_factory=list)
    danger_indicator: Optional[str] = None


class RaceSchema(BaseModel):
    name: str
    description: Optional[str] = None
    model_config = {"extra": "allow"}


class BackgroundSchema(BaseModel):
    name: str
    description: Optional[str] = None
    model_config = {"extra": "allow"}


class FeatSchema(BaseModel):
    name: str
    description: str
    model_config = {"extra": "allow"}


class SpellSchema(BaseModel):
    name: str
    level: int
    school: str
    description: str
    model_config = {"extra": "allow"}


class ItemSchema(BaseModel):
    name: str
    description: Optional[str] = None
    model_config = {"extra": "allow"}


class WeaponMasterySchema(BaseModel):
    name: str
    description: str
    model_config = {"extra": "allow"}


# ==========================================
# Campaign Entities (Lore, NPCs, Factions)
# ==========================================
class CampaignEntitySchema(BaseModel):
    id: Optional[str] = None
    campaign_name: str
    name: str
    type: str  # e.g., 'npc', 'villain', 'faction', 'location', 'lore'
    content: str  # Markdown description or notes
    tags: List[str] = Field(default_factory=list)
    stats: Optional[Dict[str, Any]] = None  # Flexible block for statblocks
    current_location_id: Optional[str] = None
    image_url: Optional[str] = None
    is_revealed: bool = False
    created_at: Optional[datetime] = None


class PasteExtractionRequest(BaseModel):
    raw_text: str


# ==========================================
# Session Forge & Logs
# ==========================================
class SessionLogSchema(BaseModel):
    id: Optional[str] = None
    campaign_name: str
    session_number: int
    title: str
    session_type: str = "audio"  # audio, text, or manual
    summary: str  # Markdown transcription/summary
    highlights: List[str] = Field(default_factory=list)
    in_game_date: Optional[str] = None
    real_world_date: Optional[datetime] = None
    extracted_entities: List[CampaignEntitySchema] = Field(default_factory=list)
    audio_file_id: Optional[str] = None
    is_revealed: bool = False
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class SessionPrepSchema(BaseModel):
    strong_start: str
    secrets_clues: List[str] = Field(default_factory=list)
    encounters: List[str] = Field(default_factory=list)
    key_npcs: List[str] = Field(default_factory=list)


class JourneyNodeSchema(BaseModel):
    location_name: str
    description: str
    session_number: int


class JourneyGraphResponse(BaseModel):
    nodes: List[JourneyNodeSchema] = Field(default_factory=list)


class SessionOutlineSchema(BaseModel):
    session_number: int
    main_event: str
    required_npcs: List[str] = Field(default_factory=list)
    location: str
    plot_hooks: List[str] = Field(default_factory=list)


class CampaignSkeletonSchema(BaseModel):
    id: Optional[str] = None
    campaign_name: str
    concept: str
    tone: str
    max_sessions: int
    plot_twists: List[str] = Field(default_factory=list)
    key_milestones: List[str] = Field(default_factory=list)
    generated_outlines: List[SessionOutlineSchema] = Field(default_factory=list)
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


# --- Combat Rules Refactor Schemas ---


class ScalingOption(BaseModel):
    label: str
    notation: str


class ScalingStep(BaseModel):
    level: int
    notation: str
    options: Optional[List[ScalingOption]] = None


# ==========================================
# Virtual Tabletop (VTT) Schemas
# ==========================================


class VTTTokenSchema(BaseModel):
    id: str
    name: str
    image_url: Optional[str] = None
    x: int = 0
    y: int = 0
    size: int = 1  # 1 = 5ft square (Medium), 2 = 10ft (Large), etc.
    is_enemy: bool = False
    hp: Optional[int] = None
    max_hp: Optional[int] = None
    is_hidden: bool = False
    vision_ft: int = Field(default=60, ge=0, le=300)
    darkvision_ft: int = Field(default=0, ge=0, le=300)
    light_bright_ft: int = Field(default=0, ge=0, le=300)
    light_dim_ft: int = Field(default=0, ge=0, le=600)


class VTTGridSchema(BaseModel):
    width: int = Field(default=30, ge=5, le=200)
    height: int = Field(default=30, ge=5, le=200)
    background_image_url: Optional[str] = None
    cell_size: int = Field(default=50, ge=20, le=200)  # pixels per cell for frontend rendering


class VTTWallSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), max_length=64)
    x1: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    y1: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    x2: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    y2: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    blocks_light: bool = True
    is_door: bool = False
    is_open: bool = False


class VTTLightSourceSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), max_length=64)
    x: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    y: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    bright_ft: float = Field(default=20.0, ge=0.0, le=300.0, allow_inf_nan=False)
    dim_ft: float = Field(default=40.0, ge=0.0, le=600.0, allow_inf_nan=False)
    color: str = "#fbbf24"

    @field_validator("color")
    @classmethod
    def validate_light_color(cls, v: Optional[str]) -> str:
        return _sanitize_vtt_color(v, "#fbbf24")


VTTAoeShape = Literal["sphere", "cone", "cube", "line"]
VTTVibePreset = Literal["dungeon", "tavern", "boss_lair", "wilderness", "athas_desert"]

_VTT_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _sanitize_vtt_color(value: Optional[str], default: str = "#f97316") -> str:
    if isinstance(value, str) and _VTT_HEX_COLOR_RE.match(value.strip()):
        return value.strip().lower()
    return default


class VTTAoeTemplateSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), max_length=64)
    shape: VTTAoeShape = "sphere"
    size_ft: int = Field(default=20, ge=5, le=300)
    origin_x: float = Field(default=0.0, ge=-10000.0, le=100000.0, allow_inf_nan=False)
    origin_y: float = Field(default=0.0, ge=-10000.0, le=100000.0, allow_inf_nan=False)
    angle_deg: float = Field(default=0.0, ge=-360.0, le=360.0, allow_inf_nan=False)
    color: str = "#f97316"
    label: Optional[str] = Field(default=None, max_length=80)
    owner_id: Optional[str] = None

    @field_validator("color")
    @classmethod
    def validate_aoe_color(cls, v: Optional[str]) -> str:
        return _sanitize_vtt_color(v, "#f97316")

    @field_validator("label")
    @classmethod
    def strip_aoe_label(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()[:80]
        return cleaned or None


class VTTAnnotationPointSchema(BaseModel):
    x: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)
    y: float = Field(..., ge=-10000.0, le=100000.0, allow_inf_nan=False)


class VTTAnnotationSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()), max_length=64)
    points: List[VTTAnnotationPointSchema] = Field(default_factory=list, max_length=120)
    color: str = "#38bdf8"
    stroke_width: int = Field(default=3, ge=1, le=12)
    author_id: Optional[str] = None
    author_name: Optional[str] = Field(default=None, max_length=80)

    @field_validator("color")
    @classmethod
    def validate_annotation_color(cls, v: Optional[str]) -> str:
        return _sanitize_vtt_color(v, "#38bdf8")


class VTTFogSchema(BaseModel):
    enabled: bool = False
    revealed: List[int] = Field(default_factory=list)


class VTTSceneSchema(BaseModel):
    scene_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    name: str = "Default"
    dm_notes: str = ""
    grid: VTTGridSchema = Field(default_factory=VTTGridSchema)
    tokens: List[VTTTokenSchema] = Field(default_factory=list)
    fog: VTTFogSchema = Field(default_factory=VTTFogSchema)
    aoe_templates: List[VTTAoeTemplateSchema] = Field(default_factory=list)
    annotations: List[VTTAnnotationSchema] = Field(default_factory=list)
    walls: List[VTTWallSchema] = Field(default_factory=list)
    lights: List[VTTLightSourceSchema] = Field(default_factory=list)
    dynamic_lighting_enabled: bool = False
    global_darkness: bool = False
    order: int = 0
    is_active_scene: bool = False
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    last_activated_at: Optional[datetime] = None


class VTTSceneHistorySchema(BaseModel):
    campaign_name: str
    scene_id: str
    scene_name: str
    activated_at: datetime
    activated_by_user_id: str


class CampaignAssetSchema(BaseModel):
    filename: str
    campaign_name: str
    uploaded_by_user_id: str
    kind: str = "map"  # "map" | "token" | "scene"
    created_at: datetime


# ==========================================
# DM Story Scenes & Visual Handout Pop-ups (#288)
# ==========================================


def _validate_story_image_url(value: Optional[str]) -> str:
    from backend.utils.url_safety import sanitize_story_image_url

    return sanitize_story_image_url(value)


class StorySceneCardSchema(BaseModel):
    card_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    title: str = Field(..., min_length=1, max_length=160)
    image_url: str = Field(default="", max_length=2048)
    caption: str = Field(default="", max_length=1200)
    dm_notes: str = Field(default="", max_length=4000)
    entity_id: Optional[str] = Field(default=None, max_length=120)
    order: int = 0

    @field_validator("title")
    @classmethod
    def strip_card_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Card title cannot be blank.")
        return cleaned

    @field_validator("image_url")
    @classmethod
    def validate_card_image_url(cls, v: Optional[str]) -> str:
        return _validate_story_image_url(v)


class StorySceneSchema(BaseModel):
    scene_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    title: str = Field(..., min_length=1, max_length=160)
    dm_notes: str = Field(default="", max_length=4000)
    order: int = 0
    cards: List[StorySceneCardSchema] = Field(default_factory=list, max_length=50)
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None


class StorySceneCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=160)
    dm_notes: str = Field(default="", max_length=4000)
    order: Optional[int] = None
    cards: List[StorySceneCardSchema] = Field(default_factory=list, max_length=50)

    @field_validator("title")
    @classmethod
    def strip_scene_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Scene title cannot be blank.")
        return cleaned


class StorySceneUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=160)
    dm_notes: Optional[str] = Field(default=None, max_length=4000)
    order: Optional[int] = None
    cards: Optional[List[StorySceneCardSchema]] = Field(default=None, max_length=50)

    @field_validator("title")
    @classmethod
    def strip_optional_scene_title(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Scene title cannot be blank.")
        return cleaned


class StorySceneCastRequest(BaseModel):
    card_id: str = Field(..., min_length=1, max_length=120)
    target_mode: Literal["all", "selected"] = "all"
    target_char_ids: List[str] = Field(default_factory=list, max_length=50)


class StorySceneDismissRequest(BaseModel):
    target_mode: Literal["all", "selected"] = "all"
    target_char_ids: List[str] = Field(default_factory=list, max_length=50)


class VTTStateSchema(BaseModel):
    is_active: bool = False
    active_scene_id: Optional[str] = None
    scene_name: Optional[str] = None
    grid: VTTGridSchema = Field(default_factory=VTTGridSchema)
    tokens: List[VTTTokenSchema] = Field(default_factory=list)
    fog: VTTFogSchema = Field(default_factory=VTTFogSchema)
    aoe_templates: List[VTTAoeTemplateSchema] = Field(default_factory=list)
    annotations: List[VTTAnnotationSchema] = Field(default_factory=list)
    walls: List[VTTWallSchema] = Field(default_factory=list)
    lights: List[VTTLightSourceSchema] = Field(default_factory=list)
    dynamic_lighting_enabled: bool = False
    global_darkness: bool = False
    vibe_preset: Optional[VTTVibePreset] = None


class ClassScalingAction(BaseModel):
    id: str
    name: str
    kind: str
    notation: str
    hint: str
    source: str
    damageType: Optional[str] = None
    rollable: bool
    options: Optional[List[ScalingOption]] = None


class ClassScalingResponse(BaseModel):
    actions: List[ClassScalingAction] = []
    extraCritDice: int = 0
    critThreshold: int = 20
    cantripTier: int = 1


class CombatProfileRequest(BaseModel):
    classes: List[ClassEntry]
    edition: str = "2014 Edition"


# ============================================================================
# Bestiary & Custom Monster Schemas (Milestone 2)
# ============================================================================


def _parse_cr_numeric(cr_val: Any) -> float:
    """Parses challenge rating strings (e.g. '1/4', '2', 0.5) to numeric float."""
    if cr_val is None:
        return 0.0
    if isinstance(cr_val, (int, float)):
        return float(cr_val)
    cr_str = str(cr_val).strip()
    if "/" in cr_str:
        parts = cr_str.split("/", 1)
        try:
            return float(parts[0]) / float(parts[1])
        except (ValueError, ZeroDivisionError):
            return 0.0
    try:
        return float(cr_str)
    except ValueError:
        return 0.0


class MonsterStats(BaseModel):
    """6 core ability scores for monsters, bounded between 1 and 30."""

    str: BuiltinInt = Field(default=10, ge=1, le=30)
    dex: BuiltinInt = Field(default=10, ge=1, le=30)
    con: BuiltinInt = Field(default=10, ge=1, le=30)
    int: BuiltinInt = Field(default=10, ge=1, le=30)
    wis: BuiltinInt = Field(default=10, ge=1, le=30)
    cha: BuiltinInt = Field(default=10, ge=1, le=30)

    @model_validator(mode="before")
    @classmethod
    def normalize_case(cls, data: Any) -> Any:
        if isinstance(data, dict):
            return {str(k).lower(): v for k, v in data.items()}
        return data


class MonsterTrait(BaseModel):
    """Special trait or passive feature of a monster."""

    name: str
    description: str = ""


class MonsterAction(BaseModel):
    """Structured attack or active action of a monster."""

    name: str
    attack_bonus: Optional[int] = None
    damage_dice: Optional[str] = None
    damage_type: Optional[str] = None
    description: str = ""


class Monster(BaseModel):
    """Complete unified Bestiary monster model supporting SRD, Custom, and Community."""

    id: str
    name: str
    edition: str = "2014"
    origin: Literal["official", "custom", "community"] = "custom"
    is_public: bool = False
    creator_dm_id: Optional[str] = None
    based_on: Optional[str] = None
    size: str = "Medium"
    type: str = "humanoid"
    alignment: str = "unaligned"
    cr: str = "1"
    cr_numeric: float = 1.0
    ac: int = Field(default=10, ge=0)
    hp: int = Field(default=10, ge=1, le=2000)
    max_hp: int = Field(default=10, ge=1, le=2000)
    speed: str = "30 ft."
    stats: MonsterStats = Field(default_factory=MonsterStats)
    senses: Optional[str] = ""
    languages: Optional[str] = ""
    description: Optional[str] = ""
    traits: List[MonsterTrait] = Field(default_factory=list)
    actions: List[MonsterAction] = Field(default_factory=list)
    bonus_actions: Optional[List[MonsterAction]] = Field(default_factory=list)
    reactions: Optional[List[MonsterAction]] = Field(default_factory=list)
    legendary_actions: Optional[List[MonsterAction]] = Field(default_factory=list)
    condition_immunities: Optional[List[str]] = Field(default_factory=list)
    damage_immunities: Optional[List[str]] = Field(default_factory=list)
    damage_resistances: Optional[List[str]] = Field(default_factory=list)
    created_at: Optional[Union[datetime, str]] = None
    updated_at: Optional[Union[datetime, str]] = None

    @field_validator("name")
    @classmethod
    def validate_name_not_empty(cls, v: str) -> str:
        if not isinstance(v, str) or not v.strip():
            raise ValueError("Monster name cannot be empty or whitespace-only.")
        return v.strip()

    @model_validator(mode="before")
    @classmethod
    def populate_defaults_and_cr(cls, data: Any) -> Any:
        if isinstance(data, dict):
            if "cr_numeric" not in data or data["cr_numeric"] is None:
                if "cr" in data:
                    data["cr_numeric"] = _parse_cr_numeric(data["cr"])
            if ("max_hp" not in data or data["max_hp"] is None) and "hp" in data:
                data["max_hp"] = data["hp"]
        return data


class BestiaryCreateRequest(BaseModel):
    """Request model for creating or cloning a custom monster."""

    name: str
    edition: str = "2014"
    size: str = "Medium"
    type: str = "humanoid"
    alignment: str = "unaligned"
    cr: str = "1"
    cr_numeric: Optional[float] = None
    ac: int = Field(default=10, ge=0)
    hp: int = Field(default=10, ge=1, le=2000)
    max_hp: Optional[int] = Field(default=None, ge=1, le=2000)
    speed: str = "30 ft."
    stats: MonsterStats = Field(default_factory=MonsterStats)
    senses: Optional[str] = ""
    languages: Optional[str] = ""
    description: Optional[str] = ""
    traits: List[MonsterTrait] = Field(default_factory=list)
    actions: List[MonsterAction] = Field(default_factory=list)
    bonus_actions: Optional[List[MonsterAction]] = Field(default_factory=list)
    reactions: Optional[List[MonsterAction]] = Field(default_factory=list)
    legendary_actions: Optional[List[MonsterAction]] = Field(default_factory=list)
    condition_immunities: Optional[List[str]] = Field(default_factory=list)
    damage_immunities: Optional[List[str]] = Field(default_factory=list)
    damage_resistances: Optional[List[str]] = Field(default_factory=list)
    is_public: bool = False
    based_on: Optional[str] = None
    origin: Optional[str] = None
    creator_dm_id: Optional[str] = None

    @field_validator("name")
    @classmethod
    def validate_name_not_empty(cls, v: str) -> str:
        if not isinstance(v, str) or not v.strip():
            raise ValueError("Monster name cannot be empty or whitespace-only.")
        return v.strip()

    @model_validator(mode="before")
    @classmethod
    def populate_defaults_and_cr(cls, data: Any) -> Any:
        if isinstance(data, dict):
            if "cr_numeric" not in data or data["cr_numeric"] is None:
                if "cr" in data:
                    data["cr_numeric"] = _parse_cr_numeric(data["cr"])
            if ("max_hp" not in data or data["max_hp"] is None) and "hp" in data:
                data["max_hp"] = data["hp"]
        return data


class BestiaryUpdateRequest(BaseModel):
    """Request model for updating an existing custom monster (partial updates supported)."""

    name: Optional[str] = None
    edition: Optional[str] = None
    size: Optional[str] = None
    type: Optional[str] = None
    alignment: Optional[str] = None
    cr: Optional[str] = None
    cr_numeric: Optional[float] = None
    ac: Optional[int] = Field(default=None, ge=0)
    hp: Optional[int] = Field(default=None, ge=1, le=2000)
    max_hp: Optional[int] = Field(default=None, ge=1, le=2000)
    speed: Optional[str] = None
    stats: Optional[MonsterStats] = None
    senses: Optional[str] = None
    languages: Optional[str] = None
    description: Optional[str] = None
    traits: Optional[List[MonsterTrait]] = None
    actions: Optional[List[MonsterAction]] = None
    bonus_actions: Optional[List[MonsterAction]] = None
    reactions: Optional[List[MonsterAction]] = None
    legendary_actions: Optional[List[MonsterAction]] = None
    condition_immunities: Optional[List[str]] = None
    damage_immunities: Optional[List[str]] = None
    damage_resistances: Optional[List[str]] = None
    is_public: Optional[bool] = None

    @field_validator("name")
    @classmethod
    def validate_name_not_empty(cls, v: Optional[str]) -> Optional[str]:
        if v is not None:
            if not isinstance(v, str) or not v.strip():
                raise ValueError("Monster name cannot be empty or whitespace-only.")
            return v.strip()
        return v

    @model_validator(mode="before")
    @classmethod
    def calc_cr(cls, data: Any) -> Any:
        if isinstance(data, dict):
            if "cr" in data and ("cr_numeric" not in data or data["cr_numeric"] is None):
                data["cr_numeric"] = _parse_cr_numeric(data["cr"])
        return data


class BestiaryVisibilityRequest(BaseModel):
    """Request model for toggling custom monster public visibility."""

    is_public: bool


class BestiaryVisibilityResponse(BaseModel):
    """Response model for visibility toggle."""

    success: bool
    is_public: bool


class BestiaryDeleteResponse(BaseModel):
    """Response model for monster deletion."""

    success: bool
    message: str


class SheetRollCreateRequest(BaseModel):
    """Payload submitted when a player rolls dice from their character sheet (#197)."""

    char_id: Optional[str] = Field(None, max_length=120)
    char_name: str = Field(..., min_length=1, max_length=120)
    roll_label: str = Field(..., min_length=1, max_length=200)
    roll_type: Literal[
        "attack",
        "damage",
        "skill",
        "save",
        "ability",
        "initiative",
        "death_save",
        "concentration",
        "spell",
        "custom",
        "healing",
        "class_action",
    ] = "custom"
    formula: str = Field(..., min_length=1, max_length=120)
    natural_roll: Optional[int] = None
    rolls: List[int] = Field(default_factory=list, max_length=100)
    modifier: int = 0
    total: int
    mode: Literal["normal", "advantage", "disadvantage"] = "normal"
    is_crit: bool = False
    is_fumble: bool = False
    visibility: Literal["public", "dm"] = "public"
    dnd_edition: Optional[str] = Field(None, max_length=64)

    @field_validator("char_name", "roll_label", "formula")
    @classmethod
    def strip_required_text(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Field cannot be blank.")
        return cleaned


class CampaignRollLogSchema(BaseModel):
    """Persisted campaign roll log entry broadcast to DM or party (#197)."""

    id: str
    campaign_name: str
    sender_user_id: str
    sender_username: Optional[str] = None
    char_id: Optional[str] = None
    char_name: str
    roll_label: str
    roll_type: str
    formula: str
    natural_roll: Optional[int] = None
    rolls: List[int] = Field(default_factory=list)
    modifier: int = 0
    total: int
    mode: str = "normal"
    is_crit: bool = False
    is_fumble: bool = False
    visibility: Literal["public", "dm"] = "public"
    dnd_edition: Optional[str] = None
    created_at: str


class CampaignRollResponse(SuccessResponseSchema):
    """API response returned after recording a sheet roll."""

    roll: CampaignRollLogSchema


# ==============================================================================
# DM CAMPAIGN TOOLKIT: ENCOUNTER PRESETS, PARTY TREASURY & CORPSE LOOT (#276)
# ==============================================================================


class LootStashItemSchema(BaseModel):
    """Single item held inside the Shared Party Treasury or a Loot Container (corpse/chest)."""

    item_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    name: str = Field(..., min_length=1, max_length=200)
    item_type: Literal["equipment", "weapon", "homebrew", "other"] = "equipment"
    quantity: int = Field(default=1, ge=1, le=999)
    description: Optional[str] = Field(default="", max_length=2000)
    weight: Optional[float] = Field(default=None, ge=0.0, le=10000.0)
    rarity: Optional[str] = Field(default=None, max_length=64)
    data: Dict[str, Any] = Field(default_factory=dict)
    added_by: Optional[str] = Field(default=None, max_length=120)

    @field_validator("name")
    @classmethod
    def strip_item_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Item name cannot be blank.")
        return cleaned

    @model_validator(mode="after")
    def validate_weapon_stack_limit(self) -> "LootStashItemSchema":
        is_weapon = (
            self.item_type == "weapon"
            or str((self.data or {}).get("homebrew_type") or "").lower() == "weapon"
        )
        if is_weapon and self.quantity > 20:
            raise ValueError("Weapon stacks cannot exceed quantity 20 per loot entry.")
        return self


class TreasuryLedgerEntrySchema(BaseModel):
    """Audit entry recording a recent Party Treasury or Loot Container transaction."""

    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    actor: str = Field(..., max_length=120)
    action: Literal[
        "deposit",
        "withdraw",
        "claim",
        "dm_grant",
        "dm_remove",
        "corpse_to_treasury",
        "policy",
    ]
    summary: str = Field(..., max_length=300)
    timestamp: str


class PartyTreasurySchema(BaseModel):
    """Campaign-scoped shared coin pool & unclaimed item stash."""

    campaign_name: str
    currency: CurrencySchema = Field(default_factory=CurrencySchema)
    items: List[LootStashItemSchema] = Field(default_factory=list)
    allow_player_withdraw: bool = True
    ledger: List[TreasuryLedgerEntrySchema] = Field(default_factory=list)
    updated_at: Optional[str] = None


class TreasuryPolicyUpdateRequest(BaseModel):
    allow_player_withdraw: bool


class TreasuryDepositRequest(BaseModel):
    """Deposit coins and/or items into the Shared Party Treasury (DM grant or Player deposit)."""

    char_id: Optional[str] = Field(default=None, max_length=120)
    currency: Optional[CurrencySchema] = None
    items: List[LootStashItemSchema] = Field(default_factory=list, max_length=50)
    homebrew_item_ids: List[str] = Field(default_factory=list, max_length=50)
    hero_equipment_index: Optional[int] = Field(default=None, ge=0)
    hero_weapon_index: Optional[int] = Field(default=None, ge=0)
    reason: Optional[str] = Field(default="", max_length=200)


class TreasuryWithdrawRequest(BaseModel):
    """Withdraw coins from the Shared Party Treasury to an owned campaign character (or DM adjustment)."""

    char_id: Optional[str] = Field(default=None, max_length=120)
    currency: CurrencySchema
    reason: Optional[str] = Field(default="", max_length=200)


class TreasuryItemClaimRequest(BaseModel):
    """Atomically claim a stashed item from the Shared Party Treasury onto a campaign character."""

    item_id: str = Field(..., min_length=1, max_length=120)
    char_id: str = Field(..., min_length=1, max_length=120)


class LootContainerSchema(BaseModel):
    """Corpse, chest, or stash holding coins and items for a campaign."""

    container_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    name: str = Field(..., min_length=1, max_length=160)
    kind: Literal["corpse", "chest", "stash"] = "corpse"
    combatant_id: Optional[str] = Field(default=None, max_length=120)
    combatant_name: Optional[str] = Field(default=None, max_length=160)
    is_revealed: bool = False
    is_locked: bool = False
    dm_notes: str = Field(default="", max_length=1000)
    currency: CurrencySchema = Field(default_factory=CurrencySchema)
    items: List[LootStashItemSchema] = Field(default_factory=list)
    version: int = 1
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class LootContainerCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    kind: Literal["corpse", "chest", "stash"] = "corpse"
    combatant_id: Optional[str] = Field(default=None, max_length=120)
    combatant_name: Optional[str] = Field(default=None, max_length=160)
    is_revealed: bool = False
    is_locked: bool = False
    dm_notes: str = Field(default="", max_length=1000)
    currency: CurrencySchema = Field(default_factory=CurrencySchema)
    items: List[LootStashItemSchema] = Field(default_factory=list, max_length=100)

    @field_validator("name")
    @classmethod
    def strip_container_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Container name cannot be blank.")
        return cleaned


class LootContainerUpdateRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=160)
    kind: Optional[Literal["corpse", "chest", "stash"]] = None
    combatant_id: Optional[str] = Field(default=None, max_length=120)
    combatant_name: Optional[str] = Field(default=None, max_length=160)
    is_revealed: Optional[bool] = None
    is_locked: Optional[bool] = None
    dm_notes: Optional[str] = Field(default=None, max_length=1000)
    currency: Optional[CurrencySchema] = None
    items: Optional[List[LootStashItemSchema]] = Field(default=None, max_length=100)
    expected_version: Optional[int] = Field(default=None, ge=1)


class LootContainerItemClaimRequest(BaseModel):
    item_id: str = Field(..., min_length=1, max_length=120)
    target: Literal["character", "treasury"] = "character"
    char_id: Optional[str] = Field(default=None, max_length=120)


class LootContainerCurrencyClaimRequest(BaseModel):
    target: Literal["character", "treasury"] = "character"
    char_id: Optional[str] = Field(default=None, max_length=120)
    currency: Optional[CurrencySchema] = None
    take_all: bool = False


class EncounterPresetCombatantSchema(BaseModel):
    """Monster entry stored inside a Saved Encounter Preset, with optional pre-seeded corpse loot."""

    name: str = Field(..., min_length=1, max_length=160)
    hp: int = Field(default=10, ge=1, le=9999)
    max_hp: int = Field(default=10, ge=1, le=9999)
    ac: int = Field(default=12, ge=1, le=35)
    dex: int = Field(default=10, ge=1, le=30)
    initiative: int = Field(default=0, ge=-20, le=50)
    cr: Optional[Union[str, float, int]] = None
    xp: Optional[int] = None
    size: Optional[str] = None
    statblock: Optional[str] = None
    portrait: Optional[str] = None
    stats: Optional[Dict[str, Any]] = None
    traits: List[Dict[str, Any]] = Field(default_factory=list)
    actions: List[Dict[str, Any]] = Field(default_factory=list)
    legendary_actions: List[Dict[str, Any]] = Field(default_factory=list)
    loot_currency: CurrencySchema = Field(default_factory=CurrencySchema)
    loot_items: List[LootStashItemSchema] = Field(default_factory=list, max_length=50)
    loot_dm_notes: str = Field(default="", max_length=1000)

    @model_validator(mode="after")
    def ensure_max_hp_covers_hp(self) -> "EncounterPresetCombatantSchema":
        if self.max_hp < self.hp:
            self.max_hp = self.hp
        return self


class EncounterPresetSchema(BaseModel):
    """Reusable DM encounter template saved per campaign."""

    preset_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    name: str = Field(..., min_length=1, max_length=160)
    description: str = Field(default="", max_length=1000)
    difficulty_hint: Optional[str] = Field(default=None, max_length=64)
    combatants: List[EncounterPresetCombatantSchema] = Field(default_factory=list, max_length=50)
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class EncounterPresetCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    description: str = Field(default="", max_length=1000)
    difficulty_hint: Optional[str] = Field(default=None, max_length=64)
    combatants: List[EncounterPresetCombatantSchema] = Field(default_factory=list, max_length=50)

    @field_validator("name")
    @classmethod
    def strip_preset_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Preset name cannot be blank.")
        return cleaned


class EncounterPresetUpdateRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=160)
    description: Optional[str] = Field(default=None, max_length=1000)
    difficulty_hint: Optional[str] = Field(default=None, max_length=64)
    combatants: Optional[List[EncounterPresetCombatantSchema]] = Field(default=None, max_length=50)


class EncounterPresetLoadRequest(BaseModel):
    mode: Literal["replace", "append"] = "replace"
    include_party: bool = True


class EncounterPresetLoadResponse(SuccessResponseSchema):
    encounter: Dict[str, Any]
    spawned_containers_count: int = 0
    danger_indicator: Optional[str] = None


# ==========================================
# Party Adventure Chronicle & Quest Log (#277)
# ==========================================
QuestStatusType = Literal["active", "completed", "failed"]
ChronicleNoteCategoryType = Literal["note", "theory", "lead", "quote"]


class SessionCreateRequest(BaseModel):
    """DM manual session recap creation payload."""

    session_number: int = Field(..., ge=1, le=9999)
    title: str = Field(..., min_length=1, max_length=200)
    summary: str = Field(default="", max_length=20000)
    highlights: List[str] = Field(default_factory=list, max_length=30)
    in_game_date: Optional[str] = Field(default=None, max_length=120)
    is_revealed: bool = False

    @field_validator("title")
    @classmethod
    def strip_session_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Session title cannot be blank.")
        return cleaned

    @field_validator("highlights")
    @classmethod
    def clean_highlights(cls, v: List[str]) -> List[str]:
        return [item.strip()[:300] for item in v if isinstance(item, str) and item.strip()]


class SessionUpdateRequest(BaseModel):
    """DM partial update for an existing session log (recap edit & reveal toggle)."""

    session_number: Optional[int] = Field(default=None, ge=1, le=9999)
    title: Optional[str] = Field(default=None, min_length=1, max_length=200)
    summary: Optional[str] = Field(default=None, max_length=20000)
    highlights: Optional[List[str]] = Field(default=None, max_length=30)
    in_game_date: Optional[str] = Field(default=None, max_length=120)
    is_revealed: Optional[bool] = None

    @field_validator("title")
    @classmethod
    def strip_opt_session_title(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Session title cannot be blank.")
        return cleaned

    @field_validator("highlights")
    @classmethod
    def clean_opt_highlights(cls, v: Optional[List[str]]) -> Optional[List[str]]:
        if v is None:
            return None
        return [item.strip()[:300] for item in v if isinstance(item, str) and item.strip()]

    @model_validator(mode="after")
    def reject_null_non_nullable_fields(self) -> "SessionUpdateRequest":
        non_nullable = ("session_number", "title", "summary", "highlights", "is_revealed")
        for field_name in non_nullable:
            if field_name in self.model_fields_set and getattr(self, field_name) is None:
                raise ValueError(f"Field '{field_name}' cannot be null.")
        return self


class EntityRevealUpdateRequest(BaseModel):
    """DM toggle to publish or hide a campaign entity from the Party Chronicle."""

    is_revealed: bool


class QuestObjectiveSchema(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    text: str = Field(..., min_length=1, max_length=300)
    completed: bool = False

    @field_validator("text")
    @classmethod
    def strip_objective_text(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Objective text cannot be blank.")
        return cleaned


class CampaignQuestSchema(BaseModel):
    """Campaign quest or milestone tracked by the DM and optionally revealed to the party."""

    quest_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    title: str = Field(..., min_length=1, max_length=200)
    status: QuestStatusType = "active"
    summary: str = Field(default="", max_length=4000)
    giver: Optional[str] = Field(default=None, max_length=160)
    location: Optional[str] = Field(default=None, max_length=160)
    objectives: List[QuestObjectiveSchema] = Field(default_factory=list, max_length=25)
    is_revealed: bool = True
    dm_notes: Optional[str] = Field(default=None, max_length=4000)
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class QuestCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    status: QuestStatusType = "active"
    summary: str = Field(default="", max_length=4000)
    giver: Optional[str] = Field(default=None, max_length=160)
    location: Optional[str] = Field(default=None, max_length=160)
    objectives: List[QuestObjectiveSchema] = Field(default_factory=list, max_length=25)
    is_revealed: bool = True
    dm_notes: Optional[str] = Field(default=None, max_length=4000)

    @field_validator("title")
    @classmethod
    def strip_quest_title(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Quest title cannot be blank.")
        return cleaned


class QuestUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=200)
    status: Optional[QuestStatusType] = None
    summary: Optional[str] = Field(default=None, max_length=4000)
    giver: Optional[str] = Field(default=None, max_length=160)
    location: Optional[str] = Field(default=None, max_length=160)
    objectives: Optional[List[QuestObjectiveSchema]] = Field(default=None, max_length=25)
    is_revealed: Optional[bool] = None
    dm_notes: Optional[str] = Field(default=None, max_length=4000)

    @field_validator("title")
    @classmethod
    def strip_opt_quest_title(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Quest title cannot be blank.")
        return cleaned

    @model_validator(mode="after")
    def reject_null_non_nullable_fields(self) -> "QuestUpdateRequest":
        non_nullable = ("title", "status", "summary", "objectives", "is_revealed")
        for field_name in non_nullable:
            if field_name in self.model_fields_set and getattr(self, field_name) is None:
                raise ValueError(f"Field '{field_name}' cannot be null.")
        return self


class ChronicleNoteSchema(BaseModel):
    """Collaborative shared party journal entry with author attribution and DM pinning."""

    note_id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    campaign_name: str
    title: str = Field(..., min_length=1, max_length=200)
    content: str = Field(..., min_length=1, max_length=6000)
    category: ChronicleNoteCategoryType = "note"
    pinned: bool = False
    author_user_id: str
    author_username: str
    author_char_id: Optional[str] = None
    author_char_name: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class ChronicleNoteCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    content: str = Field(..., min_length=1, max_length=6000)
    category: ChronicleNoteCategoryType = "note"
    author_char_id: Optional[str] = Field(default=None, max_length=128)
    pinned: bool = False

    @field_validator("title", "content")
    @classmethod
    def strip_required_text(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Field cannot be blank.")
        return cleaned


class ChronicleNoteUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=200)
    content: Optional[str] = Field(default=None, min_length=1, max_length=6000)
    category: Optional[ChronicleNoteCategoryType] = None
    pinned: Optional[bool] = None

    @field_validator("title", "content")
    @classmethod
    def strip_optional_text(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Field cannot be blank.")
        return cleaned

    @model_validator(mode="after")
    def reject_null_non_nullable_fields(self) -> "ChronicleNoteUpdateRequest":
        non_nullable = ("title", "content", "category", "pinned")
        for field_name in non_nullable:
            if field_name in self.model_fields_set and getattr(self, field_name) is None:
                raise ValueError(f"Field '{field_name}' cannot be null.")
        return self


class CompanionCreateRequest(BaseModel):
    """Create a companion or promote any creature/statblock into a Sidekick (no CR cap)."""

    id: Optional[str] = Field(default=None, max_length=128)
    char_id: Optional[str] = Field(default=None, max_length=128)
    campaign_name: Optional[str] = Field(default=None, max_length=128)
    name: str = Field(..., min_length=1, max_length=120)
    kind: Literal[
        "beast_form",
        "familiar",
        "primal_companion",
        "steel_defender",
        "eldritch_cannon",
        "drake_companion",
        "steed",
        "summon",
        "sidekick",
        "custom",
    ] = "custom"
    template_id: Optional[str] = None
    auto_scale: bool = False
    sidekick_class: Optional[SidekickClassType] = None
    sidekick_subclass: Optional[SidekickRoleType] = None
    sidekick_level: Optional[int] = Field(default=None, ge=1, le=20)
    hit_die: Optional[int] = Field(default=None, ge=4, le=20)
    creature_type: str = "Beast"
    size: str = "Medium"
    cr: Optional[str] = None
    ac: int = Field(default=12, ge=1, le=35)
    hp_max: int = Field(default=10, ge=1)
    hp_current: Optional[int] = Field(default=None, ge=0)
    hp_temp: int = Field(default=0, ge=0)
    speed: str = "30 ft."
    stats: StatBlock = Field(default_factory=StatBlock)
    saving_throws: List[str] = Field(default_factory=list)
    senses: List[str] = Field(default_factory=list)
    attacks: List[CompanionAttackSchema] = Field(default_factory=list)
    traits: List[FeatureTrait] = Field(default_factory=list)
    spells: List[str] = Field(default_factory=list)
    spell_slots: Dict[str, Dict[str, int]] = Field(default_factory=dict)
    is_active: bool = True
    notes: Optional[str] = Field(default="", max_length=2000)

    @field_validator("name")
    @classmethod
    def strip_companion_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Companion name cannot be blank.")
        return cleaned

    @field_validator("stats", mode="before")
    @classmethod
    def normalize_create_stats(cls, v: Any) -> Any:
        return _normalize_stat_block_dict(v)


class CompanionUpdateRequest(BaseModel):
    """Partial update for a persisted Companion / Sidekick in MongoDB."""

    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    kind: Optional[
        Literal[
            "beast_form",
            "familiar",
            "primal_companion",
            "steel_defender",
            "eldritch_cannon",
            "drake_companion",
            "steed",
            "summon",
            "sidekick",
            "custom",
        ]
    ] = None
    auto_scale: Optional[bool] = None
    sidekick_class: Optional[SidekickClassType] = None
    sidekick_subclass: Optional[SidekickRoleType] = None
    sidekick_level: Optional[int] = Field(default=None, ge=1, le=20)
    hit_die: Optional[int] = Field(default=None, ge=4, le=20)
    creature_type: Optional[str] = Field(default=None, max_length=80)
    size: Optional[str] = Field(default=None, max_length=40)
    ac: Optional[int] = Field(default=None, ge=1, le=35)
    hp_max: Optional[int] = Field(default=None, ge=1)
    hp_current: Optional[int] = Field(default=None, ge=0)
    hp_temp: Optional[int] = Field(default=None, ge=0)
    speed: Optional[str] = Field(default=None, max_length=80)
    stats: Optional[StatBlock] = None
    saving_throws: Optional[List[str]] = None
    senses: Optional[List[str]] = None
    attacks: Optional[List[CompanionAttackSchema]] = None
    traits: Optional[List[FeatureTrait]] = None
    spells: Optional[List[str]] = None
    spell_slots: Optional[Dict[str, Dict[str, int]]] = None
    is_active: Optional[bool] = None
    notes: Optional[str] = Field(default=None, max_length=2000)
    expected_version: Optional[int] = Field(default=None, ge=1)

    @field_validator("name")
    @classmethod
    def strip_optional_companion_name(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Companion name cannot be blank.")
        return cleaned

    @field_validator("stats", mode="before")
    @classmethod
    def normalize_update_stats(cls, v: Any) -> Any:
        if v is None:
            return None
        return _normalize_stat_block_dict(v)

    @model_validator(mode="after")
    def reject_null_non_nullable_fields(self) -> "CompanionUpdateRequest":
        non_nullable = (
            "name",
            "kind",
            "auto_scale",
            "creature_type",
            "size",
            "ac",
            "hp_max",
            "hp_current",
            "hp_temp",
            "speed",
            "stats",
            "saving_throws",
            "senses",
            "attacks",
            "traits",
            "spells",
            "spell_slots",
            "is_active",
        )
        for field_name in non_nullable:
            if field_name in self.model_fields_set and getattr(self, field_name) is None:
                raise ValueError(f"Field '{field_name}' cannot be null.")
        return self


class CompanionCatalogResponse(BaseModel):
    edition: str
    official_sidekicks: List[Dict[str, Any]] = Field(default_factory=list)
    companion_templates: List[Dict[str, Any]] = Field(default_factory=list)
