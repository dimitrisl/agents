import type { CharacterSchema, LevelUpAnalysis } from '../../../core/models/character.model';
import type { CampaignRollLog, RollRequest, Whisper } from '../../../core/models/campaign.model';
import type { RollMode } from '../../../core/services/dice.service';
import {
  ALL_SKILLS,
  AUTO_FAIL_STR_DEX_CONDITIONS,
  SkillDefinition,
  abilityCheckModifier,
  abilityModifier,
  effectiveExhaustionLevel,
  evaluateConditionEffects,
  findSkill,
  hasConditionAdvantage,
  hasConditionDisadvantage,
  hasExhaustionDisadvantage,
  is2024Edition,
  isAutoFailSave,
  resolveRollMode,
  savingThrowModifier,
  skillModifier,
} from '../../../core/rules';

/** What the DM's `roll_type` + `stat` pair actually means on this hero's sheet. */
export interface RollTarget {
  /** Toast heading, e.g. `🎲 PERCEPTION CHECK`. */
  title: string;
  /** Prose for the prompt, e.g. `Perception check`. */
  label: string;
  /** The modifier read off the sheet, before anything the player adds. */
  modifier: number;
}

export function applyExhaustionDelta(char: CharacterSchema, nextLevel: number): CharacterSchema {
  const prevLevel = Math.max(0, Math.min(6, Math.floor(Number(char.exhaustion_level) || 0)));
  const clampedNext = Math.max(0, Math.min(6, Math.floor(Number(nextLevel) || 0)));
  if (prevLevel === clampedNext) return char;

  const prevEff = char.exhaustion_bypass ? 0 : prevLevel;
  const nextEff = char.exhaustion_bypass ? 0 : clampedNext;
  const next: CharacterSchema = { ...char, exhaustion_level: clampedNext };

  if (prevEff === nextEff) {
    return next;
  }

  const armorPenalty = next.heavy_armor_speed_penalty ?? 0;
  const dmSpeed = next.dm_modifiers?.speed_bonus ?? 0;
  const inferRawSpeed = () => {
    if (typeof next.base_speed === 'number') {
      return Math.max(0, next.base_speed - armorPenalty + dmSpeed);
    }
    if (is2024Edition(next)) {
      return prevEff >= 6 ? 30 : Math.max(0, (next.speed ?? 30) + prevEff * 5);
    }
    return prevEff >= 5 ? 30 : prevEff >= 2 ? (next.speed ?? 15) * 2 : (next.speed ?? 30);
  };
  const rawSpeed = inferRawSpeed();

  if (is2024Edition(next)) {
    const d20Delta = (nextEff - prevEff) * 2;
    next.speed = nextEff >= 6 ? 0 : Math.max(0, rawSpeed - nextEff * 5);
    if (typeof next.initiative_modifier === 'number') {
      next.initiative_modifier -= d20Delta;
    }
    if (typeof next.passive_perception === 'number') {
      next.passive_perception -= d20Delta;
    }
    if (next.spell_attack_bonus !== undefined && next.spell_attack_bonus !== null) {
      const parsedAtk = parseInt(String(next.spell_attack_bonus).replace('+', ''), 10);
      if (!Number.isNaN(parsedAtk)) {
        const nextAtk = parsedAtk - d20Delta;
        next.spell_attack_bonus = nextAtk >= 0 ? `+${nextAtk}` : `${nextAtk}`;
      }
    }
    if (next.saving_throw_values) {
      const updatedSaves: Record<string, number> = {};
      for (const [k, v] of Object.entries(next.saving_throw_values)) {
        updatedSaves[k] = v - d20Delta;
      }
      next.saving_throw_values = updatedSaves;
    }
    if (next.skills) {
      const updatedSkills: Record<string, number> = {};
      for (const [k, v] of Object.entries(next.skills)) {
        updatedSkills[k] = v - d20Delta;
      }
      next.skills = updatedSkills;
    }
  } else {
    next.speed = nextEff >= 5 ? 0 : nextEff >= 2 ? Math.floor(rawSpeed / 2) : rawSpeed;
    if (typeof next.passive_perception === 'number') {
      if (prevEff === 0 && nextEff >= 1) {
        next.passive_perception -= 5;
      } else if (prevEff >= 1 && nextEff === 0) {
        next.passive_perception += 5;
      }
    }
    if (prevEff < 4 && nextEff >= 4) {
      const fullHp = next.hp_max;
      next.base_hp_max = fullHp;
      const halved = Math.max(1, Math.floor(fullHp / 2));
      next.hp_max = halved;
      if (typeof next.hp_current === 'number') {
        next.hp_current = Math.min(halved, next.hp_current);
      }
    } else if (prevEff >= 4 && nextEff < 4 && next.base_hp_max) {
      next.hp_max = next.base_hp_max;
      next.base_hp_max = undefined;
    }
  }

  if (nextEff >= 6) {
    next.speed = 0;
    next.hp_current = 0;
    next.concentrating_on = undefined;
  }

  return next;
}

