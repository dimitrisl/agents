import { Injectable } from '@angular/core';

export type RollMode = 'normal' | 'advantage' | 'disadvantage';

export interface DiceRoll {
  /** Human readable form, e.g. `1d20 (17) +5`. */
  expression: string;
  numDice: number;
  sides: number;
  modifier: number;
  /** Every die that was actually thrown — both d20s under advantage/disadvantage. */
  rolls: number[];
  /** The value that counts: the kept d20, or the sum of the dice. */
  raw: number;
  total: number;
  /** The mode that was actually applied, not the one that was asked for. */
  mode: RollMode;
  isNat20: boolean;
  isNat1: boolean;
}

export interface RollOptions {
  sides: number;
  numDice?: number;
  modifier?: number;
  mode?: RollMode;
  minD20?: number;
}

/** One named line of a damage roll — the weapon, then every rider stacked on it. */
export interface DamagePart {
  label: string;
  /** `1d8+4 slashing`, `5d6`, `+2` — whatever shape the sheet or the rules gave us. */
  notation: string;
  /** Set for dice a critical hit must not double, such as Brutal Critical's own dice. */
  noCrit?: boolean;
  /** The target may save for half against this part (carried through to the result). */
  saveHalf?: { dc?: string };
}

export interface DamagePartResult {
  label: string;
  numDice: number;
  sides: number;
  rolls: number[];
  modifier: number;
  total: number;
  saveHalf?: { dc?: string };
}

export interface DamageRoll {
  parts: DamagePartResult[];
  /** `Longsword 1d8 (5) +4 + Sneak Attack 5d6 (18)`. */
  expression: string;
  /** Every die thrown, in part order. */
  rolls: number[];
  total: number;
  crit: boolean;
}

/** Mirrors the backend parser in `backend/services/dice_service.py`. */
const NOTATION = /^(\d*)d(\d+)([+-]\d+)?$/;

/**
 * Lenient form of the above. Weapons arrive from the backend as `1d8 + 4 slashing`
 * (see `rebuild_damage_formula`), so the trailing damage type and the spaces have
 * to survive parsing, and several modifiers may be chained.
 */
const LOOSE_NOTATION = /^(\d*)d(\d+)((?:[+-]\d+)*)/;
const FLAT_NOTATION = /^([+-]?\d+)/;

/**
 * Every die in the app is thrown here.
 *
 * Keeping this in one place is what stops the rules from drifting apart: before
 * this service the player sheet honoured advantage while the DM screen and the
 * quick roller silently ignored it.
 */
@Injectable({ providedIn: 'root' })
export class DiceService {
  /**
   * A single uniform die in `1..sides` — the only source of randomness for dice
   * in the client. Swap the generator here and every roll follows.
   */
  rollDie(sides: number): number {
    const safeSides = Math.max(1, Math.trunc(Number(sides) || 1));
    return Math.floor(Math.random() * safeSides) + 1;
  }

  roll({ sides, numDice = 1, modifier = 0, mode = 'normal', minD20 }: RollOptions): DiceRoll {
    const safeSides = Math.max(1, Math.min(1000, Math.trunc(Number(sides) || 1)));
    const safeNumDice = Math.max(1, Math.min(100, Math.trunc(Number(numDice) || 1)));
    // Advantage is a d20 mechanic: it has no meaning on 2d6, so it is dropped
    // rather than silently applied to the wrong thing.
    const modeApplies = mode !== 'normal' && safeSides === 20 && safeNumDice === 1;
    const effectiveMode: RollMode = modeApplies ? mode : 'normal';

    let rolls: number[];
    let raw: number;

    if (modeApplies) {
      rolls = [this.rollDie(20), this.rollDie(20)];
      raw = mode === 'advantage' ? Math.max(...rolls) : Math.min(...rolls);
    } else {
      rolls = Array.from({ length: safeNumDice }, () => this.rollDie(safeSides));
      raw = rolls.reduce((sum, value) => sum + value, 0);
    }

    if (safeSides === 20 && safeNumDice === 1 && minD20 && minD20 > 1 && raw < minD20) {
      raw = Math.min(20, minD20);
    }

    return {
      expression: this.format(safeNumDice, safeSides, raw, modifier),
      numDice: safeNumDice,
      sides: safeSides,
      modifier,
      rolls,
      raw,
      total: raw + modifier,
      mode: effectiveMode,
      isNat20: safeSides === 20 && safeNumDice === 1 && raw === 20,
      isNat1: safeSides === 20 && safeNumDice === 1 && raw === 1,
    };
  }

