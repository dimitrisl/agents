"""Pure-Python ReportLab Clean Vector 5e/2024 Character Sheet renderer.

Produces a crisp, selectable-text 3-page D&D character sheet matching the classic
3-column 5e layout without AcroForm widget / OCR artifacts or text clipping.
"""

from __future__ import annotations

import io
import logging
import os
import re
import threading
from typing import Any

from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas

logger = logging.getLogger("DnDAssistant.VectorPDFSheet")

PAGE_W, PAGE_H = letter  # 612 x 792 pt
MARGIN = 20
MAX_OVERFLOW_PAGES = 10

INK = colors.HexColor("#1b1918")
DARK_GRAY = colors.HexColor("#4a4540")
MUTED = colors.HexColor("#787169")
PANEL_BG = colors.HexColor("#e7e5e2")
SOFT_BG = colors.HexColor("#f3f2ef")

_FONT_LOCK = threading.Lock()
_CACHED_FONTS: tuple[str, str, str] | None = None

_SKILL_ABILITY_MAP: dict[str, str] = {
    "Acrobatics": "DEX",
    "Animal Handling": "WIS",
    "Arcana": "INT",
    "Athletics": "STR",
    "Deception": "CHA",
    "History": "INT",
    "Insight": "WIS",
    "Intimidation": "CHA",
    "Investigation": "INT",
    "Medicine": "WIS",
    "Nature": "INT",
    "Perception": "WIS",
    "Performance": "CHA",
    "Persuasion": "CHA",
    "Religion": "INT",
    "Sleight of Hand": "DEX",
    "Stealth": "DEX",
    "Survival": "WIS",
}

_FONT_SEARCH_DIRS = (
    "/usr/share/fonts/truetype/dejavu",
    "/usr/share/fonts/dejavu",
    "/usr/share/fonts/TTF",
    "/Library/Fonts",
    "/System/Library/Fonts/Supplemental",
)


def _resolve_fonts() -> tuple[str, str, str]:
    """Thread-safely register Unicode-capable DejaVu fonts when available, falling back to Helvetica/Times."""
    global _CACHED_FONTS
    if _CACHED_FONTS is not None:
        return _CACHED_FONTS
    with _FONT_LOCK:
        if _CACHED_FONTS is not None:
            return _CACHED_FONTS
        for dejavu_dir in _FONT_SEARCH_DIRS:
            sans = os.path.join(dejavu_dir, "DejaVuSans.ttf")
            sans_b = os.path.join(dejavu_dir, "DejaVuSans-Bold.ttf")
            serif_b = os.path.join(dejavu_dir, "DejaVuSerif-Bold.ttf")
            if os.path.exists(sans) and os.path.exists(sans_b) and os.path.exists(serif_b):
                try:
                    registered = set(pdfmetrics.getRegisteredFontNames())
                    if "ForgeSans" not in registered:
                        pdfmetrics.registerFont(TTFont("ForgeSans", sans))
                    if "ForgeSans-Bold" not in registered:
                        pdfmetrics.registerFont(TTFont("ForgeSans-Bold", sans_b))
                    if "ForgeSerif-Bold" not in registered:
                        pdfmetrics.registerFont(TTFont("ForgeSerif-Bold", serif_b))
                    _CACHED_FONTS = ("ForgeSans", "ForgeSans-Bold", "ForgeSerif-Bold")
                    return _CACHED_FONTS
                except Exception as exc:
                    logger.warning(f"Failed to register DejaVu fonts from {dejavu_dir}: {exc}")
        _CACHED_FONTS = ("Helvetica", "Helvetica-Bold", "Times-Bold")
        return _CACHED_FONTS


def _chamfer_path(c: canvas.Canvas, x: float, y: float, w: float, h: float, cut: float = 6):
    p = c.beginPath()
    p.moveTo(x + cut, y)
    p.lineTo(x + w - cut, y)
    p.lineTo(x + w, y + cut)
    p.lineTo(x + w, y + h - cut)
    p.lineTo(x + w - cut, y + h)
    p.lineTo(x + cut, y + h)
    p.lineTo(x, y + h - cut)
    p.lineTo(x, y + cut)
    p.close()
    return p


def _draw_5e_box(
    c: canvas.Canvas,
    x: float,
    y: float,
    w: float,
    h: float,
    title: str | None = None,
    fill=colors.white,
    cut: float = 6,
    stroke_w: float = 1.0,
    double: bool = True,
) -> None:
    _, font_b, _ = _resolve_fonts()
    c.saveState()
    c.setFillColor(fill)
    c.setStrokeColor(INK)
    c.setLineWidth(stroke_w)
    c.drawPath(_chamfer_path(c, x, y, w, h, cut=cut), stroke=1, fill=1)

    if double and w > 24 and h > 20:
        inset = 2.0
        c.setLineWidth(0.45)
        c.setStrokeColor(DARK_GRAY)
        c.drawPath(
            _chamfer_path(
                c,
                x + inset,
                y + inset,
                w - 2 * inset,
                h - 2 * inset,
                cut=max(2.0, cut - 1.5),
            ),
            stroke=1,
            fill=0,
        )

    if w >= 60 and h >= 36:
        c.setFillColor(INK)
        for dx, dy in [(x + cut, y + h), (x + w - cut, y + h), (x + cut, y), (x + w - cut, y)]:
            c.circle(dx, dy, 0.9, stroke=0, fill=1)

    if title:
        c.setFont(font_b, 5.8)
        c.setFillColor(INK)
        c.drawCentredString(x + w / 2, y + 4.5, title.upper())
    c.restoreState()


def _draw_fit_string(
    c: canvas.Canvas,
    x: float,
    y: float,
    text: str,
    font: str,
    max_size: float = 14.0,
    min_size: float = 7.0,
    max_w: float = 180.0,
    centered: bool = False,
    right_aligned: bool = False,
) -> None:
    s = str(text or "")
    size = max_size
    while size > min_size and c.stringWidth(s, font, size) > max_w:
        size -= 0.5
    if c.stringWidth(s, font, size) > max_w and len(s) > 4:
        while len(s) > 4 and c.stringWidth(s + "…", font, size) > max_w:
            s = s[:-1]
        s += "…"
    c.saveState()
    c.setFont(font, size)
    c.setFillColor(INK)
    if centered:
        c.drawCentredString(x, y, s)
    elif right_aligned:
        c.drawRightString(x, y, s)
    else:
        c.drawString(x, y, s)
    c.restoreState()


def _wrap_single_line(
    c: canvas.Canvas, text: str, font: str, size: float, max_w: float
) -> list[str]:
    stripped = text.strip()
    if not stripped:
        return [""]
    words = stripped.split(" ")
    out: list[str] = []
    cur = ""
    for word in words:
        if c.stringWidth(word, font, size) > max_w:
            if cur:
                out.append(cur)
                cur = ""
            chunk = ""
            for ch in word:
                if c.stringWidth(chunk + ch, font, size) <= max_w:
                    chunk += ch
                else:
                    if chunk:
                        out.append(chunk)
                    chunk = ch
            cur = chunk
            continue
        test = f"{cur} {word}".strip()
        if c.stringWidth(test, font, size) <= max_w:
            cur = test
        else:
            if cur:
                out.append(cur)
            cur = word
    if cur:
        out.append(cur)
    return out or [""]


def _normalize_logical_lines(paragraphs: list[str]) -> list[str]:
    logical: list[str] = []
    for raw_para in paragraphs:
        sub_lines = str(raw_para or "").splitlines()
        if not sub_lines:
            logical.append("")
        else:
            for sub in sub_lines:
                cleaned = re.sub(r"\*\*([^*]+)\*\*", r"\1", sub).strip()
                logical.append(cleaned)
    return logical


