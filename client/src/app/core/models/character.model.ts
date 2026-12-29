export interface StatBlock {
  [key: string]: number;
  STR: number;
  DEX: number;
  CON: number;
  INT: number;
  WIS: number;
  CHA: number;
}

/** A situational weapon bonus, e.g. "vs Undead" +1d6 radiant, switched on before rolling. */
export interface WeaponEffect {
  label: string;
  /** Extra damage dice such as `1d6`; empty when the effect is a flat bonus or a note. */
  dice?: string;
  damage_bonus?: number;
  attack_bonus?: number;
  damage_type?: string;
  /** Non-numeric rider text, e.g. "Instant death on a finishing hit". */
  note?: string;
}

export interface Weapon {
  name: string;
  attack_bonus: string;
  damage_dice?: string;
  damage_bonus?: string;
  range?: string;
  properties?: string;
  is_custom?: boolean;
  magic_bonus?: number;
  ability_modifier?: string;
  damage?: string;
  description?: string;
  proficient?: boolean;
  misc_attack_bonus?: number;
  misc_damage_bonus?: number;
  damage_type?: string;
  conditional_effects?: WeaponEffect[];
  exhaustion_attack_penalty_applied?: number;
  dm_attack_bonus_applied?: number;
  dm_damage_bonus_applied?: number;
  global_attack_bonus_applied?: number;
  global_damage_bonus_applied?: number;
  magic_bonus_suppressed_applied?: number;
  ammo_count?: number | null;
  ammo_max?: number | null;
  weight?: number | null;
  resolved_weight_lb?: number | null;
  weight_ignored?: boolean;
}

export type EncumbranceStatus =
  | 'unencumbered'
  | 'encumbered'
  | 'heavily_encumbered'
  | 'over_capacity';

export interface WeightBreakdown {
  equipment_lb: number;
  weapons_lb: number;
  coins_lb: number;
  multiplier: number;
  capacity_sources: string[];
  encumbered_threshold_lb: number;
  heavily_encumbered_threshold_lb: number;
  push_drag_lift_lb: number;
}

export interface CurrencyBlock {
  cp: number;
  sp: number;
  ep: number;
  gp: number;
  pp: number;
}

export interface ClassResource {
  name: string;
  current: number;
  max: number;
  recharge: 'short' | 'long';
  /** Filled in by the server from the class rules (data/rules/class_resources.json); follows level-ups. */
  auto?: boolean;
  /** Extra uses on top of the rules max (item, feat, house rule) — kept across level-ups. */
  bonus?: number;
}

export interface EquipmentItem {
  name: string;
  quantity?: number;
  equipped?: boolean;
  attuned?: boolean;
  ac_bonus?: number;
  save_bonus?: number;
  ability_check_bonus?: number;
  spell_attack_bonus?: number;
  spell_save_dc_bonus?: number;
  bow_damage_bonus?: number;
  mod1?: string;
  val1?: number;
  mod2?: string;
  val2?: number;
  /** Free-text notes from the sheet, e.g. "+1 AC/saves". */
  description?: string;
  weight?: number | null;
  resolved_weight_lb?: number | null;
  weight_ignored?: boolean;
  uses_current?: number | null;
  uses_max?: number | null;
}

export interface FeatureTrait {
  name: string;
  description: string;
  source?: string;
}

export interface Advancement {
  level: number;
  type: string;
  name: string;
  description: string;
}

export interface SpellList {
  cantrips?: string[];
  level_1?: string[];
  level_2?: string[];
  level_3?: string[];
  level_4?: string[];
  level_5?: string[];
  level_6?: string[];
  level_7?: string[];
  level_8?: string[];
  level_9?: string[];
}

export interface AcBreakdown {
  base: number;
  base_source: string;
  armor_type?: string;
  dex_mod: number;
  dex_applied: number;
  dex_cap?: number | null;
  shield_bonus: number;
  shield_name?: string | null;
  defense_bonus: number;
  other_bonuses?: { name: string; bonus: number }[];
  total: number;
  formula_text: string;
}

export interface DmModifiers {
  attack_bonus?: number;
  damage_bonus?: number;
  ac_bonus?: number;
  speed_bonus?: number;
  hp_max_bonus?: number;
  initiative_bonus?: number;
  saving_throws_bonus?: number;
  ability_checks_bonus?: number;
  spell_save_dc_bonus?: number;
  passive_perception_bonus?: number;
  note?: string;
}

