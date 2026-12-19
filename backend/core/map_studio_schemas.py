"""Pydantic v2 schemas for the standalone Map Studio (/maps)."""

from __future__ import annotations

from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator

from backend.core.schemas import VTTLightSourceSchema, VTTWallSchema

MapTheme = Literal["dungeon", "tavern", "forest", "cavern", "desert", "snow", "arcane", "ocean"]

ALLOWED_TERRAIN_TYPES = frozenset(
    {
        "void",
        "stone",
        "cobble",
        "wood",
        "dirt",
        "grass",
        "forest",
        "sand",
        "snow",
        "water",
        "deep_water",
        "lava",
        "carpet",
        "marble",
        "cavern",
    }
)

ALLOWED_PROP_TYPES = frozenset(
    {
        "table",
        "chair",
        "chest",
        "barrel",
        "crate",
        "pillar",
        "tree",
        "rock",
        "campfire",
        "stairs",
        "bed",
        "altar",
        "bookshelf",
        "fountain",
    }
)

MAX_USER_MAP_TILES = 6400
MAX_USER_MAP_PROPS = 300
MAX_USER_MAP_WALLS = 1500
MAX_USER_MAP_LIGHTS = 100
MAX_EXPORT_IMAGE_DATA_URL_LEN = 36 * 1024 * 1024


class MapPropSchema(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    type: str
    x: float = Field(ge=0.0, le=100000.0, allow_inf_nan=False)
    y: float = Field(ge=0.0, le=100000.0, allow_inf_nan=False)
    rotation: float = Field(default=0.0, ge=-360.0, le=360.0, allow_inf_nan=False)
    scale: float = Field(default=1.0, ge=0.4, le=4.0, allow_inf_nan=False)

    @field_validator("type")
    @classmethod
    def validate_prop_type(cls, value: str) -> str:
        clean = (value or "").strip().lower()
        return clean if clean in ALLOWED_PROP_TYPES else "rock"


def _validate_tiles_cap(value: Optional[Dict[str, str]]) -> Optional[Dict[str, str]]:
    if value is not None and len(value) > MAX_USER_MAP_TILES:
        raise ValueError(f"Map cannot contain more than {MAX_USER_MAP_TILES} tiles.")
    return value


class UserMapCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    width: int = Field(default=24, ge=5, le=80)
    height: int = Field(default=18, ge=5, le=80)
    cell_size: int = Field(default=50, ge=20, le=120)
    theme: MapTheme = "dungeon"
    notes: str = Field(default="", max_length=2000)
    tiles: Dict[str, str] = Field(default_factory=dict)
    walls: List[VTTWallSchema] = Field(default_factory=list, max_length=MAX_USER_MAP_WALLS)
    lights: List[VTTLightSourceSchema] = Field(default_factory=list, max_length=MAX_USER_MAP_LIGHTS)
    props: List[MapPropSchema] = Field(default_factory=list, max_length=MAX_USER_MAP_PROPS)

    @field_validator("tiles")
    @classmethod
    def validate_tiles_len(cls, value: Dict[str, str]) -> Dict[str, str]:
        return _validate_tiles_cap(value) or {}


class UserMapUpdateRequest(BaseModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    width: Optional[int] = Field(default=None, ge=5, le=80)
    height: Optional[int] = Field(default=None, ge=5, le=80)
    cell_size: Optional[int] = Field(default=None, ge=20, le=120)
    theme: Optional[MapTheme] = None
    notes: Optional[str] = Field(default=None, max_length=2000)
    tiles: Optional[Dict[str, str]] = None
    walls: Optional[List[VTTWallSchema]] = Field(default=None, max_length=MAX_USER_MAP_WALLS)
    lights: Optional[List[VTTLightSourceSchema]] = Field(
        default=None, max_length=MAX_USER_MAP_LIGHTS
    )
    props: Optional[List[MapPropSchema]] = Field(default=None, max_length=MAX_USER_MAP_PROPS)
    clear_base_image: bool = False

    @field_validator("tiles")
    @classmethod
    def validate_tiles_len(cls, value: Optional[Dict[str, str]]) -> Optional[Dict[str, str]]:
        return _validate_tiles_cap(value)


class UserMapSchema(BaseModel):
    map_id: str
    owner_id: str
    name: str
    width: int = 24
    height: int = 18
    cell_size: int = 50
    theme: MapTheme = "dungeon"
    base_image_url: str = ""
    tiles: Dict[str, str] = Field(default_factory=dict)
    walls: List[VTTWallSchema] = Field(default_factory=list)
    lights: List[VTTLightSourceSchema] = Field(default_factory=list)
    props: List[MapPropSchema] = Field(default_factory=list)
    notes: str = ""
    created_at: str = ""
    updated_at: str = ""


class MapAiGenerateRequest(BaseModel):
    prompt: str = Field(default="", max_length=1000)
    theme: MapTheme = "dungeon"
    width: int = Field(default=24, ge=8, le=60)
    height: int = Field(default=18, ge=8, le=45)
    seed: Optional[int] = None


class MapAiGenerateResponse(BaseModel):
    name: str
    theme: MapTheme
    width: int
    height: int
    cell_size: int = 50
    tiles: Dict[str, str]
    walls: List[VTTWallSchema]
    lights: List[VTTLightSourceSchema]
    props: List[MapPropSchema]
    source: Literal["ai", "procedural"]
    description: str = ""


class SendMapToCampaignRequest(BaseModel):
    campaign_name: str = Field(min_length=1, max_length=120)
    scene_name: Optional[str] = Field(default=None, max_length=120)
    image_data_url: Optional[str] = Field(default=None, max_length=MAX_EXPORT_IMAGE_DATA_URL_LEN)
