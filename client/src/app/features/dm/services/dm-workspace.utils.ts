import type { BestiaryMonster } from '../../../core/models/bestiary.model';
import type { CharacterSchema, ClassEntry, DmModifiers, FeatureTrait } from '../../../core/models/character.model';
import type { CombatantCondition, InitiativeCombatant } from '../../../core/models/initiative.model';
import type { PartyMember } from '../../../core/models/party.model';
import type { HomebrewItem } from '../../../core/services/homebrew.service';
import { effectiveSpeed, proficiencyBonusForLevel } from '../../../core/rules';
import { sanitizePortraitUrl } from '../../../core/utils/portrait';

export type LoadStatus = 'loading' | 'ready' | 'error';

export type DmMasterMode = 'live' | 'prep';
export type DmLiveTab = 'initiative' | 'vtt' | 'scenes' | 'party' | 'loot' | 'chronicle' | 'notes';
export type DmPrepTab = 'vtt-prep' | 'homebrew' | 'generators' | 'prep' | 'entities' | 'scenes';
export type DmTab = DmLiveTab | DmPrepTab;

/**
 * Long enough that holding a hit-point button is one write, short enough that
 * the player sees the hit while it still means something.
 */
export const PARTY_STATE_DEBOUNCE_MS = 400;

/** What the DM may write back to a hero's sheet from the workspace. */
export interface PartyStateChanges {
  hp_current?: number;
  conditions?: string[];
  exhaustion_level?: number;
  exhaustion_bypass?: boolean;
  magic_items_suppressed?: boolean;
  dm_modifiers?: DmModifiers;
  dm_short_rest_unlocked?: boolean;
  dm_long_rest_unlocked?: boolean;
  dm_level_up_unlocked?: boolean;
  inspiration?: boolean;
}

export interface PartyStatePayload extends PartyStateChanges {
  char_id?: string;
  hp_max?: number;
  hp_temp?: number;
  race?: string;
  classes?: ClassEntry[];
  senses?: string[];
  features_traits?: FeatureTrait[];
  ac?: number;
  ac_breakdown?: any;
  speed?: number;
  passive_perception?: number;
  stats?: { [key: string]: number };
  initiative_modifier?: number;
  initiative_advantage?: boolean;
  damage_resistances?: string[];
  damage_immunities?: string[];
  damage_vulnerabilities?: string[];
  save_advantages?: string[];
  level?: number;
  concentrating_on?: string | null;
  death_saves?: { successes: number; failures: number };
  inspiration?: boolean;
  exhaustion_level?: number;
  exhaustion_bypass?: boolean;
  magic_items_suppressed?: boolean;
  dm_modifiers?: DmModifiers;
  dm_short_rest_unlocked?: boolean;
  dm_long_rest_unlocked?: boolean;
  dm_level_up_unlocked?: boolean;
  version?: number;
  source?: string;
}

/** Matches two hero/member records by `char_id` whenever either has one, isolating custom DM rows (`!char_id`) by name alone. */
export function isSameHeroIdentity(
  a: { char_id?: string | null; name: string },
  b: { char_id?: string | null; name: string }
): boolean {
  if (a.char_id || b.char_id) {
    return Boolean(a.char_id && a.char_id === b.char_id);
  }
  return a.name === b.name;
}

export function isSameMember(a: PartyMember, b: PartyMember): boolean {
  return a === b || isSameHeroIdentity(a, b);
}

export function isMemberCombatantMatch(
  member: Pick<PartyMember, 'char_id' | 'name'>,
  combatant: Pick<InitiativeCombatant, 'char_id' | 'name'>
): boolean {
  return isSameHeroIdentity(member, combatant);
}

export function findPartyTarget(partyMembers: PartyMember[], value: string): PartyMember | undefined {
  return (
    partyMembers.find((m) => Boolean(m.char_id && m.char_id === value)) ||
    partyMembers.find((m) => !m.char_id && m.name === value) ||
    partyMembers.find((m) => m.name === value)
  );
}

export function timestampSortValue(timestamp?: string): number {
  if (!timestamp) return 0;
  const normalized = timestamp.includes('T') ? timestamp : `${timestamp.replace(' ', 'T')}Z`;
  const value = new Date(normalized).getTime();
  return Number.isNaN(value) ? 0 : value;
}

export function hpPercent(member: PartyMember): number {
  if (!member.hp_max) return 0;
  return Math.max(0, Math.min(100, (member.hp_current / member.hp_max) * 100));
}