def _draw_wrapped_lines(
    c: canvas.Canvas,
    x: float,
    y_top: float,
    y_bottom: float,
    w: float,
    paragraphs: list[str],
    font: str,
    size: float = 6.9,
    leading: float = 9.0,
    *,
    truncate_indicator: bool = False,
) -> list[str]:
    """Draw wrapped paragraphs above y_bottom.

    When truncate_indicator=False (flowing boxes), returns unconsumed logical paragraphs
    (with any partially drawn paragraph rejoined) so wider downstream containers reflow
    across their full width.

    When truncate_indicator=True (non-flowing boxes), reserves the final line to draw a
    muted '… (+N more lines)' marker whenever content exceeds the box height.
    """
    logical = _normalize_logical_lines(paragraphs)
    if not logical:
        return []

    if truncate_indicator:
        all_phys: list[str] = []
        for para in logical:
            all_phys.extend(_wrap_single_line(c, para, font, size, w))

        # Determine how many physical lines fit
        y_sim = y_top
        fit_count = 0
        for line in all_phys:
            if y_sim < y_bottom:
                break
            fit_count += 1
            y_sim -= leading if line else leading * 0.55

        overflow_count = len(all_phys) - fit_count
        draw_count = fit_count
        if overflow_count > 0 and draw_count > 1:
            draw_count -= 1
            overflow_count += 1

        c.saveState()
        c.setFont(font, size)
        c.setFillColor(INK)
        y = y_top
        for line in all_phys[:draw_count]:
            if line:
                c.drawString(x, y, line)
                y -= leading
            else:
                y -= leading * 0.55
        if overflow_count > 0 and y >= y_bottom - 1:
            c.setFont(font, max(5.2, size - 0.5))
            c.setFillColor(MUTED)
            c.drawString(x, y, f"… (+{overflow_count} more lines)")
        c.restoreState()
        return all_phys[draw_count:]

    c.saveState()
    c.setFont(font, size)
    c.setFillColor(INK)
    y = y_top
    for p_idx, para in enumerate(logical):
        if not para:
            if y < y_bottom:
                c.restoreState()
                return logical[p_idx:]
            y -= leading * 0.55
            continue

        phys = _wrap_single_line(c, para, font, size, w)
        for l_idx, line in enumerate(phys):
            if y < y_bottom:
                c.restoreState()
                tail = " ".join(phys[l_idx:]).strip()
                rest = logical[p_idx + 1 :]
                return ([tail] + rest) if tail else rest
            c.drawString(x, y, line)
            y -= leading
    c.restoreState()
    return []


def _format_class_level_banner(char_data: dict[str, Any], field_data: dict[str, str]) -> str:
    classes = char_data.get("classes")
    if isinstance(classes, list) and len(classes) >= 2:
        parts = []
        for entry in classes:
            if isinstance(entry, dict):
                cname = str(
                    entry.get("class_name") or entry.get("name") or entry.get("char_class") or ""
                ).strip()
                clvl = entry.get("level") or entry.get("char_level") or 1
                if cname:
                    parts.append(f"{cname} {clvl}")
        if parts:
            return " / ".join(parts)
    return str(field_data.get("ClassLevel", "") or "")


def _compute_remaining_hit_dice(char_data: dict[str, Any], hd_total: str) -> str:
    if not hd_total:
        return ""
    pools = [(int(cnt), int(die)) for cnt, die in re.findall(r"(\d+)\s*d(\d+)", hd_total)]
    if not pools:
        return hd_total

    used_by_size = char_data.get("hit_dice_used_by_size")
    if isinstance(used_by_size, dict) and used_by_size:
        norm_used: dict[int, int] = {}
        for k, v in used_by_size.items():
            m = re.search(r"(\d+)", str(k))
            if m:
                try:
                    norm_used[int(m.group(1))] = max(0, int(v or 0))
                except (TypeError, ValueError):
                    pass
        rem_parts = []
        for cnt, die in pools:
            spent = norm_used.get(die, 0)
            rem_parts.append(f"{max(0, cnt - spent)}d{die}")
        return ", ".join(rem_parts)

    try:
        total_used = max(0, int(char_data.get("hit_dice_used") or 0))
    except (TypeError, ValueError):
        total_used = 0
    if total_used <= 0:
        return hd_total

    rem_parts = []
    remaining_to_spend = total_used
    for cnt, die in pools:
        take = min(cnt, remaining_to_spend)
        remaining_to_spend -= take
        rem_parts.append(f"{cnt - take}d{die}")
    return ", ".join(rem_parts)


_DRAGON_CREST_PATH = os.path.normpath(
    os.path.join(os.path.dirname(__file__), "..", "..", "data", "pdf_mappings", "dragon_crest.png")
)


def _draw_banner(
    c: canvas.Canvas,
    title_text: str,
    fields: list[tuple[str, str]],
    name_label: str = "Character Name",
    *,
    show_crest: bool = False,
    crest_subtitle: str = "5E CHARACTER SHEET",
) -> float:
    font, font_b, serif_b = _resolve_fonts()
    top_y = PAGE_H - MARGIN
    banner_h = 74 if show_crest else 62
    y0 = top_y - banner_h

    name_w = 204
    ny = y0 + 10
    nh = 40 if show_crest else (banner_h - 18)
    c.saveState()
    c.setFillColor(PANEL_BG)
    c.setStrokeColor(INK)
    c.setLineWidth(0.8)
    for rx, rdir in [(MARGIN - 4, -1), (MARGIN + name_w + 4, 1)]:
        tail = c.beginPath()
        tail.moveTo(rx, ny + 4)
        tail.lineTo(rx + rdir * 8, ny + 4)
        tail.lineTo(rx + rdir * 4, ny + nh / 2)
        tail.lineTo(rx + rdir * 8, ny + nh - 4)
        tail.lineTo(rx, ny + nh - 4)
        tail.close()
        c.drawPath(tail, stroke=1, fill=1)
    c.restoreState()

    _draw_5e_box(c, MARGIN, ny, name_w, nh, fill=colors.white, cut=5, stroke_w=1.2, double=True)

    if show_crest:
        crest_y = ny + nh - 2.5
        if os.path.exists(_DRAGON_CREST_PATH):
            try:
                c.drawImage(
                    ImageReader(_DRAGON_CREST_PATH),
                    MARGIN + 2,
                    crest_y,
                    width=66,
                    height=34,
                    preserveAspectRatio=True,
                    mask="auto",
                )
            except Exception as exc:
                logger.warning(f"Failed to render dragon crest: {exc}")
        c.saveState()
        c.setFont(serif_b, 9.8)
        c.setFillColor(INK)
        c.drawString(MARGIN + 71, ny + nh + 13, "PHYREXIAN FORGE")
        c.setFont(font_b, 5.4)
        c.setFillColor(DARK_GRAY)
        c.drawString(MARGIN + 71, ny + nh + 5.5, crest_subtitle.upper())
        c.restoreState()

    _draw_fit_string(
        c,
        MARGIN + 10,
        ny + (14 if show_crest else 16),
        title_text,
        font=serif_b,
        max_size=14.0,
        min_size=8.0,
        max_w=name_w - 20,
    )
    c.saveState()
    c.setFont(font_b, 5.6)
    c.setFillColor(INK)
    c.drawString(MARGIN + 10, y0 + 2.5, name_label.upper())
    c.restoreState()

    gx = MARGIN + name_w + 10
    gw = PAGE_W - MARGIN - gx
    grid_h = 62
    _draw_5e_box(c, gx, y0, gw, grid_h, fill=colors.white, cut=7, stroke_w=1.0, double=True)

    col_w = gw / 3
    row_h = grid_h / 2
    c.saveState()
    c.setStrokeColor(MUTED)
    c.setLineWidth(0.55)
    c.line(gx + 8, y0 + row_h, gx + gw - 8, y0 + row_h)
    for idx, (label, val) in enumerate(fields[:6]):
        row = 0 if idx < 3 else 1
        col = idx % 3
        cx = gx + col * col_w + 9
        cy = y0 + (row_h if row == 0 else 0)
        c.setFont(font_b, 5.0)
        c.setFillColor(MUTED)
        c.drawString(cx, cy + 4.5, label.upper())
        if val:
            _draw_fit_string(
                c, cx, cy + 14.5, val, font=font, max_size=8.2, min_size=6.0, max_w=col_w - 14
            )
    c.restoreState()
    return y0 - 8


