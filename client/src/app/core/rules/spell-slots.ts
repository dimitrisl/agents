import { CharacterSchema } from '../models/character.model';

export type SpellSlots = NonNullable<CharacterSchema['spell_slots']>;

/** How the sheet keys its slots: level 3 is `level_3`. */
export function spellSlotKey(level: number): string {
  return `level_${level}`;
}

export function spellSlotMax(char: CharacterSchema | null | undefined, level: number): number {
  return char?.spell_slots?.[spellSlotKey(level)]?.max || 0;
}

export function spellSlotUsed(char: CharacterSchema | null | undefined, level: number): number {
  return char?.spell_slots?.[spellSlotKey(level)]?.used || 0;
}

/** Whether the sheet records this level at all — an unrecorded level cannot be regained. */
export function hasSpellSlotLevel(
  char: CharacterSchema | null | undefined,
  level: number
): boolean {
  return !!char?.spell_slots?.[spellSlotKey(level)];
}

/**
 * Spends one slot at `level` and returns the whole record, rebuilt.
 *
 * Spending can never push `used` past `max`, and a level the sheet does not
 * record is a no-op: you cannot spend a slot you do not have. The old code
 * invented such a level with four slots — four being a guess, not a rule — which
 * handed a level 1 wizard four 9th-level slots the moment anything asked for one.
 */
export function spendSpellSlot(slots: SpellSlots | undefined, level: number): SpellSlots {
  const key = spellSlotKey(level);
  const next: SpellSlots = { ...(slots ?? {}) };
  const slot = next[key];
  if (!slot) return next;

  const hasPactOnRow = typeof slot.pact_max === 'number' && slot.pact_max > 0 && (slot.pact_used ?? 0) < slot.pact_max;
  const hasSeparatePact = !!next['pact'] && next['pact'].level === level && (next['pact'].used ?? 0) < next['pact'].max;
  if (slot.used >= slot.max && !hasPactOnRow && !hasSeparatePact) {
    return next;
  }

  const wasCreatedFlexSlot = slot.used < 0;
  const updatedSlot = { ...slot, used: Math.min(slot.max, slot.used + 1) };
  if (!wasCreatedFlexSlot && typeof slot.pact_max === 'number' && slot.pact_max > 0) {
    updatedSlot.pact_used = Math.min(slot.pact_max, (slot.pact_used ?? 0) + 1);
  }
  next[key] = updatedSlot;
  if (!wasCreatedFlexSlot && next['pact'] && next['pact'].level === level) {
    next['pact'] = {
      ...next['pact'],
      used: Math.min(next['pact'].max, (next['pact'].used ?? 0) + 1),
    };
  }
  return next;
}

/** Gives one slot back at `level`. Never goes below 0; an unknown level is a no-op. */
export function regainSpellSlot(slots: SpellSlots | undefined, level: number): SpellSlots {
  const key = spellSlotKey(level);
  const next: SpellSlots = { ...(slots ?? {}) };
  const slot = next[key];
  if (!slot) return next;

  // A negative `used` is a slot made with sorcery points (flexible-casting.ts): restoring stops at 0.
  const updatedSlot = { ...slot, used: Math.max(Math.min(0, slot.used), slot.used - 1) };
  if (typeof slot.pact_used === 'number' && slot.pact_used > 0) {
    updatedSlot.pact_used = Math.max(0, slot.pact_used - 1);
  }
  if (next['pact'] && next['pact'].level === level && (next['pact'].used ?? 0) > 0) {
    next['pact'] = {
      ...next['pact'],
      used: Math.max(0, (next['pact'].used ?? 0) - 1),
    };
  }
  next[key] = updatedSlot;
  return next;
}

/** Every level back to full — what a long rest grants. */
export function restoreAllSpellSlots(slots: SpellSlots | undefined): SpellSlots {
  const next: SpellSlots = {};
  for (const [key, slot] of Object.entries(slots ?? {})) {
    const restored = { ...slot, used: 0 };
    if (typeof slot.pact_used === 'number') {
      restored.pact_used = 0;
    }
    next[key] = restored;
  }
  return next;
}

/** Restores only the Warlock's pact magic slots at their specific pact slot level. */
export function restorePactSpellSlots(
  slots: SpellSlots | undefined,
  pactLevel: number,
  pactCount: number = 2
): SpellSlots {
  if (!slots || pactLevel <= 0) return { ...(slots ?? {}) };
  const key = spellSlotKey(pactLevel);
  const next: SpellSlots = { ...slots };
  const slot = next[key];
  if (slot) {
    const maxRecoverable =
      slot.pact_used !== undefined
        ? slot.pact_used
        : slot.pact_max !== undefined
          ? Math.min(Math.max(0, slot.used), slot.pact_max)
          : pactCount;
    const restoredSlot = {
      ...slot,
      used: Math.max(Math.min(0, slot.used), slot.used - maxRecoverable),
      pact_used: 0,
    };
    next[key] = restoredSlot;
  }
  if (next['pact']) {
    next['pact'] = { ...next['pact'], used: 0 };
  }
  return next;
}