  /** Convenience for the most common roll in the game. */
  rollD20(modifier = 0, mode: RollMode = 'normal', minD20?: number): DiceRoll {
    return this.roll({ sides: 20, numDice: 1, modifier, mode, minD20 });
  }

  /** Rolls single or compound dice notation (`2d6+1`, `d8`, `2d6 + 1d4 + 3`, `1d20 + 1d4 + 5`). Falls back to 1d20 like the backend. */
  rollNotation(notation: string, mode: RollMode = 'normal'): DiceRoll {
    const clean = (notation || '1d20').toLowerCase().trim().replace(/\s+/g, '');
    const match = NOTATION.exec(clean);

    if (match) {
      return this.roll({
        numDice: match[1] ? parseInt(match[1], 10) : 1,
        sides: parseInt(match[2], 10),
        modifier: match[3] ? parseInt(match[3], 10) : 0,
        mode,
      });
    }

    // Compound notation parser (e.g. `2d6+1d4+3` or `1d20+1d4+5`)
    const termRegex = /([+-]?)(\d*)d(\d+)/g;
    const terms: { sign: 1 | -1; numDice: number; sides: number }[] = [];
    let m: RegExpExecArray | null;
    while ((m = termRegex.exec(clean)) !== null) {
      const sign: 1 | -1 = m[1] === '-' ? -1 : 1;
      const numDice = Math.max(1, Math.min(100, m[2] ? parseInt(m[2], 10) : 1));
      const sides = Math.max(1, Math.min(1000, parseInt(m[3], 10)));
      terms.push({ sign, numDice, sides });
    }

    if (terms.length === 0) {
      return this.roll({ sides: 20, numDice: 1, modifier: 0, mode });
    }

    const stripped = clean.replace(/([+-]?)(\d*)d(\d+)/g, '');
    let modifier = 0;
    const modRegex = /[+-]?\d+/g;
    let mm: RegExpExecArray | null;
    while ((mm = modRegex.exec(stripped)) !== null) {
      modifier += parseInt(mm[0], 10) || 0;
    }

    // Identify if there is exactly one positive 1d20 term (for Adv/Dis & Nat 20/1 detection)
    const d20Indices = terms
      .map((t, idx) => (t.sides === 20 ? idx : -1))
      .filter((idx) => idx >= 0);
    const singlePositiveD20Idx =
      d20Indices.length === 1 && terms[d20Indices[0]].sign === 1 && terms[d20Indices[0]].numDice === 1
        ? d20Indices[0]
        : -1;

    const allRolls: number[] = [];
    let raw = 0;
    let totalNumDice = 0;
    let d20Kept: number | null = null;
    let effectiveMode: RollMode = 'normal';
    const exprParts: string[] = [];

    terms.forEach((t, idx) => {
      totalNumDice += t.numDice;
      const signPrefix = idx === 0 ? (t.sign < 0 ? '-' : '') : t.sign < 0 ? ' - ' : ' + ';
      if (idx === singlePositiveD20Idx && mode !== 'normal') {
        effectiveMode = mode;
        const r1 = this.rollDie(20);
        const r2 = this.rollDie(20);
        const kept = mode === 'advantage' ? Math.max(r1, r2) : Math.min(r1, r2);
        allRolls.push(r1, r2);
        raw += kept;
        d20Kept = kept;
        exprParts.push(`${signPrefix}1d20 (${kept})`);
      } else {
        let termSum = 0;
        for (let i = 0; i < t.numDice; i++) {
          const r = this.rollDie(t.sides);
          allRolls.push(r);
          termSum += r;
        }
        if (idx === singlePositiveD20Idx) {
          d20Kept = termSum;
        }
        raw += t.sign * termSum;
        exprParts.push(`${signPrefix}${t.numDice}d${t.sides} (${termSum})`);
      }
    });

    const modText = modifier === 0 ? '' : modifier > 0 ? ` +${modifier}` : ` ${modifier}`;
    return {
      expression: `${exprParts.join('')}${modText}`,
      numDice: totalNumDice,
      sides: terms[0].sides,
      modifier,
      rolls: allRolls,
      raw,
      total: raw + modifier,
      mode: effectiveMode,
      isNat20: d20Kept === 20,
      isNat1: d20Kept === 1,
    };
  }