export interface ClassEntry {
  class_name: string;
  level: number;
  subclass?: string;
}

export type CompanionKind =
  | 'beast_form'
  | 'familiar'
  | 'primal_companion'
  | 'steel_defender'
  | 'eldritch_cannon'
  | 'drake_companion'
  | 'steed'
  | 'summon'
  | 'sidekick'
  | 'custom';

export type SidekickClass = 'warrior' | 'expert' | 'spellcaster';
export type SidekickRole = 'attacker' | 'defender' | 'mage' | 'healer' | 'prodigy' | string;

export interface CompanionAttack {
  name: string;
  kind?: 'attack' | 'save' | 'utility';
  attack_bonus: number;
  base_attack_bonus?: number | null;
  damage: string;
  damage_type?: string;
  notes?: string;
}

export interface Companion {
  id: string;
  name: string;
  kind: CompanionKind;
  template_id?: string | null;
  auto_scale?: boolean;
  creature_type: string;
  size?: string;
  cr?: string | null;
  ac: number;
  hp_current: number;
  hp_max: number;
  hp_temp?: number;
  speed: string;
  stats: StatBlock;
  saving_throws?: string[];
  senses?: string[];
  attacks: CompanionAttack[];
  traits: FeatureTrait[];
  is_active: boolean;
  notes?: string;
  recommended?: boolean;
  // Persistence & MongoDB Sidekick progression fields
  owner_id?: string | null;
  char_id?: string | null;
  campaign_name?: string | null;
  sidekick_class?: SidekickClass | null;
  sidekick_subclass?: SidekickRole | null;
  sidekick_level?: number | null;
  hit_die?: number | null;
  base_hp_max?: number | null;
  base_ac?: number | null;
  base_stats?: StatBlock | null;
  spells?: string[];
  spell_slots?: Record<string, { max: number; used: number }>;
  spell_ability?: string | null;
  spell_save_dc?: number | null;
  version?: number;
  updated_at?: string | null;
}

export interface OfficialSidekickFeature {
  level: number;
  name: string;
  description: string;
}

export interface OfficialSidekickDoc {
  id: string;
  sidekick_class: SidekickClass;
  edition: string;
  name: string;
  summary: string;
  roles: string[];
  default_role?: SidekickRole | null;
  asi_levels: number[];
  features: OfficialSidekickFeature[];
  role_configs?: Record<
    string,
    {
      label: string;
      ability: string;
      spell_list: string;
      spells_by_tier: Record<number, string[]>;
    }
  >;
  slot_table?: Record<string, Record<string, number>>;
}

export interface CompanionCatalogResponse {
  edition: string;
  official_sidekicks: OfficialSidekickDoc[];
  companion_templates: Companion[];
}

export interface WildShapeState {
  active: boolean;
  beast_id?: string | null;
  beast_name: string;
  cr?: string | null;
  beast_ac: number;
  beast_hp_current: number;
  beast_hp_max: number;
  beast_speed: string;
  beast_stats: StatBlock;
  beast_senses?: string[];
  attacks: CompanionAttack[];
  traits: FeatureTrait[];
  temp_hp_granted?: number;
  edition_mode: '2014' | '2024';
}