def _draw_dot(
    c: canvas.Canvas,
    x: float,
    y: float,
    filled: bool = False,
    r: float = 2.8,
    *,
    expertise: bool = False,
) -> None:
    c.saveState()
    c.setStrokeColor(INK)
    if expertise:
        c.setLineWidth(0.75)
        c.setFillColor(colors.white)
        c.circle(x, y, r + 0.9, stroke=1, fill=1)
        c.setFillColor(INK)
        c.circle(x, y, max(1.2, r * 0.65), stroke=0, fill=1)
    else:
        c.setLineWidth(0.85)
        c.setFillColor(INK if filled else colors.white)
        c.circle(x, y, r, stroke=1, fill=1)
    c.restoreState()


def _draw_ability_box(
    c: canvas.Canvas, x: float, y: float, w: float, h: float, label: str, mod: str, score: str
) -> None:
    _, font_b, _ = _resolve_fonts()
    box_y = y + 7
    box_h = h - 7
    _draw_5e_box(c, x, box_y, w, box_h, fill=colors.white, cut=7, stroke_w=1.0, double=True)
    c.saveState()
    c.setFont(font_b, 5.0)
    c.setFillColor(INK)
    c.drawCentredString(x + w / 2, box_y + box_h - 9.5, label.upper())
    c.setFont(font_b, 15.0)
    c.drawCentredString(x + w / 2, box_y + box_h / 2 - 2, mod)

    ow, oh = 28, 15
    ox = x + w / 2 - ow / 2
    oy = y
    c.setFillColor(colors.white)
    c.setStrokeColor(INK)
    c.setLineWidth(1.0)
    c.ellipse(ox, oy, ox + ow, oy + oh, stroke=1, fill=1)
    c.setLineWidth(0.4)
    c.ellipse(ox + 1.5, oy + 1.5, ox + ow - 1.5, oy + oh - 1.5, stroke=1, fill=0)
    c.setFont(font_b, 8.0)
    c.setFillColor(INK)
    c.drawCentredString(x + w / 2, oy + 4.5, score)
    c.restoreState()


def _draw_shield(
    c: canvas.Canvas, cx: float, cy: float, w: float, h: float, label: str, value: str
) -> None:
    _, font_b, _ = _resolve_fonts()
    c.saveState()
    for scale, sw in [(1.0, 1.2), (0.89, 0.45)]:
        sw_w, sw_h = w * scale, h * scale
        x0, y0 = cx - sw_w / 2, cy - sw_h / 2
        p = c.beginPath()
        p.moveTo(x0, y0 + sw_h * 0.84)
        p.lineTo(cx, y0 + sw_h)
        p.lineTo(x0 + sw_w, y0 + sw_h * 0.84)
        p.lineTo(x0 + sw_w, y0 + sw_h * 0.36)
        p.curveTo(x0 + sw_w, y0 + sw_h * 0.12, cx + sw_w * 0.16, y0, cx, y0)
        p.curveTo(cx - sw_w * 0.16, y0, x0, y0 + sw_h * 0.12, x0, y0 + sw_h * 0.36)
        p.close()
        c.setFillColor(colors.white)
        c.setStrokeColor(INK if scale == 1.0 else DARK_GRAY)
        c.setLineWidth(sw)
        c.drawPath(p, stroke=1, fill=1 if scale == 1.0 else 0)

    _draw_fit_string(
        c,
        cx,
        cy - 1,
        value,
        font=font_b,
        max_size=14.5,
        min_size=9.0,
        max_w=w * 0.72,
        centered=True,
    )
    c.setFont(font_b, 4.9)
    c.setFillColor(INK)
    c.drawCentredString(cx, cy - h / 2 + 8, label.upper())
    c.restoreState()


def _format_compact_coin(val_str: str) -> str:
    raw = val_str.strip().replace(",", "")
    if raw.isdigit():
        num = int(raw)
        if num >= 1_000_000:
            return f"{num / 1_000_000:.1f}M"
        if num >= 10_000:
            return f"{num // 1_000}k"
    return val_str


def _draw_coin_tag(
    c: canvas.Canvas, x: float, y: float, w: float, h: float, label: str, value: str
) -> None:
    _, font_b, _ = _resolve_fonts()
    c.saveState()
    p = c.beginPath()
    p.moveTo(x + 4, y)
    p.lineTo(x + w, y)
    p.lineTo(x + w, y + h)
    p.lineTo(x + 4, y + h)
    p.lineTo(x, y + h / 2)
    p.close()
    c.setFillColor(colors.white)
    c.setStrokeColor(INK)
    c.setLineWidth(0.9)
    c.drawPath(p, stroke=1, fill=1)
    c.setFont(font_b, 4.8)
    c.setFillColor(MUTED)
    c.drawString(x + 4.2, y + h / 2 - 2, label)

    label_end_x = x + 4.2 + c.stringWidth(label, font_b, 4.8) + 2.5
    max_val_w = max(8.0, (x + w - 3.5) - label_end_x)
    val_str = str(value or "0")
    val_size = 6.8
    while val_size > 4.8 and c.stringWidth(val_str, font_b, val_size) > max_val_w:
        val_size -= 0.4
    if c.stringWidth(val_str, font_b, val_size) > max_val_w:
        compact = _format_compact_coin(val_str)
        if compact != val_str:
            val_str = compact
            val_size = 6.4
            while val_size > 4.8 and c.stringWidth(val_str, font_b, val_size) > max_val_w:
                val_size -= 0.4
    if c.stringWidth(val_str, font_b, val_size) > max_val_w and len(val_str) > 2:
        while len(val_str) > 2 and c.stringWidth(val_str + "…", font_b, val_size) > max_val_w:
            val_str = val_str[:-1]
        val_str += "…"

    c.setFont(font_b, val_size)
    c.setFillColor(INK)
    c.drawRightString(x + w - 3.5, y + h / 2 - 2.3, val_str)
    c.restoreState()


