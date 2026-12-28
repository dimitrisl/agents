import copy
import functools
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from motor.motor_asyncio import AsyncIOMotorDatabase
from pydantic import BaseModel

from backend.core.constants import EDITION_2014, EDITION_2024
from backend.core.schemas import (
    AdvisorChatRequest,
    AdvisorChatResponse,
    BackgroundSchema,
    ClassScalingResponse,
    CombatProfileRequest,
    FeatSchema,
    ItemSchema,
    RaceSchema,
    RulesAutofixResponse,
    RulesCompareResponse,
    RulesQueryResponse,
    RulesValidationResponse,
    SpellSchema,
    WeaponMasterySchema,
)
from backend.repositories.rules_repository import RulesRepository
from backend.services.rules_service import (
    advise_character_chat,
    autofix_character_build,
    build_character_advisor_snapshot,
    build_party_ally_summary,
    compare_rules,
    query_rules,
)
from backend.services.stats_service import sync_character_stats
from backend.services.validation_service import (
    collect_build_suggestions,
    deterministic_validate_build,
)
from server.config import settings
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.rate_limiter import limiter


def parse_edition(
    edition: str = Query(EDITION_2014, description="D&D Edition (2014 or 2024)"),
) -> str:
    norm = (edition or "").strip().lower()
    if norm in ("2014", EDITION_2014.lower(), "2014 edition", "2014 legacy"):
        return EDITION_2014
    if norm in ("2024", EDITION_2024.lower(), "2024 edition", "2024 revision", "5.5e"):
        return EDITION_2024
    raise HTTPException(
        status_code=400, detail=f"Unknown edition: {edition}. Use '2014' or '2024'."
    )


router = APIRouter(prefix="/rules", tags=["Rules & Oracle"])


class RulesQueryRequest(BaseModel):
    query: str
    edition: str = "2014 Edition"


class RulesCompareRequest(BaseModel):
    query: str


class CharacterValidationRequest(BaseModel):
    character: Dict[str, Any]


