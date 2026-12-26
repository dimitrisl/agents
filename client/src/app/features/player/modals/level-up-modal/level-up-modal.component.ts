import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  EventEmitter,
  Input,
  OnChanges,
  Optional,
  Output,
  SimpleChanges,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { EMPTY, Subject, catchError, map, switchMap, takeUntil } from 'rxjs';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSelectDirective,
  ForgeSpinnerComponent,
} from '../../../../shared/ui';
import {
  LevelUpAnalysis,
  LevelUpBuildRecommendation,
  LevelUpChoice,
  LevelUpFeatMetadata,
  LevelUpRecommendationsResponse,
  MulticlassOption,
  CharacterSchema,
} from '../../../../core/models/character.model';
import { DiceService } from '../../../../core/services/dice.service';
import { AuthService } from '../../../../core/services/auth.service';
import { abilityModifier, getMulticlassEligibility, is2024Edition } from '../../../../core/rules';
import { hitDieSidesFor } from '../../../../core/data/class-combat.data';
import { environment } from '../../../../../environments/environment';

interface CachedRecommendationEntry {
  builds: LevelUpBuildRecommendation[];
  expiresAt: number;
}

@Component({
  selector: 'app-level-up-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
  ],
  templateUrl: './level-up-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LevelUpModalComponent implements OnChanges {
  private static readonly CACHE_TTL_MS = 30 * 60 * 1000;
  private static readonly CACHE_MAX_ENTRIES = 20;
  private static readonly CACHE_STORAGE_PREFIX = 'pf_lvl_recs_v1::';

  private readonly recommendationsTrigger$ = new Subject<{ forceRefresh: boolean }>();
  private readonly cancelRecommendations$ = new Subject<void>();
  private readonly recommendationsCache = new Map<string, CachedRecommendationEntry>();

  readonly goalPresets = [
    'Max Frontline Survivability',
    'Burst Single-Target DPR',
    'Battlefield Control & Support',
    'RP & Social Utility',
  ];

  constructor(
    private dice: DiceService,
    private http: HttpClient,
    private cdr: ChangeDetectorRef,
    private destroyRef: DestroyRef,
    @Optional() private auth?: AuthService
  ) {
    this.recommendationsTrigger$
      .pipe(
        switchMap(({ forceRefresh }) => {
          if (!this.character) return EMPTY;
          const payload: Record<string, unknown> = {
            character: this.character,
            target_class: this.levelUpClass,
            target_level: this.planningClassLevel,
          };
          const trimmedGoal = this.playerGoal.trim();
          if (trimmedGoal) {
            payload['player_goal'] = trimmedGoal;
          }
          if (forceRefresh) {
            payload['force_refresh'] = true;
          }
          const cacheKey = this.buildRecommendationsCacheKey();
          return this.http
            .post<LevelUpRecommendationsResponse>(`${environment.apiBaseUrl}/forge/level-up-recommendations`, payload)
            .pipe(
              takeUntil(this.cancelRecommendations$),
              map((res) => ({ res, cacheKey })),
              catchError(() => {
                this.recommendationsError =
                  'Could not load build recommendations at this time. You can still proceed with manual choices.';
                this.recommendationsFromCache = false;
                this.isLoadingRecommendations = false;
                this.cdr.markForCheck();
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(({ res, cacheKey }) => {
        const builds = res?.builds || [];
        this.buildRecommendations = builds;
        this.recommendationsFromCache = Boolean(res?.cached);
        this.isLoadingRecommendations = false;
        if (builds.length > 0 && cacheKey) {
          this.writeRecommendationsCache(cacheKey, builds);
        }
        this.cdr.markForCheck();
      });
  }

  @Input() open = false;
  @Input() character: CharacterSchema | null = null;
  @Input() nextLevel = 1;
  @Input() levelUpAnalysis: LevelUpAnalysis | null = null;
  @Input() userChoices: Record<string, any> = {};
  @Input() isAnalyzing = false;
  @Input() isApplying = false;
  @Input() applyError: string | null = null;

  @Output() openChange = new EventEmitter<boolean>();
  @Output() applyLevelUp = new EventEmitter<void>();
  @Output() userChoicesChange = new EventEmitter<Record<string, any>>();

  buildRecommendations: LevelUpBuildRecommendation[] = [];
  isLoadingRecommendations = false;
  recommendationsError: string | null = null;
  recommendationsFromCache = false;
  playerGoal = '';
  showRecommendations = false;
  showMulticlassMatrix = false;
  planningLevel: number | null = null;
  private lastCharacterKey: string | null = null;

  ngOnChanges(changes: SimpleChanges): void {
    const closedModal = changes['open'] && !this.open;
    const prevChar = changes['character']?.previousValue as CharacterSchema | null | undefined;
    const currChar = (changes['character']?.currentValue ?? this.character) as CharacterSchema | null | undefined;
    const prevKey = prevChar ? (prevChar.char_id || prevChar.char_name || '') : this.lastCharacterKey;
    const currKey = currChar ? (currChar.char_id || currChar.char_name || '') : null;
    const switchedHero = Boolean(currKey && prevKey && currKey !== prevKey);
    if (currKey) {
      this.lastCharacterKey = currKey;
    }

    if (closedModal || switchedHero) {
      this.cancelRecommendations$.next();
      this.isLoadingRecommendations = false;
      this.showMulticlassMatrix = false;
      this.showRecommendations = false;
      this.buildRecommendations = [];
      this.recommendationsFromCache = false;
      this.recommendationsError = null;
      this.planningLevel = null;
      if (switchedHero) {
        this.playerGoal = '';
      }
    }
  }

  readonly abilityStatOptions = [
    { code: 'STR', label: 'Strength (STR)' },
    { code: 'DEX', label: 'Dexterity (DEX)' },
    { code: 'CON', label: 'Constitution (CON)' },
    { code: 'INT', label: 'Intelligence (INT)' },
    { code: 'WIS', label: 'Wisdom (WIS)' },
    { code: 'CHA', label: 'Charisma (CHA)' },
  ];

  get characterClasses() {
    if (this.character?.classes && this.character.classes.length > 0) {
      return this.character.classes;
    }
    return [
      {
        class_name: this.character?.char_class || 'Fighter',
        level: this.character?.char_level || 1,
        subclass: this.character?.subclass,
      },
    ];
  }

  get multiclassOptions(): MulticlassOption[] {
    if (this.levelUpAnalysis?.multiclass_options?.length) {
      return this.levelUpAnalysis.multiclass_options;
    }
    return getMulticlassEligibility(this.character);
  }

  get existingClassOptions(): MulticlassOption[] {
    const canonical = this.multiclassOptions.filter((opt) => opt.is_existing);
    const seen = new Set(canonical.map((opt) => opt.class_name.trim().toLowerCase()));
    const custom: MulticlassOption[] = [];
    for (const cls of this.characterClasses) {
      const cname = (cls.class_name || '').trim();
      const low = cname.toLowerCase();
      if (!cname || seen.has(low)) continue;
      seen.add(low);
      const curLvl = Math.max(1, Number(cls.level || 1));
      custom.push({
        class_name: cname,
        is_existing: true,
        current_level: curLvl,
        target_level: curLvl + 1,
        hit_die: hitDieSidesFor(cname),
        eligible: true,
        prerequisite_summary: 'Current class',
        missing_prerequisites: [],
        granted_proficiencies: [],
      });
    }
    return [...canonical, ...custom];
  }

  get newMulticlassOptions(): MulticlassOption[] {
    return this.multiclassOptions.filter((opt) => !opt.is_existing);
  }

  get matrixOptions(): MulticlassOption[] {
    return [...this.existingClassOptions, ...this.newMulticlassOptions];
  }

  get eligibleNewClassCount(): number {
    return this.newMulticlassOptions.filter((opt) => opt.eligible).length;
  }

  private get rawLevelUpClass(): string {
    return (
      this.userChoices['level_up_class'] ||
      this.characterClasses[0]?.class_name ||
      this.character?.char_class ||
      'Fighter'
    );
  }

  get selectedClassOption(): MulticlassOption | null {
    const target = this.rawLevelUpClass.trim().toLowerCase();
    return (
      this.matrixOptions.find(
        (opt) => opt.class_name.trim().toLowerCase() === target,
      ) ?? null
    );
  }

  get isMulticlassingIntoNewClass(): boolean {
    const selected = this.selectedClassOption;
    if (selected) {
      return !selected.is_existing;
    }
    const target = this.rawLevelUpClass.trim().toLowerCase();
    return !this.characterClasses.some(
      (c) => (c.class_name || '').trim().toLowerCase() === target,
    );
  }

  get currentClassPrereqWarning(): string | null {
    const existingNames = new Set(
      this.existingClassOptions.map((c) => c.class_name.trim().toLowerCase()),
    );
    const reasons = new Set<string>();
    for (const opt of this.newMulticlassOptions) {
      for (const reason of opt.missing_prerequisites || []) {
        const beforeReq = (reason.split(' requires ')[0] || '').trim().toLowerCase();
        const normalized = beforeReq.replace(/^current class\s+/, '');
        if (beforeReq.startsWith('current class ') || existingNames.has(normalized)) {
          reasons.add(reason);
        }
      }
    }
    if (reasons.size === 0) return null;
    return `Multiclassing out is locked until existing class prerequisites are met: ${Array.from(reasons).join('; ')}.`;
  }

  get availableClasses(): string[] {
    return this.newMulticlassOptions.map((opt) => opt.class_name);
  }

  hitDieFor(className: string): number {
    return hitDieSidesFor(className);
  }

  toggleMulticlassMatrix(): void {
    this.showMulticlassMatrix = !this.showMulticlassMatrix;
  }

  selectClassFromMatrix(opt: MulticlassOption): void {
    if (!opt.eligible) return;
    this.onClassChange(opt.class_name);
  }

  get levelUpClass() {
    return this.selectedClassOption?.class_name || this.rawLevelUpClass;
  }

  /** Spell list label for Spell Swap (Eldritch Knight & Arcane Trickster draw from the Wizard list). */
  get spellSwapClassLabel(): string {
    const cls = (this.levelUpClass || '').toLowerCase();
    const sub = (
      this.userChoices?.['subclass'] ||
      this.characterClasses.find((c) => c.class_name.toLowerCase() === cls)?.subclass ||
      ''
    ).toLowerCase();
    if (
      (cls === 'fighter' && sub.includes('eldritch knight')) ||
      (cls === 'rogue' && sub.includes('arcane trickster'))
    ) {
      return 'Wizard';
    }
    return this.levelUpClass;
  }

  get targetClassLevel() {
    const cls = this.characterClasses.find(
      (c) => (c.class_name || '').toLowerCase() === this.levelUpClass.toLowerCase()
    );
    return cls ? cls.level + 1 : 1;
  }

  get levelUpHitDie(): number {
    return hitDieSidesFor(this.levelUpClass);
  }

  get conModifier(): number {
    return abilityModifier(this.character?.stats?.CON || 10);
  }

  get perLevelHpBonus(): number {
    if (typeof this.levelUpAnalysis?.hp_bonus_per_level === 'number') {
      return Math.max(0, this.levelUpAnalysis.hp_bonus_per_level);
    }
    if (!this.levelUpAnalysis) return 0;
    const avgBaseGain = Math.floor(this.levelUpHitDie / 2) + 1 + this.conModifier;
    if (avgBaseGain < 1) return 0;
    return Math.max(0, this.levelUpAnalysis.hp_increase - avgBaseGain);
  }

  get planningClassLevel(): number {
    return this.planningLevel ?? this.targetClassLevel;
  }

  get upcomingLevelOptions(): number[] {
    const start = this.targetClassLevel;
    const opts: number[] = [];
    for (let l = start; l <= Math.min(20, start + 5); l++) {
      opts.push(l);
    }
    return opts;
  }

  selectPlanningLevel(lvl: number) {
    if (this.planningLevel === lvl) return;
    this.planningLevel = lvl;
    this.fetchRecommendations(false);
  }

  toggleRecommendations() {
    this.showRecommendations = !this.showRecommendations;
    if (this.showRecommendations && this.buildRecommendations.length === 0 && !this.isLoadingRecommendations) {
      this.fetchRecommendations(false);
    }
  }

  selectGoalPreset(preset: string): void {
    this.playerGoal = this.playerGoal.trim() === preset ? '' : preset;
    this.fetchRecommendations(false);
  }

  fetchRecommendations(forceRefresh = false) {
    if (!this.character) return;
    // Cancel any in-flight HTTP recommendation request so an earlier slow response never overwrites a cache hit.
    this.cancelRecommendations$.next();
    this.recommendationsError = null;
    this.showRecommendations = true;

    const cacheKey = this.buildRecommendationsCacheKey();
    if (!forceRefresh && cacheKey) {
      const cached = this.readRecommendationsCache(cacheKey);
      if (cached) {
        this.buildRecommendations = cached;
        this.recommendationsFromCache = true;
        this.isLoadingRecommendations = false;
        this.cdr.markForCheck();
        return;
      }
    }

    this.recommendationsFromCache = false;
    this.isLoadingRecommendations = true;
    this.cdr.markForCheck();
    this.recommendationsTrigger$.next({ forceRefresh });
  }

  matchingSubclassChoice(build: LevelUpBuildRecommendation): { key: string; value: string } | null {
    return this.findMatchingChoice('subclass', build.recommended_subclass);
  }

  matchingFeatChoice(build: LevelUpBuildRecommendation): { key: string; value: string } | null {
    return this.findMatchingChoice('feat', build.recommended_feat_or_asi);
  }

  canQuickApplyBuild(build: LevelUpBuildRecommendation): boolean {
    if (this.planningClassLevel !== this.targetClassLevel) return false;
    return Boolean(this.matchingSubclassChoice(build) || this.matchingFeatChoice(build));
  }

  applyBuildPicks(build: LevelUpBuildRecommendation): void {
    const subMatch = this.matchingSubclassChoice(build);
    if (subMatch) {
      this.onChoiceChange(subMatch.key, subMatch.value);
    }
    const featMatch = this.matchingFeatChoice(build);
    if (featMatch) {
      this.onChoiceChange(featMatch.key, featMatch.value);
    }
  }

  private findMatchingChoice(
    targetGroup: 'subclass' | 'feat',
    recommendation: string | null | undefined,
  ): { key: string; value: string } | null {
    const rec = String(recommendation || '').trim().toLowerCase();
    if (!rec) return null;
    const strippedRec = rec.replace(/\s*\([^)]*\)\s*$/, '').trim();
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    for (let i = 0; i < choices.length; i++) {
      const choice = choices[i];
      if (this.siblingGroup(choice.type) !== targetGroup) continue;
      // Sort longest option first so specific variants (e.g. "Dragonmark of Sentinel") beat substrings ("Sentinel")
      const options = [...this.availableOptionsFor(choice, i)].sort(
        (a, b) => b.trim().length - a.trim().length
      );
      const exact = options.find((opt) => {
        const optNorm = opt.trim().toLowerCase();
        return optNorm === rec || (Boolean(strippedRec) && optNorm === strippedRec);
      });
      if (exact) {
        return { key: `${choice.type}_${i}`, value: exact };
      }
      const boundaryMatch = options.find((opt) => {
        const optNorm = opt.trim().toLowerCase();
        if (optNorm.length <= 2 || optNorm.startsWith('+')) return false;
        const escaped = optNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(rec);
      });
      if (boundaryMatch) {
        return { key: `${choice.type}_${i}`, value: boundaryMatch };
      }
    }
    return null;
  }

  private buildRecommendationsCacheKey(): string | null {
    if (!this.character) return null;
    const c = this.character;
    const userId = this.auth?.currentUser()?.id || 'anon';
    const charKey = (c.char_id || c.char_name || 'unknown').trim().toLowerCase();
    const version = c.version ?? 0;
    const level = c.char_level ?? 1;
    const edition = is2024Edition(c) ? '2024' : '2014';
    const campaign = (c.active_campaign || '').trim().toLowerCase();
    const classSig = (c.classes || [])
      .map((cl) => `${cl.class_name}:${cl.level}:${cl.subclass || ''}`)
      .join('|')
      .toLowerCase();
    const primarySig = `${c.char_class || ''}:${c.subclass || ''}`.toLowerCase();
    const stats = c.stats;
    const statsSig = stats
      ? `${stats.STR ?? 10}-${stats.DEX ?? 10}-${stats.CON ?? 10}-${stats.INT ?? 10}-${stats.WIS ?? 10}-${stats.CHA ?? 10}`
      : 'default';
    const masterySig = (c.weapon_masteries || []).join(',').toLowerCase();
    const skillSig = `${(c.skill_proficiencies || []).join(',')}|${(c.skill_expertise || []).join(',')}`.toLowerCase();
    const weaponSig = (c.weapons || []).map((w) => w.name).filter(Boolean).join(',').toLowerCase();
    const eqSig = (c.equipment || [])
      .map((e) => (typeof e === 'string' ? e : `${e.name}:${e.equipped ? 1 : 0}:${e.attuned ? 1 : 0}`))
      .join(',')
      .toLowerCase();
    const featSig = (c.features_traits || []).map((f) => f.name).filter(Boolean).join(',').toLowerCase();
    const prepSig = [...(c.prepared_spells || []), ...(c.always_prepared_spells || [])].join(',').toLowerCase();
    const spellCount = Object.values(c.spells || {}).reduce(
      (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
      0
    );
    const companionSig = `${(c.companions || []).map((comp) => `${comp.name}:${comp.is_active}`).join(',')}|${c.wild_shape?.active ? c.wild_shape.beast_name : ''}`;
    const rpSig = [
      c.personality_traits,
      c.ideals,
      c.bonds,
      c.flaws,
      (c.backstory || '').slice(0, 100),
      (c.playstyle_guide || '').slice(0, 100),
    ]
      .map((v) => String(v || '').trim().toLowerCase())
      .join('|');
    const targetClass = this.levelUpClass.trim().toLowerCase();
    const goal = this.playerGoal.trim().toLowerCase();
    return `${userId}::${charKey}::v${version}::c${level}::${edition}::${campaign}::${classSig || primarySig}::${statsSig}::m${masterySig}::k${skillSig}::w${weaponSig}::e${eqSig}::f${featSig}::s${spellCount}:${prepSig}::p${companionSig}::r${rpSig}::${targetClass}::${this.planningClassLevel}::${goal}`;
  }

  private readRecommendationsCache(key: string): LevelUpBuildRecommendation[] | null {
    const now = Date.now();
    const mem = this.recommendationsCache.get(key);
    if (mem) {
      if (mem.expiresAt > now) {
        this.recommendationsCache.delete(key);
        this.recommendationsCache.set(key, mem);
        return mem.builds;
      }
      this.recommendationsCache.delete(key);
    }
    try {
      if (typeof sessionStorage === 'undefined') return null;
      const raw = sessionStorage.getItem(`${LevelUpModalComponent.CACHE_STORAGE_PREFIX}${key}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CachedRecommendationEntry;
      if (!parsed || !Array.isArray(parsed.builds) || parsed.builds.length === 0 || parsed.expiresAt <= now) {
        sessionStorage.removeItem(`${LevelUpModalComponent.CACHE_STORAGE_PREFIX}${key}`);
        return null;
      }
      this.setMemoryCacheEntry(key, parsed);
      return parsed.builds;
    } catch {
      return null;
    }
  }

  private writeRecommendationsCache(key: string, builds: LevelUpBuildRecommendation[]): void {
    const entry: CachedRecommendationEntry = {
      builds,
      expiresAt: Date.now() + LevelUpModalComponent.CACHE_TTL_MS,
    };
    this.setMemoryCacheEntry(key, entry);
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(`${LevelUpModalComponent.CACHE_STORAGE_PREFIX}${key}`, JSON.stringify(entry));
      }
    } catch {
      // Ignore storage quota or SSR/private mode failures cleanly
    }
  }

  private setMemoryCacheEntry(key: string, entry: CachedRecommendationEntry): void {
    if (this.recommendationsCache.has(key)) {
      this.recommendationsCache.delete(key);
    }
    this.recommendationsCache.set(key, entry);
    while (this.recommendationsCache.size > LevelUpModalComponent.CACHE_MAX_ENTRIES) {
      const oldestKey = this.recommendationsCache.keys().next().value;
      if (!oldestKey) break;
      this.recommendationsCache.delete(oldestKey);
    }
  }

  onClassChange(val: string) {
    if (this.isApplying) return;
    const targetOption = this.multiclassOptions.find(
      (o) => o.class_name.trim().toLowerCase() === (val || '').trim().toLowerCase(),
    );
    if (targetOption && !targetOption.is_existing && !targetOption.eligible) {
      return;
    }
    // When changing class, reset other choices like hp_method to avoid mismatched hp increases
    this.planningLevel = null;
    this.userChoices = { 'level_up_class': val };
    this.userChoicesChange.emit(this.userChoices);
    if (this.showRecommendations) {
      this.fetchRecommendations();
    } else {
      this.buildRecommendations = [];
    }
  }

  onChoiceChange(choiceKey: string, val: string) {
    const nextChoices: Record<string, any> = { ...this.userChoices, [choiceKey]: val };
    if (/^subclass_\d+$/.test(choiceKey)) {
      delete nextChoices['spell_swap_out'];
      delete nextChoices['spell_swap_in'];
      for (const k of Object.keys(nextChoices)) {
        if (
          /^spell(?:_secret_\d+)?_\d+$/.test(k) ||
          /^(?:maneuver|hunter_choice|fighting_style|pact_boon|eldritch_invocation|metamagic|infusion|divine_order|primal_order)(?:_\d+)?$/.test(k)
        ) {
          delete nextChoices[k];
        }
      }
    }
    if (choiceKey === 'spell_swap_out') {
      if (!val) {
        delete nextChoices['spell_swap_out'];
        delete nextChoices['spell_swap_in'];
      } else if (
        String(nextChoices['spell_swap_in'] || '').trim().toLowerCase() === val.trim().toLowerCase()
      ) {
        delete nextChoices['spell_swap_in'];
      }
    }
    const topMatch = /^(feat)_(\d+)$/.exec(choiceKey);
    if (topMatch) {
      const [, baseType, idx] = topMatch;
      delete nextChoices[`${baseType}_stat1_${idx}`];
      delete nextChoices[`${baseType}_stat2_${idx}`];
    }
    const stat1Match = /^([a-zA-Z0-9]+)_stat1_(\d+)$/.exec(choiceKey);
    if (stat1Match) {
      const [, baseType, idx] = stat1Match;
      if (nextChoices[`${baseType}_stat2_${idx}`] === val) {
        delete nextChoices[`${baseType}_stat2_${idx}`];
      }
    }
    this.userChoices = nextChoices;
    this.userChoicesChange.emit(this.userChoices);
    this.cdr.markForCheck();
  }

  selectedFeatMeta(choice: LevelUpChoice, choiceVal: string | undefined): LevelUpFeatMetadata | null {
    if (!choiceVal || !choice.feat_metadata) return null;
    return choice.feat_metadata[choiceVal] ?? null;
  }

  showsSingleStatPicker(choice: LevelUpChoice, choiceVal: string | undefined): boolean {
    if (!choiceVal) return false;
    if (choiceVal === '+2 to one Stat') return true;
    if (choice.type !== 'feat' || choiceVal === '+1 to two Stats') return false;
    if (choice.feat_metadata !== undefined) {
      return Boolean(choice.feat_metadata[choiceVal]?.has_stat_choice);
    }
    return false;
  }

  get requiredChoices(): LevelUpChoice[] {
    return this.levelUpAnalysis?.choices_required ?? [];
  }

  get automaticChanges(): LevelUpAnalysis['automatic_changes'] {
    return this.levelUpAnalysis?.automatic_changes ?? [];
  }

  statValue(code: string): number {
    const key = code.toUpperCase();
    // Prefer innate base_stats so stat-setting/boosting items (e.g. Belt of Giant Strength) do not block legal ASIs.
    const baseStats = this.character?.base_stats as Record<string, number> | undefined;
    if (baseStats && baseStats[key] !== undefined && baseStats[key] !== null) {
      return Number(baseStats[key]);
    }
    const stats = this.character?.stats as Record<string, number> | undefined;
    return Number(stats?.[key] ?? 10);
  }

  isGenericAsiChoice(choiceVal: string | undefined): boolean {
    return choiceVal === '+2 to one Stat' || choiceVal === '+1 to two Stats';
  }

  isEpicBoonFeat(choiceVal: string | undefined, choice?: LevelUpChoice): boolean {
    if (!is2024Edition(this.character) || this.nextLevel < 19) return false;
    const cat = choice ? String(this.selectedFeatMeta(choice, choiceVal)?.category ?? '').trim().toLowerCase() : '';
    return (
      cat === 'epic boon' ||
      String(choiceVal ?? '').trim().toLowerCase().startsWith('boon of ')
    );
  }

  statCapForChoice(choiceVal: string | undefined, choice?: LevelUpChoice): number {
    if (this.isGenericAsiChoice(choiceVal)) {
      return 20;
    }
    return this.isEpicBoonFeat(choiceVal, choice) ? 30 : 20;
  }

  isStatAtCap(code: string, choiceVal: string | undefined, choice?: LevelUpChoice): boolean {
    return this.statValue(code) >= this.statCapForChoice(choiceVal, choice);
  }

  isStatDisabledForChoice(code: string, choiceVal: string | undefined, choice?: LevelUpChoice): boolean {
    // Only block already-capped stats for generic ASIs; half-feats (e.g. Resilient, Crusher) remain selectable at 20.
    return this.isGenericAsiChoice(choiceVal) && this.isStatAtCap(code, choiceVal, choice);
  }

  allowedSingleStatsForChoice(choice: LevelUpChoice, choiceVal: string | undefined): { code: string; label: string }[] {
    if (choiceVal === '+2 to one Stat') return this.abilityStatOptions;
    const opts = this.selectedFeatMeta(choice, choiceVal)?.stat_choice_options ?? [];
    if (!opts.length) return this.abilityStatOptions;
    const allowed = new Set(opts.map((o) => o.toUpperCase()));
    return this.abilityStatOptions.filter((s) => allowed.has(s.code));
  }

  secondStatsForChoice(firstStat: string | undefined): { code: string; label: string }[] {
    if (!firstStat) return this.abilityStatOptions;
    return this.abilityStatOptions.filter((s) => s.code !== firstStat);
  }

  private get pendingHpChoiceDeltas(): {
    conModDelta: number;
    addedFeatHpPerLvl: number;
    addedFlatHp: number;
  } {
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    const oldEffCon = Number(this.character?.stats?.CON ?? 10);
    const baseCon = this.statValue('CON');

    let generalConBump = 0;
    let epicBoonConBump = 0;
    let addedFeatHpPerLvl = 0;
    let addedFlatHp = 0;

    choices.forEach((choice, i) => {
      if (choice.type !== 'feat') return;
      const val = this.userChoices[`${choice.type}_${i}`];
      if (!val) return;
      const s1 = String(this.userChoices[`${choice.type}_stat1_${i}`] ?? '').toUpperCase();
      const s2 = String(this.userChoices[`${choice.type}_stat2_${i}`] ?? '').toUpperCase();

      if (val === '+2 to one Stat') {
        if (s1 === 'CON') generalConBump += 2;
      } else if (val === '+1 to two Stats') {
        if (s1 === 'CON') generalConBump += 1;
        if (s2 === 'CON' && s2 !== s1) generalConBump += 1;
      } else {
        const meta = this.selectedFeatMeta(choice, val);
        if (meta) {
          let featConBump = Number(meta.stat_bonus?.['CON'] ?? 0);
          if (meta.has_stat_choice && s1 === 'CON') {
            const opts = meta.stat_choice_options ?? [];
            if (!opts.length || opts.map((o) => o.toUpperCase()).includes('CON')) {
              featConBump += 1;
            }
          }
          if (featConBump > 0) {
            if (this.isEpicBoonFeat(val, choice)) {
              epicBoonConBump += featConBump;
            } else {
              generalConBump += featConBump;
            }
          }
          addedFeatHpPerLvl += Number(meta.hp_bonus_per_level ?? 0);
          addedFlatHp += Number(meta.flat_hp_bonus ?? 0);
        }
      }
    });

    const afterGeneral = Math.max(baseCon, Math.min(20, baseCon + generalConBump));
    const newBaseCon = Math.min(30, afterGeneral + epicBoonConBump);
    const newEffCon = Math.max(oldEffCon, newBaseCon);
    const conModDelta = abilityModifier(newEffCon) - this.conModifier;
    return { conModDelta, addedFeatHpPerLvl, addedFlatHp };
  }

  get previewPendingHpAdjustment(): number {
    if (!this.levelUpAnalysis) return 0;
    const { conModDelta, addedFeatHpPerLvl, addedFlatHp } = this.pendingHpChoiceDeltas;
    return (conModDelta + addedFeatHpPerLvl) * Math.max(1, this.nextLevel) + addedFlatHp;
  }

  get previewNewTotalHp(): number {
    if (!this.levelUpAnalysis) return 0;
    const priorHpBase = this.levelUpAnalysis.new_total_hp - this.levelUpAnalysis.hp_increase;
    const customRaw = this.userChoices['custom_hp_increase'];
    const baseLevelGain =
      this.userChoices['hp_method'] === 'roll' && customRaw !== undefined && Number.isFinite(Number(customRaw))
        ? Number(customRaw)
        : this.levelUpAnalysis.hp_increase;
    return Math.max(1, priorHpBase + baseLevelGain + this.previewPendingHpAdjustment);
  }

  private siblingGroup(choiceType: string): string {
    return choiceType.replace(/_\d+$/, '');
  }

  get hasSpellSwapAvailable(): boolean {
    return Boolean(
      this.levelUpAnalysis?.replaceable_spells?.length &&
        this.levelUpAnalysis?.spell_swap_options?.length
    );
  }

  get swapOutSpell(): string {
    return String(this.userChoices['spell_swap_out'] || '');
  }

  get swapInSpell(): string {
    return String(this.userChoices['spell_swap_in'] || '');
  }

  get hasIncompleteSpellSwap(): boolean {
    return Boolean(this.swapOutSpell) !== Boolean(this.swapInSpell);
  }

  private isSpellChoiceGroup(group: string): boolean {
    return group === 'spell' || group === 'spell_secret';
  }

  private selectedSpellChoicesLower(excludeIndex?: number): Set<string> {
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    const selected = new Set<string>();
    choices.forEach((c, idx) => {
      if (idx === excludeIndex || !this.isSpellChoiceGroup(this.siblingGroup(c.type))) return;
      const val = this.userChoices[`${c.type}_${idx}`];
      if (val && typeof val === 'string') {
        const norm = val.trim().toLowerCase();
        if (norm) selected.add(norm);
      }
    });
    return selected;
  }

  get filteredSwapInOptions(): string[] {
    const options = this.levelUpAnalysis?.spell_swap_options ?? [];
    if (!options.length) return [];
    const dropNorm = this.swapOutSpell.trim().toLowerCase();
    const chosenSpells = this.selectedSpellChoicesLower();
    return options.filter((opt) => {
      const norm = String(opt).trim().toLowerCase();
      return norm !== dropNorm && !chosenSpells.has(norm);
    });
  }

  availableOptionsFor(choice: LevelUpChoice, idx: number): string[] {
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    const targetGroup = this.siblingGroup(choice.type);
    const currentRaw = this.userChoices[`${choice.type}_${idx}`];
    const currentNorm = typeof currentRaw === 'string' ? currentRaw.trim().toLowerCase() : '';
    const takenBySiblings = new Set<string>();
    choices.forEach((c, j) => {
      if (j !== idx && this.siblingGroup(c.type) === targetGroup) {
        const val = this.userChoices[`${c.type}_${j}`];
        if (val && typeof val === 'string') {
          const norm = val.trim().toLowerCase();
          if (norm !== currentNorm) {
            takenBySiblings.add(norm);
          }
        }
      }
    });
    if (this.isSpellChoiceGroup(targetGroup) && this.swapInSpell) {
      const swapInNorm = this.swapInSpell.trim().toLowerCase();
      if (swapInNorm && swapInNorm !== currentNorm) {
        takenBySiblings.add(swapInNorm);
      }
    }
    if (takenBySiblings.size === 0) return choice.options;
    return choice.options.filter((opt) => !takenBySiblings.has(String(opt).trim().toLowerCase()));
  }

  get hasDuplicateSiblingChoices(): boolean {
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    const seenByGroup = new Map<string, Set<string>>();
    for (let i = 0; i < choices.length; i++) {
      const choice = choices[i];
      const raw = this.userChoices[`${choice.type}_${i}`];
      if (!raw || typeof raw !== 'string') continue;
      const norm = raw.trim().toLowerCase();
      if (!norm) continue;
      const group = this.siblingGroup(choice.type);
      let bucket = seenByGroup.get(group);
      if (!bucket) {
        bucket = new Set<string>();
        seenByGroup.set(group, bucket);
      }
      if (bucket.has(norm)) {
        return true;
      }
      bucket.add(norm);
    }
    const swapInNorm = this.swapInSpell.trim().toLowerCase();
    if (
      swapInNorm &&
      (seenByGroup.get('spell')?.has(swapInNorm) || seenByGroup.get('spell_secret')?.has(swapInNorm))
    ) {
      return true;
    }
    return false;
  }

  get hasIncompleteStatChoices(): boolean {
    const choices = this.levelUpAnalysis?.choices_required ?? [];
    return choices.some((choice, i) => {
      if (choice.type !== 'feat') return false;
      const val = this.userChoices[`${choice.type}_${i}`];
      if (!val) return false;
      const s1 = String(this.userChoices[`${choice.type}_stat1_${i}`] ?? '').trim().toUpperCase();
      const s2 = String(this.userChoices[`${choice.type}_stat2_${i}`] ?? '').trim().toUpperCase();
      if (val === '+2 to one Stat') {
        return !s1 || this.isStatAtCap(s1, val);
      }
      if (val === '+1 to two Stats') {
        return !s1 || !s2 || s1 === s2 || this.isStatAtCap(s1, val) || this.isStatAtCap(s2, val);
      }
      if (this.showsSingleStatPicker(choice, val)) {
        if (!s1) return true;
        const allowed = this.allowedSingleStatsForChoice(choice, val).map((s) => s.code);
        return !allowed.includes(s1);
      }
      return false;
    });
  }

  get hasIncompleteMulticlassSkillChoice(): boolean {
    return this.hasIncompleteMulticlassChoices;
  }

  get hasIncompleteMulticlassChoices(): boolean {
    const required = this.levelUpAnalysis?.choices_required || [];
    return required.some(
      (choice, i) =>
        (choice.type === 'skill' || choice.type === 'tool') &&
        !this.userChoices[`${choice.type}_${i}`],
    );
  }

  get applyBlockedReason(): string | null {
    if (this.isApplying) return null;
    if (this.isAnalyzing) return 'Updating class analysis...';
    if (this.hasDuplicateSiblingChoices) {
      return 'Duplicate option selected across sibling choices — pick distinct options.';
    }
    if (this.hasIncompleteMulticlassChoices) {
      return 'Select required multiclass skill/tool choices above.';
    }
    if (this.hasIncompleteStatChoices) {
      const choices = this.levelUpAnalysis?.choices_required ?? [];
      const hasMaxed = choices.some((c, i) => {
        if (c.type !== 'feat') return false;
        const val = this.userChoices[`${c.type}_${i}`];
        const s1 = String(this.userChoices[`${c.type}_stat1_${i}`] ?? '').trim().toUpperCase();
        const s2 = String(this.userChoices[`${c.type}_stat2_${i}`] ?? '').trim().toUpperCase();
        return (
          (val === '+2 to one Stat' && Boolean(s1) && this.isStatAtCap(s1, val)) ||
          (val === '+1 to two Stats' &&
            ((Boolean(s1) && this.isStatAtCap(s1, val)) || (Boolean(s2) && this.isStatAtCap(s2, val))))
        );
      });
      if (hasMaxed) {
        return 'Selected ability score is already at the cap (20) — pick a different stat.';
      }
      return 'Complete your Ability Score / Half-Feat stat selection above.';
    }
    if (this.hasIncompleteSpellSwap) {
      return 'Pick a replacement spell or set Replace Spell back to None.';
    }
    return null;
  }

  selectHpAverage() {
    if (!this.levelUpAnalysis) return;
    this.onChoiceChange('hp_method', 'average');
    this.onChoiceChange('custom_hp_increase', this.levelUpAnalysis.hp_increase.toString());
  }

  rollHp() {
    if (this.userChoices['hp_method'] === 'roll') return; // locked after first roll
    if (!this.character) return;

    const dieSize = this.levelUpHitDie;
    const bonusPerLvl = this.perLevelHpBonus;
    const bonus = this.conModifier + bonusPerLvl;

    const roll = this.dice.roll({ numDice: 1, sides: dieSize, modifier: bonus });
    // D&D HP gain minimum is 1
    const finalHpGain = Math.max(1, roll.total);

    this.onChoiceChange('hp_method', 'roll');
    this.onChoiceChange('hp_bonus_included', bonusPerLvl.toString());
    this.onChoiceChange('custom_hp_increase', finalHpGain.toString());
  }
}