def _build_page1(
    c: canvas.Canvas,
    char_data: dict[str, Any],
    field_data: dict[str, str],
    mapping: dict[str, Any],
) -> list[str]:
    font, font_b, _ = _resolve_fonts()
    char_name = str(field_data.get("CharacterName", "") or char_data.get("char_name") or "Hero")
    edition_str = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )
    is_2024 = "2024" in edition_str
    race_label = "Species" if is_2024 else "Race"
    class_level_str = _format_class_level_banner(char_data, field_data)
    xp_val = (
        char_data.get("xp")
        if char_data.get("xp") is not None
        else char_data.get("experience_points")
    )
    xp_str = str(xp_val) if xp_val is not None else ""
    top_y = _draw_banner(
        c,
        char_name,
        [
            ("Class & Level", class_level_str),
            ("Background", str(field_data.get("Background", "") or "")),
            ("Edition", edition_str),
            (race_label, str(field_data.get("Race ", "") or "")),
            ("Alignment", str(field_data.get("Alignment", "") or "")),
            ("Experience Points", xp_str),
        ],
        show_crest=True,
        crest_subtitle="5.5E (2024) CHARACTER SHEET" if is_2024 else "5E CHARACTER SHEET",
    )

    col_gap = 9
    col_w = (PAGE_W - 2 * MARGIN - 2 * col_gap) / 3
    c1_x = MARGIN
    c2_x = MARGIN + col_w + col_gap
    c3_x = MARGIN + 2 * (col_w + col_gap)
    bot_y = MARGIN

    # ---------------- COLUMN 1 ----------------
    stat_w = 53
    stat_gap = 6
    right_x = c1_x + stat_w + stat_gap
    right_w = col_w - stat_w - stat_gap

    prof_box_h = 104
    pass_h = 24
    skills_top = top_y
    stat_area_bot = bot_y + prof_box_h + 6 + pass_h + 6

    c.saveState()
    c.setFillColor(PANEL_BG)
    c.drawPath(
        _chamfer_path(
            c, c1_x - 2, stat_area_bot - 2, stat_w + 4, skills_top - stat_area_bot + 4, cut=6
        ),
        stroke=0,
        fill=1,
    )
    c.restoreState()

    stat_h = (skills_top - stat_area_bot - 5 * 5) / 6
    stats_map = mapping.get("stats", {})
    stat_mods_map = mapping.get("stat_mods", {})
    raw_stats = char_data.get("stats") or {}
    ability_labels = [
        ("STR", "STRENGTH"),
        ("DEX", "DEXTERITY"),
        ("CON", "CONSTITUTION"),
        ("INT", "INTELLIGENCE"),
        ("WIS", "WISDOM"),
        ("CHA", "CHARISMA"),
    ]
    for i, (ab_code, ab_full) in enumerate(ability_labels):
        sy = skills_top - (i + 1) * stat_h - i * 5
        score_raw = raw_stats.get(ab_code, 10)
        try:
            ab_mod_num = (int(score_raw) - 10) // 2
        except (TypeError, ValueError):
            ab_mod_num = 0
        default_mod = f"+{ab_mod_num}" if ab_mod_num >= 0 else str(ab_mod_num)
        mod_txt = str(field_data.get(stat_mods_map.get(ab_code, ""), "") or default_mod)
        score_txt = str(field_data.get(stats_map.get(ab_code, ""), score_raw))
        _draw_ability_box(c, c1_x, sy, stat_w, stat_h, ab_full, mod_txt, score_txt)

    # Inspiration + Proficiency Bonus
    cur_y = skills_top
    raw_insp = field_data.get("Inspiration")
    if raw_insp is None or raw_insp == "":
        raw_insp = char_data.get("inspiration")
    if isinstance(raw_insp, bool):
        insp_val = "1" if raw_insp else "0"
    elif raw_insp in (None, ""):
        insp_val = "0"
    else:
        insp_val = str(raw_insp)
    pb_val = str(field_data.get("ProfBonus", "") or "+2")
    try:
        pb_num = int(str(pb_val).replace("+", "").strip())
    except ValueError:
        pb_num = int(char_data.get("proficiency_bonus") or 2)

    insp_label = "HEROIC INSPIRATION" if is_2024 else "INSPIRATION"
    for lbl, val, lbl_size in [
        (insp_label, insp_val, 4.7 if is_2024 else 5.4),
        ("PROFICIENCY BONUS", pb_val, 5.4),
    ]:
        bh = 22
        cur_y -= bh
        _draw_5e_box(
            c, right_x + 14, cur_y + 2, right_w - 14, bh - 4, fill=colors.white, cut=4, double=False
        )
        c.saveState()
        c.setFillColor(colors.white)
        c.setStrokeColor(INK)
        c.setLineWidth(1.0)
        c.drawPath(_chamfer_path(c, right_x, cur_y, 22, bh, cut=6), stroke=1, fill=1)
        c.setFont(font_b, 9.2)
        c.setFillColor(INK)
        c.drawCentredString(right_x + 11, cur_y + bh / 2 - 3.2, val)
        c.setFont(font_b, lbl_size)
        c.drawString(right_x + 26, cur_y + bh / 2 - 2, lbl)
        c.restoreState()
        cur_y -= 5

    # Saving Throws
    saves_h = 92
    cur_y -= saves_h
    _draw_5e_box(c, right_x, cur_y, right_w, saves_h, "Saving Throws", fill=colors.white, cut=5)
    saves_map = mapping.get("saving_throws", {})
    save_checks = mapping.get("save_checks", {})
    sy = cur_y + saves_h - 13
    for ab_code, ab_title in [
        ("STR", "Strength"),
        ("DEX", "Dexterity"),
        ("CON", "Constitution"),
        ("INT", "Intelligence"),
        ("WIS", "Wisdom"),
        ("CHA", "Charisma"),
    ]:
        raw_save = field_data.get(saves_map.get(ab_code, ""))
        is_prof = field_data.get(save_checks.get(ab_code, "")) == "Yes"
        if raw_save not in (None, ""):
            s_val = str(raw_save)
        else:
            try:
                ab_mod = (int(raw_stats.get(ab_code, 10)) - 10) // 2
            except (TypeError, ValueError):
                ab_mod = 0
            tot_s = ab_mod + (pb_num if is_prof else 0)
            s_val = f"+{tot_s}" if tot_s >= 0 else str(tot_s)
        _draw_dot(c, right_x + 9, sy + 2.5, filled=is_prof, r=2.6)
        c.saveState()
        c.setFont(font_b, 6.8)
        c.setFillColor(INK)
        c.drawString(right_x + 16, sy, s_val)
        c.setStrokeColor(MUTED)
        c.setLineWidth(0.45)
        c.line(right_x + 15, sy - 1.5, right_x + 30, sy - 1.5)
        c.setFont(font, 6.8)
        c.drawString(right_x + 34, sy, ab_title)
        c.restoreState()
        sy -= 12.2
    cur_y -= 6

    # Skills
    skills_h = cur_y - stat_area_bot
    _draw_5e_box(c, right_x, stat_area_bot, right_w, skills_h, "Skills", fill=colors.white, cut=5)
    skills_map = mapping.get("skills", {})
    skill_checks = mapping.get("skill_checks", {})
    expert_skills = {str(s).strip().lower() for s in (char_data.get("skill_expertise") or [])}
    raw_prof_skills = set()
    for s in char_data.get("skill_proficiencies") or []:
        raw_prof_skills.add(str(s).strip().lower())
    profs_obj = char_data.get("proficiencies")
    if isinstance(profs_obj, dict):
        for s in profs_obj.get("skills") or []:
            raw_prof_skills.add(str(s).strip().lower())

    skill_display_order = [
        ("Acrobatics", "Acrobatics (Dex)"),
        ("Animal Handling", "Animal Handling (Wis)"),
        ("Arcana", "Arcana (Int)"),
        ("Athletics", "Athletics (Str)"),
        ("Deception", "Deception (Cha)"),
        ("History", "History (Int)"),
        ("Insight", "Insight (Wis)"),
        ("Intimidation", "Intimidation (Cha)"),
        ("Investigation", "Investigation (Int)"),
        ("Medicine", "Medicine (Wis)"),
        ("Nature", "Nature (Int)"),
        ("Perception", "Perception (Wis)"),
        ("Performance", "Performance (Cha)"),
        ("Persuasion", "Persuasion (Cha)"),
        ("Religion", "Religion (Int)"),
        ("Sleight of Hand", "Sleight of Hand (Dex)"),
        ("Stealth", "Stealth (Dex)"),
        ("Survival", "Survival (Wis)"),
    ]
    ky = stat_area_bot + skills_h - 12
    step = (skills_h - 22) / len(skill_display_order)
    for sk_key, sk_label in skill_display_order:
        sk_lower = sk_key.lower()
        is_expert = sk_lower in expert_skills
        is_prof = (
            field_data.get(skill_checks.get(sk_key, "")) == "Yes"
            or sk_lower in raw_prof_skills
            or is_expert
        )
        raw_sk = field_data.get(skills_map.get(sk_key, ""))
        if raw_sk not in (None, ""):
            sk_val = str(raw_sk)
        else:
            ab_code = _SKILL_ABILITY_MAP.get(sk_key, "DEX")
            try:
                ab_mod = (int(raw_stats.get(ab_code, 10)) - 10) // 2
            except (TypeError, ValueError):
                ab_mod = 0
            bonus = (2 * pb_num) if is_expert else (pb_num if is_prof else 0)
            tot_sk = ab_mod + bonus
            sk_val = f"+{tot_sk}" if tot_sk >= 0 else str(tot_sk)

        _draw_dot(c, right_x + 8, ky + 2.2, filled=is_prof, r=2.2, expertise=is_expert)
        c.saveState()
        c.setFont(font_b, 6.2)
        c.setFillColor(INK)
        c.drawString(right_x + 14, ky, sk_val)
        c.setStrokeColor(MUTED)
        c.setLineWidth(0.4)
        c.line(right_x + 13, ky - 1.2, right_x + 27, ky - 1.2)
        c.setFont(font, 6.2)
        c.drawString(right_x + 30, ky, sk_label)
        c.restoreState()
        ky -= step

    # Passive Perception
    pass_y = bot_y + prof_box_h + 6
    _draw_5e_box(
        c, c1_x + 14, pass_y + 2, col_w - 14, pass_h - 4, fill=colors.white, cut=4, double=False
    )
    pass_val = str(field_data.get("Passive", "") or "10")
    c.saveState()
    c.setFillColor(colors.white)
    c.setStrokeColor(INK)
    c.setLineWidth(1.0)
    c.drawPath(_chamfer_path(c, c1_x, pass_y, 24, pass_h, cut=6), stroke=1, fill=1)
    c.setFont(font_b, 9.2)
    c.setFillColor(INK)
    c.drawCentredString(c1_x + 12, pass_y + pass_h / 2 - 3.2, pass_val)
    c.setFont(font_b, 5.8)
    c.drawString(c1_x + 29, pass_y + pass_h / 2 - 2.2, "PASSIVE WISDOM (PERCEPTION)")
    c.restoreState()

    # Proficiencies & Languages
    blocks_map = mapping.get("blocks", {})
    _draw_5e_box(c, c1_x, bot_y, col_w, prof_box_h, "Other Proficiencies & Languages", cut=6)
    prof_text = str(field_data.get(blocks_map.get("Proficiencies and Languages", ""), "") or "")
    if prof_text:
        _draw_wrapped_lines(
            c,
            c1_x + 9,
            bot_y + prof_box_h - 14,
            bot_y + 13,
            col_w - 18,
            [prof_text],
            font=font,
            size=6.7,
            leading=9.0,
            truncate_indicator=True,
        )

    # ---------------- COLUMN 2 ----------------
    vitals_h = 200
    vitals_y = top_y - vitals_h
    c.saveState()
    c.setFillColor(PANEL_BG)
    c.drawPath(_chamfer_path(c, c2_x, vitals_y, col_w, vitals_h, cut=8), stroke=0, fill=1)
    c.restoreState()

    sub_w = (col_w - 20) / 3
    ac_val = str(field_data.get("AC", "") or "10")
    init_val = str(field_data.get("Initiative", "") or "+0")
    spd_val = str(field_data.get("Speed", "") or "30")
    _draw_shield(
        c, c2_x + 8 + sub_w / 2, vitals_y + vitals_h - 31, sub_w - 4, 48, "Armor Class", ac_val
    )
    for idx, (lbl, val) in enumerate([("Initiative", init_val), ("Speed", spd_val)], start=1):
        bx = c2_x + 8 + idx * (sub_w + 2)
        by = vitals_y + vitals_h - 54
        _draw_5e_box(c, bx, by, sub_w - 2, 46, lbl, fill=colors.white, cut=6, double=True)
        _draw_fit_string(
            c,
            bx + (sub_w - 2) / 2,
            by + 20,
            val,
            font=font_b,
            max_size=13.5,
            min_size=8.0,
            max_w=sub_w - 10,
            centered=True,
        )

    # HP Max / Current / Temp
    hp_max = str(field_data.get("HPMax", "") or "10")
    hp_curr = str(field_data.get("HPCurrent", "") or hp_max)
    hp_temp = str(field_data.get("HPTemp", "") or char_data.get("hp_temp") or "")
    hp_y = vitals_y + vitals_h - 110
    _draw_5e_box(c, c2_x + 8, hp_y, col_w - 16, 48, "Current Hit Points", fill=colors.white, cut=5)
    c.saveState()
    c.setFont(font, 6.2)
    c.setFillColor(MUTED)
    c.drawString(c2_x + 14, hp_y + 36, "Hit Point Maximum")
    c.setStrokeColor(MUTED)
    c.setLineWidth(0.45)
    c.line(c2_x + 80, hp_y + 34, c2_x + col_w - 16, hp_y + 34)
    c.restoreState()
    _draw_fit_string(
        c,
        c2_x + 82,
        hp_y + 36,
        hp_max,
        font=font_b,
        max_size=7.8,
        min_size=5.5,
        max_w=col_w - 98,
    )
    _draw_fit_string(
        c,
        c2_x + col_w / 2,
        hp_y + 15,
        hp_curr,
        font=font_b,
        max_size=15.5,
        min_size=9.0,
        max_w=col_w - 30,
        centered=True,
    )

    thp_y = hp_y - 36
    _draw_5e_box(
        c, c2_x + 8, thp_y, col_w - 16, 30, "Temporary Hit Points", fill=colors.white, cut=5
    )
    if hp_temp and hp_temp != "0":
        c.saveState()
        c.setFont(font_b, 11.0)
        c.setFillColor(INK)
        c.drawCentredString(c2_x + col_w / 2, thp_y + 13, hp_temp)
        c.restoreState()

    # Hit Dice & Death Saves
    is_companion = bool(char_data.get("_is_companion_sheet"))
    raw_hd_total = str(field_data.get("HDTotal", "") or "").strip()
    if raw_hd_total:
        hd_total = raw_hd_total
    elif is_companion:
        hd_total = ""
    else:
        hd_total = str(char_data.get("hit_dice") or "").strip()

    raw_hd_curr = str(field_data.get("HD", "") or "").strip()
    hd_curr = raw_hd_curr if raw_hd_curr else _compute_remaining_hit_dice(char_data, hd_total)

    hd_y = vitals_y + 8
    half_w = (col_w - 22) / 2
    _draw_5e_box(c, c2_x + 8, hd_y, half_w, 40, "Hit Dice", fill=colors.white, cut=5)
    c.saveState()
    c.setFont(font, 5.6)
    c.setFillColor(MUTED)
    c.drawString(c2_x + 12.5, hd_y + 29, "Total")
    c.setStrokeColor(MUTED)
    c.setLineWidth(0.45)
    c.line(c2_x + 31, hd_y + 27.5, c2_x + 8 + half_w - 5, hd_y + 27.5)
    c.restoreState()
    if hd_total:
        _draw_fit_string(
            c,
            c2_x + 33,
            hd_y + 29,
            hd_total,
            font=font_b,
            max_size=6.6,
            min_size=4.5,
            max_w=half_w - 30,
        )
    if hd_curr:
        _draw_fit_string(
            c,
            c2_x + 8 + half_w / 2,
            hd_y + 13.5,
            hd_curr,
            font=font_b,
            max_size=10.0,
            min_size=5.5,
            max_w=half_w - 10,
            centered=True,
        )

    ds_x = c2_x + 14 + half_w
    _draw_5e_box(c, ds_x, hd_y, half_w, 40, "Death Saves", fill=colors.white, cut=5)
    ds_obj = char_data.get("death_saves") or {}
    try:
        ds_succ = max(0, min(3, int(ds_obj.get("successes") or 0)))
    except (TypeError, ValueError):
        ds_succ = 0
    try:
        ds_fail = max(0, min(3, int(ds_obj.get("failures") or 0)))
    except (TypeError, ValueError):
        ds_fail = 0
    for row_i, (lbl, count) in enumerate([("SUCCESSES", ds_succ), ("FAILURES", ds_fail)]):
        ry = hd_y + 27 - row_i * 11
        c.saveState()
        c.setFont(font_b, 4.8)
        c.setFillColor(INK)
        c.drawString(ds_x + 6, ry, lbl)
        c.setStrokeColor(INK)
        c.setLineWidth(0.5)
        c.line(ds_x + 48, ry + 2, ds_x + 68, ry + 2)
        c.restoreState()
        for d_i in range(3):
            _draw_dot(c, ds_x + 48 + d_i * 10, ry + 2, filled=(d_i < count), r=2.7)

    # Attacks & Spellcasting
    atk_h = 188
    atk_y = vitals_y - 8 - atk_h
    _draw_5e_box(c, c2_x, atk_y, col_w, atk_h, "Attacks & Spellcasting", cut=6)
    c.saveState()
    c.setFont(font_b, 5.2)
    c.setFillColor(MUTED)
    c.drawString(c2_x + 9, atk_y + atk_h - 14, "NAME")
    c.drawString(c2_x + 86, atk_y + atk_h - 14, "ATK BONUS")
    c.drawString(c2_x + 124, atk_y + atk_h - 14, "DAMAGE / TYPE")
    c.restoreState()

    weapon_mappings = mapping.get("weapons", [])
    wy = atk_y + atk_h - 28
    for w_map in weapon_mappings[:3]:
        wn = str(field_data.get(w_map["name"], "") or "")
        wa = str(field_data.get(w_map["atk"], "") or "")
        wd = str(field_data.get(w_map["dmg"], "") or "")
        c.saveState()
        c.setFillColor(SOFT_BG)
        c.drawPath(_chamfer_path(c, c2_x + 8, wy - 3, 74, 13, cut=2.5), stroke=0, fill=1)
        c.drawPath(_chamfer_path(c, c2_x + 85, wy - 3, 34, 13, cut=2.5), stroke=0, fill=1)
        c.drawPath(_chamfer_path(c, c2_x + 122, wy - 3, col_w - 130, 13, cut=2.5), stroke=0, fill=1)
        c.restoreState()
        if wn:
            _draw_fit_string(
                c, c2_x + 11, wy, wn, font=font_b, max_size=6.7, min_size=5.0, max_w=68
            )
        if wa:
            _draw_fit_string(
                c,
                c2_x + 102,
                wy,
                wa,
                font=font_b,
                max_size=6.7,
                min_size=5.0,
                max_w=30,
                centered=True,
            )
        if wd:
            _draw_fit_string(
                c, c2_x + 125, wy, wd, font=font, max_size=6.4, min_size=4.8, max_w=col_w - 136
            )
        wy -= 17

    atk_notes = str(field_data.get("AttacksSpellcasting", "") or "")
    if atk_notes:
        _draw_wrapped_lines(
            c,
            c2_x + 9,
            wy - 3,
            atk_y + 13,
            col_w - 18,
            [atk_notes],
            font=font,
            size=6.5,
            leading=8.6,
            truncate_indicator=True,
        )

    # Equipment + Coin Tags
    eq_h = atk_y - 8 - bot_y
    _draw_5e_box(c, c2_x, bot_y, col_w, eq_h, "Equipment", cut=6)
    cy = bot_y + eq_h - 24
    for coin_lbl in ("CP", "SP", "EP", "GP", "PP"):
        coin_val = str(field_data.get(coin_lbl, "") or "0")
        _draw_coin_tag(c, c2_x - 2, cy, 38, 17, coin_lbl, coin_val)
        cy -= 21
    eq_text = str(field_data.get(blocks_map.get("Equipment", ""), "") or "")
    if eq_text:
        _draw_wrapped_lines(
            c,
            c2_x + 44,
            bot_y + eq_h - 14,
            bot_y + 13,
            col_w - 52,
            [eq_text],
            font=font,
            size=6.7,
            leading=9.2,
            truncate_indicator=True,
        )

    # ---------------- COLUMN 3 ----------------
    pers_h = 192
    pers_y = top_y - pers_h
    c.saveState()
    c.setFillColor(PANEL_BG)
    c.drawPath(_chamfer_path(c, c3_x, pers_y, col_w, pers_h, cut=8), stroke=0, fill=1)
    c.restoreState()

    pers_map = mapping.get("personality", {})
    rev_pers = {v: k for k, v in pers_map.items()}
    p_boxes = [
        ("Personality Traits", field_data.get(rev_pers.get("personality_traits", ""), "")),
        ("Ideals", field_data.get(rev_pers.get("ideals", ""), "")),
        ("Bonds", field_data.get(rev_pers.get("bonds", ""), "")),
        ("Flaws", field_data.get(rev_pers.get("flaws", ""), "")),
    ]
    pb_h = (pers_h - 20) / 4
    for idx, (plbl, ptxt) in enumerate(p_boxes):
        py = pers_y + pers_h - 8 - (idx + 1) * pb_h - idx * 2
        _draw_5e_box(
            c, c3_x + 6, py, col_w - 12, pb_h, plbl, fill=colors.white, cut=4, double=False
        )
        if ptxt:
            _draw_wrapped_lines(
                c,
                c3_x + 11,
                py + pb_h - 11,
                py + 11,
                col_w - 22,
                [str(ptxt)],
                font=font,
                size=6.3,
                leading=8.0,
                truncate_indicator=True,
            )

    feat_h = pers_y - 8 - bot_y
    _draw_5e_box(c, c3_x, bot_y, col_w, feat_h, "Features & Traits", cut=6)
    p1_feats = str(field_data.get(blocks_map.get("Features and Traits", ""), "") or "")
    p2_feats = str(field_data.get(blocks_map.get("Additional Features and Traits", ""), "") or "")
    # Combine both into a clean flowing list (stripping the static "(Continued on Page 2...)" marker
    # and trailing empty lines so there is no double blank gap at the splice).
    clean_p1_lines = [ln for ln in p1_feats.splitlines() if "Continued on Page 2" not in ln]
    while clean_p1_lines and not clean_p1_lines[-1].strip():
        clean_p1_lines.pop()
    clean_p2_lines = p2_feats.splitlines()
    while clean_p2_lines and not clean_p2_lines[0].strip():
        clean_p2_lines.pop(0)
    all_feat_lines = clean_p1_lines + ([""] + clean_p2_lines if clean_p2_lines else [])
    overflow_lines = _draw_wrapped_lines(
        c,
        c3_x + 9,
        bot_y + feat_h - 14,
        bot_y + 13,
        col_w - 18,
        all_feat_lines,
        font=font,
        size=6.5,
        leading=8.5,
    )
    return overflow_lines


