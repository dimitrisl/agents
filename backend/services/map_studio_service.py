"""Service layer for Map Studio blueprint generation (AI + deterministic procedural fallback)."""

from __future__ import annotations

import logging
import random
import uuid
import zlib
from typing import Any, Dict, List, Optional, Tuple

from pydantic import BaseModel, Field

from backend.core.ai_client import generate_ai_json, invoke_ai_json
from backend.core.map_studio_schemas import (
    ALLOWED_PROP_TYPES,
    ALLOWED_TERRAIN_TYPES,
    MAX_USER_MAP_LIGHTS,
    MAX_USER_MAP_PROPS,
    MAX_USER_MAP_TILES,
    MAX_USER_MAP_WALLS,
    MapAiGenerateResponse,
    MapPropSchema,
    MapTheme,
)
from backend.core.schemas import VTTLightSourceSchema, VTTWallSchema

logger = logging.getLogger("PhyrexianForge.MapStudioService")


class _AiRoomSpec(BaseModel):
    x: int
    y: int
    w: int
    h: int
    terrain: str = "stone"
    label: str = ""


class _AiPropSpec(BaseModel):
    type: str
    col: int
    row: int
    scale: float = 1.0


class _AiLightSpec(BaseModel):
    col: int
    row: int
    bright_ft: float = 20.0
    dim_ft: float = 40.0
    color: str = "#ffcf7a"


class _AiMapBlueprint(BaseModel):
    name: str = "Generated Map"
    description: str = ""
    base_terrain: str = "void"
    rooms: List[_AiRoomSpec] = Field(default_factory=list)
    props: List[_AiPropSpec] = Field(default_factory=list)
    lights: List[_AiLightSpec] = Field(default_factory=list)


_THEME_PALETTES: Dict[str, Dict[str, Any]] = {
    "dungeon": {
        "bg": "void",
        "floor": "stone",
        "accent": "cobble",
        "props": ["pillar", "chest", "barrel", "crate", "altar", "stairs"],
        "light_color": "#ffbf66",
    },
    "tavern": {
        "bg": "void",
        "floor": "wood",
        "accent": "carpet",
        "props": ["table", "chair", "barrel", "stairs", "campfire", "bookshelf"],
        "light_color": "#ffd28a",
    },
    "forest": {
        "bg": "grass",
        "floor": "forest",
        "accent": "dirt",
        "props": ["tree", "rock", "campfire", "chest", "fountain"],
        "light_color": "#ffe29a",
    },
    "cavern": {
        "bg": "void",
        "floor": "cavern",
        "accent": "water",
        "props": ["rock", "campfire", "chest", "altar", "crate"],
        "light_color": "#ff9f5a",
    },
    "desert": {
        "bg": "sand",
        "floor": "sand",
        "accent": "cobble",
        "props": ["rock", "pillar", "campfire", "chest", "barrel"],
        "light_color": "#ffd87a",
    },
    "snow": {
        "bg": "snow",
        "floor": "snow",
        "accent": "stone",
        "props": ["tree", "rock", "campfire", "crate", "pillar"],
        "light_color": "#bfe6ff",
    },
    "arcane": {
        "bg": "void",
        "floor": "marble",
        "accent": "carpet",
        "props": ["pillar", "bookshelf", "altar", "fountain", "stairs"],
        "light_color": "#b48cff",
    },
    "ocean": {
        "bg": "deep_water",
        "floor": "water",
        "accent": "wood",
        "props": ["barrel", "crate", "rock", "chest", "campfire"],
        "light_color": "#9eeeff",
    },
}


def sanitize_tiles(raw_tiles: Dict[str, str], width: int, height: int) -> Dict[str, str]:
    cleaned: Dict[str, str] = {}
    for key, terrain in raw_tiles.items():
        if len(cleaned) >= MAX_USER_MAP_TILES:
            break
        parts = str(key).split(",")
        if len(parts) != 2:
            continue
        try:
            cx, cy = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        if 0 <= cx < width and 0 <= cy < height:
            t_clean = str(terrain or "").strip().lower()
            if t_clean in ALLOWED_TERRAIN_TYPES and t_clean != "void":
                cleaned[f"{cx},{cy}"] = t_clean
    return cleaned