/** Highest initiative first; DEX score breaks ties in descending order. Returns a new array — OnPush children need one. */
export function sortCombatants(combatants: InitiativeCombatant[]): InitiativeCombatant[] {
  return [...combatants].sort((a, b) => {
    if (b.initiative !== a.initiative) {
      return b.initiative - a.initiative;
    }
    return (b.dex ?? 10) - (a.dex ?? 10);
  });
}

export function buildCombatant(
  seed: Omit<InitiativeCombatant, 'id' | 'conditions'> & { conditions?: CombatantCondition[] }
): InitiativeCombatant {
  return {
    ...seed,
    id: Math.random().toString(36).substring(2, 9),
    conditions: seed.conditions ?? [],
  };
}

export function buildCombatantFromMember(p: PartyMember): InitiativeCombatant {
  const dexVal = p.stats?.['DEX'] || 10;
  const dexMod = Math.floor((dexVal - 10) / 2);
  return buildCombatant({
    char_id: p.char_id,
    name: p.name,
    initiative: 10 + dexMod,
    hp: p.hp_current,
    max_hp: p.hp_max,
    ac: p.ac,
    dex: dexVal,
    is_player: true,
    portrait: sanitizePortraitUrl(p.portrait),
    senses: Array.isArray(p.senses) ? [...p.senses] : undefined,
    conditions: p.conditions.map((name) => ({ name, expiresAtRound: null })),
  });
}

export function memberAsRuleSheet(member: PartyMember, activeEdition: string): CharacterSchema {
  const campEd = activeEdition || '2014 Edition';
  const sheet: CharacterSchema = {
    char_name: member.name,
    char_class: member.char_class,
    char_level: member.level,
    classes: member.classes,
    armor_class: member.ac,
    hp_max: member.hp_max,
    speed: member.speed ?? 30,
    proficiency_bonus: proficiencyBonusForLevel(member.level || 1),
    race: member.race || '',
    background: '',
    dnd_edition: member.dnd_edition || member.ruleset_version || campEd,
    ruleset_version: member.ruleset_version,
    conditions: member.conditions || [],
    senses: member.senses || [],
    features_traits: member.features_traits || [],
    damage_resistances: member.damage_resistances || [],
    damage_immunities: member.damage_immunities || [],
    damage_vulnerabilities: member.damage_vulnerabilities || [],
    save_advantages: member.save_advantages || [],
    exhaustion_level: member.exhaustion_level ?? 0,
    exhaustion_bypass: member.exhaustion_bypass,
    magic_items_suppressed: member.magic_items_suppressed,
    dm_modifiers: member.dm_modifiers,
    initiative_modifier: member.initiative_modifier,
    initiative_advantage: member.initiative_advantage,
    stats: {
      STR: member.stats?.['STR'] ?? 10,
      DEX: member.stats?.['DEX'] ?? 10,
      CON: member.stats?.['CON'] ?? 10,
      INT: member.stats?.['INT'] ?? 10,
      WIS: member.stats?.['WIS'] ?? 10,
      CHA: member.stats?.['CHA'] ?? 10,
    },
  };
  sheet.speed = effectiveSpeed(sheet);
  return sheet;
}

export function formatRollSummary(rollType: string, stat?: string): string {
  const normalizedType = (rollType || '').toLowerCase().replace(/[\s-]+/g, '_');
  const cleanStat = (stat || '').trim();
  if (normalizedType === 'initiative' || cleanStat.toLowerCase() === 'initiative') {
    return 'Initiative';
  }
  return cleanStat ? `${rollType} (${cleanStat})` : rollType;
}

export function formatApiError(err: any, fallback: string): string {
  const detail = err?.error?.detail;
  if (typeof detail === 'string' && detail.trim()) {
    return detail;
  }
  if (Array.isArray(detail) && detail.length > 0) {
    const messages = detail
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof item.msg === 'string') {
          return item.msg;
        }
        return '';
      })
      .filter((m) => !!m.trim());
    if (messages.length > 0) {
      return messages.join(' · ');
    }
  }
  return fallback;
}