def _build_page2(
    c: canvas.Canvas,
    char_data: dict[str, Any],
    field_data: dict[str, str],
    overflow_features: list[str],
    portrait_stream: io.BytesIO | None,
) -> list[str]:
    font, _, _ = _resolve_fonts()
    char_name = str(field_data.get("CharacterName 2", "") or char_data.get("char_name") or "Hero")
    top_y = _draw_banner(
        c,
        char_name,
        [
            ("Age", str(char_data.get("age") or "")),
            ("Height", str(char_data.get("height") or "")),
            ("Weight", str(char_data.get("weight") or "")),
            ("Eyes", str(char_data.get("eyes") or "")),
            ("Skin", str(char_data.get("skin") or "")),
            ("Hair", str(char_data.get("hair") or "")),
        ],
    )
    col_gap = 9
    col_w = (PAGE_W - 2 * MARGIN - 2 * col_gap) / 3
    c1_x = MARGIN
    c2_x = MARGIN + col_w + col_gap
    bot_y = MARGIN

    # Appearance / Portrait frame
    app_h = 220
    app_y = top_y - app_h
    _draw_5e_box(c, c1_x, app_y, col_w, app_h, "Character Appearance", fill=SOFT_BG, cut=7)
    portrait_drawn = False
    if portrait_stream is not None:
        try:
            portrait_stream.seek(0)
            c.drawImage(
                ImageReader(portrait_stream),
                c1_x + 8,
                app_y + 16,
                width=col_w - 16,
                height=app_h - 26,
                preserveAspectRatio=True,
                anchor="c",
                mask="auto",
            )
            portrait_drawn = True
        except Exception as exc:
            logger.warning(f"Failed to render portrait stream on vector sheet: {exc}")
    if not portrait_drawn:
        c.saveState()
        c.setFont(font, 7.5)
        c.setFillColor(MUTED)
        c.drawCentredString(c1_x + col_w / 2, app_y + app_h / 2, "[Character Portrait]")
        c.restoreState()

    # Backstory
    back_h = top_y - app_h - 8 - bot_y
    _draw_5e_box(c, c1_x, bot_y, col_w, back_h, "Character Backstory", cut=7)
    backstory = str(char_data.get("backstory") or "").strip()
    if backstory:
        _draw_wrapped_lines(
            c,
            c1_x + 9,
            bot_y + back_h - 14,
            bot_y + 13,
            col_w - 18,
            [backstory],
            font=font,
            size=6.8,
            leading=9.2,
            truncate_indicator=True,
        )

    # Allies & Organizations
    allies_h = 220
    _draw_5e_box(
        c, c2_x, top_y - allies_h, col_w * 2 + col_gap, allies_h, "Allies & Organizations", cut=7
    )
    _draw_5e_box(
        c,
        c2_x + col_w + 8,
        top_y - allies_h + 18,
        col_w - 12,
        allies_h - 32,
        "Faction / Symbol",
        fill=SOFT_BG,
        cut=6,
    )
    allies_text = str(field_data.get("Allies", "") or "").strip()
    if allies_text:
        _draw_wrapped_lines(
            c,
            c2_x + 9,
            top_y - 14,
            top_y - allies_h + 14,
            col_w - 14,
            [allies_text],
            font=font,
            size=6.8,
            leading=9.2,
            truncate_indicator=True,
        )

    # Additional Features & Traits (overflow from Page 1, reflowed across full 2-column width)
    treasure_h = 115
    add_y = bot_y + treasure_h + 8
    add_h = top_y - allies_h - 8 - add_y
    _draw_5e_box(c, c2_x, add_y, col_w * 2 + col_gap, add_h, "Additional Features & Traits", cut=7)
    rem_overflow: list[str] = []
    if overflow_features:
        rem_overflow = _draw_wrapped_lines(
            c,
            c2_x + 9,
            add_y + add_h - 14,
            add_y + 13,
            col_w * 2 + col_gap - 18,
            overflow_features,
            font=font,
            size=6.7,
            leading=8.8,
        )

    _draw_5e_box(c, c2_x, bot_y, col_w * 2 + col_gap, treasure_h, "Treasure", cut=7)
    treasure_txt = str(char_data.get("treasure") or "").strip()
    if treasure_txt:
        _draw_wrapped_lines(
            c,
            c2_x + 9,
            bot_y + treasure_h - 14,
            bot_y + 13,
            col_w * 2 + col_gap - 18,
            [treasure_txt],
            font=font,
            size=6.8,
            leading=9.2,
            truncate_indicator=True,
        )
    return rem_overflow


