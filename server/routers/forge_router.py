import copy
import logging
import uuid
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel, Field

from backend.core.schemas import (
    CharacterSchema,
    LevelUpAnalysisSchema,
    LevelUpApplyRequest,
    LevelUpRecommendationsRequest,
    LevelUpRecommendationsResponse,
    PlaystyleGuideResponse,
    PortraitResponse,
)
from backend.repositories.rules_repository import RulesRepository
from backend.services.forge_service import (
    analyze_level_up,
    apply_level_up_spell_swap,
    forge_character,
    forge_character_manual,
    generate_level_up_build_recommendations,
    generate_playstyle_guide,
    validate_level_up_structured_choices,
)
from backend.services.rest_service import is_deceased_by_exhaustion
from backend.services.stats_service import restore_base_hp_max
from backend.services.validation_service import (
    build_feat_lookup,
    canonicalize_class_name,
    get_multiclass_instrument_options,
    get_multiclass_skill_options,
    get_multiclass_tool_proficiencies,
    get_owned_non_repeatable_feats,
    is_feat_repeatable,
    resolve_known_feat,
    stat_choice_keys_for,
    validate_multiclass_target,
)
from backend.utils.image_utils import generate_portrait_url, prune_unreferenced_preview_portraits
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.rate_limiter import limiter

router = APIRouter(prefix="/forge", tags=["Forge (AI)"])
logger = logging.getLogger(__name__)


class ForgeCharacterRequest(BaseModel):
    target_level: int = 1
    race: str = "AI Choice"
    char_class: str = "AI Choice"
    background: str = "AI Choice"
    concept: str
    name: str = "AI Choice"
    gender: str = "AI Choice"
    stats_mode: str = "standard"
    alignment: str = "AI Choice"
    edition: str = "2014 Edition"
    subclass: Optional[str] = None
    custom_preferences: Optional[str] = None
    auto_spells: bool = True
    auto_feats: bool = True


class ManualEnrichRequest(BaseModel):
    target_level: int = 1
    race: str
    char_class: str
    background: str
    subclass: Optional[str] = ""
    alignment: str = "Neutral"
    gender: str = "Unknown"
    name: str
    base_stats: Dict[str, int]
    skill_proficiencies: list = []
    saving_throws: list = []
    spell_ability: Optional[str] = None
    concept: str = ""
    edition: str = "2014 Edition"
    custom_preferences: Optional[str] = None
    auto_spells: bool = True
    auto_feats: bool = True
    chosen_spells: Optional[list] = None
    chosen_feats: Optional[list] = None
    chosen_equipment: Optional[list] = None
    chosen_class_choices: Optional[List[str]] = Field(default=None, max_length=12)


class LevelUpRequest(BaseModel):
    character: CharacterSchema
    user_choices: Optional[Dict[str, Any]] = None


class PortraitRequest(BaseModel):
    char_id: str
    force: bool = True
    prompt: Optional[str] = None
    character_data: Optional[Dict[str, Any]] = None


@router.post("/generate", response_model=CharacterSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def generate_forge_character(
    request: Request,
    payload: ForgeCharacterRequest,
    current_user: dict = Depends(get_current_user),
):
    char_dict = await run_in_threadpool(
        forge_character,
        target_level=payload.target_level,
        forge_race=payload.race,
        forge_class=payload.char_class,
        forge_background=payload.background,
        concept=payload.concept,
        name=payload.name,
        gender=payload.gender,
        stats_mode=payload.stats_mode,
        alignment=payload.alignment,
        edition=payload.edition,
        subclass=payload.subclass,
        custom_preferences=payload.custom_preferences,
        auto_spells=payload.auto_spells,
        auto_feats=payload.auto_feats,
    )
    if not char_dict:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to forge character with Gemini AI",
        )
    char_dict["owner_id"] = current_user["id"]
    return CharacterSchema.model_validate(char_dict, strict=False)


@router.post("/enrich-manual", response_model=CharacterSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def enrich_manual_character(
    request: Request,
    payload: ManualEnrichRequest,
    current_user: dict = Depends(get_current_user),
):
    try:
        char_dict = await run_in_threadpool(
            forge_character_manual,
            target_level=payload.target_level,
            race=payload.race,
            char_class=payload.char_class,
            background=payload.background,
            subclass=payload.subclass,
            alignment=payload.alignment,
            gender=payload.gender,
            name=payload.name,
            base_stats=payload.base_stats,
            skill_proficiencies=payload.skill_proficiencies,
            saving_throws=payload.saving_throws,
            spell_ability=payload.spell_ability,
            concept=payload.concept,
            edition=payload.edition,
            custom_preferences=payload.custom_preferences,
            auto_spells=payload.auto_spells,
            auto_feats=payload.auto_feats,
            chosen_spells=payload.chosen_spells,
            chosen_feats=payload.chosen_feats,
            chosen_equipment=payload.chosen_equipment,
            chosen_class_choices=payload.chosen_class_choices,
        )
    except ValueError as e:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
    if not char_dict:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to enrich character",
        )
    char_dict["owner_id"] = current_user["id"]
    return CharacterSchema.model_validate(char_dict, strict=False)


@router.post("/level-up-analysis", response_model=LevelUpAnalysisSchema)
@limiter.limit(settings.AI_RATE_LIMIT)
async def get_level_up_analysis(
    request: Request,
    payload: LevelUpRequest,
    current_user: dict = Depends(get_current_user),
):
    char_data = payload.character.model_dump()
    try:
        analysis = await run_in_threadpool(analyze_level_up, char_data, payload.user_choices)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if not analysis:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to analyze level up options",
        )
    return LevelUpAnalysisSchema.model_validate(analysis, strict=False)


