import type { MonsterAction, MonsterStats, MonsterTrait } from './bestiary.model';

export interface CurrencySchema {
  pp: number;
  gp: number;
  ep: number;
  sp: number;
  cp: number;
}

export type LootStashItemType = 'equipment' | 'weapon' | 'homebrew' | 'other';
export type LootContainerKind = 'corpse' | 'chest' | 'stash';

export interface LootStashItem {
  item_id: string;
  name: string;
  item_type: LootStashItemType;
  quantity: number;
  description?: string;
  weight?: number | null;
  rarity?: string | null;
  data?: Record<string, any>;
  added_by?: string | null;
}

export interface TreasuryLedgerEntry {
  id: string;
  actor: string;
  action:
    | 'deposit'
    | 'withdraw'
    | 'claim'
    | 'dm_grant'
    | 'dm_remove'
    | 'corpse_to_treasury'
    | 'policy';
  summary: string;
  timestamp: string;
}

export interface PartyTreasury {
  campaign_name: string;
  currency: CurrencySchema;
  items: LootStashItem[];
  allow_player_withdraw: boolean;
  ledger: TreasuryLedgerEntry[];
  updated_at?: string | null;
}

export interface LootContainer {
  container_id: string;
  campaign_name: string;
  name: string;
  kind: LootContainerKind;
  combatant_id?: string | null;
  combatant_name?: string | null;
  is_revealed: boolean;
  is_locked: boolean;
  dm_notes: string;
  currency: CurrencySchema;
  items: LootStashItem[];
  version?: number;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface EncounterPresetCombatant {
  name: string;
  hp: number;
  max_hp: number;
  ac: number;
  dex: number;
  initiative: number;
  cr?: string | number | null;
  xp?: number | null;
  size?: string | null;
  statblock?: string | null;
  portrait?: string | null;
  stats?: MonsterStats | null;
  traits?: MonsterTrait[];
  actions?: MonsterAction[];
  legendary_actions?: MonsterAction[];
  loot_currency?: CurrencySchema;
  loot_items?: LootStashItem[];
  loot_dm_notes?: string;
}

export interface EncounterPreset {
  preset_id: string;
  campaign_name: string;
  name: string;
  description: string;
  difficulty_hint?: string | null;
  combatants: EncounterPresetCombatant[];
  created_at?: string | null;
  updated_at?: string | null;
}

export interface EncounterPresetLoadResponse {
  success: boolean;
  message: string;
  encounter: {
    round: number;
    activeCombatantId: string | null;
    combatants: any[];
    danger_indicator?: string;
  };
  spawned_containers_count: number;
  danger_indicator?: string | null;
}

export interface LootClaimResponse {
  success: boolean;
  claimed_item?: LootStashItem;
  claimed_currency?: CurrencySchema;
  container: LootContainer;
  treasury?: PartyTreasury | null;
}

export function emptyCurrency(): CurrencySchema {
  return { pp: 0, gp: 0, ep: 0, sp: 0, cp: 0 };
}

export function hasAnyCoins(curr?: Partial<CurrencySchema> | null): boolean {
  if (!curr) return false;
  return (
    (curr.pp || 0) > 0 ||
    (curr.gp || 0) > 0 ||
    (curr.ep || 0) > 0 ||
    (curr.sp || 0) > 0 ||
    (curr.cp || 0) > 0
  );
}

export function formatCoinsSummary(curr?: Partial<CurrencySchema> | null): string {
  if (!curr) return '';
  const parts: string[] = [];
  if (curr.pp) parts.push(`${curr.pp} PP`);
  if (curr.gp) parts.push(`${curr.gp} GP`);
  if (curr.ep) parts.push(`${curr.ep} EP`);
  if (curr.sp) parts.push(`${curr.sp} SP`);
  if (curr.cp) parts.push(`${curr.cp} CP`);
  return parts.join(' · ');
}