def _add_room_walls_with_doors(
    room: Tuple[int, int, int, int],
    tiles: Dict[str, str],
    cell_size: int,
    walls: List[VTTWallSchema],
    seen_edges: set[Tuple[int, int, int, int]],
    door_positions: set[Tuple[int, int, int, int]],
) -> None:
    rx, ry, rw, rh = room

    def _edge(x1: int, y1: int, x2: int, y2: int) -> Tuple[int, int, int, int]:
        return (x1, y1, x2, y2) if (x1, y1) <= (x2, y2) else (x2, y2, x1, y1)

    for c in range(rx, rx + rw):
        # Top edge
        if f"{c},{ry - 1}" not in tiles:
            ek = _edge(c, ry, c + 1, ry)
            if ek not in seen_edges:
                seen_edges.add(ek)
                is_door = ek in door_positions
                walls.append(
                    VTTWallSchema(
                        id=f"w-{uuid.uuid4().hex[:8]}",
                        x1=c * cell_size,
                        y1=ry * cell_size,
                        x2=(c + 1) * cell_size,
                        y2=ry * cell_size,
                        blocks_light=True,
                        is_door=is_door,
                        is_open=False,
                    )
                )
        # Bottom edge
        if f"{c},{ry + rh}" not in tiles:
            ek = _edge(c, ry + rh, c + 1, ry + rh)
            if ek not in seen_edges:
                seen_edges.add(ek)
                is_door = ek in door_positions
                walls.append(
                    VTTWallSchema(
                        id=f"w-{uuid.uuid4().hex[:8]}",
                        x1=c * cell_size,
                        y1=(ry + rh) * cell_size,
                        x2=(c + 1) * cell_size,
                        y2=(ry + rh) * cell_size,
                        blocks_light=True,
                        is_door=is_door,
                        is_open=False,
                    )
                )

    for r in range(ry, ry + rh):
        # Left edge
        if f"{rx - 1},{r}" not in tiles:
            ek = _edge(rx, r, rx, r + 1)
            if ek not in seen_edges:
                seen_edges.add(ek)
                is_door = ek in door_positions
                walls.append(
                    VTTWallSchema(
                        id=f"w-{uuid.uuid4().hex[:8]}",
                        x1=rx * cell_size,
                        y1=r * cell_size,
                        x2=rx * cell_size,
                        y2=(r + 1) * cell_size,
                        blocks_light=True,
                        is_door=is_door,
                        is_open=False,
                    )
                )
        # Right edge
        if f"{rx + rw},{r}" not in tiles:
            ek = _edge(rx + rw, r, rx + rw, r + 1)
            if ek not in seen_edges:
                seen_edges.add(ek)
                is_door = ek in door_positions
                walls.append(
                    VTTWallSchema(
                        id=f"w-{uuid.uuid4().hex[:8]}",
                        x1=(rx + rw) * cell_size,
                        y1=r * cell_size,
                        x2=(rx + rw) * cell_size,
                        y2=(r + 1) * cell_size,
                        blocks_light=True,
                        is_door=is_door,
                        is_open=False,
                    )
                )


def _carve_corridor(
    a: Tuple[int, int],
    b: Tuple[int, int],
    terrain: str,
    tiles: Dict[str, str],
    width: int,
    height: int,
    corridor_w: int = 2,
) -> None:
    ax, ay = a
    bx, by = b
    step_x = 1 if bx >= ax else -1
    for x in range(ax, bx + step_x, step_x):
        for dy in range(corridor_w):
            ny = ay + dy
            if 0 <= x < width and 0 <= ny < height:
                tiles[f"{x},{ny}"] = terrain
    step_y = 1 if by >= ay else -1
    for y in range(ay, by + step_y, step_y):
        for dx in range(corridor_w):
            nx = bx + dx
            if 0 <= nx < width and 0 <= y < height:
                tiles[f"{nx},{y}"] = terrain


