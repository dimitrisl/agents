import datetime
import inspect
import logging
import math
import uuid
from collections import OrderedDict
from typing import Any, List, Optional

from pymongo import ReturnDocument

from backend.core.schemas import (
    VTTAnnotationSchema,
    VTTAoeTemplateSchema,
    VTTFogSchema,
    VTTGridSchema,
    VTTLightSourceSchema,
    VTTStateSchema,
    VTTTokenSchema,
    VTTWallSchema,
    _sanitize_vtt_color,
)

ALLOWED_VIBE_PRESETS = frozenset({"dungeon", "tavern", "boss_lair", "wilderness", "athas_desert"})
MAX_AOE_TEMPLATES = 20
MAX_ANNOTATIONS = 60
MAX_ANNOTATION_POINTS = 120
MAX_WALLS = 1500
MAX_LIGHTS = 200

logger = logging.getLogger("PhyrexianForge.VTTService")


async def _maybe_await(val: Any) -> Any:
    if inspect.isawaitable(val):
        return await val
    return val


def _parse_bounded_int(raw: Any, low: int, high: int) -> Optional[int]:
    """Safely parse an integer within [low, high], rejecting booleans, None, NaN, and non-numeric strings."""
    if raw is None or isinstance(raw, bool):
        return None
    try:
        num = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return max(low, min(high, int(round(num))))


def _segments_intersect_los(
    ax: float,
    ay: float,
    bx: float,
    by: float,
    sx1: float,
    sy1: float,
    sx2: float,
    sy2: float,
) -> bool:
    """Exact 2D segment-vs-segment intersection test matching client vtt-lighting.ts."""
    rx = bx - ax
    ry = by - ay
    sx = sx2 - sx1
    sy = sy2 - sy1
    denom = rx * sy - ry * sx
    if abs(denom) < 1e-9:
        return False
    qpx = sx1 - ax
    qpy = sy1 - ay
    t = (qpx * sy - qpy * sx) / denom
    u = (qpx * ry - qpy * rx) / denom
    return 1e-4 < t < 1.0 - 1e-4 and -1e-6 <= u <= 1.0 + 1e-6


def _has_los_2d(
    ax: float,
    ay: float,
    bx: float,
    by: float,
    opaque_walls: list[tuple[float, float, float, float]],
) -> bool:
    for sx1, sy1, sx2, sy2 in opaque_walls:
        if _segments_intersect_los(ax, ay, bx, by, sx1, sy1, sx2, sy2):
            return False
    return True


def _token_center_px(token: VTTTokenSchema, cell_size: int) -> tuple[float, float]:
    safe_cell = max(1, cell_size or 50)
    scale = max(1, int(token.size or 1))
    return (
        float(token.x) + (scale * safe_cell) / 2.0,
        float(token.y) + (scale * safe_cell) / 2.0,
    )


async def _atomic_find_and_update(col: Any, filter_query: dict, update_query: dict) -> Any:
    """Atomic find_one_and_update returning the updated document with ReturnDocument.AFTER."""
    if col is None:
        return None
    if hasattr(col, "find_one_and_update"):
        try:
            res = await _maybe_await(
                col.find_one_and_update(
                    filter_query,
                    update_query,
                    return_document=ReturnDocument.AFTER,
                )
            )
            if res is not None and isinstance(res, dict):
                return res
        except Exception as e:
            logger.debug(f"find_one_and_update fallback due to: {e}")

    # Fallback for drivers or mocks without find_one_and_update support
    await _maybe_await(col.update_one(filter_query, update_query))
    return await _maybe_await(col.find_one(filter_query))


class _AsyncMockFacade:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, *args, **kwargs):
        return self._coll.find_one(*args, **kwargs)

    async def find_one_and_update(self, *args, **kwargs):
        return self._coll.find_one_and_update(*args, **kwargs)

    async def update_one(self, *args, **kwargs):
        return self._coll.update_one(*args, **kwargs)

    async def insert_one(self, *args, **kwargs):
        return self._coll.insert_one(*args, **kwargs)

    async def delete_one(self, *args, **kwargs):
        return self._coll.delete_one(*args, **kwargs)

    async def count_documents(self, *args, **kwargs):
        return self._coll.count_documents(*args, **kwargs)

    def find(self, *args, **kwargs):
        return self._coll.find(*args, **kwargs)


def _col(db: Any, name: str) -> Any:
    if hasattr(db, "__getitem__"):
        try:
            return db[name]
        except Exception:
            pass
    col = getattr(db, name, None)
    if col is not None:
        return col

    if hasattr(db, "campaigns"):
        camp_col = getattr(db, "campaigns")
        underlying = getattr(camp_col, "_coll", None)
        if underlying is not None and hasattr(underlying, "database"):
            mock_db_inst = underlying.database
            new_coll = mock_db_inst[name]
            facade = _AsyncMockFacade(new_coll)
            try:
                setattr(db, name, facade)
            except Exception:
                pass
            return facade
    return None