export function mergePartyUpdateFields(
  target: CharacterSchema,
  payload: any,
  allowDirectExhaustion: boolean
): void {
  if (typeof payload.exhaustion_bypass === 'boolean') target.exhaustion_bypass = payload.exhaustion_bypass;
  if (typeof payload.magic_items_suppressed === 'boolean') target.magic_items_suppressed = payload.magic_items_suppressed;
  if (payload.dm_modifiers !== undefined) {
    target.dm_modifiers = payload.dm_modifiers ? { ...payload.dm_modifiers } : undefined;
  }
  if (typeof payload.dm_short_rest_unlocked === 'boolean') target.dm_short_rest_unlocked = payload.dm_short_rest_unlocked;
  if (typeof payload.dm_long_rest_unlocked === 'boolean') target.dm_long_rest_unlocked = payload.dm_long_rest_unlocked;
  if (typeof payload.dm_level_up_unlocked === 'boolean') target.dm_level_up_unlocked = payload.dm_level_up_unlocked;
  if (allowDirectExhaustion && typeof payload.exhaustion_level === 'number') {
    target.exhaustion_level = payload.exhaustion_level;
  }
  if (typeof payload.hp_max === 'number' && payload.hp_max > 0) target.hp_max = payload.hp_max;
  if (typeof payload.hp_current === 'number') target.hp_current = payload.hp_current;
  if (typeof payload.hp_temp === 'number') target.hp_temp = payload.hp_temp;
  if (typeof payload.ac === 'number' && payload.ac > 0) target.armor_class = payload.ac;
  if (payload.ac_breakdown !== undefined) target.ac_breakdown = payload.ac_breakdown;
  if (typeof payload.level === 'number') target.char_level = payload.level;
  if (typeof payload.speed === 'number') target.speed = payload.speed;
  if (typeof payload.base_speed === 'number') target.base_speed = payload.base_speed;
  if (typeof payload.heavy_armor_speed_penalty === 'number') {
    target.heavy_armor_speed_penalty = payload.heavy_armor_speed_penalty;
  }
  if (payload.base_hp_max !== undefined) target.base_hp_max = payload.base_hp_max ?? undefined;
  if (payload.pre_dm_hp_max !== undefined) target.pre_dm_hp_max = payload.pre_dm_hp_max ?? undefined;
  if (typeof payload.passive_perception === 'number') target.passive_perception = payload.passive_perception;
  if (payload.skills && typeof payload.skills === 'object') target.skills = { ...payload.skills };
  if (payload.saving_throw_values && typeof payload.saving_throw_values === 'object') {
    target.saving_throw_values = { ...payload.saving_throw_values };
  }
  if (typeof payload.initiative_modifier === 'number') target.initiative_modifier = payload.initiative_modifier;
  if (typeof payload.initiative_bonus === 'number') target.initiative_bonus = payload.initiative_bonus;
  if (typeof payload.initiative_advantage === 'boolean') target.initiative_advantage = payload.initiative_advantage;
  if (payload.spell_ability !== undefined) {
    target.spell_ability = payload.spell_ability ?? undefined;
  }
  if (payload.spell_save_dc === null) {
    target.spell_save_dc = undefined;
  } else if (typeof payload.spell_save_dc === 'number') {
    target.spell_save_dc = payload.spell_save_dc;
  }
  if (payload.spell_attack_bonus === null) {
    target.spell_attack_bonus = undefined;
  } else if (payload.spell_attack_bonus !== undefined) {
    target.spell_attack_bonus = String(payload.spell_attack_bonus);
  }
  if (typeof payload.global_attack_bonus === 'number') target.global_attack_bonus = payload.global_attack_bonus;
  if (typeof payload.global_damage_bonus === 'number') target.global_damage_bonus = payload.global_damage_bonus;
  if (payload.equip_stat_bonuses && typeof payload.equip_stat_bonuses === 'object') {
    target.equip_stat_bonuses = { ...payload.equip_stat_bonuses };
  }
  if (typeof payload.equip_hp_bonus === 'number') target.equip_hp_bonus = payload.equip_hp_bonus;
  if (payload.stats && typeof payload.stats === 'object') target.stats = { ...payload.stats };
  if (payload.base_stats && typeof payload.base_stats === 'object') target.base_stats = { ...payload.base_stats };
  if (Array.isArray(payload.weapons)) target.weapons = payload.weapons.map((w: any) => ({ ...w }));
  if (Array.isArray(payload.conditions)) target.conditions = [...payload.conditions];
  if (Array.isArray(payload.damage_resistances)) target.damage_resistances = [...payload.damage_resistances];
  if (Array.isArray(payload.damage_immunities)) target.damage_immunities = [...payload.damage_immunities];
  if (Array.isArray(payload.damage_vulnerabilities)) target.damage_vulnerabilities = [...payload.damage_vulnerabilities];
  if (Array.isArray(payload.derived_damage_resistances)) {
    target.derived_damage_resistances = [...payload.derived_damage_resistances];
  }
  if (Array.isArray(payload.derived_damage_immunities)) {
    target.derived_damage_immunities = [...payload.derived_damage_immunities];
  }
  if (Array.isArray(payload.save_advantages)) target.save_advantages = [...payload.save_advantages];
  if (payload.concentrating_on !== undefined) target.concentrating_on = payload.concentrating_on ?? undefined;
  if (payload.death_saves && typeof payload.death_saves === 'object') target.death_saves = { ...payload.death_saves };
  if (typeof payload.inspiration === 'boolean') target.inspiration = payload.inspiration;
  if (typeof payload.hit_dice_used === 'number') target.hit_dice_used = payload.hit_dice_used;
  if (payload.spell_slots && typeof payload.spell_slots === 'object') {
    target.spell_slots = JSON.parse(JSON.stringify(payload.spell_slots));
  }
  if (Array.isArray(payload.class_resources)) {
    target.class_resources = payload.class_resources.map((r: any) => ({ ...r }));
  }
  if (Array.isArray(payload.companions)) target.companions = JSON.parse(JSON.stringify(payload.companions));
  if (payload.wild_shape !== undefined) {
    target.wild_shape = payload.wild_shape ? JSON.parse(JSON.stringify(payload.wild_shape)) : null;
  }
  if (typeof payload.total_weight_lb === 'number') target.total_weight_lb = payload.total_weight_lb;
  if (typeof payload.carrying_capacity_lb === 'number') target.carrying_capacity_lb = payload.carrying_capacity_lb;
  if (typeof payload.encumbrance_status === 'string') target.encumbrance_status = payload.encumbrance_status;
  if (payload.weight_breakdown && typeof payload.weight_breakdown === 'object') {
    target.weight_breakdown = { ...payload.weight_breakdown };
  }
  if (payload.currency && typeof payload.currency === 'object') target.currency = { ...payload.currency };
  if (Array.isArray(payload.equipment)) target.equipment = JSON.parse(JSON.stringify(payload.equipment));
  if (typeof payload.version === 'number') target.version = payload.version;
}