export function formatMonsterStatblock(monster: BestiaryMonster, ac: number, hp: number, dex: number): string {
  if (monster.description && !monster.actions?.length && !monster.traits?.length) {
    return monster.description;
  }
  const parts: string[] = [];
  parts.push(`${monster.size || 'Medium'} ${monster.type || 'monster'}, ${monster.alignment || 'unaligned'}`);
  parts.push(`Armor Class: ${ac}`);
  parts.push(`Hit Points: ${hp}`);
  parts.push(`Speed: ${typeof monster.speed === 'string' ? monster.speed : '30 ft.'}`);
  if (monster.cr !== undefined && monster.cr !== null && monster.cr !== '') {
    parts.push(`CR: ${monster.cr}`);
  }
  if (monster.stats) {
    parts.push(
      `STR: ${monster.stats.str ?? 10} | DEX: ${dex} | CON: ${monster.stats.con ?? 10} | INT: ${monster.stats.int ?? 10} | WIS: ${monster.stats.wis ?? 10} | CHA: ${monster.stats.cha ?? 10}`
    );
  }
  if (monster.traits && monster.traits.length > 0) {
    parts.push('\nTraits:');
    monster.traits.forEach((t) => parts.push(`• ${t.name}: ${t.description ?? t.desc ?? ''}`));
  }
  if (monster.actions && monster.actions.length > 0) {
    parts.push('\nActions:');
    monster.actions.forEach((a) => parts.push(`• ${a.name}: ${a.description ?? a.desc ?? ''}`));
  }
  if (monster.description) {
    parts.push(`\n${monster.description}`);
  }
  return parts.join('\n');
}

export function formatHomebrewStatblock(monster: HomebrewItem, ac: number, hp: number): string {
  if (monster['statblock']) return monster['statblock'];
  const parts: string[] = [];
  parts.push(`${monster['size'] || 'Medium'} ${monster['type'] || 'monster'}, ${monster['alignment'] || 'unaligned'}`);
  parts.push(`Armor Class: ${ac}`);
  parts.push(`Hit Points: ${hp}`);
  parts.push(`Speed: ${monster['speed'] || '30 ft.'}`);
  if (monster['cr'] !== undefined && monster['cr'] !== null && monster['cr'] !== '') {
    parts.push(`CR: ${monster['cr']}`);
  }
  if (monster['stats']) {
    parts.push(
      `STR: ${monster['stats'].str ?? 10} | DEX: ${monster['stats'].dex ?? 10} | CON: ${monster['stats'].con ?? 10} | INT: ${monster['stats'].int ?? 10} | WIS: ${monster['stats'].wis ?? 10} | CHA: ${monster['stats'].cha ?? 10}`
    );
  }
  if (monster['senses']) {
    parts.push(`Senses: ${monster['senses']}`);
  }
  if (monster['languages']) {
    parts.push(`Languages: ${monster['languages']}`);
  }
  if (monster['traits'] && Array.isArray(monster['traits']) && monster['traits'].length > 0) {
    parts.push('\nTraits:');
    monster['traits'].forEach((t: any) =>
      parts.push(`• ${typeof t === 'string' ? t : t.name ? t.name + ': ' + (t.description ?? t.desc ?? '') : JSON.stringify(t)}`)
    );
  }
  if (monster['actions'] && Array.isArray(monster['actions']) && monster['actions'].length > 0) {
    parts.push('\nActions:');
    monster['actions'].forEach((a: any) =>
      parts.push(`• ${typeof a === 'string' ? a : a.name ? a.name + ': ' + (a.description ?? a.desc ?? '') : JSON.stringify(a)}`)
    );
  }
  if (monster['description']) {
    parts.push(`\n${monster['description']}`);
  }
  return parts.join('\n');
}

export function deduplicateBestiaryMonsterName(
  rawName: string,
  existingCombatants: ReadonlyArray<Pick<InitiativeCombatant, 'name'>>
): string {
  const baseName = (rawName || 'Unknown Monster').trim();
  const numberedMatch = baseName.match(/^(.*?)\s+(\d+)$/);
  const rootName = numberedMatch ? numberedMatch[1] : baseName;

  const regex = new RegExp(`^${rootName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s+(\\d+))?$`, 'i');
  const existingMatches = existingCombatants
    .map((c) => c.name.trim().match(regex))
    .filter((m): m is RegExpMatchArray => m !== null);

  if (existingMatches.length === 0) return baseName;

  let maxNumber = 1;
  for (const m of existingMatches) {
    const numStr = m[1];
    if (numStr) {
      const num = parseInt(numStr, 10);
      if (num > maxNumber) {
        maxNumber = num;
      }
    }
  }
  return `${rootName} ${maxNumber + 1}`;
}