class VTTService:
    _grid_dim_cache: "OrderedDict[str, tuple[tuple[int, int], float]]" = OrderedDict()
    _MAX_GRID_DIM_CACHE = 1024

    @classmethod
    def set_grid_dims(cls, scene_id: str, width: int, height: int) -> None:
        now_ts = datetime.datetime.now(datetime.timezone.utc).timestamp()
        cls._grid_dim_cache[scene_id] = ((int(width), int(height)), now_ts)
        cls._grid_dim_cache.move_to_end(scene_id)
        # Prune oldest entries when cache exceeds cap
        while len(cls._grid_dim_cache) > cls._MAX_GRID_DIM_CACHE:
            cls._grid_dim_cache.popitem(last=False)

    @classmethod
    def invalidate_grid_dims(cls, scene_id: Optional[str] = None) -> None:
        if scene_id:
            cls._grid_dim_cache.pop(scene_id, None)
        else:
            cls._grid_dim_cache.clear()

    def _state_from_scene(
        self,
        scene: dict,
        is_active: bool = True,
        active_scene_id: Optional[str] = None,
        vibe_preset: Optional[str] = None,
    ) -> VTTStateSchema:
        raw_vibe = vibe_preset if vibe_preset in ALLOWED_VIBE_PRESETS else None
        aoes: List[VTTAoeTemplateSchema] = []
        for item in scene.get("aoe_templates") or []:
            try:
                aoes.append(VTTAoeTemplateSchema(**item))
            except Exception:
                continue
        anns: List[VTTAnnotationSchema] = []
        for item in scene.get("annotations") or []:
            try:
                anns.append(VTTAnnotationSchema(**item))
            except Exception:
                continue
        walls: List[VTTWallSchema] = []
        for item in scene.get("walls") or []:
            try:
                walls.append(VTTWallSchema(**item))
            except Exception:
                continue
        lights: List[VTTLightSourceSchema] = []
        for item in scene.get("lights") or []:
            try:
                lights.append(VTTLightSourceSchema(**item))
            except Exception:
                continue
        return VTTStateSchema(
            is_active=is_active,
            active_scene_id=active_scene_id or scene.get("scene_id"),
            scene_name=scene.get("name", "Default"),
            grid=VTTGridSchema(**(scene.get("grid") or {})),
            tokens=[VTTTokenSchema(**t) for t in (scene.get("tokens") or [])],
            fog=VTTFogSchema(**(scene.get("fog") or {})),
            aoe_templates=aoes,
            annotations=anns,
            walls=walls,
            lights=lights,
            dynamic_lighting_enabled=bool(scene.get("dynamic_lighting_enabled", False)),
            global_darkness=bool(scene.get("global_darkness", False)),
            vibe_preset=raw_vibe,
        )

    def _state_from_camp(self, camp: dict) -> VTTStateSchema:
        vtt_st = camp.get("vtt_state") or {}
        is_active = bool(vtt_st.get("is_active", False))
        try:
            st = VTTStateSchema(**vtt_st)
            st.is_active = is_active
            return st
        except Exception:
            return VTTStateSchema(is_active=is_active)

    async def _get_campaign_vtt_context(
        self, db: Any, campaign_name: str
    ) -> tuple[Optional[str], bool, Optional[dict]]:
        """Fetch fresh active_scene_id and is_active from campaigns in a single query."""
        camp = await _maybe_await(_col(db, "campaigns").find_one({"campaign_name": campaign_name}))
        if not camp or not isinstance(camp, dict):
            return None, False, None

        vtt_st = camp.get("vtt_state") or {}
        is_active = bool(vtt_st.get("is_active", False))
        active_scene_id = vtt_st.get("active_scene_id")

        if not active_scene_id:
            active_scene_id = await self._ensure_state(db, campaign_name)

        return active_scene_id, is_active, camp

    async def _get_grid_dims(
        self,
        db: Any,
        campaign_name: str,
        active_scene_id: Optional[str],
        camp: Optional[dict] = None,
    ) -> tuple[int, int]:
        if active_scene_id:
            cached = VTTService._grid_dim_cache.get(active_scene_id)
            if cached is not None:
                dims, ts = cached
                if datetime.datetime.now(datetime.timezone.utc).timestamp() - ts < 30:
                    return dims

            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                grid = scene.get("grid") or {}
                dims = (int(grid.get("width", 30)), int(grid.get("height", 30)))
                VTTService.set_grid_dims(active_scene_id, dims[0], dims[1])
                return dims

        if camp is None:
            camp = await _maybe_await(
                _col(db, "campaigns").find_one({"campaign_name": campaign_name})
            )
        if isinstance(camp, dict) and camp.get("vtt_state"):
            grid = camp["vtt_state"].get("grid") or {}
            return (int(grid.get("width", 30)), int(grid.get("height", 30)))
        return (30, 30)

    @staticmethod
    def remap_fog_indices(
        revealed: List[int],
        old_width: int,
        old_height: int,
        new_width: int,
        new_height: int,
    ) -> List[int]:
        """Remap revealed cell indices when grid width or height changes."""
        if old_width <= 0 or new_width <= 0 or new_height <= 0:
            return []
        if old_width == new_width and old_height == new_height:
            return [idx for idx in revealed if 0 <= idx < new_width * new_height]

        remapped = []
        seen = set()
        for idx in revealed:
            if idx < 0:
                continue
            x = idx % old_width
            y = idx // old_width
            if 0 <= x < new_width and 0 <= y < new_height:
                new_idx = y * new_width + x
                if new_idx not in seen:
                    seen.add(new_idx)
                    remapped.append(new_idx)
        return remapped

    @staticmethod
    def redact_for_player(
        state: VTTStateSchema, player_character_name: Optional[str] = None
    ) -> VTTStateSchema:
        """Return a copy of the state without DM-only (hidden) tokens and with unrevealed fog filtered."""
        redacted = state.model_copy(deep=True)
        visible_tokens = []
        for token in redacted.tokens:
            if token.is_hidden:
                continue
            if token.is_enemy:
                token.hp = None
                token.max_hp = None
            visible_tokens.append(token)

        if redacted.fog and redacted.fog.enabled:
            revealed_set = set(redacted.fog.revealed or [])
            width = max(1, redacted.grid.width or 30)
            height = max(1, redacted.grid.height or 30)
            cell_size = max(1, redacted.grid.cell_size or 50)
            player_norm = (player_character_name or "").strip().lower()

            fog_filtered = []
            for token in visible_tokens:
                # Player's own token is always visible to them
                if player_norm and token.name.strip().lower() == player_norm:
                    fog_filtered.append(token)
                    continue

                start_col = int(token.x) // cell_size
                start_row = int(token.y) // cell_size
                scale = max(1, int(token.size or 1))

                is_revealed = False
                for dy in range(scale):
                    for dx in range(scale):
                        cx = start_col + dx
                        cy = start_row + dy
                        if 0 <= cx < width and 0 <= cy < height:
                            cell_idx = cy * width + cx
                            if cell_idx in revealed_set:
                                is_revealed = True
                                break
                    if is_revealed:
                        break

                if is_revealed:
                    fog_filtered.append(token)

            visible_tokens = fog_filtered

        if redacted.dynamic_lighting_enabled:
            cell_size = max(1, redacted.grid.cell_size or 50)
            px_per_ft = cell_size / 5.0
            opaque_walls = [
                (float(w.x1), float(w.y1), float(w.x2), float(w.y2))
                for w in (redacted.walls or [])
                if w.blocks_light and not (w.is_door and w.is_open)
            ]
            observers = [t for t in visible_tokens if not t.is_enemy and not t.is_hidden]

            active_lights: list[tuple[float, float, float]] = []
            for lt in redacted.lights or []:
                max_ft = max(float(lt.bright_ft or 0), float(lt.dim_ft or 0))
                if max_ft > 0:
                    active_lights.append((float(lt.x), float(lt.y), max_ft * px_per_ft))
            for tok in visible_tokens:
                if tok.is_hidden:
                    continue
                max_ft = max(float(tok.light_bright_ft or 0), float(tok.light_dim_ft or 0))
                if max_ft > 0:
                    cx, cy = _token_center_px(tok, cell_size)
                    active_lights.append((cx, cy, max_ft * px_per_ft))

            lit_filtered = []
            for token in visible_tokens:
                if not token.is_enemy:
                    lit_filtered.append(token)
                    continue
                if not observers:
                    if not redacted.global_darkness and not opaque_walls:
                        lit_filtered.append(token)
                    continue

                tx, ty = _token_center_px(token, cell_size)
                target_illuminated = (not redacted.global_darkness) or any(
                    math.hypot(tx - lx, ty - ly) <= lr + cell_size * 0.5
                    and _has_los_2d(lx, ly, tx, ty, opaque_walls)
                    for lx, ly, lr in active_lights
                )

                seen_by_any = False
                for obs in observers:
                    ox, oy = _token_center_px(obs, cell_size)
                    dist_px = math.hypot(tx - ox, ty - oy)
                    vision_ft = float(obs.vision_ft if obs.vision_ft is not None else 60)
                    vision_px = vision_ft * px_per_ft
                    darkvision_px = float(obs.darkvision_ft or 0) * px_per_ft
                    own_light_px = (
                        max(float(obs.light_bright_ft or 0), float(obs.light_dim_ft or 0))
                        * px_per_ft
                    )
                    # Unrestricted normal sight (vision_ft >= 60) sees illuminated targets along clear LOS
                    # (matching 5e/5.5e Daylight 120ft & distant light rules); explicit shorter vision_ft caps reach.
                    lit_sight_px = (
                        math.inf if vision_ft >= 60 else max(vision_px, darkvision_px, own_light_px)
                    )

                    if not _has_los_2d(ox, oy, tx, ty, opaque_walls):
                        continue

                    if redacted.global_darkness:
                        if darkvision_px > 0 and dist_px <= darkvision_px + cell_size * 0.5:
                            seen_by_any = True
                            break
                        if target_illuminated and dist_px <= lit_sight_px + cell_size * 0.5:
                            seen_by_any = True
                            break
                    elif dist_px <= lit_sight_px + cell_size * 0.5:
                        seen_by_any = True
                        break

                if seen_by_any:
                    lit_filtered.append(token)

            visible_tokens = lit_filtered

        redacted.tokens = visible_tokens
        return redacted

    async def _ensure_state(self, db: Any, campaign_name: str) -> Optional[str]:
        """Ensure campaign has active_scene_id and a valid scene in campaign_scenes.
        Performs lazy migration of legacy inline grid/tokens into a Default scene."""
        camp = await _maybe_await(_col(db, "campaigns").find_one({"campaign_name": campaign_name}))
        if not camp or not isinstance(camp, dict):
            # Campaign doesn't exist yet or is a bare mock
            return None

        vtt_st = camp.get("vtt_state") or {}
        active_scene_id = vtt_st.get("active_scene_id")

        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                grid = scene.get("grid") or {}
                VTTService.set_grid_dims(
                    active_scene_id,
                    int(grid.get("width", 30)),
                    int(grid.get("height", 30)),
                )
                return active_scene_id

        # Check if any scene already exists for this campaign
        first_scene = await _maybe_await(
            _col(db, "campaign_scenes").find_one({"campaign_name": campaign_name})
        )
        if isinstance(first_scene, dict):
            scene_id = first_scene["scene_id"]
            grid = first_scene.get("grid") or {}
            VTTService.set_grid_dims(
                scene_id,
                int(grid.get("width", 30)),
                int(grid.get("height", 30)),
            )
            has_dict = isinstance(camp.get("vtt_state"), dict)
            update_body = (
                {
                    "$set": {
                        "vtt_state.active_scene_id": scene_id,
                        "vtt_state.is_active": vtt_st.get("is_active", False),
                    }
                }
                if has_dict
                else {
                    "$set": {
                        "vtt_state": {
                            "active_scene_id": scene_id,
                            "is_active": vtt_st.get("is_active", False),
                        }
                    }
                }
            )
            await _maybe_await(
                _col(db, "campaigns").update_one(
                    {"campaign_name": campaign_name},
                    update_body,
                )
            )
            return scene_id

        # Migrate legacy vtt_state to "Default" scene
        scene_id = str(uuid.uuid4())
        now = datetime.datetime.now(datetime.timezone.utc)
        grid_dict = vtt_st.get("grid") or VTTGridSchema().model_dump()
        tokens_list = vtt_st.get("tokens") or []
        default_scene = {
            "scene_id": scene_id,
            "campaign_name": campaign_name,
            "name": "Default",
            "dm_notes": "",
            "grid": grid_dict,
            "tokens": tokens_list,
            "fog": VTTFogSchema().model_dump(),
            "order": 0,
            "created_at": now,
            "updated_at": now,
            "last_activated_at": now,
        }
        await _maybe_await(_col(db, "campaign_scenes").insert_one(default_scene))
        VTTService.set_grid_dims(
            scene_id,
            int(grid_dict.get("width", 30)),
            int(grid_dict.get("height", 30)),
        )
        has_dict = isinstance(camp.get("vtt_state"), dict)
        update_body = (
            {
                "$set": {
                    "vtt_state.active_scene_id": scene_id,
                    "vtt_state.is_active": vtt_st.get("is_active", False),
                }
            }
            if has_dict
            else {
                "$set": {
                    "vtt_state": {
                        "active_scene_id": scene_id,
                        "is_active": vtt_st.get("is_active", False),
                    }
                }
            }
        )
        await _maybe_await(
            _col(db, "campaigns").update_one(
                {"campaign_name": campaign_name},
                update_body,
            )
        )
        return scene_id

    async def get_vtt_state(self, db: Any, campaign_name: str) -> VTTStateSchema:
        """Returns the hydrated VTTStateSchema for the active scene without redundant DB queries."""
        camp = await _maybe_await(_col(db, "campaigns").find_one({"campaign_name": campaign_name}))
        is_active = False
        active_scene_id = None
        vibe_preset = None
        if isinstance(camp, dict) and camp.get("vtt_state"):
            is_active = bool(camp["vtt_state"].get("is_active", False))
            active_scene_id = camp["vtt_state"].get("active_scene_id")
            vibe_preset = camp["vtt_state"].get("vibe_preset")

        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                grid = scene.get("grid") or {}
                VTTService.set_grid_dims(
                    active_scene_id,
                    int(grid.get("width", 30)),
                    int(grid.get("height", 30)),
                )
                return self._state_from_scene(
                    scene,
                    is_active=is_active,
                    active_scene_id=active_scene_id,
                    vibe_preset=vibe_preset,
                )

        # Fallback to _ensure_state if scene was not yet initialized or active
        active_scene_id = await self._ensure_state(db, campaign_name)
        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                return self._state_from_scene(
                    scene,
                    is_active=is_active,
                    active_scene_id=active_scene_id,
                    vibe_preset=vibe_preset,
                )

        # Fallback for mock environments without scenes
        if isinstance(camp, dict) and camp.get("vtt_state"):
            return self._state_from_camp(camp)
        return VTTStateSchema(is_active=is_active)

    async def toggle_vtt(self, db: Any, campaign_name: str, is_active: bool) -> VTTStateSchema:
        active_scene_id = await self._ensure_state(db, campaign_name)
        camp = await _maybe_await(_col(db, "campaigns").find_one({"campaign_name": campaign_name}))
        has_dict = isinstance(camp.get("vtt_state") if isinstance(camp, dict) else None, dict)
        update_body = (
            {"$set": {"vtt_state.is_active": is_active}}
            if has_dict
            else {
                "$set": {"vtt_state": {"is_active": is_active, "active_scene_id": active_scene_id}}
            }
        )
        await _maybe_await(
            _col(db, "campaigns").update_one(
                {"campaign_name": campaign_name},
                update_body,
            )
        )
        return await self.get_vtt_state(db, campaign_name)

    async def move_token(
        self,
        db: Any,
        campaign_name: str,
        token_id: str,
        x: int,
        y: int,
        role: str,
        character_name: Optional[str],
    ) -> VTTStateSchema:
        state = await self.get_vtt_state(db, campaign_name)
        can_move = False
        for token in state.tokens:
            if token.id == token_id:
                can_move = role == "dm" or bool(
                    character_name
                    and not token.is_enemy
                    and not token.is_hidden
                    and token.name.lower() == character_name.lower()
                )
                break

        if can_move:
            active_scene_id = state.active_scene_id
            if active_scene_id:
                await _maybe_await(
                    _col(db, "campaign_scenes").update_one(
                        {"scene_id": active_scene_id, "tokens.id": token_id},
                        {"$set": {"tokens.$.x": x, "tokens.$.y": y}},
                    )
                )
            else:
                await _maybe_await(
                    _col(db, "campaigns").update_one(
                        {"campaign_name": campaign_name, "vtt_state.tokens.id": token_id},
                        {"$set": {"vtt_state.tokens.$.x": x, "vtt_state.tokens.$.y": y}},
                    )
                )

        return await self.get_vtt_state(db, campaign_name)

    async def move_tokens_batch(
        self,
        db: Any,
        campaign_name: str,
        moves: Any,
        role: str,
    ) -> VTTStateSchema:
        """DM-only batch token move with atomic per-token positional $set updates."""
        state = await self.get_vtt_state(db, campaign_name)
        if role != "dm" or not isinstance(moves, list) or not moves:
            return state

        cell_size = max(1, int(state.grid.cell_size or 50))
        max_w = max(1, int(state.grid.width or 30)) * cell_size
        max_h = max(1, int(state.grid.height or 30)) * cell_size
        tokens_by_id = {t.id: t for t in state.tokens}

        validated_moves: dict[str, tuple[int, int]] = {}
        for item in moves[:100]:
            if not isinstance(item, dict):
                continue
            token_id = item.get("token_id")
            raw_x = item.get("x")
            raw_y = item.get("y")
            if not isinstance(token_id, str) or token_id not in tokens_by_id:
                continue
            if isinstance(raw_x, bool) or isinstance(raw_y, bool):
                continue
            if not isinstance(raw_x, (int, float)) or not isinstance(raw_y, (int, float)):
                continue
            if not (math.isfinite(raw_x) and math.isfinite(raw_y)):
                continue
            tok = tokens_by_id[token_id]
            try:
                span = max(1, int(round(float(tok.size or 1)))) * cell_size
            except (TypeError, ValueError):
                span = cell_size
            clamped_x = max(0, min(max(0, max_w - span), int(round(raw_x))))
            clamped_y = max(0, min(max(0, max_h - span), int(round(raw_y))))
            validated_moves[token_id] = (clamped_x, clamped_y)

        if not validated_moves:
            return state

        active_scene_id = state.active_scene_id
        for token_id, (x, y) in validated_moves.items():
            if active_scene_id:
                await _maybe_await(
                    _col(db, "campaign_scenes").update_one(
                        {"scene_id": active_scene_id, "tokens.id": token_id},
                        {"$set": {"tokens.$.x": x, "tokens.$.y": y}},
                    )
                )
            else:
                await _maybe_await(
                    _col(db, "campaigns").update_one(
                        {"campaign_name": campaign_name, "vtt_state.tokens.id": token_id},
                        {"$set": {"vtt_state.tokens.$.x": x, "vtt_state.tokens.$.y": y}},
                    )
                )

        return await self.get_vtt_state(db, campaign_name)

    async def update_grid(self, db: Any, campaign_name: str, grid_data: dict) -> VTTStateSchema:
        allowed = VTTGridSchema.model_fields.keys()
        provided = {k: v for k, v in grid_data.items() if k in allowed}
        validated = VTTGridSchema(**provided).model_dump(include=set(provided))

        if validated:
            active_scene_id = await self._ensure_state(db, campaign_name)
            if active_scene_id:
                scene = await _maybe_await(
                    _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
                )
                if isinstance(scene, dict):
                    old_grid = scene.get("grid") or {}
                    old_w = old_grid.get("width", 30)
                    old_h = old_grid.get("height", 30)
                    new_w = validated.get("width", old_w)
                    new_h = validated.get("height", old_h)

                    update_dict = {f"grid.{k}": v for k, v in validated.items()}
                    if old_w != new_w or old_h != new_h:
                        cur_fog = (scene.get("fog") or {}).get("revealed", [])
                        remapped = self.remap_fog_indices(cur_fog, old_w, old_h, new_w, new_h)
                        update_dict["fog.revealed"] = remapped

                    await _maybe_await(
                        _col(db, "campaign_scenes").update_one(
                            {"scene_id": active_scene_id},
                            {"$set": update_dict},
                        )
                    )
                    VTTService.set_grid_dims(active_scene_id, new_w, new_h)
            else:
                await _maybe_await(
                    _col(db, "campaigns").update_one(
                        {"campaign_name": campaign_name},
                        {"$set": {f"vtt_state.grid.{k}": v for k, v in validated.items()}},
                    )
                )

        return await self.get_vtt_state(db, campaign_name)

    async def add_token(self, db: Any, campaign_name: str, token_data: dict) -> VTTStateSchema:
        token = VTTTokenSchema(**token_data)
        active_scene_id = await self._ensure_state(db, campaign_name)

        if active_scene_id:
            replaced = await _maybe_await(
                _col(db, "campaign_scenes").update_one(
                    {"scene_id": active_scene_id, "tokens.id": token.id},
                    {"$set": {"tokens.$": token.model_dump()}},
                )
            )
            matched = getattr(replaced, "matched_count", 0) if replaced else 0
            if matched == 0:
                await _maybe_await(
                    _col(db, "campaign_scenes").update_one(
                        {"scene_id": active_scene_id, "tokens.id": {"$ne": token.id}},
                        {"$push": {"tokens": token.model_dump()}},
                    )
                )
        else:
            replaced = await _maybe_await(
                _col(db, "campaigns").update_one(
                    {"campaign_name": campaign_name, "vtt_state.tokens.id": token.id},
                    {"$set": {"vtt_state.tokens.$": token.model_dump()}},
                )
            )
            matched = getattr(replaced, "matched_count", 0) if replaced else 0
            if matched == 0:
                await _maybe_await(
                    _col(db, "campaigns").update_one(
                        {"campaign_name": campaign_name, "vtt_state.tokens.id": {"$ne": token.id}},
                        {"$push": {"vtt_state.tokens": token.model_dump()}},
                    )
                )

        return await self.get_vtt_state(db, campaign_name)

    async def remove_token(self, db: Any, campaign_name: str, token_id: str) -> VTTStateSchema:
        active_scene_id = await self._ensure_state(db, campaign_name)
        if active_scene_id:
            await _maybe_await(
                _col(db, "campaign_scenes").update_one(
                    {"scene_id": active_scene_id},
                    {"$pull": {"tokens": {"id": token_id}}},
                )
            )
        else:
            await _maybe_await(
                _col(db, "campaigns").update_one(
                    {"campaign_name": campaign_name},
                    {"$pull": {"vtt_state.tokens": {"id": token_id}}},
                )
            )
        return await self.get_vtt_state(db, campaign_name)

    # -------------------------------------------------------------
    # Fog of War Operations (#157)
    # -------------------------------------------------------------
    def _extract_valid_cell_indices(self, payload: dict, width: int, height: int) -> List[int]:
        """Extract and validate cell indices from cells [[x,y], ...] or rect {x,y,w,h}."""
        cells = payload.get("cells")
        rect = payload.get("rect")
        extracted_coords = []

        max_limit = width * height
        if cells and isinstance(cells, list):
            if len(cells) > max_limit:
                raise ValueError(f"Fog update exceeds maximum limit of {max_limit} cells per event")
            for c in cells:
                if isinstance(c, (list, tuple)) and len(c) >= 2:
                    extracted_coords.append((int(c[0]), int(c[1])))

        if rect and isinstance(rect, dict):
            rx = int(rect.get("x", 0))
            ry = int(rect.get("y", 0))
            rw = int(rect.get("w", 0))
            rh = int(rect.get("h", 0))
            if rw < 0 or rh < 0:
                raise ValueError("Fog rectangle dimensions must be non-negative")
            if rw * rh > max_limit:
                raise ValueError(f"Fog update exceeds maximum limit of {max_limit} cells per event")
            for dy in range(rh):
                for dx in range(rw):
                    extracted_coords.append((rx + dx, ry + dy))

        if len(extracted_coords) > max_limit:
            raise ValueError(f"Fog update exceeds maximum limit of {max_limit} cells per event")

        indices = []
        seen = set()
        for x, y in extracted_coords:
            if x < 0 or x >= width or y < 0 or y >= height:
                raise ValueError(
                    f"Cell coordinates ({x}, {y}) out of grid bounds ({width}x{height})"
                )
            idx = y * width + x
            if idx not in seen:
                seen.add(idx)
                indices.append(idx)

        return indices

    async def toggle_fog(self, db: Any, campaign_name: str, enabled: bool) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$set": {"fog.enabled": bool(enabled)}},
            )
            if updated:
                return self._state_from_scene(
                    updated, is_active=is_active, vibe_preset=self._vibe_of(camp)
                )

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$set": {"vtt_state.fog.enabled": bool(enabled)}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def reveal_fog(self, db: Any, campaign_name: str, payload: dict) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        width, height = await self._get_grid_dims(db, campaign_name, active_scene_id, camp=camp)
        indices = self._extract_valid_cell_indices(payload, width, height)

        if not indices:
            if active_scene_id:
                scene = await _maybe_await(
                    _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
                )
                if scene:
                    return self._state_from_scene(
                        scene, is_active=is_active, vibe_preset=self._vibe_of(camp)
                    )
            return await self.get_vtt_state(db, campaign_name)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$addToSet": {"fog.revealed": {"$each": indices}}},
            )
            if updated:
                grid = updated.get("grid") or {}
                if "width" in grid and "height" in grid:
                    VTTService.set_grid_dims(
                        active_scene_id, int(grid["width"]), int(grid["height"])
                    )
                return self._state_from_scene(
                    updated, is_active=is_active, vibe_preset=self._vibe_of(camp)
                )

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$addToSet": {"vtt_state.fog.revealed": {"$each": indices}}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def hide_fog(self, db: Any, campaign_name: str, payload: dict) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        width, height = await self._get_grid_dims(db, campaign_name, active_scene_id, camp=camp)
        indices = self._extract_valid_cell_indices(payload, width, height)

        if not indices:
            if active_scene_id:
                scene = await _maybe_await(
                    _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
                )
                if scene:
                    return self._state_from_scene(
                        scene, is_active=is_active, vibe_preset=self._vibe_of(camp)
                    )
            return await self.get_vtt_state(db, campaign_name)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$pull": {"fog.revealed": {"$in": indices}}},
            )
            if updated:
                grid = updated.get("grid") or {}
                if "width" in grid and "height" in grid:
                    VTTService.set_grid_dims(
                        active_scene_id, int(grid["width"]), int(grid["height"])
                    )
                return self._state_from_scene(
                    updated, is_active=is_active, vibe_preset=self._vibe_of(camp)
                )

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$pull": {"vtt_state.fog.revealed": {"$in": indices}}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def reveal_all_fog(self, db: Any, campaign_name: str) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        width, height = await self._get_grid_dims(db, campaign_name, active_scene_id, camp=camp)
        all_indices = list(range(width * height))

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$set": {"fog.revealed": all_indices}},
            )
            if updated:
                grid = updated.get("grid") or {}
                if "width" in grid and "height" in grid:
                    VTTService.set_grid_dims(
                        active_scene_id, int(grid["width"]), int(grid["height"])
                    )
                return self._state_from_scene(
                    updated, is_active=is_active, vibe_preset=self._vibe_of(camp)
                )

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$set": {"vtt_state.fog.revealed": all_indices}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def hide_all_fog(self, db: Any, campaign_name: str) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$set": {"fog.revealed": []}},
            )
            if updated:
                grid = updated.get("grid") or {}
                if "width" in grid and "height" in grid:
                    VTTService.set_grid_dims(
                        active_scene_id, int(grid["width"]), int(grid["height"])
                    )
                return self._state_from_scene(
                    updated, is_active=is_active, vibe_preset=self._vibe_of(camp)
                )

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$set": {"vtt_state.fog.revealed": []}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    # ==========================================
    # VTT Tactical Upgrades (#265): AoE, Annotations, Pings & Vibe Shift
    # ==========================================

    @staticmethod
    def _vibe_of(camp: Optional[dict]) -> Optional[str]:
        if isinstance(camp, dict):
            raw = (camp.get("vtt_state") or {}).get("vibe_preset")
            if raw in ALLOWED_VIBE_PRESETS:
                return raw
        return None

    async def add_aoe_template(
        self,
        db: Any,
        campaign_name: str,
        template_data: dict,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        data = dict(template_data or {})
        data["id"] = str(uuid.uuid4())
        data["owner_id"] = str(user_id) if user_id else None
        aoe = VTTAoeTemplateSchema(**data)
        aoe_dump = aoe.model_dump()

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {
                    "$push": {
                        "aoe_templates": {
                            "$each": [aoe_dump],
                            "$slice": -MAX_AOE_TEMPLATES,
                        }
                    }
                },
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {
                "$push": {
                    "vtt_state.aoe_templates": {
                        "$each": [aoe_dump],
                        "$slice": -MAX_AOE_TEMPLATES,
                    }
                }
            },
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def remove_aoe_template(
        self,
        db: Any,
        campaign_name: str,
        template_id: Optional[str],
        role: str,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        if not template_id:
            return await self.get_vtt_state(db, campaign_name)

        pull_cond: dict[str, Any] = {"id": str(template_id)}
        if role != "dm":
            if not user_id:
                return await self.get_vtt_state(db, campaign_name)
            pull_cond["owner_id"] = str(user_id)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$pull": {"aoe_templates": pull_cond}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$pull": {"vtt_state.aoe_templates": pull_cond}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def clear_aoe_templates(
        self,
        db: Any,
        campaign_name: str,
        role: str,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)

        if role == "dm":
            scene_update: dict[str, Any] = {"$set": {"aoe_templates": []}}
            camp_update: dict[str, Any] = {"$set": {"vtt_state.aoe_templates": []}}
        else:
            if not user_id:
                return await self.get_vtt_state(db, campaign_name)
            scene_update = {"$pull": {"aoe_templates": {"owner_id": str(user_id)}}}
            camp_update = {"$pull": {"vtt_state.aoe_templates": {"owner_id": str(user_id)}}}

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                scene_update,
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            camp_update,
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def add_annotation(
        self,
        db: Any,
        campaign_name: str,
        annotation_data: dict,
        user_id: Optional[str],
        author_name: Optional[str],
    ) -> Optional[VTTStateSchema]:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        raw_points = (annotation_data or {}).get("points") or []
        if not isinstance(raw_points, list) or len(raw_points) < 2:
            return None
        trimmed_points = raw_points[:MAX_ANNOTATION_POINTS]
        ann = VTTAnnotationSchema(
            id=str(uuid.uuid4()),
            points=trimmed_points,
            color=(annotation_data or {}).get("color") or "#38bdf8",
            stroke_width=(annotation_data or {}).get("stroke_width", 3),
            author_id=str(user_id) if user_id else None,
            author_name=(author_name or "Adventurer")[:80],
        )
        ann_dump = ann.model_dump()

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {
                    "$push": {
                        "annotations": {
                            "$each": [ann_dump],
                            "$slice": -MAX_ANNOTATIONS,
                        }
                    }
                },
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {
                "$push": {
                    "vtt_state.annotations": {
                        "$each": [ann_dump],
                        "$slice": -MAX_ANNOTATIONS,
                    }
                }
            },
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def undo_annotation(
        self,
        db: Any,
        campaign_name: str,
        role: str,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)

        annotations: list = []
        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                annotations = list(scene.get("annotations") or [])
        elif isinstance(camp, dict):
            annotations = list((camp.get("vtt_state") or {}).get("annotations") or [])

        target_id: Optional[str] = None
        for item in reversed(annotations):
            if not isinstance(item, dict) or not item.get("id"):
                continue
            if role == "dm" or (user_id and item.get("author_id") == str(user_id)):
                target_id = str(item["id"])
                break

        if not target_id:
            return await self.get_vtt_state(db, campaign_name)

        pull_cond: dict[str, Any] = {"id": target_id}
        if role != "dm":
            pull_cond["author_id"] = str(user_id)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$pull": {"annotations": pull_cond}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$pull": {"vtt_state.annotations": pull_cond}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def remove_annotation(
        self,
        db: Any,
        campaign_name: str,
        annotation_id: Optional[str],
        role: str,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        ann_id = str(annotation_id or "").strip()
        if not ann_id:
            return await self.get_vtt_state(db, campaign_name)
        if role != "dm" and not user_id:
            return await self.get_vtt_state(db, campaign_name)

        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)

        pull_cond: dict[str, Any] = {"id": ann_id}
        if role != "dm":
            pull_cond["author_id"] = str(user_id)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$pull": {"annotations": pull_cond}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$pull": {"vtt_state.annotations": pull_cond}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def clear_annotations(
        self,
        db: Any,
        campaign_name: str,
        role: str,
        user_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)

        if role == "dm":
            scene_update: dict[str, Any] = {"$set": {"annotations": []}}
            camp_update: dict[str, Any] = {"$set": {"vtt_state.annotations": []}}
        else:
            if not user_id:
                return await self.get_vtt_state(db, campaign_name)
            scene_update = {"$pull": {"annotations": {"author_id": str(user_id)}}}
            camp_update = {"$pull": {"vtt_state.annotations": {"author_id": str(user_id)}}}

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                scene_update,
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            camp_update,
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def set_vibe_preset(
        self,
        db: Any,
        campaign_name: str,
        preset: Optional[str],
    ) -> Optional[str]:
        """Persist active ambient Vibe Shift preset on campaign vtt_state (DM-only)."""
        cleaned: Optional[str] = None
        if isinstance(preset, str) and preset.strip().lower() in ALLOWED_VIBE_PRESETS:
            cleaned = preset.strip().lower()
        elif preset is not None and str(preset).strip() != "":
            raise ValueError(f"Unsupported vibe preset: {preset}")

        await self._ensure_state(db, campaign_name)
        await _maybe_await(
            _col(db, "campaigns").update_one(
                {"campaign_name": campaign_name},
                {"$set": {"vtt_state.vibe_preset": cleaned}},
            )
        )
        return cleaned

    @staticmethod
    def build_ping_payload(
        payload: dict,
        width: int,
        height: int,
        cell_size: int,
        sender_name: str,
    ) -> Optional[dict]:
        """Validate & clamp an ephemeral Map Ping payload without persisting."""
        if not isinstance(payload, dict):
            return None
        try:
            x = float(payload.get("x", 0))
            y = float(payload.get("y", 0))
        except (TypeError, ValueError):
            return None
        max_x = max(1, width) * max(1, cell_size)
        max_y = max(1, height) * max(1, cell_size)
        if not (0 <= x <= max_x and 0 <= y <= max_y):
            return None
        return {
            "id": str(uuid.uuid4()),
            "x": round(x, 2),
            "y": round(y, 2),
            "color": _sanitize_vtt_color(payload.get("color"), "#f59e0b"),
            "sender": (sender_name or "Adventurer")[:60],
        }

    async def build_ping_for_campaign(
        self,
        db: Any,
        campaign_name: str,
        payload: dict,
        sender_name: str,
    ) -> Optional[dict]:
        """Resolve active scene dimensions and validate an ephemeral Map Ping."""
        active_scene_id, _, camp_doc = await self._get_campaign_vtt_context(db, campaign_name)
        width, height = await self._get_grid_dims(db, campaign_name, active_scene_id, camp=camp_doc)
        cell_size = 50
        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if isinstance(scene, dict):
                cell_size = int((scene.get("grid") or {}).get("cell_size", 50))
        elif isinstance(camp_doc, dict):
            cell_size = int(
                ((camp_doc.get("vtt_state") or {}).get("grid") or {}).get("cell_size", 50)
            )
        return self.build_ping_payload(payload, width, height, cell_size, sender_name)

    # ==========================================
    # VTT Scene Prep, Walls/Doors & Dynamic Lighting (#279)
    # ==========================================

    async def add_wall(
        self,
        db: Any,
        campaign_name: str,
        wall_data: dict,
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        data = dict(wall_data or {})
        data["id"] = str(uuid.uuid4())
        wall = VTTWallSchema(**data)
        wall_dump = wall.model_dump()

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$push": {"walls": {"$each": [wall_dump], "$slice": -MAX_WALLS}}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$push": {"vtt_state.walls": {"$each": [wall_dump], "$slice": -MAX_WALLS}}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def remove_wall(
        self,
        db: Any,
        campaign_name: str,
        wall_id: Optional[str],
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        if not wall_id:
            return await self.get_vtt_state(db, campaign_name)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$pull": {"walls": {"id": str(wall_id)}}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$pull": {"vtt_state.walls": {"id": str(wall_id)}}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def toggle_door(
        self,
        db: Any,
        campaign_name: str,
        wall_id: Optional[str],
        is_open: Optional[bool] = None,
    ) -> Optional[VTTStateSchema]:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        if not wall_id or not active_scene_id:
            return None

        target_id = str(wall_id)
        scene = await _maybe_await(
            _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
        )
        if not isinstance(scene, dict):
            return None
        door = next(
            (
                w
                for w in (scene.get("walls") or [])
                if isinstance(w, dict) and w.get("id") == target_id and w.get("is_door")
            ),
            None,
        )
        if not door:
            return None
        next_open = bool(is_open) if is_open is not None else (not bool(door.get("is_open", False)))
        await _maybe_await(
            _col(db, "campaign_scenes").update_one(
                {"scene_id": active_scene_id, "walls.id": target_id},
                {"$set": {"walls.$.is_open": next_open}},
            )
        )
        updated = await _maybe_await(
            _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
        )
        if updated:
            return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)
        return None

    async def clear_walls(self, db: Any, campaign_name: str) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$set": {"walls": []}},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$set": {"vtt_state.walls": []}},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def set_lighting_config(
        self,
        db: Any,
        campaign_name: str,
        dynamic_lighting_enabled: Optional[bool] = None,
        global_darkness: Optional[bool] = None,
    ) -> VTTStateSchema:
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        set_doc: dict[str, Any] = {}
        camp_set_doc: dict[str, Any] = {}
        if dynamic_lighting_enabled is not None:
            set_doc["dynamic_lighting_enabled"] = bool(dynamic_lighting_enabled)
            camp_set_doc["vtt_state.dynamic_lighting_enabled"] = bool(dynamic_lighting_enabled)
        if global_darkness is not None:
            set_doc["global_darkness"] = bool(global_darkness)
            camp_set_doc["vtt_state.global_darkness"] = bool(global_darkness)
        if not set_doc:
            return await self.get_vtt_state(db, campaign_name)

        if active_scene_id:
            updated = await _atomic_find_and_update(
                _col(db, "campaign_scenes"),
                {"scene_id": active_scene_id},
                {"$set": set_doc},
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)

        updated_camp = await _atomic_find_and_update(
            _col(db, "campaigns"),
            {"campaign_name": campaign_name},
            {"$set": camp_set_doc},
        )
        if updated_camp:
            return self._state_from_camp(updated_camp)
        return await self.get_vtt_state(db, campaign_name)

    async def update_token_vision(
        self,
        db: Any,
        campaign_name: str,
        token_id: Optional[str],
        vision_data: dict,
        role: str,
        verified_character: Optional[str],
    ) -> Optional[VTTStateSchema]:
        """Update light/vision radii on a token (DM: any token; Player: own hero light only)."""
        if not token_id or not isinstance(vision_data, dict):
            return None
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)

        target_id = str(token_id)
        if active_scene_id:
            scene = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if not isinstance(scene, dict):
                return None
            tok = next(
                (
                    t
                    for t in (scene.get("tokens") or [])
                    if isinstance(t, dict) and t.get("id") == target_id
                ),
                None,
            )
            if not tok:
                return None

            if role != "dm":
                char_norm = (verified_character or "").strip().lower()
                tok_name = str(tok.get("name") or "").strip().lower()
                if not char_norm or tok.get("is_enemy") or tok_name != char_norm:
                    return None

            set_fields: dict[str, Any] = {}
            if "light_bright_ft" in vision_data:
                parsed = _parse_bounded_int(vision_data["light_bright_ft"], 0, 300)
                if parsed is None:
                    return None
                set_fields["tokens.$.light_bright_ft"] = parsed
            if "light_dim_ft" in vision_data:
                parsed = _parse_bounded_int(vision_data["light_dim_ft"], 0, 600)
                if parsed is None:
                    return None
                set_fields["tokens.$.light_dim_ft"] = parsed
            if role == "dm":
                if "vision_ft" in vision_data:
                    parsed = _parse_bounded_int(vision_data["vision_ft"], 0, 300)
                    if parsed is None:
                        return None
                    set_fields["tokens.$.vision_ft"] = parsed
                if "darkvision_ft" in vision_data:
                    parsed = _parse_bounded_int(vision_data["darkvision_ft"], 0, 300)
                    if parsed is None:
                        return None
                    set_fields["tokens.$.darkvision_ft"] = parsed

            if not set_fields:
                return None

            await _maybe_await(
                _col(db, "campaign_scenes").update_one(
                    {"scene_id": active_scene_id, "tokens.id": target_id},
                    {"$set": set_fields},
                )
            )
            updated = await _maybe_await(
                _col(db, "campaign_scenes").find_one({"scene_id": active_scene_id})
            )
            if updated:
                return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)
        return None

    async def set_all_enemies_hidden(
        self,
        db: Any,
        campaign_name: str,
        hidden: bool,
    ) -> VTTStateSchema:
        """1-click DM Hide All Enemies / Reveal All Enemies on active scene (atomic array_filters)."""
        active_scene_id, is_active, camp = await self._get_campaign_vtt_context(db, campaign_name)
        vibe = self._vibe_of(camp)
        if active_scene_id:
            scenes_col = _col(db, "campaign_scenes")
            try:
                await _maybe_await(
                    scenes_col.update_one(
                        {"scene_id": active_scene_id},
                        {"$set": {"tokens.$[elem].is_hidden": bool(hidden)}},
                        array_filters=[{"elem.is_enemy": True}],
                    )
                )
                updated = await _maybe_await(scenes_col.find_one({"scene_id": active_scene_id}))
                if updated:
                    return self._state_from_scene(updated, is_active=is_active, vibe_preset=vibe)
            except (TypeError, NotImplementedError):
                # Fallback only for bare unit-test mocks that do not implement array_filters
                scene = await _maybe_await(scenes_col.find_one({"scene_id": active_scene_id}))
                if isinstance(scene, dict):
                    tokens = [
                        {**t, "is_hidden": bool(hidden)}
                        if isinstance(t, dict) and t.get("is_enemy")
                        else t
                        for t in (scene.get("tokens") or [])
                    ]
                    updated = await _atomic_find_and_update(
                        scenes_col,
                        {"scene_id": active_scene_id},
                        {"$set": {"tokens": tokens}},
                    )
                    if updated:
                        return self._state_from_scene(
                            updated, is_active=is_active, vibe_preset=vibe
                        )
        return await self.get_vtt_state(db, campaign_name)
