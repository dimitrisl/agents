"""
Universal VTT (.dd2vtt / .uvtt) Scene Importer Service (#279).

Parses Dungeon Alchemist / Dungeondraft Universal VTT JSON exports:
- Extracts embedded base64 map image (validated by magic bytes & 35 MB cap)
  and persists it as a protected campaign map asset under `data/uploads/`.
- Maps `resolution.map_size`, `resolution.map_origin`, and `pixels_per_grid`
  to Phyrexian Forge `VTTGridSchema` dimensions (up to 150x150 cells).
- Converts `line_of_sight` & `objects_line_of_sight` polylines into `VTTWallSchema`
  segments, `portals` into interactive `VTTWallSchema(is_door=True)` entries,
  and `lights` into `VTTLightSourceSchema` entries.
"""

from __future__ import annotations

import base64
import binascii
import json
import math
import os
import uuid
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

from pydantic import ValidationError

from backend.core.schemas import (
    VTTGridSchema,
    VTTLightSourceSchema,
    VTTWallSchema,
    _sanitize_vtt_color,
)
from backend.utils.image_utils import validate_image_magic_bytes
from backend.utils.path_safety import safe_path

MAX_UVTT_RAW_BYTES = 50 * 1024 * 1024  # 50 MB raw .dd2vtt JSON (base64 overhead)
MAX_UVTT_IMAGE_BYTES = 35 * 1024 * 1024  # 35 MB decoded battlemap image
MAX_UVTT_GRID_DIM = 150
MAX_UVTT_WALLS = 1500
MAX_UVTT_LIGHTS = 200
ASSETS_DIR = "data/uploads"


class UVTTImportError(ValueError):
    """Domain error raised when a .dd2vtt / .uvtt payload is malformed or oversized."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


def _detect_image_extension(image_bytes: bytes) -> Optional[str]:
    header = image_bytes[:16]
    for ext in (".png", ".jpg", ".webp", ".gif"):
        if validate_image_magic_bytes(header, ext):
            return ext
    return None


def _normalize_uvtt_hex(raw_color: Any, default: str = "#fbbf24") -> str:
    """Convert UVTT hex color (e.g. 'ffffcc88' ARGB, 'ffcc88', or '#ffcc88') to #rrggbb."""
    if not isinstance(raw_color, str):
        return default
    cleaned = raw_color.strip().lstrip("#")
    if len(cleaned) == 8:
        # Dungeon Alchemist / Dungeondraft often emit AARRGGBB or RRGGBBAA
        cleaned = cleaned[2:8] if cleaned[:2].lower() == "ff" else cleaned[:6]
    if len(cleaned) == 6:
        return _sanitize_vtt_color(f"#{cleaned}", default)
    return default


def _finite_float(val: Any, default: float = 0.0) -> float:
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except (TypeError, ValueError):
        return default