export function mapServerPartyMember(char: any, onlineCharacters: ReadonlySet<string>): PartyMember {
  return {
    char_id: char.char_id,
    name: char.char_name || 'Unknown',
    char_class: char.char_class || 'Unknown',
    level: char.char_level || 1,
    race: char.race,
    classes: char.classes,
    dnd_edition: char.dnd_edition,
    ruleset_version: char.ruleset_version,
    hp_current: char.hp_current ?? char.hp_max ?? 10,
    hp_max: char.hp_max ?? 10,
    hp_temp: char.hp_temp ?? 0,
    ac: char.armor_class ?? 10,
    ac_breakdown: char.ac_breakdown,
    speed: char.speed,
    passive_perception: char.passive_perception ?? 10,
    conditions: char.conditions || [],
    senses: char.senses || [],
    features_traits: char.features_traits || [],
    damage_resistances: char.damage_resistances || [],
    damage_immunities: char.damage_immunities || [],
    damage_vulnerabilities: char.damage_vulnerabilities || [],
    save_advantages: char.save_advantages || [],
    concentrating_on: char.concentrating_on ?? null,
    death_saves: char.death_saves,
    inspiration: !!char.inspiration,
    exhaustion_level: char.exhaustion_level ?? 0,
    exhaustion_bypass: !!char.exhaustion_bypass,
    magic_items_suppressed: !!char.magic_items_suppressed,
    dm_modifiers: char.dm_modifiers,
    dm_short_rest_unlocked: !!char.dm_short_rest_unlocked,
    dm_long_rest_unlocked: !!char.dm_long_rest_unlocked,
    dm_level_up_unlocked: !!char.dm_level_up_unlocked,
    initiative_modifier: char.initiative_modifier,
    initiative_advantage: !!char.initiative_advantage,
    stats: char.stats || { STR: 10, DEX: 10, CON: 10, INT: 10, WIS: 10, CHA: 10 },
    portrait: sanitizePortraitUrl(char.char_portrait),
    owner_username: char.owner_username,
    isOnline: onlineCharacters.has(char.char_name || ''),
  };
}

export function mergePartyUpdatePayload(member: PartyMember, payload: PartyStatePayload): PartyMember {
  const nextHp = typeof payload.hp_current === 'number' ? payload.hp_current : member.hp_current;
  const nextHpMax = typeof payload.hp_max === 'number' && payload.hp_max > 0 ? payload.hp_max : member.hp_max;
  const nextAc = typeof payload.ac === 'number' && payload.ac > 0 ? payload.ac : member.ac;
  const nextLevel = typeof payload.level === 'number' && payload.level > 0 ? payload.level : member.level;
  const nextConditions = Array.isArray(payload.conditions) ? [...payload.conditions] : member.conditions;
  return {
    ...member,
    hp_current: nextHp,
    hp_max: nextHpMax,
    hp_temp: typeof payload.hp_temp === 'number' ? payload.hp_temp : member.hp_temp,
    ac: nextAc,
    ac_breakdown: payload.ac_breakdown !== undefined ? payload.ac_breakdown : member.ac_breakdown,
    speed: typeof payload.speed === 'number' ? payload.speed : member.speed,
    passive_perception:
      typeof payload.passive_perception === 'number' ? payload.passive_perception : member.passive_perception,
    stats: payload.stats ? { ...payload.stats } : member.stats,
    initiative_modifier:
      typeof payload.initiative_modifier === 'number' ? payload.initiative_modifier : member.initiative_modifier,
    initiative_advantage:
      typeof payload.initiative_advantage === 'boolean' ? payload.initiative_advantage : member.initiative_advantage,
    level: nextLevel,
    race: payload.race !== undefined ? payload.race : member.race,
    classes: Array.isArray(payload.classes) ? payload.classes : member.classes,
    senses: Array.isArray(payload.senses) ? [...payload.senses] : member.senses,
    features_traits: Array.isArray(payload.features_traits) ? [...payload.features_traits] : member.features_traits,
    conditions: nextConditions,
    damage_resistances: Array.isArray(payload.damage_resistances)
      ? [...payload.damage_resistances]
      : member.damage_resistances,
    damage_immunities: Array.isArray(payload.damage_immunities)
      ? [...payload.damage_immunities]
      : member.damage_immunities,
    damage_vulnerabilities: Array.isArray(payload.damage_vulnerabilities)
      ? [...payload.damage_vulnerabilities]
      : member.damage_vulnerabilities,
    save_advantages: Array.isArray(payload.save_advantages) ? [...payload.save_advantages] : member.save_advantages,
    concentrating_on: payload.concentrating_on !== undefined ? payload.concentrating_on : member.concentrating_on,
    death_saves: payload.death_saves !== undefined ? payload.death_saves : member.death_saves,
    inspiration: typeof payload.inspiration === 'boolean' ? payload.inspiration : member.inspiration,
    exhaustion_level:
      typeof payload.exhaustion_level === 'number' ? payload.exhaustion_level : member.exhaustion_level,
    exhaustion_bypass:
      typeof payload.exhaustion_bypass === 'boolean' ? payload.exhaustion_bypass : member.exhaustion_bypass,
    magic_items_suppressed:
      typeof payload.magic_items_suppressed === 'boolean'
        ? payload.magic_items_suppressed
        : member.magic_items_suppressed,
    dm_modifiers: payload.dm_modifiers !== undefined ? payload.dm_modifiers : member.dm_modifiers,
    dm_short_rest_unlocked:
      typeof payload.dm_short_rest_unlocked === 'boolean'
        ? payload.dm_short_rest_unlocked
        : member.dm_short_rest_unlocked,
    dm_long_rest_unlocked:
      typeof payload.dm_long_rest_unlocked === 'boolean'
        ? payload.dm_long_rest_unlocked
        : member.dm_long_rest_unlocked,
    dm_level_up_unlocked:
      typeof payload.dm_level_up_unlocked === 'boolean'
        ? payload.dm_level_up_unlocked
        : member.dm_level_up_unlocked,
  };
}

