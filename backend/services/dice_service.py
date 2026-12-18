import logging
import random
import re
from typing import Any, Dict

logger = logging.getLogger("DnDAssistant.DiceService")


def rebuild_damage_formula(damage_dice: str, damage_bonus: str) -> str:
    """Reconstructs a clean damage formula string from dice and bonus inputs."""
    damage_dice = (damage_dice or "1d4").strip()
    damage_bonus = (damage_bonus or "+0").strip()

    # Match 1d8, 2d6, or just d20
    dice_match = re.match(r"^\s*(\d*d\d+)", damage_dice, re.I)
    if not dice_match:
        # If it doesn't look like dice at all, just return it combined
        if damage_bonus in ["+0", "0", ""]:
            return damage_dice
        connector = " + " if not damage_bonus.startswith(("-", "+")) else " "
        return f"{damage_dice}{connector}{damage_bonus}".strip()

    dice_part = dice_match.group(1)
    # Strip any inline numeric bonus baked before the damage type without eating extra dice (e.g. +1d4).
    rest = re.sub(
        r"^\s*(?:[+-]\s*\d+(?!\s*d\d)\s*)+",
        "",
        damage_dice[dice_match.end() :],
        flags=re.I,
    )
    type_str = rest.replace("+", "").replace("-", "").strip()

    clean_bonus = damage_bonus.replace(" ", "")
    is_simple_bonus = re.match(r"^[+-]?\d+$", clean_bonus)

    if is_simple_bonus:
        try:
            bonus_val = int(clean_bonus)
        except ValueError:
            bonus_val = 0

        if bonus_val > 0:
            return f"{dice_part} + {bonus_val} {type_str}".strip()
        elif bonus_val < 0:
            return f"{dice_part} - {abs(bonus_val)} {type_str}".strip()
        else:
            return f"{dice_part} {type_str}".strip()
    else:
        if damage_bonus in ["+0", "0", ""]:
            return f"{dice_part} {type_str}".strip()
        connector = " + " if not damage_bonus.startswith(("-", "+")) else " "
        return f"{dice_part}{connector}{damage_bonus} {type_str}".strip()


def roll_dice(die_str: str, advantage: bool = False, disadvantage: bool = False) -> Dict[str, Any]:
    """
    Parses and rolls dice notation (e.g. '1d20+5', '2d6-1', 'd8', '2d6 + 1d4 + 3').
    Returns a dictionary with raw rolls, modifier, and total result.
    """
    raw_str = (die_str or "1d20").lower().strip()
    dice_matches = list(re.finditer(r"([+-]?)\s*(\d*)d(\d+)", raw_str))

    d20_kept: int | None = None
    if not dice_matches:
        logger.warning(f"Invalid dice expression '{die_str}', defaulting to 1d20.")
        num_dice, sides, modifier = 1, 20, 0
        total_dice_count = 1
        raw_val = random.randint(1, 20)
        rolls = [raw_val]
        d20_kept = raw_val
    else:
        first_num_dice = int(dice_matches[0].group(2)) if dice_matches[0].group(2) else 1
        sides = int(dice_matches[0].group(3))
        if first_num_dice > 100 or sides > 1000 or sides < 1:
            raise ValueError("Dice expression exceeds safe limits (max 100 dice, 1-1000 sides).")
        total_dice_count = 0

        if advantage and disadvantage:
            advantage = False
            disadvantage = False

        # Detect if there is a single positive 1d20 term (works for both `1d20+5` and `1d20+1d4+5`)
        d20_term_indices = [i for i, m in enumerate(dice_matches) if int(m.group(3)) == 20]
        single_pos_d20_idx = -1
        if len(d20_term_indices) == 1:
            idx0 = d20_term_indices[0]
            m0 = dice_matches[idx0]
            n0 = int(m0.group(2)) if m0.group(2) else 1
            if m0.group(1) != "-" and n0 == 1:
                single_pos_d20_idx = idx0

        rolls = []
        raw_val = 0
        for idx, m in enumerate(dice_matches):
            sign = -1 if m.group(1) == "-" else 1
            n = int(m.group(2)) if m.group(2) else 1
            s = int(m.group(3))
            if n > 100 or s > 1000 or s < 1 or total_dice_count + n > 200:
                raise ValueError(
                    "Dice expression exceeds safe limits (max 100 dice per term, 200 total, 1-1000 sides)."
                )
            total_dice_count += n
            if idx == single_pos_d20_idx and (advantage or disadvantage):
                roll1 = random.randint(1, 20)
                roll2 = random.randint(1, 20)
                rolls.extend([roll1, roll2])
                kept = max(roll1, roll2) if advantage and not disadvantage else min(roll1, roll2)
                raw_val += kept
                d20_kept = kept
            else:
                term_sum = 0
                for _ in range(n):
                    r = random.randint(1, s)
                    rolls.append(r)
                    term_sum += r
                if idx == single_pos_d20_idx:
                    d20_kept = term_sum
                raw_val += sign * term_sum

        # Extract standalone modifiers
        remaining = re.sub(r"([+-]?)\s*(\d*)d(\d+)", "", raw_str)
        mod_matches = re.findall(r"([+-]?\s*\d+)", remaining)
        modifier = 0
        for mod_str in mod_matches:
            mod_clean = mod_str.replace(" ", "")
            if mod_clean:
                try:
                    modifier += int(mod_clean)
                except ValueError:
                    pass

        is_compound = len(dice_matches) > 1
        num_dice = total_dice_count if is_compound else first_num_dice

    total = raw_val + modifier

    return {
        "expression": die_str,
        "num_dice": num_dice,
        "sides": sides,
        "modifier": modifier,
        "rolls": rolls,
        "raw_result": raw_val,
        "total": total,
        "is_nat20": d20_kept == 20,
        "is_nat1": d20_kept == 1,
    }