export function formatLootSummary(curr: any, items: any[] | undefined): string {
  const details: string[] = [];
  if (curr) {
    const currParts: string[] = [];
    if (curr.pp) currParts.push(`${curr.pp}pp`);
    if (curr.gp) currParts.push(`${curr.gp}gp`);
    if (curr.ep) currParts.push(`${curr.ep}ep`);
    if (curr.sp) currParts.push(`${curr.sp}sp`);
    if (curr.cp) currParts.push(`${curr.cp}cp`);
    if (currParts.length) details.push(currParts.join(', '));
  }
  if (Array.isArray(items) && items.length) {
    details.push(items.length === 1 ? String(items[0]) : `${items.length} item(s)`);
  }
  return details.length ? `: ${details.join(' & ')}` : '';
}

export function timestampSortValue(timestamp?: string): number {
  if (!timestamp) return 0;
  const normalized = timestamp.includes('T') ? timestamp : `${timestamp.replace(' ', 'T')}Z`;
  const value = new Date(normalized).getTime();
  return Number.isNaN(value) ? 0 : value;
}

export function formatWhisperTime(timestamp?: string): string {
  if (!timestamp) return 'Just now';
  const normalized = timestamp.includes('T') ? timestamp : `${timestamp.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return timestamp;
  return new Intl.DateTimeFormat('el-GR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function senderInitials(name?: string): string {
  const clean = (name || '').trim();
  if (!clean) return '?';
  if (clean.toLowerCase() === 'dm' || clean.toLowerCase() === 'dungeon master') return 'DM';
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function isWhisperForCharacter(whisper: Whisper | undefined, char: CharacterSchema): boolean {
  if (!whisper) return false;
  if (whisper.recipient === 'All') return true;
  if (whisper.sender_character_id || whisper.recipient_character_id) {
    return (
      !!char.char_id &&
      (whisper.recipient_character_id === char.char_id ||
        whisper.sender_character_id === char.char_id)
    );
  }
  return whisper.recipient === char.char_name || whisper.sender === char.char_name;
}

export function isOwnWhisper(whisper: Whisper, active: CharacterSchema | null | undefined): boolean {
  if (!active) return false;
  if (whisper.sender_character_id && active.char_id) {
    return whisper.sender_character_id === active.char_id;
  }
  return whisper.sender === active.char_name;
}

export function isOwnRollLog(roll: CampaignRollLog, active: CharacterSchema | null | undefined): boolean {
  if (!active) return false;
  if (roll.char_id && active.char_id) {
    return roll.char_id === active.char_id;
  }
  return roll.char_name === active.char_name;
}

export function isRollRequestForCharacter(request: RollRequest | undefined, char: CharacterSchema): boolean {
  if (!request) return false;
  if (request.target_char_id) {
    return !!char.char_id && request.target_char_id === char.char_id;
  }
  const raw = (request.char_filename || '').replace(/\.json$/i, '');
  const charId = char.char_id || '';
  const matchesFilename =
    !!charId &&
    !!raw &&
    (raw === charId || raw.endsWith(`_${charId}`) || raw.split('_').pop() === charId);
  return matchesFilename || request.char_name === char.char_name;
}

export function resolveEffectiveRoll(
  char: CharacterSchema | null | undefined,
  kind: 'attack' | 'check' | 'save' | 'initiative',
  requestedMode: RollMode,
  stat = '',
  extraAutoAdv = false
) {
  const exhDis = hasExhaustionDisadvantage(char, kind);
  const condDis = hasConditionDisadvantage(char, kind, stat);
  const condAdv = hasConditionAdvantage(char, kind);
  const resolved = resolveRollMode(requestedMode, exhDis || condDis, extraAutoAdv || condAdv);
  const notes: string[] = [];
  if (resolved.cancelled) {
    if (condDis) notes.push('[ADV vs COND DIS → NORMAL]');
    else if (exhDis) notes.push('[ADV vs EXH DIS → NORMAL]');
    else notes.push('[COND ADV vs DIS → NORMAL]');
  }
  if (kind === 'save' && isAutoFailSave(char, stat)) {
    notes.push('[AUTO-FAIL CONDITION]');
  }
  return { resolved, noteSuffix: notes.length ? ` ${notes.join(' ')}` : '' };
}

export function getConditionAutoFailReason(char: CharacterSchema | null | undefined): string {
  return (
    evaluateConditionEffects(char)
      .normalizedConditions.filter((c) => AUTO_FAIL_STR_DEX_CONDITIONS.has(c.toLowerCase()))
      .join(', ') || 'condition'
  );
}

export function resolveRollTarget(
  char: CharacterSchema | null | undefined,
  allSkills: readonly SkillDefinition[],
  rollType: string,
  stat: string
): RollTarget | null {
  if (!char || !char.stats) return null;

  const normalizedType = rollType.toLowerCase().replace(/[\s-]+/g, '_');

  if (
    normalizedType === 'death' ||
    normalizedType === 'death_save' ||
    stat.toLowerCase() === 'death'
  ) {
    const dmSaveBonus = char.dm_modifiers?.saving_throws_bonus ?? 0;
    const mod = dmSaveBonus - (is2024Edition(char) ? effectiveExhaustionLevel(char) * 2 : 0);
    return { title: '💀 DEATH SAVING THROW', label: 'death saving throw', modifier: mod };
  }

  if (normalizedType === 'concentration' || stat.toLowerCase() === 'concentration') {
    return {
      title: '🧠 CONCENTRATION SAVE',
      label: 'concentration save',
      modifier: savingThrowModifier(char, 'CON'),
    };
  }

  if (normalizedType === 'save' || normalizedType === 'saving_throw' || normalizedType === 'savingthrow') {
    return {
      title: `🛡️ ${stat} SAVING THROW`,
      label: `${stat} saving throw`,
      modifier: savingThrowModifier(char, stat),
    };
  }

  if (normalizedType === 'skill' || normalizedType === 'skill_check') {
    const skill = findSkill(allSkills.length ? allSkills : ALL_SKILLS, stat);
    if (skill) {
      return {
        title: `🎲 ${skill.name.toUpperCase()} CHECK`,
        label: `${skill.name} check`,
        modifier: skillModifier(char, skill),
      };
    }
  }

  if (
    normalizedType === 'attack' ||
    normalizedType === 'attack_roll' ||
    normalizedType === 'weapon_attack' ||
    normalizedType === 'spell_attack'
  ) {
    if (normalizedType === 'spell_attack' && char.spell_attack_bonus !== undefined && char.spell_attack_bonus !== null) {
      const parsedSpell = parseInt(String(char.spell_attack_bonus).replace('+', '').trim(), 10);
      if (!Number.isNaN(parsedSpell)) {
        return { title: '✨ SPELL ATTACK ROLL', label: `${stat} attack roll`, modifier: parsedSpell };
      }
    }
    const statUpper = (stat || '').trim().toUpperCase();
    const matchedStatKey = Object.keys(char.stats).find((k) => k.toUpperCase() === statUpper);
    const statScore = matchedStatKey
      ? (char.stats as unknown as Record<string, number>)[matchedStatKey]
      : undefined;
    const statMod = statScore !== undefined ? abilityModifier(statScore) : 0;
    const dmAtkBonus = char.dm_modifiers?.attack_bonus ?? 0;
    const exhPenalty = is2024Edition(char) ? effectiveExhaustionLevel(char) * 2 : 0;
    return {
      title: `⚔️ ${stat.toUpperCase()} ATTACK ROLL`,
      label: `${stat} attack roll`,
      modifier: statMod + dmAtkBonus - exhPenalty,
    };
  }

  if (normalizedType === 'initiative' || stat.toLowerCase() === 'initiative') {
    return {
      title: '⚔️ INITIATIVE ROLL',
      label: 'initiative roll',
      modifier: char.initiative_modifier ?? abilityCheckModifier(char, 'DEX'),
    };
  }

  return {
    title: `🎲 ${stat} CHECK`,
    label: `${stat} check`,
    modifier: abilityCheckModifier(char, stat),
  };
}

export function invalidateEquipmentDerivedCache(char: any): void {
  if (!char) return;
  delete char.saving_throw_values;
  delete char.skills;
  delete char.passive_perception;
  delete char.initiative_advantage;
}

export function describeConflictPatch(patch: Partial<CharacterSchema>): string[] {
  const items: string[] = [];
  if (patch.hp_current !== undefined) items.push(`HP: ${patch.hp_current}`);
  if (patch.hp_temp !== undefined) items.push(`Temp HP: +${patch.hp_temp}`);
  if (patch.death_saves !== undefined) {
    items.push(
      `Death Saves: ${patch.death_saves.successes ?? 0}✓ / ${patch.death_saves.failures ?? 0}✕`
    );
  }
  if (patch.spell_slots !== undefined) items.push('Spell Slots modified');
  if (patch.class_resources !== undefined) items.push('Class Resources modified');
  if (
    patch.personality_traits !== undefined ||
    patch.ideals !== undefined ||
    patch.bonds !== undefined ||
    patch.flaws !== undefined ||
    patch.backstory !== undefined ||
    (patch as any).notes !== undefined
  ) {
    items.push('Notes / Roleplay text modified');
  }
  return items.length > 0 ? items : ['Sheet resource updates'];
}

export function extractChosenSubclass(choices: Record<string, any>): string {
  if (!choices) return '';
  if (choices['subclass']) return String(choices['subclass']);
  const subKey = Object.keys(choices).find((k) => k.startsWith('subclass_'));
  return subKey && choices[subKey] ? String(choices[subKey]) : '';
}

export function extractChosenOrder(
  choices: Record<string, any> | undefined
): { key: string; value: string } | null {
  if (!choices) return null;
  const orderKeys = Object.keys(choices).filter(
    (k) =>
      k === 'divine_order' ||
      k === 'primal_order' ||
      k.startsWith('divine_order_') ||
      k.startsWith('primal_order_')
  );
  const activeKey = [...orderKeys].reverse().find((k) => Boolean(choices[k]));
  if (!activeKey) return null;
  return { key: activeKey, value: String(choices[activeKey]) };
}

export function syncLevelUpChoicesFromAnalysis(
  currentChoices: Record<string, any>,
  analysis: LevelUpAnalysis | null,
  prevBonus: number
): Record<string, any> {
  const choicesReq = analysis?.choices_required || [];
  let syncedChoices: Record<string, any> = { ...currentChoices };
  let choicesUpdated = false;

  for (const orderType of ['divine_order', 'primal_order'] as const) {
    const existingOrderKeys = Object.keys(syncedChoices).filter(
      (k) => k === orderType || k.startsWith(`${orderType}_`)
    );
    if (!existingOrderKeys.length) continue;
    const targetIdx = choicesReq.findIndex((c) => c.type === orderType);
    if (targetIdx === -1) {
      for (const k of existingOrderKeys) {
        delete syncedChoices[k];
        choicesUpdated = true;
      }
    } else {
      const targetKey = `${orderType}_${targetIdx}`;
      const preservedVal =
        syncedChoices[targetKey] ??
        syncedChoices[existingOrderKeys[existingOrderKeys.length - 1]];
      for (const k of existingOrderKeys) {
        if (k !== targetKey) {
          delete syncedChoices[k];
          choicesUpdated = true;
        }
      }
      if (preservedVal && syncedChoices[targetKey] !== preservedVal) {
        syncedChoices[targetKey] = preservedVal;
        choicesUpdated = true;
      }
    }
  }

  const bareStructuredTypes = new Set([
    'maneuver',
    'hunter_choice',
    'blessed_strikes',
    'elemental_fury',
    'fighting_style',
    'pact_boon',
    'eldritch_invocation',
    'metamagic',
    'infusion',
  ]);
  for (const k of Object.keys(syncedChoices)) {
    if (bareStructuredTypes.has(k)) {
      if (!choicesReq.some((c) => c.type === k)) {
        delete syncedChoices[k];
        choicesUpdated = true;
      }
      continue;
    }
    const statSubMatch = /^(.+)_stat[12]_(\d+)$/.exec(k);
    if (statSubMatch) {
      const [, parentType, idxStr] = statSubMatch;
      const slot = choicesReq[Number(idxStr)];
      if (!slot || slot.type !== parentType) {
        delete syncedChoices[k];
        choicesUpdated = true;
      }
      continue;
    }
    const indexedMatch = /^(.+)_(\d+)$/.exec(k);
    if (indexedMatch) {
      const [, choiceType, idxStr] = indexedMatch;
      const slot = choicesReq[Number(idxStr)];
      const val = syncedChoices[k];
      const optionInvalid =
        slot &&
        Array.isArray(slot.options) &&
        slot.options.length > 0 &&
        val !== undefined &&
        val !== '' &&
        !slot.options.includes(String(val));
      if (!slot || slot.type !== choiceType || optionInvalid) {
        delete syncedChoices[k];
        choicesUpdated = true;
      }
    }
  }

  if (!choicesUpdated) {
    syncedChoices = currentChoices;
  }

  if (syncedChoices['hp_method'] === 'average' && analysis?.hp_increase) {
    return { ...syncedChoices, custom_hp_increase: String(analysis.hp_increase) };
  }
  if (
    syncedChoices['hp_method'] === 'roll' &&
    syncedChoices['custom_hp_increase'] !== undefined
  ) {
    const nextBonus = analysis?.hp_bonus_per_level ?? 0;
    const included =
      syncedChoices['hp_bonus_included'] !== undefined
        ? Number(syncedChoices['hp_bonus_included'])
        : prevBonus;
    const prevCustom = Number(syncedChoices['custom_hp_increase']);
    if (Number.isFinite(included) && Number.isFinite(prevCustom) && nextBonus !== included) {
      return {
        ...syncedChoices,
        custom_hp_increase: String(Math.max(1, prevCustom + (nextBonus - included))),
        hp_bonus_included: String(nextBonus),
      };
    }
  }
  return syncedChoices;
}