@router.post("/query", response_model=RulesQueryResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def ask_rules_oracle(
    request: Request,
    payload: RulesQueryRequest,
    current_user: dict = Depends(get_current_user),
):
    answer = await run_in_threadpool(query_rules, payload.query, payload.edition)
    return {"answer_markdown": answer}


@router.post("/compare", response_model=RulesCompareResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def compare_rule_editions(
    request: Request,
    payload: RulesCompareRequest,
    current_user: dict = Depends(get_current_user),
):
    comparison = await run_in_threadpool(compare_rules, payload.query)
    return {"comparison_markdown": comparison}


@router.post("/advisor-chat", response_model=AdvisorChatResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def character_advisor_chat(
    request: Request,
    payload: AdvisorChatRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
):
    """Multi-turn AI build/item/feat/spell advisor grounded in an owned character and optional verified party allies."""
    user_id = current_user.get("id")
    char_doc: Optional[Dict[str, Any]] = None
    character_used: Optional[str] = None
    edition_used = payload.edition or EDITION_2014

    if payload.char_id:
        char_doc = await db["characters"].find_one(
            {"char_id": payload.char_id, "owner_id": user_id}
        )
        if not char_doc:
            raise HTTPException(status_code=404, detail="Character not found")
        char_doc.pop("_id", None)
        character_used = str(char_doc.get("char_name") or payload.char_id)
        edition_used = str(
            char_doc.get("dnd_edition")
            or char_doc.get("ruleset_version")
            or payload.edition
            or EDITION_2014
        )

    party_included = False
    party_allies: List[str] = []
    party_summaries: List[str] = []

    if payload.include_party and char_doc:
        campaign_name = str(char_doc.get("active_campaign") or "").strip()
        if campaign_name and user_id:
            camp_doc = await db["campaigns"].find_one({"campaign_name": campaign_name})
            member_doc = await db["campaign_members"].find_one(
                {"campaign_id": campaign_name, "user_id": user_id}
            )
            is_dm = bool(camp_doc and camp_doc.get("owner_id") == user_id)
            if member_doc or is_dm:
                ally_docs = (
                    await db["characters"]
                    .find({"active_campaign": campaign_name, "is_npc": {"$ne": True}})
                    .to_list(length=20)
                )
                for ally in ally_docs:
                    if ally.get("char_id") == payload.char_id:
                        continue
                    ally_name, ally_line = build_party_ally_summary(ally)
                    party_allies.append(ally_name)
                    party_summaries.append(ally_line)
                party_included = len(party_summaries) > 0

    def _run_advisor() -> str:
        snapshot = build_character_advisor_snapshot(char_doc) if char_doc else None
        msg_dicts = [{"role": m.role, "content": m.content} for m in payload.messages]
        return advise_character_chat(
            msg_dicts,
            edition=edition_used,
            character_snapshot=snapshot,
            party_summaries=party_summaries if party_included else None,
        )

    reply = await run_in_threadpool(_run_advisor)
    return {
        "reply_markdown": reply,
        "character_used": character_used,
        "edition_used": edition_used,
        "party_included": party_included,
        "party_allies": party_allies,
    }


@router.post("/validate", response_model=RulesValidationResponse)
async def validate_rules(
    payload: CharacterValidationRequest, current_user: dict = Depends(get_current_user)
):
    def _run_validation():
        corrected, issues = deterministic_validate_build(payload.character)
        is_valid = len(issues) == 0
        synced_preview = sync_character_stats(copy.deepcopy(corrected))
        suggestions = collect_build_suggestions(synced_preview)
        return {
            "validation_result": {
                "is_valid": is_valid,
                "issues": issues,
                "suggestions": suggestions,
                "corrections": corrected,
            }
        }

    return await run_in_threadpool(_run_validation)


@router.post("/autofix", response_model=RulesAutofixResponse)
@limiter.limit(settings.AI_RATE_LIMIT)
async def autofix_rules(
    request: Request,
    payload: CharacterValidationRequest,
    current_user: dict = Depends(get_current_user),
):
    result = await run_in_threadpool(autofix_character_build, payload.character)
    return result


@functools.lru_cache(maxsize=1)
def get_rules_repo():
    return RulesRepository()


@router.get("/classes", response_model=List[str])
async def get_classes(
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    return repo.get_available_classes(edition)


@router.get("/classes/{class_name}", response_model=Dict[str, Any])
async def get_class_details(
    class_name: str,
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    data = repo.get_class_progression(class_name, edition)
    if not data:
        raise HTTPException(status_code=404, detail=f"Class {class_name} not found in {edition}")
    return data


@router.get("/classes/{class_name}/subclasses", response_model=List[str])
async def get_class_subclasses(
    class_name: str,
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    return repo.get_subclasses(class_name, edition)


@router.get("/classes/{class_name}/scaling", response_model=ClassScalingResponse)
async def get_class_scaling(
    class_name: str,
    level: int = Query(..., ge=1, le=20, description="Character level to resolve scaling for"),
    subclass: Optional[str] = Query(None, description="Optional subclass name"),
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    data = repo.get_class_progression(class_name, edition)
    if not data:
        raise HTTPException(status_code=404, detail=f"Class {class_name} not found in {edition}")

    scaling_dict = dict(data.get("scaling", {}))

    if subclass:
        specific_subclass = repo.get_subclass_entry(class_name, subclass, edition) or {}
        subclass_scaling = specific_subclass.get("scaling", {})
        scaling_dict.update(subclass_scaling)

    resolved_actions = []
    cantripTier = 4 if level >= 17 else 3 if level >= 11 else 2 if level >= 5 else 1
    extraCritDice = 0
    critThreshold = 20

    for action_id, action_def in scaling_dict.items():
        steps = action_def.get("steps", [])
        valid_steps = [s for s in steps if s.get("level", 0) <= level]
        if not valid_steps:
            continue

        active_step = max(valid_steps, key=lambda s: s.get("level", 0))

        action_payload = {
            "id": action_id.replace("_", "-"),
            "name": action_def.get("name"),
            "kind": action_def.get("kind"),
            "hint": action_def.get("hint"),
            "notation": active_step.get("notation"),
            "rollable": action_def.get("rollable", True),
            "source": f"{class_name} {level}",
        }
        if "damage_type" in action_def:
            action_payload["damageType"] = action_def["damage_type"]
        if "options" in active_step:
            action_payload["options"] = active_step["options"]

        if action_def.get("extraCritDice"):
            extraCritDice = active_step.get("value", 0)

        if action_id == "improved_critical":
            critThreshold = active_step.get("value", 20)

        resolved_actions.append(action_payload)

    return {
        "actions": resolved_actions,
        "cantripTier": cantripTier,
        "extraCritDice": extraCritDice,
        "critThreshold": critThreshold,
    }


@router.post("/combat-profile", response_model=ClassScalingResponse)
async def get_combat_profile(
    payload: CombatProfileRequest,
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    resolved_actions = []

    total_level = sum(c.level for c in payload.classes)
    cantripTier = (
        4 if total_level >= 17 else 3 if total_level >= 11 else 2 if total_level >= 5 else 1
    )
    extraCritDice = 0
    critThreshold = 20

    for cls_entry in payload.classes:
        data = repo.get_class_progression(cls_entry.class_name, payload.edition)
        if not data:
            continue

        scaling_dict = dict(data.get("scaling", {}))

        if cls_entry.subclass:
            specific_subclass = (
                repo.get_subclass_entry(cls_entry.class_name, cls_entry.subclass, payload.edition)
                or {}
            )
            subclass_scaling = specific_subclass.get("scaling", {})
            scaling_dict.update(subclass_scaling)

        for action_id, action_def in scaling_dict.items():
            steps = action_def.get("steps", [])
            valid_steps = [s for s in steps if s.get("level", 0) <= cls_entry.level]
            if not valid_steps:
                continue

            active_step = max(valid_steps, key=lambda s: s.get("level", 0))

            action_payload = {
                "id": action_id.replace("_", "-"),
                "name": action_def.get("name"),
                "kind": action_def.get("kind"),
                "hint": action_def.get("hint"),
                "notation": active_step.get("notation"),
                "rollable": action_def.get("rollable", True),
                "source": f"{cls_entry.class_name} {cls_entry.level}",
            }
            if "damage_type" in action_def:
                action_payload["damageType"] = action_def["damage_type"]
            if "options" in active_step:
                action_payload["options"] = active_step["options"]

            if action_def.get("extraCritDice"):
                extraCritDice = max(extraCritDice, active_step.get("value", 0))

            if action_id == "improved_critical":
                critThreshold = min(critThreshold, active_step.get("value", 20))

            resolved_actions.append(action_payload)

    return {
        "actions": resolved_actions,
        "cantripTier": cantripTier,
        "extraCritDice": extraCritDice,
        "critThreshold": critThreshold,
    }


@router.get("/feats", response_model=List[FeatSchema])
async def get_feats(
    edition: str = Depends(parse_edition), current_user: dict = Depends(get_current_user)
):
    repo = get_rules_repo()
    return repo.get_all_feats(edition)


@router.get("/spells", response_model=List[SpellSchema])
async def get_spells(
    search: Optional[str] = Query(None, description="Search term for spell name"),
    level: Optional[int] = Query(None, description="Filter by spell level"),
    char_class: Optional[str] = Query(None, description="Filter by class name"),
    char_level: Optional[int] = Query(
        None, description="Filter max spell level based on character level"
    ),
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    if search:
        spells = repo.search_spells(search, edition)
    else:
        spells = repo.get_all_spells(edition)

    if char_class and char_level is not None:
        from backend.services.stats_service import calculate_max_spell_slots

        max_slots = calculate_max_spell_slots(char_class, char_level, None, edition=edition)
        max_spell_level = 0
        for i in range(1, 10):
            if max_slots.get(f"level_{i}", 0) > 0:
                max_spell_level = i
        # Handle warlock edge case
        if char_class.lower() == "warlock" and char_level >= 11:
            max_spell_level = max(max_spell_level, 6)
        if char_class.lower() == "warlock" and char_level >= 13:
            max_spell_level = max(max_spell_level, 7)
        if char_class.lower() == "warlock" and char_level >= 15:
            max_spell_level = max(max_spell_level, 8)
        if char_class.lower() == "warlock" and char_level >= 17:
            max_spell_level = max(max_spell_level, 9)

        spells = [s for s in spells if s.get("level", 0) <= max_spell_level]

    if level is not None:
        spells = [s for s in spells if s.get("level") == level]
    if char_class:
        cls_lower = char_class.lower()
        spells = [s for s in spells if cls_lower in [c.lower() for c in s.get("classes", [])]]

    return spells


@router.get("/races", response_model=List[RaceSchema])
async def get_races(
    edition: str = Depends(parse_edition), current_user: dict = Depends(get_current_user)
):
    repo = get_rules_repo()
    return repo.get_available_races(edition)


@router.get("/backgrounds", response_model=List[BackgroundSchema])
async def get_backgrounds(
    edition: str = Depends(parse_edition), current_user: dict = Depends(get_current_user)
):
    repo = get_rules_repo()
    return repo.get_available_backgrounds(edition)


@router.get("/items", response_model=List[ItemSchema])
async def get_items(current_user: dict = Depends(get_current_user)):
    repo = get_rules_repo()
    return repo.get_all_items()


@router.get("/weapon-masteries", response_model=List[WeaponMasterySchema])
async def get_weapon_masteries(
    edition: str = Query(EDITION_2024, description="D&D Edition (defaults to 2024)"),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    resolved = parse_edition(edition)
    return repo.get_all_weapon_masteries(resolved)


@router.get("/class-choices", response_model=Dict[str, Any])
async def get_class_choices(
    edition: str = Depends(parse_edition),
    current_user: dict = Depends(get_current_user),
):
    repo = get_rules_repo()
    return repo.get_class_choices(edition)


@router.get("/wild-shape/beasts", response_model=List[Dict[str, Any]])
async def get_wild_shape_beasts(
    edition: str = Depends(parse_edition),
    druid_level: int = Query(2, ge=1, le=20),
    subclass: Optional[str] = Query(None),
    current_user: dict = Depends(get_current_user),
):
    from backend.services.companion_service import get_eligible_wild_shape_beasts

    repo = get_rules_repo()
    char_stub = {
        "dnd_edition": edition,
        "char_class": "Druid",
        "char_level": druid_level,
        "subclass": subclass or "",
        "classes": [{"class_name": "Druid", "level": druid_level, "subclass": subclass}],
    }
    return get_eligible_wild_shape_beasts(char_stub, repo=repo, edition=edition)


@router.get("/companions/templates", response_model=List[Dict[str, Any]])
async def get_companion_templates(
    edition: str = Depends(parse_edition),
    char_class: str = Query("Ranger"),
    subclass: Optional[str] = Query(None),
    char_level: int = Query(3, ge=1, le=20),
    wis: int = Query(14, ge=1, le=30),
    intel: int = Query(14, ge=1, le=30),
    cha: int = Query(14, ge=1, le=30),
    current_user: dict = Depends(get_current_user),
    db=Depends(get_database),
):
    from backend.services.companion_service import load_companion_templates_from_db

    char_stub = {
        "dnd_edition": edition,
        "char_class": char_class,
        "subclass": subclass or "",
        "char_level": char_level,
        "classes": [{"class_name": char_class, "level": char_level, "subclass": subclass}],
        "stats": {"STR": 10, "DEX": 14, "CON": 14, "INT": intel, "WIS": wis, "CHA": cha},
    }
    return await load_companion_templates_from_db(db, char_stub, edition=edition)