export function customMembersStorageKey(campaign: string): string {
  return `phyrexian_forge_paper_party_${campaign}`;
}

export function readCustomPartyMembers(campaign: string): PartyMember[] {
  if (!campaign) return [];
  try {
    const raw = localStorage.getItem(customMembersStorageKey(campaign));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveCustomPartyMembers(campaign: string, members: PartyMember[]): void {
  if (!campaign) return;
  try {
    const paperOnly = members.filter((m) => !m.char_id);
    if (paperOnly.length > 0) {
      localStorage.setItem(customMembersStorageKey(campaign), JSON.stringify(paperOnly));
    } else {
      localStorage.removeItem(customMembersStorageKey(campaign));
    }
  } catch {
    // Ignore storage quota/mode restrictions.
  }
}

export function copyTextWithFallback(
  text: string,
  onSuccess: () => void,
  onFailure: () => void
): void {
  const fallback = () => {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.top = '0';
    textArea.style.left = '0';
    textArea.style.position = 'fixed';
    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();
    try {
      if (document.execCommand('copy')) {
        onSuccess();
      } else {
        onFailure();
      }
    } catch {
      onFailure();
    }
    document.body.removeChild(textArea);
  };

  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(onSuccess, fallback);
  } else {
    fallback();
  }
}

/**
 * Evaluates a DM HP field entry into a clamped target HP:
 * - `+8` / `-12` apply a delta relative to `currentHp`
 * - `45-12` / `30+5` evaluate inline base arithmetic directly
 * - `24` sets an absolute HP value
 */
export function parseHpExpression(raw: string, currentHp: number, maxHp: number): number {
  const trimmed = (raw || '').trim();
  const upper = Math.max(0, maxHp);
  const clamp = (val: number) => Math.max(0, Math.min(upper, val));

  if (!trimmed) return currentHp;

  const baseDeltaMatch = /^(\d+)\s*([+-])\s*(\d+)$/.exec(trimmed);
  if (baseDeltaMatch) {
    const base = parseInt(baseDeltaMatch[1], 10);
    const delta = parseInt(baseDeltaMatch[3], 10);
    return clamp(baseDeltaMatch[2] === '+' ? base + delta : base - delta);
  }

  if (/^[+-]\s*\d+$/.test(trimmed)) {
    const delta = parseInt(trimmed.replace(/\s+/g, ''), 10);
    return isNaN(delta) ? currentHp : clamp(currentHp + delta);
  }

  if (/^\d+$/.test(trimmed)) {
    const typed = parseInt(trimmed, 10);
    return isNaN(typed) ? currentHp : clamp(typed);
  }

  return currentHp;
}