  /**
   * Reads the dice shapes the sheet actually stores. Returns `numDice: 0` for a
   * flat bonus like Rage's `+2`, which is a real damage part with no dice.
   */
  parseNotation(notation: string): { numDice: number; sides: number; modifier: number } | null {
    const clean = (notation || '').toLowerCase().replace(/\s+/g, '');
    if (!clean) return null;

    const dice = LOOSE_NOTATION.exec(clean);
    if (dice) {
      return {
        numDice: dice[1] ? parseInt(dice[1], 10) : 1,
        sides: parseInt(dice[2], 10),
        modifier: this.sumModifiers(dice[3]),
      };
    }

    const flat = FLAT_NOTATION.exec(clean);
    return flat ? { numDice: 0, sides: 0, modifier: parseInt(flat[1], 10) } : null;
  }

  /**
   * Rolls a weapon and everything riding along with it in one throw, so the player
   * sees `1d8+4 + 5d6` as a single number instead of chaining three separate rolls.
   *
   * A critical hit doubles the dice and leaves the flat modifiers alone, which is
   * why parts carry their bonus separately rather than pre-summed.
   */
  rollDamage(parts: DamagePart[], { crit = false }: { crit?: boolean } = {}): DamageRoll {
    const results: DamagePartResult[] = [];

    for (const part of parts) {
      const parsed = this.parseNotation(part.notation);
      if (!parsed) continue;

      const numDice = crit && !part.noCrit ? parsed.numDice * 2 : parsed.numDice;
      const rolls = Array.from({ length: numDice }, () => this.rollDie(parsed.sides));
      const raw = rolls.reduce((sum, value) => sum + value, 0);

      results.push({
        label: part.label,
        numDice,
        sides: parsed.sides,
        rolls,
        modifier: parsed.modifier,
        total: raw + parsed.modifier,
        saveHalf: part.saveHalf,
      });
    }

    return {
      parts: results,
      expression: results.map((part) => this.describePart(part)).join('  +  '),
      rolls: results.flatMap((part) => part.rolls),
      total: results.reduce((sum, part) => sum + part.total, 0),
      crit,
    };
  }

  /** One 4d6-drop-lowest ability score. */
  rollAbilityScore(): number {
    const dice = Array.from({ length: 4 }, () => this.rollDie(6)).sort((a, b) => a - b);
    return dice[1] + dice[2] + dice[3];
  }

  /** A full stat line, highest first. */
  rollAbilityScores(count = 6): number[] {
    return Array.from({ length: count }, () => this.rollAbilityScore()).sort((a, b) => b - a);
  }

  /** ` (ADVANTAGE)` etc., for roll titles. Empty on a normal roll. */
  modeLabel(mode: RollMode): string {
    return mode === 'normal' ? '' : ` (${mode.toUpperCase()})`;
  }

  signed(value: number): string {
    return value >= 0 ? `+${value}` : `${value}`;
  }

  private format(numDice: number, sides: number, raw: number, modifier: number): string {
    return `${numDice}d${sides} (${raw}) ${this.signed(modifier)}`;
  }

  private sumModifiers(chain: string): number {
    return (chain.match(/[+-]\d+/g) ?? []).reduce((sum, value) => sum + parseInt(value, 10), 0);
  }

  private describePart(part: DamagePartResult): string {
    const dice = part.numDice > 0 ? `${part.numDice}d${part.sides} (${part.rolls.join('+')})` : '';
    const modifier = part.modifier !== 0 ? this.signed(part.modifier) : '';
    return [part.label, dice, modifier].filter(Boolean).join(' ');
  }

  /** "3d8 (8+5+2)", "1d6 (3) +7": a part without its label, for per-line breakdowns. */
  describePartDice(part: DamagePartResult): string {
    const dice = part.numDice > 0 ? `${part.numDice}d${part.sides} (${part.rolls.join('+')})` : '';
    const modifier = part.modifier !== 0 ? this.signed(part.modifier) : '';
    return [dice, modifier].filter(Boolean).join(' ');
  }
}