def _build_overflow_pages(
    c: canvas.Canvas,
    char_data: dict[str, Any],
    field_data: dict[str, str],
    lines: list[str],
) -> None:
    font, _, _ = _resolve_fonts()
    char_name = str(char_data.get("char_name") or "Character")
    edition_str = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )
    is_2024 = "2024" in edition_str
    class_level_str = _format_class_level_banner(char_data, field_data)
    fmt_label = "Clean Vector 5.5e (2024)" if is_2024 else "Clean Vector 5e"

    remaining = list(lines)
    cont_num = 1
    while remaining and cont_num <= MAX_OVERFLOW_PAGES:
        c.showPage()
        top_y = _draw_banner(
            c,
            f"{char_name} (Cont. {cont_num})",
            [
                ("Section", "Additional Features & Traits"),
                ("Continuation", f"Page +{cont_num}"),
                ("Format", fmt_label),
                ("Class & Level", class_level_str),
                ("Edition", edition_str),
                ("Sheet", "Overflow Continuation"),
            ],
        )
        col_gap = 10
        col_w = (PAGE_W - 2 * MARGIN - col_gap) / 2
        box_h = top_y - MARGIN
        _draw_5e_box(c, MARGIN, MARGIN, col_w, box_h, "Features & Traits (Continued)", cut=7)
        remaining = _draw_wrapped_lines(
            c,
            MARGIN + 10,
            top_y - 14,
            MARGIN + 14,
            col_w - 20,
            remaining,
            font=font,
            size=6.8,
            leading=9.0,
        )
        if remaining:
            _draw_5e_box(
                c,
                MARGIN + col_w + col_gap,
                MARGIN,
                col_w,
                box_h,
                "Features & Traits (Continued)",
                cut=7,
            )
            is_last_page = cont_num == MAX_OVERFLOW_PAGES
            remaining = _draw_wrapped_lines(
                c,
                MARGIN + col_w + col_gap + 10,
                top_y - 14,
                MARGIN + (24 if is_last_page else 14),
                col_w - 20,
                remaining,
                font=font,
                size=6.8,
                leading=9.0,
            )
            if is_last_page and remaining:
                c.saveState()
                c.setFont(font, 6.2)
                c.setFillColor(MUTED)
                c.drawString(
                    MARGIN + col_w + col_gap + 10,
                    MARGIN + 14,
                    "(Additional features truncated — sheet limit reached)",
                )
                c.restoreState()
                break
        cont_num += 1


