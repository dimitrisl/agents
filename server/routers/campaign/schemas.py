"""Pydantic request and response schemas for the Campaigns router package."""

import re
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

from backend.core.schemas import (
    DmModifiersSchema,
    SuccessResponseSchema,
    VTTGridSchema,
    VTTStateSchema,
    VTTTokenSchema,
)


class CampaignSchema(BaseModel):
    campaign_name: str
    owner_id: Optional[str] = None
    role: Literal["dm"] = "dm"
    notes: str = ""
    party: List[str] = []
    dnd_edition: Optional[str] = None
    invite_code: Optional[str] = None
    vtt_state: Optional[VTTStateSchema] = None
    member_count: int = 1

    @field_validator("campaign_name")
    @classmethod
    def validate_campaign_name(cls, v: str) -> str:
        cleaned = str(v or "").strip()
        if not cleaned:
            raise ValueError("Campaign name cannot be empty.")
        if len(cleaned) > 100:
            raise ValueError("Campaign name cannot exceed 100 characters.")
        if cleaned in (".", ".."):
            raise ValueError("Campaign name cannot be '.' or '..'.")
        if (
            re.search(r"[\x00-\x1f\x7f]", cleaned)
            or "%" in cleaned
            or "/" in cleaned
            or "\\" in cleaned
        ):
            raise ValueError(
                "Campaign name contains invalid characters ('%', '/', '\\', or control chars)."
            )
        return cleaned


class PlayerCampaignSchema(BaseModel):
    campaign_name: str
    owner_id: Optional[str] = None
    role: Literal["player"] = "player"
    party: List[str] = []
    dnd_edition: Optional[str] = None
    invite_code: Optional[str] = None
    vtt_state: Optional[VTTStateSchema] = None
    member_count: int = 1


class JoinCampaignRequest(BaseModel):
    invite_code: str
    char_filename: Optional[str] = None
    character_id: Optional[str] = None


class AddMemberRequest(BaseModel):
    char_filename: Optional[str] = None
    character_id: Optional[str] = None


class RollRequestSchema(BaseModel):
    char_filename: str
    char_name: str
    target_char_id: Optional[str] = None
    roll_type: str
    stat: str = ""
    reason: Optional[str] = ""
    is_secret: bool = False
    manual_roll: Optional[int] = None


class WhisperRequest(BaseModel):
    recipient: str
    message: str = Field(..., min_length=1, max_length=2000)
    sender_character_id: Optional[str] = None
    recipient_character_id: Optional[str] = None


class RollRequestResultSchema(BaseModel):
    total: int
    expression: str
    raw: int
    rolls: List[int] = []
    modifier: int = 0
    # How the player chose to throw it, and what they added on top of the sheet's
    # own modifier. Both default to the pre-#26 behaviour so a client that does not
    # send them still resolves a request the same way it always did.
    mode: str = "normal"
    situational_bonus: int = 0


class PartyMemberStateRequest(BaseModel):
    """
    Partial state update sent by the DM from DM Workspace: vitals, conditions,
    exhaustion/bypass, magic item suppression (Athas), custom DM modifiers, unlocks,
    and Heroic Inspiration.
    """

    hp_current: Optional[int] = None
    conditions: Optional[List[str]] = None
    exhaustion_level: Optional[int] = Field(default=None, ge=0, le=6)
    exhaustion_bypass: Optional[bool] = None
    magic_items_suppressed: Optional[bool] = None
    dm_modifiers: Optional[DmModifiersSchema] = None
    dm_short_rest_unlocked: Optional[bool] = None
    dm_long_rest_unlocked: Optional[bool] = None
    dm_level_up_unlocked: Optional[bool] = None
    inspiration: Optional[bool] = None


class PartyMemberStateResponse(SuccessResponseSchema):
    model_config = ConfigDict(extra="allow")

    char_id: str
    char_name: str
    hp_current: int
    hp_max: int
    conditions: List[str]
    version: Optional[int] = None


class PartyActionUnlockRequest(BaseModel):
    action_type: Literal["short_rest", "long_rest", "level_up", "suppress_magic_items"]
    unlocked: bool = True
    char_id: Optional[str] = None


class PartyActionUnlockResponse(SuccessResponseSchema):
    updated_count: int = 0


class WhisperResponse(SuccessResponseSchema):
    whisper: Dict[str, Any]


class CampaignMessagesResponse(BaseModel):
    campaign_name: str
    whispers: List[Dict[str, Any]] = []
    roll_requests: List[Dict[str, Any]] = []
    roll_logs: List[Dict[str, Any]] = []


class CurrencyDistributionSchema(BaseModel):
    pp: int = Field(0, ge=0)
    gp: int = Field(0, ge=0)
    ep: int = Field(0, ge=0)
    sp: int = Field(0, ge=0)
    cp: int = Field(0, ge=0)


class LootDistributionRequest(BaseModel):
    character_ids: List[str] = Field(default_factory=list)
    to_treasury: bool = False
    currency: Optional[CurrencyDistributionSchema] = None
    items: Optional[List[Dict[str, Any]]] = None
    homebrew_item_ids: Optional[List[str]] = None
    split_currency: bool = False
    item_recipient_id: Optional[str] = None
    reason: Optional[str] = "Loot Reward"


class RollRequestResponse(SuccessResponseSchema):
    request: Dict[str, Any]
    requests: Optional[List[Dict[str, Any]]] = None


class CampaignNotesRequest(BaseModel):
    notes: str


class SceneCreateRequest(BaseModel):
    name: str = "New Scene"
    dm_notes: str = ""
    grid: Optional[VTTGridSchema] = None
    tokens: Optional[List[VTTTokenSchema]] = None


class SceneUpdateRequest(BaseModel):
    name: Optional[str] = None
    dm_notes: Optional[str] = None
    grid: Optional[VTTGridSchema] = None
    tokens: Optional[List[VTTTokenSchema]] = None
    order: Optional[int] = None