async def _load_verified_campaign_context(
    db: AsyncIOMotorDatabase | None,
    campaign_name: str | None,
    user_id: str | None,
    current_char_id: str | None,
) -> Optional[Dict[str, Any]]:
    """Fetch spoiler-free campaign vibe, party composition, and revealed quest titles for verified members."""
    clean_name = (campaign_name or "").strip()
    if db is None or not clean_name or not user_id:
        return None
    try:
        camp_doc = await db["campaigns"].find_one({"campaign_name": clean_name})
        member_doc = await db["campaign_members"].find_one(
            {"campaign_id": clean_name, "user_id": user_id}
        )
        is_dm = bool(camp_doc and camp_doc.get("owner_id") == user_id)
        if not (member_doc or is_dm):
            return None

        party_docs = await db["characters"].find({"active_campaign": clean_name}).to_list(length=25)
        allies: List[str] = []
        for c in party_docs:
            if c.get("is_npc"):
                continue
            if current_char_id and c.get("char_id") == current_char_id:
                continue
            cls_list = c.get("classes") or []
            if cls_list:
                cls_summary = "/".join(
                    f"{cl.get('class_name', '')} {cl.get('level', 1)}".strip() for cl in cls_list
                )
            else:
                cls_summary = f"{c.get('char_class', 'Adventurer')} {c.get('char_level', 1)}"
            sub = c.get("subclass")
            if sub:
                cls_summary += f" ({sub})"
            allies.append(f"{c.get('char_name', 'Ally')}: {cls_summary}")

        quest_docs = (
            await db["campaign_quests"]
            .find({"campaign_name": clean_name, "is_revealed": True})
            .to_list(length=10)
        )
        revealed_quests = [
            f"{q.get('title', '')} ({q.get('status', 'active')})"
            for q in quest_docs
            if q.get("title")
        ]
        ctx: Dict[str, Any] = {}
        vibe_preset = (
            (camp_doc.get("vtt_state") or {}).get("vibe_preset") if camp_doc else None
        ) or (camp_doc.get("vibe_preset") if camp_doc else None)
        if vibe_preset:
            ctx["vibe_preset"] = vibe_preset
        if allies:
            ctx["party_composition"] = allies
        if revealed_quests:
            ctx["revealed_quests"] = revealed_quests
        return ctx or None
    except Exception:
        return None