def _extract_pact_slots_by_level(spell_slots: dict[str, Any]) -> dict[int, tuple[int, int]]:
    """Return {slot_level: (remaining, maximum)} for Warlock Pact Magic slots."""
    pact_by_level: dict[int, tuple[int, int]] = {}
    if not isinstance(spell_slots, dict):
        return pact_by_level

    pact_obj = spell_slots.get("pact")
    if isinstance(pact_obj, dict):
        try:
            p_max = int(pact_obj.get("max") or pact_obj.get("total") or 0)
            p_used = int(pact_obj.get("used") or 0)
            p_lvl = int(pact_obj.get("level") or pact_obj.get("slot_level") or 0)
        except (TypeError, ValueError):
            p_max, p_used, p_lvl = 0, 0, 0
        if p_max > 0 and 1 <= p_lvl <= 9:
            pact_by_level[p_lvl] = (max(0, p_max - p_used), p_max)

    for lvl in range(1, 10):
        tier_obj = spell_slots.get(f"level_{lvl}") or spell_slots.get(str(lvl))
        if isinstance(tier_obj, dict) and tier_obj.get("pact_max"):
            try:
                p_max = int(tier_obj.get("pact_max") or 0)
                p_used = int(tier_obj.get("pact_used") or 0)
            except (TypeError, ValueError):
                continue
            if p_max > 0 and lvl not in pact_by_level:
                pact_by_level[lvl] = (max(0, p_max - p_used), p_max)

    return pact_by_level