def generate_procedural_map(
    prompt: str,
    theme: MapTheme,
    width: int,
    height: int,
    seed: Optional[int] = None,
) -> MapAiGenerateResponse:
    """Deterministic procedural tactical map generator (always succeeds offline)."""
    seed_val = (
        seed
        if seed is not None
        else zlib.crc32(f"{prompt}|{theme}|{width}|{height}".encode("utf-8"))
    )
    rng = random.Random(seed_val)
    cell_size = 50
    pal = _THEME_PALETTES.get(theme, _THEME_PALETTES["dungeon"])
    tiles: Dict[str, str] = {}
    walls: List[VTTWallSchema] = []
    lights: List[VTTLightSourceSchema] = []
    props: List[MapPropSchema] = []

    is_outdoor = theme in ("forest", "desert", "snow", "ocean")
    if is_outdoor:
        for r in range(height):
            for c in range(width):
                tiles[f"{c},{r}"] = pal["bg"]
        # Winding path or island dock
        cy = height // 2
        for c in range(width):
            jitter = rng.choice([-1, 0, 0, 1])
            cy = max(2, min(height - 3, cy + jitter))
            for dy in (-1, 0):
                tiles[f"{c},{cy + dy}"] = pal["accent"]
        # Central clearing / camp
        mid_x, mid_y = width // 2, height // 2
        for r in range(max(1, mid_y - 3), min(height - 1, mid_y + 4)):
            for c in range(max(1, mid_x - 4), min(width - 1, mid_x + 5)):
                if (c - mid_x) ** 2 / 20 + (r - mid_y) ** 2 / 12 <= 1.0:
                    tiles[f"{c},{r}"] = pal["floor"]
        # Scatter natural cover props around perimeter
        prop_choices = pal["props"]
        placed = set()
        for _ in range(min(22, (width * height) // 22)):
            pc = rng.randint(1, width - 2)
            pr = rng.randint(1, height - 2)
            if (pc, pr) in placed or abs(pc - mid_x) < 2 and abs(pr - mid_y) < 2:
                continue
            placed.add((pc, pr))
            ptype = rng.choice(prop_choices[:2] if theme != "ocean" else prop_choices)
            props.append(
                MapPropSchema(
                    id=f"p-{uuid.uuid4().hex[:8]}",
                    type=ptype,
                    x=pc * cell_size + cell_size / 2,
                    y=pr * cell_size + cell_size / 2,
                    scale=rng.choice([0.9, 1.0, 1.25]),
                )
            )
        # Central campfire / beacon
        props.append(
            MapPropSchema(
                id=f"p-{uuid.uuid4().hex[:8]}",
                type="campfire",
                x=mid_x * cell_size + cell_size / 2,
                y=mid_y * cell_size + cell_size / 2,
                scale=1.0,
            )
        )
        lights.append(
            VTTLightSourceSchema(
                id=f"l-{uuid.uuid4().hex[:8]}",
                x=mid_x * cell_size + cell_size / 2,
                y=mid_y * cell_size + cell_size / 2,
                bright_ft=20,
                dim_ft=40,
                color=pal["light_color"],
            )
        )
        title = (prompt.strip()[:48] or f"{theme.title()} Encounter Map").strip()
        return MapAiGenerateResponse(
            name=title,
            theme=theme,
            width=width,
            height=height,
            cell_size=cell_size,
            tiles=tiles,
            walls=walls,
            lights=lights,
            props=props,
            source="procedural",
            description=f"Outdoor {theme} tactical map with central clearing, cover, and campfire.",
        )

    # Indoor multi-room layout with corridors, walls, doors, lights, and props
    rooms: List[Tuple[int, int, int, int]] = []
    num_rooms = 4 if width * height >= 360 else 3
    attempts = 0
    while len(rooms) < num_rooms and attempts < 40:
        attempts += 1
        rw = rng.randint(max(5, width // 5), max(7, min(10, width // 2 - 1)))
        rh = rng.randint(max(4, height // 4), max(6, min(8, height // 2 - 1)))
        rx = rng.randint(1, max(1, width - rw - 1))
        ry = rng.randint(1, max(1, height - rh - 1))
        # Ensure modest padding so rooms don't collapse into a single box
        overlaps = any(
            not (rx + rw + 1 < ox or rx > ox + ow + 1 or ry + rh + 1 < oy or ry > oy + oh + 1)
            for ox, oy, ow, oh in rooms
        )
        if not overlaps:
            rooms.append((rx, ry, rw, rh))

    if not rooms:
        rooms = [(2, 2, max(6, width - 4), max(5, height - 4))]

    # Paint rooms
    for idx, (rx, ry, rw, rh) in enumerate(rooms):
        floor = (
            pal["accent"]
            if idx == len(rooms) - 1 and theme in ("tavern", "arcane")
            else pal["floor"]
        )
        for r in range(ry, ry + rh):
            for c in range(rx, rx + rw):
                tiles[f"{c},{r}"] = floor

    # Connect consecutive rooms with corridors
    centers = [(rx + rw // 2, ry + rh // 2) for rx, ry, rw, rh in rooms]
    for i in range(len(centers) - 1):
        _carve_corridor(
            centers[i], centers[i + 1], pal["floor"], tiles, width, height, corridor_w=2
        )

    # Add walls along every perimeter edge adjacent to void
    seen_edges: set[Tuple[int, int, int, int]] = set()
    for room in rooms:
        _add_room_walls_with_doors(room, tiles, cell_size, walls, seen_edges, set())

    # Add a door segment at the entrance of the first room
    r0x, r0y, r0w, _r0h = rooms[0]
    door_c = r0x + r0w // 2
    door_wall = VTTWallSchema(
        id=f"d-{uuid.uuid4().hex[:8]}",
        x1=door_c * cell_size,
        y1=r0y * cell_size,
        x2=(door_c + 1) * cell_size,
        y2=r0y * cell_size,
        blocks_light=True,
        is_door=True,
        is_open=False,
    )
    walls = [
        w
        for w in walls
        if not (
            w.x1 == door_wall.x1
            and w.y1 == door_wall.y1
            and w.x2 == door_wall.x2
            and w.y2 == door_wall.y2
        )
    ]
    walls.append(door_wall)

    # Populate each room with theme-appropriate props and lighting
    prop_pool = pal["props"]
    for idx, (rx, ry, rw, rh) in enumerate(rooms):
        cx = rx + rw // 2
        cy = ry + rh // 2
        lights.append(
            VTTLightSourceSchema(
                id=f"l-{uuid.uuid4().hex[:8]}",
                x=cx * cell_size + cell_size / 2,
                y=cy * cell_size + cell_size / 2,
                bright_ft=20,
                dim_ft=40,
                color=pal["light_color"],
            )
        )
        # Corner or centerpiece prop
        ptype = prop_pool[idx % len(prop_pool)]
        props.append(
            MapPropSchema(
                id=f"p-{uuid.uuid4().hex[:8]}",
                type=ptype,
                x=cx * cell_size + cell_size / 2,
                y=cy * cell_size + cell_size / 2,
                scale=1.1 if ptype in ("table", "altar", "fountain") else 1.0,
            )
        )
        if rw >= 6 and rh >= 5:
            props.append(
                MapPropSchema(
                    id=f"p-{uuid.uuid4().hex[:8]}",
                    type=rng.choice(["barrel", "crate", "chest", "bookshelf", "pillar"]),
                    x=(rx + 1) * cell_size + cell_size / 2,
                    y=(ry + 1) * cell_size + cell_size / 2,
                    scale=0.9,
                )
            )

    title = (prompt.strip()[:48] or f"{theme.title()} Chamber Map").strip()
    return MapAiGenerateResponse(
        name=title,
        theme=theme,
        width=width,
        height=height,
        cell_size=cell_size,
        tiles=tiles,
        walls=walls[:MAX_USER_MAP_WALLS],
        lights=lights[:MAX_USER_MAP_LIGHTS],
        props=props[:MAX_USER_MAP_PROPS],
        source="procedural",
        description=f"Multi-room {theme} layout with {len(rooms)} connected chambers, perimeter walls, door, lighting, and props.",
    )


def generate_map_blueprint(
    prompt: str,
    theme: MapTheme,
    width: int,
    height: int,
    seed: Optional[int] = None,
) -> MapAiGenerateResponse:
    """Try structured AI map layout generation first, falling back cleanly to procedural generation."""
    clean_prompt = (prompt or "").strip()
    if clean_prompt:
        system_instruction = (
            "You are a veteran D&D 5e battlemap cartographer. "
            "Design a compact, playable top-down tactical map blueprint strictly inside the requested grid dimensions. "
            f"Allowed terrains: {', '.join(sorted(ALLOWED_TERRAIN_TYPES))}. "
            f"Allowed props: {', '.join(sorted(ALLOWED_PROP_TYPES))}."
        )
        ai_prompt = (
            f"Design a {width}x{height} grid battlemap (theme: {theme}). "
            f"DM description: {clean_prompt}. "
            "Return 2-5 non-overlapping rooms (x,y,w,h inside bounds), 3-10 props, and 2-6 lights."
        )
        try:
            raw = invoke_ai_json(
                generate_ai_json,
                ai_prompt,
                schema=_AiMapBlueprint,
                system_instruction=system_instruction,
            )
            bp = _AiMapBlueprint.model_validate(raw)
            if bp.rooms:
                cell_size = 50
                tiles: Dict[str, str] = {}
                pal = _THEME_PALETTES.get(theme, _THEME_PALETTES["dungeon"])
                base_t = bp.base_terrain.strip().lower()
                if base_t in ALLOWED_TERRAIN_TYPES and base_t != "void":
                    for r in range(height):
                        for c in range(width):
                            tiles[f"{c},{r}"] = base_t

                clamped_rooms: List[Tuple[int, int, int, int]] = []
                for room in bp.rooms[:8]:
                    rx = max(1, min(width - 4, int(room.x)))
                    ry = max(1, min(height - 4, int(room.y)))
                    rw = max(3, min(width - rx - 1, int(room.w)))
                    rh = max(3, min(height - ry - 1, int(room.h)))
                    rt = room.terrain.strip().lower()
                    floor = rt if rt in ALLOWED_TERRAIN_TYPES and rt != "void" else pal["floor"]
                    for r in range(ry, ry + rh):
                        for c in range(rx, rx + rw):
                            tiles[f"{c},{r}"] = floor
                    clamped_rooms.append((rx, ry, rw, rh))

                centers = [(rx + rw // 2, ry + rh // 2) for rx, ry, rw, rh in clamped_rooms]
                for i in range(len(centers) - 1):
                    _carve_corridor(
                        centers[i], centers[i + 1], pal["floor"], tiles, width, height, corridor_w=2
                    )

                walls: List[VTTWallSchema] = []
                seen_edges: set[Tuple[int, int, int, int]] = set()
                if base_t not in ALLOWED_TERRAIN_TYPES or base_t == "void":
                    for rm in clamped_rooms:
                        _add_room_walls_with_doors(rm, tiles, cell_size, walls, seen_edges, set())

                props: List[MapPropSchema] = []
                for p in bp.props[:MAX_USER_MAP_PROPS]:
                    pc = max(0, min(width - 1, int(p.col)))
                    pr = max(0, min(height - 1, int(p.row)))
                    props.append(
                        MapPropSchema(
                            id=f"p-{uuid.uuid4().hex[:8]}",
                            type=p.type,
                            x=pc * cell_size + cell_size / 2,
                            y=pr * cell_size + cell_size / 2,
                            scale=max(0.5, min(3.0, float(p.scale or 1.0))),
                        )
                    )

                lights: List[VTTLightSourceSchema] = []
                for lt in bp.lights[:MAX_USER_MAP_LIGHTS]:
                    lc = max(0, min(width - 1, int(lt.col)))
                    lr = max(0, min(height - 1, int(lt.row)))
                    bright_ft = max(5.0, min(120.0, float(lt.bright_ft or 20.0)))
                    dim_ft = max(bright_ft, max(10.0, min(240.0, float(lt.dim_ft or 40.0))))
                    lights.append(
                        VTTLightSourceSchema(
                            id=f"l-{uuid.uuid4().hex[:8]}",
                            x=lc * cell_size + cell_size / 2,
                            y=lr * cell_size + cell_size / 2,
                            bright_ft=bright_ft,
                            dim_ft=dim_ft,
                            color=lt.color or pal["light_color"],
                        )
                    )

                return MapAiGenerateResponse(
                    name=(bp.name or clean_prompt)[:120],
                    theme=theme,
                    width=width,
                    height=height,
                    cell_size=cell_size,
                    tiles=tiles,
                    walls=walls[:MAX_USER_MAP_WALLS],
                    lights=lights,
                    props=props,
                    source="ai",
                    description=bp.description or f"AI-designed {theme} battlemap.",
                )
        except Exception as exc:
            logger.info("AI map blueprint unavailable (%s); using procedural generator.", exc)

    return generate_procedural_map(clean_prompt, theme, width, height, seed=seed)