def parse_uvtt_json(
    raw_bytes: bytes,
    fallback_name: str = "Imported Battlemap",
) -> Tuple[Dict[str, Any], Optional[Tuple[bytes, str]]]:
    """Parse raw .dd2vtt / .uvtt JSON bytes into scene fields + optional (image_bytes, ext).

    Pure synchronous function safe to run in `run_in_threadpool`.
    """
    if not raw_bytes:
        raise UVTTImportError(400, "Uploaded Universal VTT file is empty.")
    if len(raw_bytes) > MAX_UVTT_RAW_BYTES:
        raise UVTTImportError(
            413,
            f"Universal VTT file exceeds the {MAX_UVTT_RAW_BYTES // (1024 * 1024)} MB limit.",
        )

    try:
        data = json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise UVTTImportError(400, f"Invalid Universal VTT JSON: {exc}") from exc

    if not isinstance(data, dict):
        raise UVTTImportError(400, "Universal VTT root payload must be a JSON object.")

    resolution = data.get("resolution")
    if not isinstance(resolution, dict):
        raise UVTTImportError(400, "Universal VTT file is missing required 'resolution' metadata.")

    raw_size = resolution.get("map_size")
    map_size = raw_size if isinstance(raw_size, dict) else {}
    raw_origin = resolution.get("map_origin")
    map_origin = raw_origin if isinstance(raw_origin, dict) else {}
    raw_w = _finite_float(map_size.get("x"), 30.0)
    raw_h = _finite_float(map_size.get("y"), 30.0)
    origin_x = _finite_float(map_origin.get("x"), 0.0)
    origin_y = _finite_float(map_origin.get("y"), 0.0)

    width = max(5, min(MAX_UVTT_GRID_DIM, int(round(raw_w)) or 30))
    height = max(5, min(MAX_UVTT_GRID_DIM, int(round(raw_h)) or 30))

    # Keep VTT canvas cell_size crisp & ergonomic (50px default; clamp 35..100).
    # Background image renders at 100% 100% across width*cell_size x height*cell_size,
    # so converting UVTT grid units via cell_size preserves exact alignment at any DPI.
    raw_ppg = _finite_float(resolution.get("pixels_per_grid"), 50.0)
    cell_size = int(round(raw_ppg)) if 35 <= raw_ppg <= 100 else 50

    def to_px(pt: Any) -> Optional[Tuple[float, float]]:
        if not isinstance(pt, dict):
            return None
        gx = _finite_float(pt.get("x"), float("nan"))
        gy = _finite_float(pt.get("y"), float("nan"))
        if not (math.isfinite(gx) and math.isfinite(gy)):
            return None
        px = round((gx - origin_x) * cell_size, 2)
        py = round((gy - origin_y) * cell_size, 2)
        px = max(-10000.0, min(100000.0, px))
        py = max(-10000.0, min(100000.0, py))
        return px, py

    walls: List[Dict[str, Any]] = []

    # 1. Line-of-sight wall polylines (+ optional objects_line_of_sight)
    los_sources: List[Any] = []
    if isinstance(data.get("line_of_sight"), list):
        los_sources.extend(data["line_of_sight"])
    if isinstance(data.get("objects_line_of_sight"), list):
        los_sources.extend(data["objects_line_of_sight"])

    for poly in los_sources:
        if len(walls) >= MAX_UVTT_WALLS:
            break
        if not isinstance(poly, list) or len(poly) < 2:
            continue
        pts = [p for p in (to_px(v) for v in poly) if p is not None]
        for i in range(len(pts) - 1):
            if len(walls) >= MAX_UVTT_WALLS:
                break
            (x1, y1), (x2, y2) = pts[i], pts[i + 1]
            if math.hypot(x2 - x1, y2 - y1) < 1.0:
                continue
            try:
                walls.append(
                    VTTWallSchema(
                        id=str(uuid.uuid4()),
                        x1=x1,
                        y1=y1,
                        x2=x2,
                        y2=y2,
                        blocks_light=True,
                        is_door=False,
                        is_open=False,
                    ).model_dump()
                )
            except ValidationError:
                continue

    # 2. Portals (interactive doors)
    portals = data.get("portals")
    if isinstance(portals, list):
        for portal in portals:
            if len(walls) >= MAX_UVTT_WALLS:
                break
            if not isinstance(portal, dict):
                continue
            bounds = portal.get("bounds")
            if not isinstance(bounds, list) or len(bounds) < 2:
                continue
            p1 = to_px(bounds[0])
            p2 = to_px(bounds[1])
            if not p1 or not p2 or math.hypot(p2[0] - p1[0], p2[1] - p1[1]) < 1.0:
                continue
            closed = bool(portal.get("closed", True))
            try:
                walls.append(
                    VTTWallSchema(
                        id=str(uuid.uuid4()),
                        x1=p1[0],
                        y1=p1[1],
                        x2=p2[0],
                        y2=p2[1],
                        blocks_light=True,
                        is_door=True,
                        is_open=not closed,
                    ).model_dump()
                )
            except ValidationError:
                continue

    # 3. Static Light Sources
    lights: List[Dict[str, Any]] = []
    raw_lights = data.get("lights")
    if isinstance(raw_lights, list):
        for light in raw_lights:
            if len(lights) >= MAX_UVTT_LIGHTS:
                break
            if not isinstance(light, dict):
                continue
            pos = to_px(light.get("position"))
            if not pos:
                continue
            range_cells = max(0.5, min(60.0, _finite_float(light.get("range"), 4.0)))
            bright_ft = round(range_cells * 5.0, 1)
            dim_ft = round(min(600.0, bright_ft * 2.0), 1)
            try:
                lights.append(
                    VTTLightSourceSchema(
                        id=str(uuid.uuid4()),
                        x=pos[0],
                        y=pos[1],
                        bright_ft=bright_ft,
                        dim_ft=dim_ft,
                        color=_normalize_uvtt_hex(light.get("color"), "#fbbf24"),
                    ).model_dump()
                )
            except ValidationError:
                continue

    # 4. Embedded Base64 Map Image (optional but standard in .dd2vtt)
    image_result: Optional[Tuple[bytes, str]] = None
    raw_image = data.get("image")
    if isinstance(raw_image, str) and raw_image.strip():
        b64_str = raw_image.strip()
        if "," in b64_str[:64] and b64_str.startswith("data:"):
            b64_str = b64_str.split(",", 1)[1]
        # Reject huge base64 strings before decoding (~4/3 expansion)
        if len(b64_str) > int(MAX_UVTT_IMAGE_BYTES * 1.45):
            raise UVTTImportError(
                413,
                f"Embedded map image exceeds the {MAX_UVTT_IMAGE_BYTES // (1024 * 1024)} MB limit.",
            )
        try:
            decoded = base64.b64decode(b64_str, validate=False)
        except (binascii.Error, ValueError) as exc:
            raise UVTTImportError(400, "Embedded map image is not valid base64 data.") from exc
        if len(decoded) > MAX_UVTT_IMAGE_BYTES:
            raise UVTTImportError(
                413,
                f"Embedded map image exceeds the {MAX_UVTT_IMAGE_BYTES // (1024 * 1024)} MB limit.",
            )
        if decoded:
            ext = _detect_image_extension(decoded)
            if not ext:
                raise UVTTImportError(
                    400, "Embedded map image has an unrecognized or unsupported image signature."
                )
            image_result = (decoded, ext)

    grid = VTTGridSchema(width=width, height=height, cell_size=cell_size).model_dump()
    has_lighting = len(walls) > 0 or len(lights) > 0
    scene_payload = {
        "name": (fallback_name or "Imported Battlemap").strip()[:100] or "Imported Battlemap",
        "grid": grid,
        "walls": walls,
        "lights": lights,
        "dynamic_lighting_enabled": has_lighting,
        "global_darkness": has_lighting,
    }
    return scene_payload, image_result


def save_uvtt_map_image(image_bytes: bytes, ext: str, campaign_name: str) -> Tuple[str, str]:
    """Persist decoded UVTT battlemap image under data/uploads/ via safe_path.

    Returns `(unique_filename, protected_asset_url)`.
    """
    os.makedirs(ASSETS_DIR, exist_ok=True)
    unique_filename = f"{uuid.uuid4().hex}{ext}"
    dest_path = safe_path(os.path.join(ASSETS_DIR, unique_filename), scope="uploads")
    with open(dest_path, "wb") as fh:
        fh.write(image_bytes)
    encoded_name = quote(campaign_name, safe="")
    url = f"/api/v1/campaigns/{encoded_name}/assets/{unique_filename}"
    return unique_filename, url