@router.post("/level-up-recommendations", response_model=LevelUpRecommendationsResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def get_level_up_recommendations(
    request: Request,
    payload: LevelUpRecommendationsRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_data = payload.character.model_dump()
    campaign_context = await _load_verified_campaign_context(
        db=db,
        campaign_name=payload.character.active_campaign,
        user_id=current_user.get("id"),
        current_char_id=payload.character.char_id,
    )
    try:
        recommendations = await run_in_threadpool(
            generate_level_up_build_recommendations,
            char_data=char_data,
            target_class=payload.target_class,
            target_level=payload.target_level,
            player_goal=payload.player_goal,
            force_refresh=payload.force_refresh,
            campaign_context=campaign_context,
            cache_owner_id=current_user.get("id"),
        )
    except Exception as e:
        logger.error("Failed to generate level up recommendations: %s", e, exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to generate level up recommendations.")

    return LevelUpRecommendationsResponse.model_validate(recommendations, strict=False)


@router.post("/playstyle-guide", response_model=PlaystyleGuideResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def get_playstyle_guide(
    request: Request,
    character: CharacterSchema,
    current_user: dict = Depends(get_current_user),
):
    char_data = character.model_dump()
    guide_text = await run_in_threadpool(generate_playstyle_guide, char_data)
    return {"guide_markdown": guide_text}


@router.post("/portrait", response_model=PortraitResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def generate_ai_portrait(
    request: Request,
    payload: PortraitRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    doc = await db["characters"].find_one(
        {"char_id": payload.char_id, "owner_id": current_user["id"]}
    )
    if doc:
        char_dict = CharacterSchema.model_validate(doc, strict=False).model_dump()
    elif isinstance(payload.character_data, dict):
        existing_any = await db["characters"].find_one(
            {"char_id": payload.char_id}, {"owner_id": 1}
        )
        if existing_any and existing_any.get("owner_id") != current_user["id"]:
            raise HTTPException(status_code=404, detail="Character not found")
        raw = payload.character_data
        # Only prompt-descriptive fields are accepted for an unsaved Forge preview;
        # char_id is pinned to an isolated ephemeral id and char_portrait is ignored.
        char_dict = {
            key: str(raw[key])[:500]
            for key in (
                "race",
                "char_class",
                "background",
                "backstory",
                "alignment",
                "gender",
            )
            if raw.get(key) is not None
        }
        char_dict["char_id"] = f"preview_{uuid.uuid4().hex[:12]}"
    else:
        raise HTTPException(status_code=404, detail="Character not found")

    portrait_url = await generate_portrait_url(
        char_dict, force=payload.force, custom_prompt=payload.prompt
    )

    new_version = int(doc.get("version", 0) or 0) if doc else 0
    if doc and portrait_url:
        new_version += 1
        char_dict["char_portrait"] = portrait_url
        await db["characters"].update_one(
            {"char_id": payload.char_id, "owner_id": current_user["id"]},
            {"$set": {"char_portrait": portrait_url, "version": new_version}},
        )
    elif not doc and portrait_url:
        # Clean up stale unreferenced Forge preview files off the event loop, preserving DB-referenced portraits
        referenced_portraits = []
        distinct_fn = getattr(db["characters"], "distinct", None)
        if callable(distinct_fn):
            referenced_portraits = await distinct_fn("char_portrait")
        await run_in_threadpool(prune_unreferenced_preview_portraits, referenced_portraits)

    return {
        "success": bool(portrait_url),
        "portrait_url": portrait_url or "",
        "version": new_version,
    }


@router.post("/level-up-apply", response_model=CharacterSchema)
async def apply_level_up(
    payload: LevelUpApplyRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    char_doc = await db["characters"].find_one(
        {"char_id": payload.character_id, "owner_id": current_user["id"]}
    )
    if not char_doc:
        raise HTTPException(status_code=404, detail="Character not found or access denied")

    if str(char_doc.get("active_campaign") or "").strip() and not bool(
        char_doc.get("dm_level_up_unlocked", False)
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Level Up is currently locked by the DM.",
        )

    if is_deceased_by_exhaustion(char_doc):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Dead characters (Exhaustion Level 6) cannot level up unless waived by the DM.",
        )

    pre_level_char_doc = copy.deepcopy(char_doc)

    # Consume 1-shot DM Level Up unlock atomically on successful completion.
    char_doc["dm_level_up_unlocked"] = False

    # Increment level based on multiclass choice
    user_choices = payload.user_choices or {}
    target_class = canonicalize_class_name(
        user_choices.get("level_up_class") or char_doc.get("char_class") or "Fighter"
    )
    old_level = max(1, int(char_doc.get("char_level", 1) or 1))
    edition = char_doc.get("dnd_edition") or char_doc.get("ruleset_version") or "2014 Edition"
    is_2024_edition = "2024" in str(edition)

    classes = char_doc.get("classes", [])
    if not classes:
        classes = [
            {
                "class_name": char_doc.get("char_class", "Fighter"),
                "level": char_doc.get("char_level", 1),
                "subclass": char_doc.get("subclass"),
            }
        ]

    class_found = False
    for cls in classes:
        if cls.get("class_name", "").lower() == target_class.lower():
            cls["level"] = cls.get("level", 0) + 1
            class_found = True
            break

    is_new_multiclass = not class_found
    if is_new_multiclass:
        try:
            validate_multiclass_target(char_doc, target_class, edition=edition)
        except ValueError as e:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
        classes.append({"class_name": target_class, "level": 1, "subclass": None})
        tool_list = char_doc.get("tool_proficiencies")
        if not isinstance(tool_list, list):
            tool_list = []
            char_doc["tool_proficiencies"] = tool_list
        existing_tools_low = {str(t or "").strip().lower() for t in tool_list}
        for tool_name in get_multiclass_tool_proficiencies(target_class):
            if tool_name.lower() not in existing_tools_low:
                tool_list.append(tool_name)
                existing_tools_low.add(tool_name.lower())

    char_doc["classes"] = classes
    char_doc["char_level"] = sum(c.get("level", 1) for c in classes)

    if char_doc["char_level"] > 20:
        raise HTTPException(status_code=400, detail="Character cannot exceed level 20.")

    # Note: if they change primary class logic, they will update it elsewhere, but we preserve primary char_class.

    # Compute legal level-up HP gain deterministically server-side
    from backend.services.forge_service import resolve_level_up_automatic_features
    from backend.services.progression_service import get_level_up_vitals
    from backend.services.stats_service import calculate_hp

    target_class_entry = next(
        (c for c in classes if (c.get("class_name") or "").lower() == target_class.lower()),
        None,
    )
    new_class_level = int((target_class_entry or {}).get("level") or char_doc["char_level"])
    old_class_level = max(0, new_class_level - 1)
    is_primary_target = (
        target_class.strip().lower() == str(char_doc.get("char_class") or "").strip().lower()
    )
    pre_subclass = (target_class_entry.get("subclass") if target_class_entry else None) or (
        char_doc.get("subclass") if is_primary_target else None
    )
    # Compute authoritative level-up entitlements from pre-level snapshot (never trust client `analysis.choices_required`)
    from backend.services.forge.level_up_analysis import analyze_level_up as _auth_analyze_level_up

    authoritative_analysis = await run_in_threadpool(
        _auth_analyze_level_up, pre_level_char_doc, payload.user_choices or {}
    )
    auth_choices = authoritative_analysis.get("choices_required") or []
    auth_subclass_choices = [c for c in auth_choices if c.get("type") == "subclass"]
    auth_feat_slots = sum(1 for c in auth_choices if c.get("type") == "feat")
    auth_spell_types = ("spell", "spell_secret_1", "spell_secret_2")
    auth_spell_slots_count = sum(1 for c in auth_choices if c.get("type") in auth_spell_types)

    def _norm_auth_spell(val: Any) -> str:
        return str(val or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")

    allowed_spell_names_low = {
        _norm_auth_spell(opt)
        for c in auth_choices
        if c.get("type") in auth_spell_types
        for opt in (c.get("options") or [])
    }
    pre_spells_raw = pre_level_char_doc.get("spells")
    pre_known_spells_low: set[str] = set()
    if isinstance(pre_spells_raw, dict):
        for lst in pre_spells_raw.values():
            if isinstance(lst, list):
                for sp in lst:
                    pre_known_spells_low.add(
                        _norm_auth_spell(sp.get("name") if isinstance(sp, dict) else sp)
                    )

    def _is_expertise_choice(c: dict) -> bool:
        ctype = str(c.get("type") or "").strip().lower()
        return ctype == "expertise" or ctype.startswith("expertise_")

    auth_expertise_slots = sum(1 for c in auth_choices if _is_expertise_choice(c))
    allowed_expertise_map = {
        str(opt).strip().lower(): str(opt).strip()
        for c in auth_choices
        if _is_expertise_choice(c)
        for opt in (c.get("options") or [])
        if str(opt).strip()
    }

    # Resolve any newly selected subclass before computing HP vitals so unlocks (e.g. 2024 L3 Draconic) match analyze_level_up
    chosen_subclass = pre_subclass
    if payload.user_choices:
        # Process feat/ASI entries before spell entries so prepared-spell caps reflect newly applied ASI/half-feat stats
        def _choice_priority(item: tuple[str, Any]) -> int:
            k = item[0]
            kp = k.rsplit("_", 1)
            bt = kp[0] if (len(kp) == 2 and kp[1].isdigit()) else k
            if bt == "feat":
                return 0
            if bt == "spell":
                return 2
            return 1

        for choice_key, choice_val in sorted(payload.user_choices.items(), key=_choice_priority):
            if not choice_val:
                continue
            key_parts = choice_key.rsplit("_", 1)
            base_type = (
                key_parts[0] if (len(key_parts) == 2 and key_parts[1].isdigit()) else choice_key
            )
            if base_type == "subclass":
                clean_sub = str(choice_val).strip()
                if pre_subclass and clean_sub.lower() != str(pre_subclass).strip().lower():
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Cannot replace an existing subclass during level-up.",
                    )
                if not pre_subclass and not auth_subclass_choices:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Subclass selection is not unlocked at {target_class} level {new_class_level}.",
                    )
                chosen_subclass = clean_sub
                for cls in char_doc["classes"]:
                    if cls.get("class_name", "").lower() == target_class.lower():
                        cls["subclass"] = clean_sub
                        break
                if target_class.lower() == char_doc.get("char_class", "").lower():
                    char_doc["subclass"] = clean_sub

    old_con = int((char_doc.get("stats") or {}).get("CON", 10) or 10)
    vitals = get_level_up_vitals(
        char_class=target_class,
        current_level=old_class_level,
        con_score=old_con,
        edition=edition,
        features=char_doc.get("features_traits", []),
        subclass=chosen_subclass,
        race=char_doc.get("race"),
    )
    hp_increase = vitals["average_hp_gain"]
    hp_method = str(user_choices.get("hp_method") or "").strip().lower()
    custom_hp = user_choices.get("custom_hp_increase")
    if custom_hp is not None and hp_method != "average":
        try:
            adjusted_hp = int(custom_hp)
            if hp_method == "roll" and "hp_bonus_included" in user_choices:
                try:
                    included = int(user_choices["hp_bonus_included"])
                    current_bonus = int(vitals.get("hp_bonus_per_level") or 0)
                    adjusted_hp += current_bonus - included
                except (ValueError, TypeError):
                    pass
            hp_increase = max(1, min(vitals["max_hp_gain"], adjusted_hp))
        except (ValueError, TypeError):
            pass

    old_hp_max = int(char_doc.get("hp_max") or 0)
    restored_hp, restored_from_pre_dm = restore_base_hp_max(
        old_hp_max, char_doc.get("base_hp_max"), char_doc.get("pre_dm_hp_max")
    )
    if restored_from_pre_dm and restored_hp is not None:
        old_hp_max = restored_hp
        char_doc["pre_dm_hp_max"] = None
        char_doc["base_hp_max"] = None
        char_doc["dm_hp_bonus_applied"] = 0
    elif restored_hp is not None and restored_hp != old_hp_max:
        old_hp_max = restored_hp
        char_doc["base_hp_max"] = None
        char_doc["pre_dm_hp_max"] = None
    if old_hp_max <= 0:
        old_hp_max = calculate_hp(
            vitals["hit_die"],
            old_level,
            old_con,
        )

    char_doc["hp_max"] = old_hp_max + hp_increase
    char_doc["hp_current"] = char_doc["hp_max"]  # heal on level up
    # Compute the pre-existing feat/subclass HP already baked into old_hp_max (for legacy docs
    # that omit `feat_hp_bonus`) plus the +1 level increment included in `vitals["hp_bonus_per_level"]`
    # so sync_character_stats() adds retroactive levels (e.g. L1-L2 Draconic on 2024 L3 unlock) once.
    pre_bonus_per_lvl = int(vitals.get("hp_bonus_per_level") or 0)
    is_target_draconic_sorc = target_class.lower() == "sorcerer" and (
        "draconic" in str(chosen_subclass or "").lower()
        or any(
            isinstance(f, dict) and "draconic resilience" in (f.get("name") or "").lower()
            for f in char_doc.get("features_traits", [])
        )
    )

    if char_doc.get("feat_hp_bonus"):
        prev_baked_feat_hp = int(char_doc["feat_hp_bonus"])
    else:
        non_drac_per_lvl = pre_bonus_per_lvl - (1 if is_target_draconic_sorc else 0)
        non_drac_per_lvl = max(0, non_drac_per_lvl)
        pre_drac_levels = 0
        has_drac_trait = any(
            isinstance(f, dict) and "draconic resilience" in (f.get("name") or "").lower()
            for f in char_doc.get("features_traits", [])
        )
        for cls in classes:
            if (cls.get("class_name") or "").lower() == "sorcerer":
                c_sub = (cls.get("subclass") or char_doc.get("subclass") or "").lower()
                if "draconic" in c_sub or has_drac_trait:
                    pre_lvl = int(cls.get("level", 1) or 1)
                    if (cls.get("class_name") or "").lower() == target_class.lower():
                        pre_lvl = old_class_level
                    if not is_2024_edition or pre_lvl >= 3 or has_drac_trait:
                        pre_drac_levels += pre_lvl
        prev_baked_feat_hp = non_drac_per_lvl * old_level + pre_drac_levels

    char_doc["feat_hp_bonus"] = prev_baked_feat_hp + pre_bonus_per_lvl

    char_doc["con_mod_applied"] = (old_con - 10) // 2

    stat_cap = 30 if (char_doc["char_level"] >= 19 and is_2024_edition) else 20

    valid_stat_keys = {"STR", "DEX", "CON", "INT", "WIS", "CHA"}

    def _norm_stat(val: Any) -> str:
        clean = str(val or "").strip().upper()
        if len(clean) > 3:
            stat_aliases = {
                "STRENGTH": "STR",
                "DEXTERITY": "DEX",
                "CONSTITUTION": "CON",
                "INTELLIGENCE": "INT",
                "WISDOM": "WIS",
                "CHARISMA": "CHA",
            }
            clean = stat_aliases.get(clean, clean[:3])
        return clean

    def _bump_stat(stat_key: str, amount: int, cap_override: Optional[int] = None) -> None:
        norm_key = _norm_stat(stat_key)
        cap = cap_override if cap_override is not None else stat_cap
        if norm_key not in valid_stat_keys:
            return
        base_map = char_doc.get("base_stats")
        stats_map = char_doc.get("stats")
        eq_map = char_doc.get("equip_stat_bonuses") or {}
        if isinstance(base_map, dict) and norm_key in base_map and base_map[norm_key] is not None:
            cur_base = int(base_map[norm_key])
            # Never lower a stat already above `cap` (e.g. 2024 Epic Boon 21 + general half-feat).
            new_base = max(cur_base, min(cap, cur_base + amount))
            base_map[norm_key] = new_base
            # Keep stats aligned with base_stats + prev equip bonus so sync_normalization preserves new_base.
            if isinstance(stats_map, dict):
                stats_map[norm_key] = new_base + int(eq_map.get(norm_key, 0) or 0)
        elif isinstance(stats_map, dict) and norm_key in stats_map:
            cur_val = int(stats_map[norm_key])
            stats_map[norm_key] = max(cur_val, min(cap, cur_val + amount))

    # Apply Level 20 Class Stat Capstones deterministically once upon reaching class level 20
    if new_class_level == 20:
        t_low = target_class.strip().lower()
        if t_low == "barbarian":
            champ_cap = 25 if is_2024_edition else 24
            _bump_stat("STR", 4, cap_override=champ_cap)
            _bump_stat("CON", 4, cap_override=champ_cap)
        elif t_low == "monk" and is_2024_edition:
            _bump_stat("DEX", 4, cap_override=25)
            _bump_stat("WIS", 4, cap_override=25)

    # Snapshot pre-level-up features before automatic features are injected so structured choice
    # validation matches analyze_level_up's authoritative allow-list and prerequisites.
    pre_features_traits = copy.deepcopy(char_doc.get("features_traits") or [])

    # Inject authoritative automatic features from static RulesRepository only (never trust client list),
    # replacing superseded numbered tiers (2014: Extra Attack (2)/(3); 2024: Two/Three Extra Attacks,
    # Action Surge (two uses), Indomitable (two/three uses)).
    static_auto_features = resolve_level_up_automatic_features(
        target_class, new_class_level, chosen_subclass, edition
    )
    from backend.services.stats_service import normalize_feature_key

    ft_list = char_doc.setdefault("features_traits", [])
    existing_features = {
        normalize_feature_key(f.get("name") or "") for f in ft_list if isinstance(f, dict)
    }
    for feature in static_auto_features:
        f_name = str(feature.get("name") or "").strip()
        if not f_name:
            continue
        f_low = f_name.lower()
        superseded_prefixes: tuple[str, ...] = ()
        superseded_exact: set[str] = set()
        if f_low in ("two extra attacks", "three extra attacks"):
            superseded_exact = {"extra attack"}
            superseded_prefixes = ("extra attack (",)
            if f_low == "three extra attacks":
                superseded_exact.add("two extra attacks")
        elif " (" in f_name and f_name.endswith(")"):
            tier_base = f_name.split(" (", 1)[0].strip().lower()
            if tier_base in ("action surge", "indomitable", "extra attack"):
                superseded_exact = {tier_base}
                superseded_prefixes = (f"{tier_base} (",)
                if tier_base == "extra attack":
                    superseded_exact.update({"two extra attacks", "three extra attacks"})
        if superseded_exact or superseded_prefixes:
            ft_list[:] = [
                ef
                for ef in ft_list
                if not (
                    isinstance(ef, dict)
                    and (
                        str(ef.get("name") or "").strip().lower() in superseded_exact
                        or str(ef.get("name") or "").strip().lower().startswith(superseded_prefixes)
                    )
                )
            ]
            existing_features = {
                normalize_feature_key(f.get("name") or "") for f in ft_list if isinstance(f, dict)
            }
        f_key = normalize_feature_key(f_name)
        if f_key and f_key not in existing_features:
            ft_list.append(feature)
            existing_features.add(f_key)

    # Load campaign homebrew once so feat validation & stats sync share the same feat catalog
    from backend.services.homebrew_service import HomebrewService
    from backend.services.stats_service import sync_character_stats

    homebrew_service = HomebrewService()
    homebrew_items = await homebrew_service.get_campaign_homebrew(
        db, char_doc.get("active_campaign")
    )
    feat_lookup = build_feat_lookup(edition, homebrew_content=homebrew_items)
    owned_non_repeatable = get_owned_non_repeatable_feats(
        char_doc, edition=edition, feat_lookup=feat_lookup
    )

    # Process user choices (feats, spells, skills — subclass already applied above)
    pre_level_spells = copy.deepcopy(char_doc.get("spells") or {})
    pre_level_skills = list(char_doc.get("skill_proficiencies") or [])
    pre_level_tools = list(char_doc.get("tool_proficiencies") or [])
    multiclass_skill_selected = False
    multiclass_tool_selected = False
    feat_selections_count = 0
    spell_selections_count = 0
    expertise_selections_count = 0
    selected_expertise_in_payload: set[str] = set()
    structured_entries: list[tuple[str, str, str]] = []
    selected_spells_in_payload: set[str] = set()
    if payload.user_choices:
        # Process feat/ASI entries before spell entries so prepared-spell caps reflect newly applied ASI/half-feat stats
        def _choice_priority(item: tuple[str, Any]) -> int:
            k = item[0]
            kp = k.rsplit("_", 1)
            bt = kp[0] if (len(kp) == 2 and kp[1].isdigit()) else k
            if bt == "feat":
                return 0
            if bt == "spell":
                return 2
            return 1

        for choice_key, choice_val in sorted(payload.user_choices.items(), key=_choice_priority):
            if (
                not choice_val
                or choice_key
                in ("custom_hp_increase", "hp_bonus_included", "spell_swap_out", "spell_swap_in")
                or "_stat1_" in choice_key
                or "_stat2_" in choice_key
            ):
                continue

            # choice_key is now something like "subclass_0", "spell_1", "divine_order_0"
            key_parts = choice_key.rsplit("_", 1)
            base_type = (
                key_parts[0] if (len(key_parts) == 2 and key_parts[1].isdigit()) else choice_key
            )

            if base_type == "subclass":
                continue

            # Structured class choice types are routed authoritatively and cannot be hijacked via client analysis labels
            structured_choice_types = {
                "divine_order",
                "primal_order",
                "fighting_style",
                "pact_boon",
                "eldritch_invocation",
                "metamagic",
                "maneuver",
                "infusion",
                "hunter_choice",
                "blessed_strikes",
                "elemental_fury",
            }

            # Check the type of choice from the analysis to know how to apply it
            choice_type = base_type
            choice_label = choice_key

            # Extract index if present to get the exact label (only when analysis entry type matches base_type)
            if "_" in choice_key:
                try:
                    idx = int(choice_key.rsplit("_", 1)[1])
                    if 0 <= idx < len(payload.analysis.choices_required):
                        req = payload.analysis.choices_required[idx]
                        if req.type == base_type:
                            choice_label = req.label
                except ValueError:
                    pass

            if choice_type in structured_choice_types:
                clean_choice = str(choice_val).strip()
                if clean_choice and clean_choice.lower() not in ("roll", "average", "manual"):
                    structured_entries.append((base_type, choice_label, clean_choice))
            elif choice_type == "spell" or "spell" in choice_label.lower():
                clean_val = str(choice_val).strip()
                norm_val = clean_val.lower().replace("\u2019", "'").replace("\u2018", "'")
                if norm_val in selected_spells_in_payload:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Duplicate spell selection '{clean_val}' for '{choice_label}'. Please choose distinct options.",
                    )

                rules_repo = RulesRepository()
                all_spells = rules_repo.get_all_spells(edition)

                matched_spell = next(
                    (
                        s
                        for s in all_spells
                        if str(s.get("name", ""))
                        .strip()
                        .lower()
                        .replace("\u2019", "'")
                        .replace("\u2018", "'")
                        == norm_val
                    ),
                    None,
                )
                if matched_spell is None:
                    logger.warning(
                        "Ignoring unknown spell choice %r during level-up for %s",
                        clean_val,
                        payload.character_id,
                    )
                    continue

                selected_spells_in_payload.add(norm_val)
                spell_level = matched_spell.get("level")
                canonical_name = matched_spell.get("name") or clean_val
                spell_selections_count += 1
                if spell_selections_count > auth_spell_slots_count:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Spell selection count exceeds allowed picks "
                            f"({auth_spell_slots_count}) for {target_class} level {new_class_level}."
                        ),
                    )
                canon_sp_norm = _norm_auth_spell(canonical_name)
                if (not allowed_spell_names_low and canon_sp_norm not in pre_known_spells_low) or (
                    canon_sp_norm not in allowed_spell_names_low
                    and canon_sp_norm not in pre_known_spells_low
                ):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Spell '{canonical_name}' is not permitted for "
                            f"{target_class} level {new_class_level}."
                        ),
                    )
                spells_dict = char_doc.setdefault("spells", {})

                if spell_level == 0:
                    target_list = spells_dict.setdefault("cantrips", [])
                else:
                    target_list = spells_dict.setdefault(f"level_{spell_level}", [])

                def _norm_sp(val: str) -> str:
                    return (
                        str(val or "").strip().lower().replace("\u2019", "'").replace("\u2018", "'")
                    )

                canon_norm = _norm_sp(canonical_name)
                if not any(_norm_sp(s) == canon_norm for s in target_list):
                    target_list.append(canonical_name)
                # Warlock Mystic Arcanum (L6-L9) is a 1/Long Rest feature, never a prepared Pact Magic spell
                is_mystic_arcanum = "mystic arcanum" in choice_label.lower() or (
                    target_class.strip().lower() == "warlock"
                    and spell_level is not None
                    and spell_level >= 6
                )
                if spell_level and spell_level > 0 and not is_mystic_arcanum:
                    prepared_list = char_doc.get("prepared_spells")
                    if not isinstance(prepared_list, list):
                        prepared_list = []
                        char_doc["prepared_spells"] = prepared_list
                    if not any(_norm_sp(s) == canon_norm for s in prepared_list):
                        from backend.services.stats.spellcasting import (
                            calculate_max_prepared_spells,
                            collect_always_prepared_spells,
                            warlock_mystic_arcanum_spell_keys,
                        )

                        prep_cap = calculate_max_prepared_spells(
                            classes=char_doc.get("classes") or [],
                            char_class=char_doc.get("char_class"),
                            subclass=char_doc.get("subclass"),
                            level=int(char_doc.get("char_level") or 1),
                            stats=char_doc.get("stats") or {},
                            edition=edition,
                        )
                        if prep_cap is None:
                            prepared_list.append(canonical_name)
                        else:
                            always_set = {
                                _norm_sp(a)
                                for a in collect_always_prepared_spells(
                                    char_data=char_doc,
                                    classes=char_doc.get("classes") or [],
                                    char_class=char_doc.get("char_class"),
                                    subclass=char_doc.get("subclass"),
                                    level=int(char_doc.get("char_level") or 1),
                                    edition=edition,
                                    repo=rules_repo,
                                )
                            }
                            arcanum_set = warlock_mystic_arcanum_spell_keys(char_doc)
                            cantrip_set = {_norm_sp(c) for c in (spells_dict.get("cantrips") or [])}
                            cur_manual_prep = sum(
                                1
                                for sp_p in prepared_list
                                if _norm_sp(sp_p) not in always_set
                                and _norm_sp(sp_p) not in arcanum_set
                                and _norm_sp(sp_p) not in cantrip_set
                            )
                            if canon_norm in always_set or cur_manual_prep < prep_cap:
                                prepared_list.append(canonical_name)
            elif choice_type == "feat" or "feat" in choice_label.lower():
                feat_selections_count += 1
                if feat_selections_count > auth_feat_slots:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"ASI / Feat selection is not permitted at {target_class} level "
                            f"{new_class_level} (maximum {auth_feat_slots} allowed)."
                        ),
                    )

                def _innate_stat(stat_k: str) -> int:
                    base_map = char_doc.get("base_stats")
                    if (
                        isinstance(base_map, dict)
                        and stat_k in base_map
                        and base_map[stat_k] is not None
                    ):
                        return int(base_map[stat_k])
                    return int((char_doc.get("stats") or {}).get(stat_k, 10) or 10)

                if choice_val == "+2 to one Stat":
                    stat1_key, _ = stat_choice_keys_for(choice_key)
                    stat1 = _norm_stat(payload.user_choices.get(stat1_key))
                    if stat1 not in valid_stat_keys:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Please select a valid ability score for '+2 to one Stat'.",
                        )
                    if _innate_stat(stat1) >= 20:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"{stat1} is already at the Ability Score Improvement cap (20). Choose a different ability score.",
                        )
                    _bump_stat(stat1, 2, cap_override=20)
                    char_doc.setdefault("advancements", []).append(
                        {
                            "level": char_doc["char_level"],
                            "type": "ASI",
                            "name": f"+2 {stat1}",
                            "description": f"Ability Score Improvement (+2 {stat1}).",
                        }
                    )
                elif choice_val == "+1 to two Stats":
                    stat1_key, stat2_key = stat_choice_keys_for(choice_key)
                    stat1 = _norm_stat(payload.user_choices.get(stat1_key))
                    stat2 = _norm_stat(payload.user_choices.get(stat2_key))
                    if stat1 not in valid_stat_keys or stat2 not in valid_stat_keys:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Please select two valid ability scores for '+1 to two Stats'.",
                        )
                    if stat1 == stat2:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Choose two different ability scores for '+1 to two Stats'.",
                        )
                    for st_key in (stat1, stat2):
                        if _innate_stat(st_key) >= 20:
                            raise HTTPException(
                                status_code=status.HTTP_400_BAD_REQUEST,
                                detail=f"{st_key} is already at the Ability Score Improvement cap (20). Choose a different ability score.",
                            )
                    _bump_stat(stat1, 1, cap_override=20)
                    _bump_stat(stat2, 1, cap_override=20)
                    char_doc.setdefault("advancements", []).append(
                        {
                            "level": char_doc["char_level"],
                            "type": "ASI",
                            "name": f"+1 {stat1}, +1 {stat2}",
                            "description": f"Ability Score Improvement (+1 {stat1}, +1 {stat2}).",
                        }
                    )
                else:
                    resolved = resolve_known_feat(str(choice_val), feat_lookup, source="Feat")
                    canon_name, feat_data = (
                        resolved if resolved else (str(choice_val).strip(), None)
                    )
                    canon_low = canon_name.lower()
                    if (
                        feat_data is not None
                        and not is_feat_repeatable(feat_data, canon_low)
                        and canon_low in owned_non_repeatable
                    ):
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Character already has non-repeatable feat '{canon_name}'.",
                        )
                    if feat_data is not None and not is_feat_repeatable(feat_data, canon_low):
                        owned_non_repeatable.add(canon_low)

                    feat_desc = "Selected via Level Up."
                    if feat_data:
                        feat_desc = feat_data.get("description", feat_desc)

                        is_epic_boon = (
                            is_2024_edition
                            and char_doc["char_level"] >= 19
                            and (
                                str(feat_data.get("category") or "").strip().lower() == "epic boon"
                                or canon_low.startswith("boon of ")
                            )
                        )
                        feat_stat_cap = 30 if is_epic_boon else 20

                        # Apply static stat bonuses
                        stat_bonus = feat_data.get("stat_bonus", {})
                        if stat_bonus:
                            for stat, bonus in stat_bonus.items():
                                if bonus > 0:
                                    _bump_stat(stat, bonus, cap_override=feat_stat_cap)

                        # Handle stat choice for half-feats cleanly with validation
                        if feat_data.get("has_stat_choice"):
                            stat1_key, _ = stat_choice_keys_for(choice_key)
                            stat1 = _norm_stat(payload.user_choices.get(stat1_key))
                            if stat1 not in valid_stat_keys:
                                raise HTTPException(
                                    status_code=status.HTTP_400_BAD_REQUEST,
                                    detail=f"Please select a valid ability score for half-feat '{canon_name}'.",
                                )
                            allowed_opts = {
                                _norm_stat(opt)
                                for opt in (feat_data.get("stat_choice_options") or [])
                                if str(opt).strip()
                            }
                            if allowed_opts and stat1 not in allowed_opts:
                                raise HTTPException(
                                    status_code=status.HTTP_400_BAD_REQUEST,
                                    detail=f"Feat '{canon_name}' only allows increasing {', '.join(sorted(allowed_opts))}.",
                                )
                            _bump_stat(stat1, 1, cap_override=feat_stat_cap)
                            if canon_low == "resilient":
                                from backend.services.forge_service import _seed_class_saving_throws

                                saves = _seed_class_saving_throws(
                                    char_doc.get("saving_throws"),
                                    str(char_doc.get("char_class") or target_class),
                                    RulesRepository(),
                                    edition,
                                )
                                if stat1 not in saves:
                                    saves.append(stat1)
                                char_doc["saving_throws"] = saves

                    char_doc.setdefault("features_traits", []).append(
                        {"name": canon_name, "description": feat_desc, "source": "Feat"}
                    )
                    if canon_low != "ability score improvement":
                        clean_desc = str(feat_desc or "").strip()
                        if len(clean_desc) > 200:
                            cut = clean_desc[:200].rsplit(" ", 1)[0].rstrip(" ,;:-")
                            clean_desc = f"{cut}..." if cut else clean_desc[:200]
                        char_doc.setdefault("advancements", []).append(
                            {
                                "level": char_doc["char_level"],
                                "type": "Feat",
                                "name": canon_name,
                                "description": clean_desc,
                            }
                        )
            elif (
                choice_type == "expertise"
                or str(choice_type).startswith("expertise_")
                or "expertise" in choice_label.lower()
            ):
                exp_list = char_doc.setdefault("skill_expertise", [])
                clean_exp = str(choice_val).strip()
                expertise_selections_count += 1
                if expertise_selections_count > auth_expertise_slots:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=(
                            f"Expertise selection is not permitted at {target_class} level "
                            f"{new_class_level} (maximum {auth_expertise_slots} allowed)."
                        ),
                    )
                if allowed_expertise_map and clean_exp.lower() not in allowed_expertise_map:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Skill '{clean_exp}' is not an eligible Expertise choice.",
                    )
                if clean_exp.lower() in selected_expertise_in_payload:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Duplicate Expertise selection '{clean_exp}'. Choose distinct skills.",
                    )
                selected_expertise_in_payload.add(clean_exp.lower())
                canon_exp = allowed_expertise_map.get(clean_exp.lower(), clean_exp)
                if canon_exp and not any(
                    str(s or "").strip().lower() == canon_exp.lower() for s in exp_list
                ):
                    exp_list.append(canon_exp)
            elif (
                base_type == "skill"
                or "skill" in choice_label.lower()
                or "proficiency" in choice_label.lower()
            ):
                clean_skill = str(choice_val).strip()
                if not (
                    is_new_multiclass
                    and target_class.strip().lower() in ("bard", "ranger", "rogue")
                ):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Skill selection is not permitted when advancing {target_class}.",
                    )
                if multiclass_skill_selected:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Only 1 bonus skill proficiency may be selected when multiclassing into {target_class}.",
                    )
                allowed_mc_skills = get_multiclass_skill_options(target_class, pre_level_skills)
                canon_skill = next(
                    (s for s in allowed_mc_skills if s.lower() == clean_skill.lower()), None
                )
                if canon_skill is None:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Skill '{clean_skill}' is not a valid multiclass skill option for {target_class}.",
                    )
                clean_skill = canon_skill
                multiclass_skill_selected = True
                prof_list = char_doc.setdefault("skill_proficiencies", [])
                if clean_skill and not any(
                    str(s or "").strip().lower() == clean_skill.lower() for s in prof_list
                ):
                    prof_list.append(clean_skill)
            elif base_type == "tool" or "musical instrument" in choice_label.lower():
                clean_tool = str(choice_val).strip()
                if not (is_new_multiclass and target_class.strip().lower() == "bard"):
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Instrument selection is not permitted when advancing {target_class}.",
                    )
                if multiclass_tool_selected:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Only 1 Musical Instrument proficiency may be selected when multiclassing into Bard.",
                    )
                allowed_instruments = get_multiclass_instrument_options(pre_level_tools)
                canon_inst = next(
                    (i for i in allowed_instruments if i.lower() == clean_tool.lower()), None
                )
                if canon_inst is None:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Instrument '{clean_tool}' is not a valid multiclass Musical Instrument option.",
                    )
                multiclass_tool_selected = True
                tool_list = char_doc.setdefault("tool_proficiencies", [])
                if not any(str(t or "").strip().lower() == canon_inst.lower() for t in tool_list):
                    tool_list.append(canon_inst)
            elif (
                choice_key.startswith("level_up")
                or choice_key in ("hp_method", "hp_roll", "subclass", "hit_die_roll")
                or "level_up" in choice_label.lower()
                or "hp_method" in choice_label.lower()
                or str(choice_val).lower() in ("roll", "average", "manual")
            ):
                # Metadata / mechanical level-up choices: do not append to features_traits
                pass
            else:
                # Structured class choice options (Divine/Primal Order, Fighting Style, Invocation, Metamagic, Maneuver, Pact Boon, Infusion, Hunter)
                if choice_val and str(choice_val).lower() not in ("roll", "average", "manual"):
                    clean_choice = str(choice_val).strip()
                    if clean_choice:
                        structured_entries.append((base_type, choice_label, clean_choice))

    if (
        is_new_multiclass
        and target_class.strip().lower() in ("bard", "ranger", "rogue")
        and get_multiclass_skill_options(target_class, pre_level_skills)
        and not multiclass_skill_selected
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Multiclassing into {target_class} requires selecting 1 bonus skill proficiency.",
        )

    if (
        is_new_multiclass
        and target_class.strip().lower() == "bard"
        and get_multiclass_instrument_options(pre_level_tools)
        and not multiclass_tool_selected
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Multiclassing into Bard requires selecting 1 Musical Instrument proficiency.",
        )

    if structured_entries:
        try:
            validated_structured = validate_level_up_structured_choices(
                structured_entries=structured_entries,
                pre_features_traits=pre_features_traits,
                target_class=target_class,
                new_class_level=new_class_level,
                chosen_subclass=chosen_subclass,
                edition=edition,
                repo=RulesRepository(),
            )
        except ValueError as e:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))
        for feat_entry in validated_structured:
            f_key = normalize_feature_key(feat_entry.get("name") or "")
            if f_key and f_key not in existing_features:
                char_doc.setdefault("features_traits", []).append(feat_entry)
                existing_features.add(f_key)

    # Process optional 1-for-1 leveled spell swap during Level Up
    if payload.user_choices:
        swap_out = str(payload.user_choices.get("spell_swap_out") or "").strip()
        swap_in = str(payload.user_choices.get("spell_swap_in") or "").strip()
        if swap_out or swap_in:
            try:
                apply_level_up_spell_swap(
                    char_doc=char_doc,
                    pre_level_spells=pre_level_spells,
                    target_class=target_class,
                    chosen_subclass=chosen_subclass,
                    new_class_level=new_class_level,
                    swap_out=swap_out,
                    swap_in=swap_in,
                    selected_spells_in_payload=selected_spells_in_payload,
                    edition=edition,
                    rules_repo=RulesRepository(),
                    pre_total_level=old_level,
                )
            except ValueError as e:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(e))

    # Grant any Domain/Oath/Circle/Patron bonus spells unlocked for the active subclass up to new_class_level
    if chosen_subclass:
        from backend.services.rules_service import grant_subclass_bonus_spells

        grant_subclass_bonus_spells(
            char_doc, target_class, chosen_subclass, new_class_level, edition
        )

    # Inject newly unlocked racial innate/lineage spells (e.g. Tiefling L3/L5) and 2024 base-class always-prepared spells
    from backend.services.rules_service import inject_unlocked_innate_and_base_always_spells

    inject_unlocked_innate_and_base_always_spells(char_doc, edition, repo=RulesRepository())

    # 2024 College of Dance Bard (Dazzling Footwork): unequip mundane starting Leather Armor on L3 unlock
    # when no shield is equipped and unarmored AC (10 + DEX + CHA) exceeds Leather Armor (11 + DEX).
    if (
        is_2024_edition
        and target_class.strip().lower() == "bard"
        and chosen_subclass
        and "college of dance" in chosen_subclass.lower()
        and new_class_level == 3
    ):
        from backend.services.stats.core import _is_shield_item

        eq_list = char_doc.get("equipment") or []
        has_equipped_shield = any(
            isinstance(eq, dict)
            and bool(eq.get("equipped"))
            and _is_shield_item(str(eq.get("name") or ""), None)
            for eq in eq_list
        )
        stats_now = char_doc.get("stats") or {}
        cha_m = (int(stats_now.get("CHA", 10) or 10) - 10) // 2
        if not has_equipped_shield and 10 + cha_m > 11:
            for eq in eq_list:
                if not isinstance(eq, dict):
                    continue
                eq_name_low = str(eq.get("name") or "").strip().lower()
                if eq_name_low not in ("leather armor", "leather"):
                    continue
                try:
                    custom_ac = int(eq.get("ac_bonus", 0) or 0)
                except (TypeError, ValueError):
                    custom_ac = 0
                try:
                    magic_b = int(eq.get("magic_bonus", 0) or 0)
                except (TypeError, ValueError):
                    magic_b = 0
                if custom_ac <= 11 and magic_b <= 0:
                    eq["equipped"] = False

    # Sync stats deterministically

    old_resource_state = {
        str(r.get("name")): (int(r.get("current", 0) or 0), int(r.get("max", 0) or 0))
        for r in (char_doc.get("class_resources") or [])
        if isinstance(r, dict) and r.get("name")
    }

    from backend.services.companion_service import (
        load_character_companions_from_db,
        sync_character_companions_to_db,
    )

    await load_character_companions_from_db(db, char_doc)
    synced_char = await run_in_threadpool(
        sync_character_stats, char_doc, homebrew_content=homebrew_items
    )
    if not is_deceased_by_exhaustion(synced_char):
        synced_char["hp_current"] = synced_char.get("hp_max", char_doc.get("hp_max", 10))

    # Grant newly gained resource capacity delta on level-up even when pool was partially spent
    for r in synced_char.get("class_resources") or []:
        if isinstance(r, dict) and r.get("name") in old_resource_state:
            old_cur, old_max = old_resource_state[str(r.get("name"))]
            new_max = int(r.get("max", 0) or 0)
            if 0 < old_cur < old_max and new_max > old_max:
                r["current"] = min(new_max, old_cur + (new_max - old_max))

    # Ensure nested _id is not updated
    if "_id" in synced_char:
        del synced_char["_id"]

    raw_version = char_doc.get("version")
    client_version = int(raw_version or 0)
    synced_char["version"] = client_version + 1
    version_filter = (
        {"$or": [{"version": 0}, {"version": None}, {"version": {"$exists": False}}]}
        if raw_version in (None, 0)
        else {"version": client_version}
    )

    result = await db["characters"].update_one(
        {"char_id": payload.character_id, **version_filter}, {"$set": synced_char}
    )
    if result.modified_count == 0 and result.matched_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Conflict: Character was modified concurrently during level up. Please refresh.",
        )

    await sync_character_companions_to_db(db, synced_char)

    active_camp = synced_char.get("active_campaign")
    if active_camp:
        from backend.services.encounter_service import calculate_danger_indicator
        from server.routers.websocket_router import manager

        # Atomically update only this character's encounter combatant fields so DM reloads
        # see post-level-up HP/AC/danger without colliding on homonyms or overwriting concurrent edits.
        camp_doc = await db["campaigns"].find_one({"campaign_name": active_camp})
        camp_edition = (camp_doc or {}).get("dnd_edition", "2014 Edition")
        char_name_lower = str(synced_char.get("char_name") or "").strip().lower()
        new_hp = synced_char.get("hp_current") or 0
        new_hp_max = synced_char.get("hp_max") or 0
        new_ac = synced_char.get("armor_class", 10)

        for _attempt in range(2):
            enc_doc = await db["campaign_encounters"].find_one({"campaign_name": active_camp})
            if not enc_doc or not isinstance(enc_doc.get("combatants"), list):
                break
            filter_query: Dict[str, Any] = {"campaign_name": active_camp}
            set_fields: Dict[str, Any] = {}
            preview_combatants = []
            for idx, c in enumerate(enc_doc["combatants"]):
                if not isinstance(c, dict):
                    preview_combatants.append(c)
                    continue
                c_id = c.get("char_id")
                c_name_lower = str(c.get("name") or "").strip().lower()
                is_match = bool(c.get("is_player")) and (
                    c_id == payload.character_id
                    if c_id
                    else (bool(char_name_lower) and c_name_lower == char_name_lower)
                )
                if is_match:
                    if c.get("id") is not None:
                        filter_query[f"combatants.{idx}.id"] = c["id"]
                    if c_id:
                        filter_query[f"combatants.{idx}.char_id"] = c_id
                    else:
                        filter_query[f"combatants.{idx}.char_id"] = {"$in": [None, ""]}
                    set_fields[f"combatants.{idx}.hp"] = new_hp
                    set_fields[f"combatants.{idx}.max_hp"] = new_hp_max
                    set_fields[f"combatants.{idx}.ac"] = new_ac
                    set_fields[f"combatants.{idx}.health_status"] = "Healthy"
                    preview_combatants.append(
                        {**c, "hp": new_hp, "max_hp": new_hp_max, "ac": new_ac}
                    )
                else:
                    preview_combatants.append(c)

            if not set_fields:
                break

            set_fields["danger_indicator"] = await calculate_danger_indicator(
                preview_combatants, db, edition=camp_edition
            )
            enc_res = await db["campaign_encounters"].update_one(filter_query, {"$set": set_fields})
            if enc_res.matched_count > 0:
                break

        from backend.services.campaign_service import build_party_update_payload

        await manager.broadcast(
            active_camp,
            {
                "type": "party_update",
                "payload": build_party_update_payload(
                    synced_char, source="player", action="level_up"
                ),
            },
        )

    return CharacterSchema.model_validate(synced_char, strict=False)
