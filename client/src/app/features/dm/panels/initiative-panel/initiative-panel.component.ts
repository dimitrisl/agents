import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  HostListener,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Subject, Subscription } from 'rxjs';
import { debounceTime, distinctUntilChanged } from 'rxjs/operators';
import {
  ForgeBadgeComponent,
  ForgeButtonDirective,
  ForgeEmptyStateComponent,
  ForgeIconComponent,
  ForgeInputDirective,
  ForgeModalComponent,
  ForgeSpinnerComponent,
} from '../../../../shared/ui';
import type {
  CombatantCondition,
  InitiativeCombatant,
} from '../../../../core/models/initiative.model';
import type { BestiaryMonster } from '../../../../core/models/bestiary.model';
import type { LootContainer } from '../../../../core/models/campaign-loot.model';
import type { PartyMember } from '../../../../core/models/party.model';
import { BrokenPortraitTracker } from '../../../../core/utils/portrait';
import { parseHpExpression } from '../../services/dm-workspace.utils';

/** The three dots the tracker draws for each half of a death-save tally. */
const DEATH_SAVE_SLOTS = [1, 2, 3];

@Component({
  selector: 'app-initiative-panel',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ForgeBadgeComponent,
    ForgeButtonDirective,
    ForgeEmptyStateComponent,
    ForgeIconComponent,
    ForgeInputDirective,
    ForgeModalComponent,
    ForgeSpinnerComponent,
  ],
  templateUrl: './initiative-panel.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InitiativePanelComponent implements OnChanges, OnDestroy {
  readonly portraits = new BrokenPortraitTracker();
  readonly conditionDurationPresets = [0, 1, 2, 10] as const;
  @Input() combatants: InitiativeCombatant[] = [];
  @Input() activeCombatantId: string | null = null;
  @Input() round = 0;
  @Input() dangerIndicator = '';
  @Input() availableConditions: string[] = [];
  @Input() partyMembers: PartyMember[] = [];

  memberForCombatant(combatant: InitiativeCombatant): PartyMember | null {
    if (!combatant.is_player) return null;
    if (combatant.char_id) {
      const byId = this.partyMembers.find((m) => m.char_id === combatant.char_id);
      if (byId) return byId;
    }
    return this.partyMembers.find((m) => !m.char_id && m.name === combatant.name) || null;
  }

  dangerTone(): 'danger' | 'accent' | 'muted' {
    const val = (this.dangerIndicator || '').toLowerCase();
    if (val.includes('deadly') || val.includes('high')) return 'danger';
    if (val.includes('hard') || val.includes('medium') || val.includes('moderate')) return 'accent';
    return 'muted';
  }
  @Input() newCombatantName = '';
  @Input() newCombatantInit = 10;
  @Input() newCombatantHp = 20;
  @Input() newCombatantAc = 12;

  // Quick-Add Inputs & Outputs
  @Input() quickAddResults: BestiaryMonster[] = [];
  @Input() isSearching = false;
  @Input() presetCount = 0;
  @Input() lootContainers: LootContainer[] = [];

  @Output() openPresets = new EventEmitter<void>();
  @Output() openCombatantLoot = new EventEmitter<InitiativeCombatant>();
  @Output() searchBestiary = new EventEmitter<{
    query: string;
    includeOfficial: boolean;
    includeMine: boolean;
    includeCommunity: boolean;
  }>();
  @Output() addMonster = new EventEmitter<BestiaryMonster>();

  @Output() newCombatantNameChange = new EventEmitter<string>();
  @Output() newCombatantInitChange = new EventEmitter<number>();
  @Output() newCombatantHpChange = new EventEmitter<number>();
  @Output() newCombatantAcChange = new EventEmitter<number>();
  @Output() importParty = new EventEmitter<void>();
  @Output() rollAll = new EventEmitter<void>();
  @Output() rollMonstersOnly = new EventEmitter<void>();
  @Output() requestInitiative = new EventEmitter<void>();
  @Output() initiativeChange = new EventEmitter<{ combatant: InitiativeCombatant; initiative: number }>();
  @Output() acChange = new EventEmitter<{ combatant: InitiativeCombatant; ac: number }>();
  @Output() advanceTurn = new EventEmitter<void>();
  @Output() rewindTurn = new EventEmitter<void>();
  @Output() endCombat = new EventEmitter<void>();
  @Output() addCombatant = new EventEmitter<void>();
  @Output() openStatblock = new EventEmitter<InitiativeCombatant>();
  @Output() removeCombatant = new EventEmitter<number>();
  @Output() hpChange = new EventEmitter<{ combatant: InitiativeCombatant; hp: number }>();
  @Output() applyCondition = new EventEmitter<{
    combatant: InitiativeCombatant;
    condition: string;
    rounds: number;
  }>();
  @Output() removeCondition = new EventEmitter<{
    combatant: InitiativeCombatant;
    condition: string;
  }>();
  @Output() setDeathSave = new EventEmitter<{
    combatant: InitiativeCombatant;
    kind: 'successes' | 'failures';
    value: number;
  }>();

  readonly deathSaveSlots = DEATH_SAVE_SLOTS;

  // Quick-Add Local State & Source Filters (Official & Mine default ON, 3rd-Party defaults OFF)
  quickAddQuery = '';
  includeOfficial = true;
  includeMine = true;
  includeCommunity = false;
  isDropdownOpen = false;

  private searchSubject = new Subject<string>();
  private searchSub?: Subscription;

  /** Local to the panel: a destructive action asks before it fires. */
  showEndCombatConfirm = false;
  rollMenuOpen = false;
  @ViewChild('rollMenuTrigger') rollMenuTrigger?: ElementRef<HTMLButtonElement>;

  /** Auto-collapses once combat enters Round 1+ so the turn list rises higher. */
  isAddCombatantOpen = true;
  quickSpawnCounts: Record<string, number> = {};

  /** Which combatant has its condition palette open, and the duration to apply. */
  private openConditionsFor: string | null = null;
  private conditionRounds: Record<string, number> = {};

  constructor(private elementRef?: ElementRef) {
    this.searchSub = this.searchSubject
      .pipe(debounceTime(300), distinctUntilChanged())
      .subscribe((query) => {
        this.emitSearch(query);
      });
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['round']) {
      const prev = changes['round'].previousValue;
      const curr = this.round;
      if ((prev === undefined || prev === 0) && curr > 0) {
        this.isAddCombatantOpen = false;
      } else if (prev > 0 && curr === 0) {
        this.isAddCombatantOpen = true;
        this.rollMenuOpen = false;
      }
    }
    if (changes['combatants'] && this.combatants.length === 0) {
      this.rollMenuOpen = false;
    }
  }

  ngOnDestroy(): void {
    this.searchSub?.unsubscribe();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (this.elementRef?.nativeElement && !this.elementRef.nativeElement.contains(target)) {
      this.closeDropdown();
    }
    if (this.rollMenuOpen && !target?.closest('[data-roll-menu-root]')) {
      this.rollMenuOpen = false;
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closeDropdown();
    if (this.rollMenuOpen) {
      this.rollMenuOpen = false;
      this.rollMenuTrigger?.nativeElement.focus();
    }
  }

  toggleRollMenu(): void {
    this.rollMenuOpen = !this.rollMenuOpen;
  }

  triggerRollAction(emitter: EventEmitter<void>): void {
    this.rollMenuOpen = false;
    emitter.emit();
  }

  onSearchInput(value: string): void {
    this.quickAddQuery = value;
    if (!value.trim()) {
      this.quickSpawnCounts = {};
    }
    this.isDropdownOpen = true;
    this.searchSubject.next(value);
  }

  toggleAddCombatant(): void {
    this.isAddCombatantOpen = !this.isAddCombatantOpen;
  }

  onManualCombatantSubmit(): void {
    if (!this.newCombatantName.trim()) return;
    this.addCombatant.emit();
  }

  quickSpawnMonster(monster: BestiaryMonster, event: Event): void {
    event.stopPropagation();
    this.addMonster.emit(monster);
    const key = monster.id || monster.name;
    this.quickSpawnCounts = {
      ...this.quickSpawnCounts,
      [key]: (this.quickSpawnCounts[key] ?? 0) + 1,
    };
  }

  toggleSource(source: 'official' | 'mine' | 'community'): void {
    if (source === 'official') {
      this.includeOfficial = !this.includeOfficial;
    } else if (source === 'mine') {
      this.includeMine = !this.includeMine;
    } else if (source === 'community') {
      this.includeCommunity = !this.includeCommunity;
    }
    this.emitSearch(this.quickAddQuery);
  }

  private emitSearch(query: string): void {
    const trimmed = query.trim();
    if (!trimmed) {
      this.quickAddResults = [];
      return;
    }
    this.searchBestiary.emit({
      query: trimmed,
      includeOfficial: this.includeOfficial,
      includeMine: this.includeMine,
      includeCommunity: this.includeCommunity,
    });
  }

  closeDropdown(): void {
    this.isDropdownOpen = false;
  }

  /**
   * Selects a monster from quick-add results and emits it to container.
   * Container populates monster.hp, monster.ac, dex, actions, and count/suffix autoNumber.
   */
  selectMonster(monster: BestiaryMonster): void {
    this.addMonster.emit(monster);
    this.closeDropdown();
    this.quickAddQuery = '';
    this.quickAddResults = [];
    this.quickSpawnCounts = {};
  }

  getConditionRounds(combatant: InitiativeCombatant): number {
    return this.conditionRounds[combatant.id] ?? 0;
  }

  setConditionRounds(combatant: InitiativeCombatant, rounds: number): void {
    this.conditionRounds = { ...this.conditionRounds, [combatant.id]: rounds };
  }

  get roundLabel(): string {
    return this.round > 0 ? `Round ${this.round}` : 'Not started';
  }

  get hasStarted(): boolean {
    return this.round > 0;
  }

  get currentTurnName(): string {
    return this.combatants.find((c) => c.id === this.activeCombatantId)?.name || '—';
  }

  hasLinkedLoot(combatant: InitiativeCombatant): boolean {
    if (combatant.is_player) return false;
    return (this.lootContainers || []).some((c) => c.combatant_id === combatant.id);
  }

  trackCombatant(_index: number, combatant: InitiativeCombatant): string {
    return combatant.id || combatant.name;
  }

  trackCondition(_index: number, condition: CombatantCondition): string {
    return condition.name;
  }

  activeConditions(combatant: InitiativeCombatant): CombatantCondition[] {
    return combatant.conditions.filter(
      (condition) => condition.expiresAtRound === null || condition.expiresAtRound > this.round
    );
  }

  hasCondition(combatant: InitiativeCombatant, condition: string): boolean {
    return this.activeConditions(combatant).some((active) => active.name === condition);
  }

  conditionRemaining(condition: CombatantCondition): number | null {
    if (condition.expiresAtRound === null) return null;
    return Math.max(0, condition.expiresAtRound - Math.max(1, this.round));
  }

  conditionLabel(condition: CombatantCondition): string {
    const remaining = this.conditionRemaining(condition);
    return remaining === null ? '∞' : `${remaining}`;
  }

  onConditionToggle(combatant: InitiativeCombatant, condition: string): void {
    if (this.hasCondition(combatant, condition)) {
      this.removeCondition.emit({ combatant, condition });
      return;
    }
    this.applyCondition.emit({ combatant, condition, rounds: this.getConditionRounds(combatant) });
  }

  isConditionsOpen(combatant: InitiativeCombatant): boolean {
    return this.openConditionsFor === combatant.id;
  }

  toggleConditions(combatant: InitiativeCombatant): void {
    this.openConditionsFor = this.isConditionsOpen(combatant) ? null : combatant.id;
  }

  onHpInput(combatant: InitiativeCombatant, input: HTMLInputElement): void {
    const hp = parseHpExpression(input.value || '', combatant.hp, combatant.max_hp);
    input.value = `${hp}`;
    this.hpChange.emit({ combatant, hp });
  }

  onInitInput(combatant: InitiativeCombatant, input: HTMLInputElement): void {
    const raw = (input.value || '').trim();
    const val = parseInt(raw, 10);
    if (!isNaN(val)) {
      combatant.initiative = val;
      this.initiativeChange.emit({ combatant, initiative: val });
    } else {
      input.value = `${combatant.initiative}`;
    }
  }

  onAcInput(combatant: InitiativeCombatant, input: HTMLInputElement): void {
    const raw = (input.value || '').trim();
    const val = parseInt(raw, 10);
    if (!isNaN(val)) {
      combatant.ac = val;
      this.acChange.emit({ combatant, ac: val });
    } else {
      input.value = `${combatant.ac}`;
    }
  }

  showsDeathSaves(combatant: InitiativeCombatant): boolean {
    return combatant.is_player && combatant.hp <= 0;
  }

  deathSaveCount(combatant: InitiativeCombatant, kind: 'successes' | 'failures'): number {
    return combatant.deathSaves?.[kind] ?? 0;
  }

  deathSaveOutcome(combatant: InitiativeCombatant): 'stable' | 'dead' | null {
    if (this.deathSaveCount(combatant, 'failures') >= 3) return 'dead';
    if (this.deathSaveCount(combatant, 'successes') >= 3) return 'stable';
    return null;
  }

  confirmEndCombat(): void {
    this.showEndCombatConfirm = false;
    this.endCombat.emit();
  }
}