def _build_page3_spells(
    c: canvas.Canvas,
    char_data: dict[str, Any],
    field_data: dict[str, str],
    mapping: dict[str, Any],
) -> None:
    font, font_b, _ = _resolve_fonts()
    spellcasting = mapping.get("spellcasting", {})
    caster_cls = str(
        field_data.get(spellcasting.get("class", ""), "") or char_data.get("char_class") or ""
    )
    spell_ab = str(field_data.get(spellcasting.get("ability", ""), "") or "—")
    spell_dc = str(field_data.get(spellcasting.get("dc", ""), "") or "—")
    spell_atk = str(field_data.get(spellcasting.get("bonus", ""), "") or "—")
    char_name = str(char_data.get("char_name") or "Hero")
    edition = str(
        char_data.get("dnd_edition") or char_data.get("ruleset_version") or "2014 Edition"
    )

    top_y = _draw_banner(
        c,
        f"{caster_cls} ({char_name})" if caster_cls else char_name,
        [
            ("Spellcasting Ability", spell_ab),
            ("Spell Save DC", spell_dc),
            ("Spell Attack Bonus", spell_atk),
            ("Edition", edition),
            ("Casting Class", caster_cls or "—"),
            ("Sheet", "Spellcasting"),
        ],
        name_label="Spellcasting Class & Character",
    )

    spell_mapping = mapping.get("spells", {})
    spell_checks = mapping.get("spell_checks", {})
    slot_totals = mapping.get("slot_totals", {})
    spell_slots = (
        char_data.get("spell_slots") if isinstance(char_data.get("spell_slots"), dict) else {}
    )
    pact_by_level = _extract_pact_slots_by_level(spell_slots)
    raw_spells = char_data.get("spells") if isinstance(char_data.get("spells"), dict) else {}
    prepared_set = {
        str(s).strip().lower() for s in (char_data.get("prepared_spells") or []) if str(s).strip()
    }

    def _collect_tier(
        lvl_key: str, lvl_num: int, title: str
    ) -> tuple[str, str | None, list[tuple[str, bool | None]]]:
        slots_txt = None
        if lvl_num > 0:
            tot_val = 0
            rem_val = 0
            tier_slot = spell_slots.get(lvl_key) or spell_slots.get(str(lvl_num))
            if isinstance(tier_slot, dict):
                try:
                    tot_val = int(tier_slot.get("max") or tier_slot.get("total") or 0)
                    used_val = int(tier_slot.get("used") or 0)
                    rem_val = max(0, tot_val - used_val)
                except (TypeError, ValueError):
                    tot_val, rem_val = 0, 0
            if tot_val == 0:
                tot_field = slot_totals.get(lvl_key, "")
                rem_field = tot_field.replace("SlotsTotal", "SlotsRemaining") if tot_field else ""
                try:
                    tot_val = int(str(field_data.get(tot_field, "") or "0").strip())
                    rem_raw = str(field_data.get(rem_field, "") or "").strip()
                    rem_val = int(rem_raw) if rem_raw else tot_val
                except ValueError:
                    tot_val, rem_val = 0, 0

            pact_tuple = pact_by_level.get(lvl_num)
            if tot_val > 0 and pact_tuple:
                p_rem, p_max = pact_tuple
                slots_txt = f"SLOTS: {rem_val}/{tot_val} (+{p_rem}/{p_max} PACT)"
            elif tot_val > 0:
                slots_txt = f"SLOTS: {rem_val} / {tot_val}"
            elif pact_tuple:
                p_rem, p_max = pact_tuple
                slots_txt = f"PACT: {p_rem} / {p_max}"

        # Read directly from char_data["spells"] so large spellbooks are never silently truncated
        # by legacy AcroForm field counts, falling back to field_data when char_data lacks entries.
        sp_items: list[tuple[str, bool | None]] = []
        tier_raw = raw_spells.get(lvl_key)
        if tier_raw is None and lvl_num > 0:
            tier_raw = raw_spells.get(str(lvl_num))
        elif tier_raw is None and lvl_num == 0:
            tier_raw = raw_spells.get("0")

        if isinstance(tier_raw, list) and tier_raw:
            for item in tier_raw:
                if isinstance(item, dict):
                    sp_name = str(item.get("name") or "").strip()
                    explicit_prep = item.get("prepared")
                else:
                    sp_name = str(item or "").strip()
                    explicit_prep = None
                if not sp_name:
                    continue
                if lvl_num == 0:
                    sp_items.append((sp_name, None))
                else:
                    if explicit_prep is not None:
                        is_prep = bool(explicit_prep)
                    elif prepared_set:
                        is_prep = sp_name.lower() in prepared_set
                    else:
                        is_prep = True
                    sp_items.append((sp_name, is_prep))
        else:
            for pdf_key in spell_mapping.get(lvl_key, []):
                sp_name = str(field_data.get(pdf_key, "") or "").strip()
                if sp_name:
                    if lvl_num == 0:
                        sp_items.append((sp_name, None))
                    else:
                        cb_key = spell_checks.get(pdf_key, "")
                        is_prep = field_data.get(cb_key) == "Yes" if cb_key else True
                        sp_items.append((sp_name, is_prep))

        return title, slots_txt, sp_items

    col_specs = [
        [
            _collect_tier("cantrips", 0, "Cantrips (0)"),
            _collect_tier("level_1", 1, "1st Level"),
            _collect_tier("level_2", 2, "2nd Level"),
        ],
        [
            _collect_tier("level_3", 3, "3rd Level"),
            _collect_tier("level_4", 4, "4th Level"),
            _collect_tier("level_5", 5, "5th Level"),
        ],
        [
            _collect_tier("level_6", 6, "6th Level"),
            _collect_tier("level_7", 7, "7th Level"),
            _collect_tier("level_8", 8, "8th Level"),
            _collect_tier("level_9", 9, "9th Level"),
        ],
    ]

    col_gap = 9
    col_w = (PAGE_W - 2 * MARGIN - 2 * col_gap) / 3
    cols_x = [MARGIN, MARGIN + col_w + col_gap, MARGIN + 2 * (col_w + col_gap)]

    for col_idx, blocks in enumerate(col_specs):
        cx = cols_x[col_idx]
        y = top_y
        each_h = (top_y - MARGIN - (len(blocks) - 1) * 8) / len(blocks)
        for title, slots_txt, sp_items in blocks:
            y0 = y - each_h
            _draw_5e_box(c, cx, y0, col_w, each_h, fill=colors.white, cut=6)
            c.saveState()
            c.setFillColor(PANEL_BG)
            c.drawPath(_chamfer_path(c, cx + 3, y - 19, col_w - 6, 16, cut=3), stroke=0, fill=1)
            c.setFont(font_b, 6.6)
            c.setFillColor(INK)
            c.drawString(cx + 8, y - 14, title.upper())
            c.restoreState()
            if slots_txt:
                _draw_fit_string(
                    c,
                    cx + col_w - 8,
                    y - 14,
                    slots_txt,
                    font=font_b,
                    max_size=6.2,
                    min_size=4.6,
                    max_w=col_w - 72,
                    right_aligned=True,
                )

            sy = y - 30
            max_rows = max(1, int((each_h - 32) // 13))
            for sp_name, is_prep in sp_items[:max_rows]:
                if is_prep is not None:
                    _draw_dot(c, cx + 11, sy + 2.2, filled=is_prep, r=2.2)
                    text_x = cx + 19
                    line_x = cx + 18
                    max_name_w = col_w - 28
                else:
                    text_x = cx + 10
                    line_x = cx + 10
                    max_name_w = col_w - 19
                _draw_fit_string(
                    c, text_x, sy, sp_name, font=font, max_size=7.2, min_size=5.4, max_w=max_name_w
                )
                c.saveState()
                c.setStrokeColor(MUTED)
                c.setLineWidth(0.35)
                c.line(line_x, sy - 2, cx + col_w - 9, sy - 2)
                c.restoreState()
                sy -= 13
            if len(sp_items) > max_rows:
                c.saveState()
                c.setFont(font, 5.8)
                c.setFillColor(MUTED)
                c.drawString(cx + 10, y0 + 5, f"+ {len(sp_items) - max_rows} more prepared/known")
                c.restoreState()
            y = y0 - 8


def render_vector_character_sheet(
    char_data: dict[str, Any],
    field_data: dict[str, str],
    mapping: dict[str, Any],
    *,
    has_page3_content: bool,
    portrait_stream: io.BytesIO | None = None,
) -> bytes:
    """Render a clean vector 5e/2024 PDF sheet directly into bytes via ReportLab."""
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=letter)
    c.setTitle(f"{char_data.get('char_name', 'Character')} — Phyrexian Forge Sheet")

    overflow_features = _build_page1(c, char_data, field_data, mapping)
    c.showPage()

    rem_overflow = _build_page2(c, char_data, field_data, overflow_features, portrait_stream)
    if rem_overflow:
        _build_overflow_pages(c, char_data, field_data, rem_overflow)

    if has_page3_content:
        c.showPage()
        _build_page3_spells(c, char_data, field_data, mapping)

    c.showPage()
    c.save()
    return buf.getvalue()
