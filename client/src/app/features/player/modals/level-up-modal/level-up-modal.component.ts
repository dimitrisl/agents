import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  inject,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { EMPTY, Subject, catchError, switchMap, takeUntil } from 'rxjs';
import { ForgeBadgeComponent, ForgeButtonDirective, ForgeModalComponent, ForgeSelectDirective, ForgeSpinnerComponent } from '../../../../shared/ui';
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
import { abilityModifier, getMulticlassEligibility, is2024Edition } from '../../../../core/rules';
import { hitDieSidesFor } from '../../../../core/data/class-combat.data';
import { environment } from '../../../../../environments/environment';

@Component({
  selector: 'app-level-up-modal',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeModalComponent,
    ForgeSelectDirective,
    ForgeSpinnerComponent,
  ],
  templateUrl: './level-up-modal.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LevelUpModalComponent implements OnChanges {
  private readonly destroyRef = inject(DestroyRef);
  private readonly recommendationsTrigger$ = new Subject<void>();
  private readonly cancelRecommendations$ = new Subject<void>();

  constructor(
    private dice: DiceService,
    private http: HttpClient,
    private cdr: ChangeDetectorRef
  ) {
    this.recommendationsTrigger$
      .pipe(
        switchMap(() => {
          if (!this.character) return EMPTY;
          return this.http
            .post<LevelUpRecommendationsResponse>(`${environment.apiBaseUrl}/forge/level-up-recommendations`, {
              character: this.character,
              target_class: this.levelUpClass,
              target_level: this.planningClassLevel,
            })
            .pipe(
              takeUntil(this.cancelRecommendations$),
              catchError(() => {
                this.recommendationsError =
                  'Could not load build recommendations at this time. You can still proceed with manual choices.';
                this.isLoadingRecommendations = false;
                this.cdr.markForCheck();
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((res) => {
        this.buildRecommendations = res?.builds || [];
        this.isLoadingRecommendations = false;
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

  @Output() openChange = new EventEmitter<boolean>();
  @Output() applyLevelUp = new EventEmitter<void>();
  @Output() userChoicesChange = new EventEmitter<Record<string, any>>();

  buildRecommendations: LevelUpBuildRecommendation[] = [];
  isLoadingRecommendations = false;
  recommendationsError: string | null = null;
  showRecommendations = false;
  showMulticlassMatrix = false;
  planningLevel: number | null = null;

  ngOnChanges(changes: SimpleChanges): void {
    const closedModal = changes['open'] && !this.open;
    const prevChar = changes['character']?.previousValue as CharacterSchema | null | undefined;
    const currChar = changes['character']?.currentValue as CharacterSchema | null | undefined;
    const prevKey = prevChar ? (prevChar.char_id || prevChar.char_name || '') : null;
    const currKey = currChar ? (currChar.char_id || currChar.char_name || '') : null;
    const switchedHero = Boolean(changes['character'] && prevChar && currKey !== prevKey);

    if (closedModal || switchedHero) {
      this.cancelRecommendations$.next();
      this.isLoadingRecommendations = false;
      this.showMulticlassMatrix = false;
      this.showRecommendations = false;
      this.buildRecommendations = [];
      this.recommendationsError = null;
      this.planningLevel = null;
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
    this.fetchRecommendations();
  }

  toggleRecommendations() {
    this.showRecommendations = !this.showRecommendations;
    if (this.showRecommendations && this.buildRecommendations.length === 0 && !this.isLoadingRecommendations) {
      this.fetchRecommendations();
    }
  }

  fetchRecommendations() {
    if (!this.character) return;
    this.isLoadingRecommendations = true;
    this.recommendationsError = null;
    this.showRecommendations = true;
    this.recommendationsTrigger$.next();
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
    const baseCon = Number(this.character?.stats?.CON ?? 10);
    const is2024 = is2024Edition(this.character);
    const statCap = is2024 && this.nextLevel >= 19 ? 30 : 20;

    let conBump = 0;
    let addedFeatHpPerLvl = 0;
    let addedFlatHp = 0;

    choices.forEach((choice, i) => {
      if (choice.type !== 'feat') return;
      const val = this.userChoices[`${choice.type}_${i}`];
      if (!val) return;
      const s1 = String(this.userChoices[`${choice.type}_stat1_${i}`] ?? '').toUpperCase();
      const s2 = String(this.userChoices[`${choice.type}_stat2_${i}`] ?? '').toUpperCase();

      if (val === '+2 to one Stat') {
        if (s1 === 'CON') conBump += 2;
      } else if (val === '+1 to two Stats') {
        if (s1 === 'CON') conBump += 1;
        if (s2 === 'CON' && s2 !== s1) conBump += 1;
      } else {
        const meta = this.selectedFeatMeta(choice, val);
        if (meta) {
          conBump += Number(meta.stat_bonus?.['CON'] ?? 0);
          if (meta.has_stat_choice && s1 === 'CON') {
            const opts = meta.stat_choice_options ?? [];
            if (!opts.length || opts.map((o) => o.toUpperCase()).includes('CON')) {
              conBump += 1;
            }
          }
          addedFeatHpPerLvl += Number(meta.hp_bonus_per_level ?? 0);
          addedFlatHp += Number(meta.flat_hp_bonus ?? 0);
        }
      }
    });

    const newCon = Math.min(statCap, baseCon + conBump);
    const conModDelta = abilityModifier(newCon) - this.conModifier;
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
        return !s1;
      }
      if (val === '+1 to two Stats') {
        return !s1 || !s2 || s1 === s2;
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