export interface CharacterSchema {
  char_id?: string;
  owner_id?: string;
  version?: number;
  char_name: string;
  is_npc?: boolean;
  gender?: string;
  char_class: string;
  subclass?: string;
  char_level: number;
  classes?: ClassEntry[];
  race: string;
  background: string;
  alignment?: string;
  backstory?: string;
  armor_class: number;
  ac_breakdown?: AcBreakdown;
  hp_max: number;
  hp_current?: number;
  hp_temp?: number;
  death_saves?: { successes: number; failures: number };
  hit_dice_used?: number;
  hit_dice_used_by_size?: Record<string, number>;
  speed: number;
  proficiency_bonus: number;
  stats: StatBlock;
  saving_throws?: string[];
  weapon_proficiencies?: string[];
  senses?: string[];
  damage_resistances?: string[];
  damage_immunities?: string[];
  damage_vulnerabilities?: string[];
  derived_damage_resistances?: string[];
  derived_damage_immunities?: string[];
  save_advantages?: string[];
  skills?: Record<string, number>;
  skill_proficiencies?: string[];
  skill_expertise?: string[];
  weapon_masteries?: string[];
  weapons?: Weapon[];
  equipment?: EquipmentItem[];
  features_traits?: FeatureTrait[];
  spells?: SpellList;
  prepared_spells?: string[];
  always_prepared_spells?: string[];
  max_prepared_spells?: number | null;
  spell_slots?: Record<
    string,
    { max: number; used: number; level?: number; pact_max?: number; pact_used?: number }
  >;
  concentrating_on?: string;
  conditions?: string[];
  spell_ability?: string;
  spell_save_dc?: number;
  spell_attack_bonus?: string;
  hit_dice?: string;
  passive_perception?: number;
  saving_throw_values?: Record<string, number>;
  initiative_modifier?: number;
  initiative_advantage?: boolean;
  athletics_advantage?: boolean;
  advancements?: Advancement[];
  personality_traits?: string;
  ideals?: string;
  bonds?: string;
  flaws?: string;
  languages?: string[];
  tool_proficiencies?: string[];
  char_portrait?: string;
  playstyle_guide?: string;
  dnd_edition?: string;
  ruleset_version?: string;
  active_campaign?: string;
  inspiration?: boolean;
  exhaustion_level?: number;
  exhaustion_bypass?: boolean;
  magic_items_suppressed?: boolean;
  dm_modifiers?: DmModifiers;
  dm_short_rest_unlocked?: boolean;
  dm_long_rest_unlocked?: boolean;
  dm_level_up_unlocked?: boolean;
  dm_hp_bonus_applied?: number;
  currency?: CurrencyBlock;
  class_resources?: ClassResource[];
  companions?: Companion[];
  wild_shape?: WildShapeState | null;
  total_weight_lb?: number;
  carrying_capacity_lb?: number;
  encumbrance_status?: EncumbranceStatus;
  weight_breakdown?: WeightBreakdown;
  base_stats?: StatBlock;
  base_speed?: number;
  heavy_armor_speed_penalty?: number;
  base_hp_max?: number;
  pre_dm_hp_max?: number;
  equip_hp_bonus?: number;
  feat_hp_bonus?: number;
  con_mod_applied?: number;
  global_attack_bonus?: number;
  global_damage_bonus?: number;
  initiative_bonus?: number;
  equip_stat_bonuses?: { [key: string]: number };
}

export interface LevelUpFeatMetadata {
  has_stat_choice: boolean;
  stat_choice_options: string[];
  stat_bonus: Record<string, number>;
  hp_bonus_per_level: number;
  flat_hp_bonus?: number;
  category?: string;
}

export interface LevelUpChoice {
  type: string;
  label: string;
  options: string[];
  ai_recommendation?: string;
  reasoning?: string;
  feat_metadata?: Record<string, LevelUpFeatMetadata>;
}

export interface MulticlassOption {
  class_name: string;
  is_existing: boolean;
  current_level: number;
  target_level: number;
  hit_die: number;
  eligible: boolean;
  prerequisite_summary: string;
  missing_prerequisites: string[];
  granted_proficiencies: string[];
}

export interface LevelUpAnalysis {
  automatic_changes: FeatureTrait[];
  hp_increase: number;
  hp_bonus_per_level?: number;
  new_total_hp: number;
  choices_required: LevelUpChoice[];
  replaceable_spells?: string[];
  spell_swap_options?: string[];
  multiclass_options?: MulticlassOption[];
  updated_proficiency_bonus?: number;
  updated_spell_slots?: Record<string, number>;
  new_spells_known?: string[];
  new_features?: FeatureTrait[]; // Alias
}

export interface LevelUpApplyRequest {
  character_id: string;
  analysis: LevelUpAnalysis;
  user_choices?: Record<string, any>;
}

export interface LevelUpBuildRecommendation {
  build_name: string;
  theme: string;
  playstyle_summary: string;
  personal_rationale?: string | null;
  synergy_tags?: string[];
  pros: string[];
  cons: string[];
  recommended_subclass?: string | null;
  recommended_feat_or_asi?: string | null;
  recommended_spells: string[];
  key_tactics: string[];
  future_milestones?: string[];
}

export interface LevelUpRecommendationsResponse {
  character_name: string;
  target_class: string;
  target_level: number;
  cached?: boolean;
  builds: LevelUpBuildRecommendation[];
}
