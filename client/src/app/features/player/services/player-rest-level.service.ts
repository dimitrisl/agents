import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, OnDestroy, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Observable, Subject, catchError, finalize, switchMap, tap } from 'rxjs';
import { isReportedGlobally } from '../../../core/interceptors/error.interceptor';
import type {
  CharacterSchema,
  Companion,
  LevelUpAnalysis,
  LevelUpApplyRequest,
  OfficialSidekickDoc,
} from '../../../core/models/character.model';
import {
  RulesValidationResponse,
  RulesValidationResult,
  normalizeRulesValidationResult,
} from '../../../core/models/rules-validation.model';
import {
  BeastPreset,
  HitDieOption,
  applyShortRestSlotRecovery,
  availableHitDice,
  availableHitDieOptions,
  classLevelFor,
  harnessDivinePowerMaxSlotLevel,
  hitDieSize,
  is2024Edition,
  isDeceasedByExhaustion,
  planShortRest,
  rechargeShortRestResources,
  resolveLongRest,
  resolveShortRest,
  restoreAllSpellSlots,
  restoreCompanionsOnLongRest,
  restorePactSpellSlots,
  songOfRestDie,
} from '../../../core/rules';
import {
  CharacterImportService,
  ImportedCharacter,
  PhotoImportPayload,
} from '../../../core/services/character-import.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { CompanionService } from '../../../core/services/companion.service';
import { DiceRoll, DiceService } from '../../../core/services/dice.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { environment } from '../../../../environments/environment';
import { PlayerSaveCoordinatorService } from './player-save-coordinator.service';
import {
  applyExhaustionDelta,
  extractChosenOrder,
  extractChosenSubclass,
  syncLevelUpChoicesFromAnalysis,
} from './player-sheet.utils';

@Injectable()
export class PlayerRestLevelService implements OnDestroy {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly charState = inject(CharacterStateService);
  private readonly dice = inject(DiceService);
  private readonly rollToast = inject(RollToastService);
  private readonly confirmDialog = inject(ForgeConfirmService);
  private readonly importer = inject(CharacterImportService);
  private readonly saveCoord = inject(PlayerSaveCoordinatorService);
  private readonly companionApi = inject(CompanionService);

  // Short Rest state
  showShortRestModal = signal(false);
  isResting = signal(false);
  shortRestDiceToSpend = 1;
  shortRestDieSize = 8;
  shortRestManualHp: number | null = null;
  shortRestArcaneRecovery: Record<number, number> = {};
  shortRestNaturalRecovery: Record<number, number> = {};
  shortRestHarnessSlot: number | null = null;

  // Level Up state
  showLevelUpModal = signal(false);
  levelUpLoading = signal(false);
  isApplyingLevelUp = signal(false);
  levelUpApplyError = signal<string | null>(null);
  levelUpAnalysis: LevelUpAnalysis | null = null;
  levelUpUserChoices: Record<string, any> = {};

  // Validation, Strategy, Import, Portrait, PDF & Companions state
  showValidationModal = signal(false);
  isValidating = false;
  isAutoFixing = false;
  validationResult: RulesValidationResult | null = null;
  private validationReqSeq = 0;

  isGeneratingStrategy = signal(false);
  strategyGuideText: string | null = null;

  showImportModal = signal(false);
  isImporting = signal(false);
  importError = signal<string | null>(null);
  importWarnings = signal<string[]>([]);
  importResetSeq = signal(0);

  showPortraitModal = signal(false);
  isUpdatingPortrait = signal(false);
  portraitPrompt = '';

  pdfPreviewUrl: string | null = null;
  pdfPreviewBlobUrl: string | null = null;
  exportingPdfKey = signal<string | null>(null);

  wildShapeBeasts = signal<BeastPreset[]>([]);
  bestiaryCreatures = signal<BeastPreset[]>([]);
  sidekickCatalog = signal<OfficialSidekickDoc[]>([]);
  dbCompanionTemplates = signal<Companion[]>([]);
  beastsLoading = signal(false);
  bestiaryLoading = signal(false);
  companionCatalogLoading = signal(false);

  private wildShapeReqSeq = 0;
  private bestiaryReqSeq = 0;
  private companionCatalogReqSeq = 0;

  private readonly levelUpAnalysis$ = new Subject<{
    char: CharacterSchema;
    choices: Record<string, any>;
    openModalOnSuccess: boolean;
    rollbackChoices?: Record<string, any>;
    failedClassLabel?: string;
  }>();

  constructor() {
    this.levelUpAnalysis$
      .pipe(
        switchMap((req) => {
          const prevBonus = this.levelUpAnalysis?.hp_bonus_per_level ?? 0;
          return this.http
            .post<LevelUpAnalysis>(`${environment.apiBaseUrl}/forge/level-up-analysis`, {
              character: req.char,
              user_choices: req.choices,
            })
            .pipe(
              tap((analysis) => {
                this.levelUpLoading.set(false);
                this.levelUpAnalysis = analysis;
                this.levelUpUserChoices = syncLevelUpChoicesFromAnalysis(
                  this.levelUpUserChoices,
                  analysis,
                  prevBonus
                );
                if (req.openModalOnSuccess) {
                  this.levelUpApplyError.set(null);
                  this.showLevelUpModal.set(true);
                }
              }),
              catchError((err) => {
                this.levelUpLoading.set(false);
                if (req.rollbackChoices) {
                  this.levelUpUserChoices = req.rollbackChoices;
                }
                if (!isReportedGlobally(err)) {
                  const fallbackMsg = req.failedClassLabel
                    ? `Could not analyse a ${req.failedClassLabel} level. Try again.`
                    : 'Could not analyse the level up. Try again.';
                  this.rollToast.showMessage('✦ LEVEL UP UNAVAILABLE', err?.error?.detail || fallbackMsg);
                }
                return EMPTY;
              })
            );
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe();
  }

  ngOnDestroy(): void {
    if (!this.levelUpAnalysis$.closed) this.levelUpAnalysis$.complete();
    this.closePdfPreview();
  }

  resetForHeroSwitch(): void {
    this.showShortRestModal.set(false);
    this.isResting.set(false);
    this.showLevelUpModal.set(false);
    this.levelUpLoading.set(false);
    this.isApplyingLevelUp.set(false);
    this.levelUpApplyError.set(null);
    this.levelUpAnalysis = null;
    this.levelUpUserChoices = {};
    this.validationReqSeq++;
    this.showValidationModal.set(false);
    this.isValidating = false;
    this.isAutoFixing = false;
    this.validationResult = null;
    this.isGeneratingStrategy.set(false);
    this.strategyGuideText = null;
    this.showPortraitModal.set(false);
    this.isUpdatingPortrait.set(false);
    this.portraitPrompt = '';
    this.closePdfPreview();
    this.shortRestArcaneRecovery = {};
    this.shortRestNaturalRecovery = {};
    this.shortRestHarnessSlot = null;
    this.shortRestManualHp = null;
  }

  resetWildShapeCache(): void {
    this.wildShapeReqSeq++;
    this.beastsLoading.set(false);
    this.wildShapeBeasts.set([]);
  }

  resetBestiaryCache(): void {
    this.bestiaryReqSeq++;
    this.bestiaryLoading.set(false);
    this.bestiaryCreatures.set([]);
  }

  resetCompanionCatalogCache(): void {
    this.companionCatalogReqSeq++;
    this.companionCatalogLoading.set(false);
    this.sidekickCatalog.set([]);
    this.dbCompanionTemplates.set([]);
  }

  // --- Short & Long Rest ---

  openShortRestModal(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Short Rest without DM intervention.');
      return;
    }
    if (char.active_campaign && !char.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔒 SHORT REST LOCKED', 'Wait for the DM to unlock Short Rest for your party.');
      return;
    }
    const hitDieOpts: HitDieOption[] = availableHitDieOptions(char);
    const firstWithRemaining = hitDieOpts.find((o) => (o.remaining ?? o.level) > 0) ?? hitDieOpts[0];
    this.shortRestDiceToSpend = availableHitDice(char) > 0 ? 1 : 0;
    this.shortRestDieSize = firstWithRemaining?.dieSize ?? hitDieSize(char);
    this.shortRestManualHp = null;
    this.shortRestArcaneRecovery = {};
    this.shortRestNaturalRecovery = {};
    this.shortRestHarnessSlot = null;
    this.showShortRestModal.set(true);
  }

  executeShortRest(): void {
    const char = this.charState.activeCharacter();
    if (!char || this.isResting()) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Short Rest without DM intervention.');
      return;
    }
    if (char.active_campaign && !char.dm_short_rest_unlocked) {
      this.rollToast.showMessage('🔒 SHORT REST LOCKED', 'Wait for the DM to unlock Short Rest for your party.');
      return;
    }

    const plan = planShortRest(char, this.shortRestDiceToSpend, this.shortRestDieSize, {
      allowZeroDice: true,
    });
    if (!plan) return;

    const { diceSpent, dieSize, conBonus } = plan;
    const songDie = songOfRestDie(char);
    let healedAmount = 0;
    let roll: any = null;
    let songRoll: DiceRoll | null = null;
    if (
      diceSpent > 0 &&
      this.shortRestManualHp !== null &&
      this.shortRestManualHp !== undefined &&
      `${this.shortRestManualHp}`.trim() !== ''
    ) {
      healedAmount = Math.max(0, Number(this.shortRestManualHp));
    } else {
      roll =
        diceSpent > 0
          ? this.dice.roll({ numDice: diceSpent, sides: dieSize, modifier: conBonus })
          : null;
      songRoll = diceSpent > 0 && songDie ? this.dice.rollNotation(songDie) : null;
      // Floor each individual Hit Die (min 1 in 2024 per PHB p. 373; min 0 in 2014 errata)
      const is2024Sheet = String(char.dnd_edition || this.charState.dndEdition() || '').includes('2024');
      const perDieFloor = is2024Sheet ? 1 : 0;
      const rolledDiceHp =
        roll && Array.isArray(roll.rolls) && roll.rolls.length > 0
          ? roll.rolls.reduce(
              (sum: number, dieVal: number) => sum + Math.max(perDieFloor, dieVal + plan.conModifier),
              0
            )
          : roll
            ? Math.max(0, roll.total)
            : 0;
      healedAmount = rolledDiceHp + (songRoll ? songRoll.total : 0);
    }
    const rest = resolveShortRest(char, plan, healedAmount);

    const arcaneRecoverySlots = { ...this.shortRestArcaneRecovery };
    const naturalRecoverySlots = { ...this.shortRestNaturalRecovery };
    const harnessMaxLevel = harnessDivinePowerMaxSlotLevel(char);
    const harnessSlot =
      this.shortRestHarnessSlot &&
      this.shortRestHarnessSlot >= 1 &&
      this.shortRestHarnessSlot <= harnessMaxLevel
        ? this.shortRestHarnessSlot
        : null;

    const countSelected = (m: Record<number, number>) =>
      Object.values(m).reduce((sum, v) => sum + Math.max(0, Math.trunc(Number(v) || 0)), 0);
    const arcCount = countSelected(arcaneRecoverySlots);
    const natCount = countSelected(naturalRecoverySlots);
    const recoveryNotes: string[] = [];
    if (arcCount > 0) recoveryNotes.push(`Arcane Recovery (${arcCount} slot${arcCount === 1 ? '' : 's'})`);
    if (natCount > 0) recoveryNotes.push(`Natural Recovery (${natCount} slot${natCount === 1 ? '' : 's'})`);
    if (harnessSlot) recoveryNotes.push(`Harness Divine Power (Level ${harnessSlot} slot)`);

    const announceShortRest = () => {
      if (roll && diceSpent > 0) {
        const songExpr = songRoll && songDie ? ` + ${songDie} (${songRoll.raw}) [Song of Rest]` : '';
        const recoverySuffix = recoveryNotes.length ? ` · Restored ${recoveryNotes.join(', ')}` : '';
        this.rollToast.showRoll({
          title: `⛺ SHORT REST HEAL (${diceSpent}d${dieSize})`,
          expression: `${diceSpent}d${dieSize} (${roll.rolls.join(', ')}) ${this.dice.signed(conBonus)}${songExpr}`,
          raw: roll.raw,
          rolls: roll.rolls,
          sides: dieSize,
          modifier: conBonus + (songRoll ? songRoll.total : 0),
          total: rest.rolled,
          rollType: 'healing',
          message: `Healed for +${rest.hpGained} HP! (${rest.hpBefore} ➡️ ${rest.hpAfter})${recoverySuffix}`,
        });
      } else if (rest.restoresPactSlots || recoveryNotes.length > 0) {
        const parts: string[] = [];
        if (rest.restoresPactSlots) parts.push('Warlock Pact Magic slots');
        parts.push(...recoveryNotes);
        this.rollToast.showMessage(
          '⛺ SHORT REST COMPLETED',
          `Restored ${parts.join(' · ')} for ${char.char_name}.`
        );
      } else {
        this.rollToast.showMessage(
          '⛺ SHORT REST COMPLETED',
          `Short Rest completed for ${char.char_name}.`
        );
      }
    };

    if (char.active_campaign && char.char_id) {
      const targetCharId = char.char_id;
      this.isResting.set(true);
      this.charState
        .applyShortRest(char.char_id, {
          dice_to_spend: diceSpent,
          die_size: dieSize,
          hp_healed: Math.max(0, Math.round(healedAmount)),
          ...(arcCount > 0 ? { arcane_recovery_slots: arcaneRecoverySlots } : {}),
          ...(natCount > 0 ? { natural_recovery_slots: naturalRecoverySlots } : {}),
          ...(harnessSlot ? { harness_divine_power_slot: harnessSlot } : {}),
          expected_version: char.version,
        })
        .pipe(
          finalize(() => this.isResting.set(false)),
          takeUntilDestroyed(this.destroyRef)
        )
        .subscribe({
          next: (syncedChar) => {
            if (this.charState.activeCharacter()?.char_id !== targetCharId) return;
            this.saveCoord.rememberVersion(syncedChar);
            this.showShortRestModal.set(false);
            announceShortRest();
          },
          error: (err) => {
            this.rollToast.showMessage(
              '⚠️ SHORT REST REFUSED',
              err?.error?.detail || 'The server rejected this Short Rest.'
            );
          },
        });
      return;
    }

    let nextSlots = char.spell_slots;
    if (rest.pactDetails && nextSlots) {
      nextSlots = restorePactSpellSlots(
        nextSlots,
        rest.pactDetails.pactSlotLevel,
        rest.pactDetails.pactSlotCount
      );
    }

    let nextResources = char.class_resources;
    if (nextResources) {
      nextResources = rechargeShortRestResources(
        nextResources,
        char.dnd_edition || this.charState.dndEdition(),
        char
      );
    }

    if (arcCount > 0 || natCount > 0 || harnessSlot) {
      const recovered = applyShortRestSlotRecovery(nextSlots, nextResources, {
        arcaneRecoverySlots: arcCount > 0 ? arcaneRecoverySlots : undefined,
        naturalRecoverySlots: natCount > 0 ? naturalRecoverySlots : undefined,
        harnessDivinePowerSlot: harnessSlot,
      });
      nextSlots = recovered.spell_slots;
      nextResources = recovered.class_resources;
    }

    const updated: CharacterSchema = {
      ...char,
      hp_current: rest.hpAfter,
      hit_dice_used: rest.hitDiceUsed,
      hit_dice_used_by_size: rest.hitDiceUsedBySize,
      spell_slots: nextSlots,
      class_resources: nextResources,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.showShortRestModal.set(false);
    announceShortRest();
  }

  async triggerLongRest(): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char || this.isResting()) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot Long Rest without DM intervention.');
      return;
    }
    if (char.active_campaign && !char.dm_long_rest_unlocked) {
      this.rollToast.showMessage('🔒 LONG REST LOCKED', 'Wait for the DM to unlock Long Rest (or trigger Party Long Rest).');
      return;
    }

    const campaignNote = char.active_campaign
      ? ' Consumes your 1-use DM Long Rest unlock.'
      : '';
    const confirmed = await this.confirmDialog.ask({
      title: `🌙 Long Rest for ${char.char_name}?`,
      message:
        `Restores full HP (${char.hp_max}), spell slots, Hit Dice, and long-rest resources while clearing Temp HP, Death Saves, and active Concentration.${campaignNote}`,
      confirmLabel: 'Complete Long Rest',
    });
    if (!confirmed) return;

    const latestChar = this.charState.activeCharacter();
    if (!latestChar || latestChar.char_id !== char.char_id || this.isResting()) return;
    if (isDeceasedByExhaustion(latestChar)) {
      this.rollToast.showMessage(
        '💀 EXHAUSTION 6',
        `${latestChar.char_name} is deceased at Exhaustion 6 — ask the DM before resting.`
      );
      return;
    }
    if (latestChar.active_campaign) {
      if (!latestChar.dm_long_rest_unlocked) {
        this.rollToast.showMessage('🔒 LONG REST LOCKED', 'Wait for the DM to unlock Long Rest (or trigger Party Long Rest).');
        return;
      }
      if (latestChar.char_id) {
        const targetCharId = latestChar.char_id;
        this.isResting.set(true);
        this.charState
          .applyLongRest(latestChar.char_id, { expected_version: latestChar.version })
          .pipe(
            finalize(() => this.isResting.set(false)),
            takeUntilDestroyed(this.destroyRef)
          )
          .subscribe({
            next: (syncedChar) => {
              if (this.charState.activeCharacter()?.char_id !== targetCharId) return;
              this.saveCoord.rememberVersion(syncedChar);
              this.rollToast.showMessage(
                '🌙 LONG REST COMPLETED',
                `Full HP (${syncedChar.hp_current}/${syncedChar.hp_max}), spell slots, and Hit Dice restored for ${syncedChar.char_name}.`
              );
            },
            error: (err) => {
              this.rollToast.showMessage(
                '⚠️ LONG REST REFUSED',
                err?.error?.detail || 'The server rejected this Long Rest.'
              );
            },
          });
      }
      return;
    }

    const rest = resolveLongRest(latestChar);
    let updated: CharacterSchema = applyExhaustionDelta(latestChar, rest.exhaustionLevel);
    updated = {
      ...updated,
      hp_max: rest.hpMax,
      hp_current: rest.hpCurrent,
      hp_temp: 0,
      hit_dice_used: rest.hitDiceUsed,
      hit_dice_used_by_size: rest.hitDiceUsedBySize,
      concentrating_on: undefined,
      death_saves: { successes: 0, failures: 0 },
      spell_slots: updated.spell_slots ? restoreAllSpellSlots(updated.spell_slots) : updated.spell_slots,
      class_resources: updated.class_resources
        ? updated.class_resources.map((r) => ({ ...r, current: r.max }))
        : updated.class_resources,
      wild_shape: updated.wild_shape?.active
        ? {
            ...updated.wild_shape,
            active: false,
            beast_hp_current: updated.wild_shape.beast_hp_max,
          }
        : updated.wild_shape,
      companions: restoreCompanionsOnLongRest(updated.companions),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.rollToast.showMessage(
      '🌙 LONG REST COMPLETED',
      `Full HP, spell slots, and ${rest.hitDiceRecovered} Hit Dice restored for ${latestChar.char_name}.`
    );
  }

  // --- Level Up Wizard ---

  onLevelUp(): void {
    const char = this.charState.activeCharacter();
    if (!char || this.levelUpLoading()) return;
    if (isDeceasedByExhaustion(char)) {
      this.rollToast.showMessage('💀 DECEASED', 'A character at Exhaustion Level 6 cannot level up.');
      return;
    }
    if (char.active_campaign && !char.dm_level_up_unlocked) {
      this.rollToast.showMessage('🔒 LEVEL UP LOCKED', 'Wait for the DM to unlock Level Up for your hero.');
      return;
    }
    const initialClass =
      char.classes && char.classes.length > 0
        ? char.classes[0].class_name
        : char.char_class || 'Fighter';
    this.levelUpUserChoices = { level_up_class: initialClass };
    this.levelUpLoading.set(true);
    this.levelUpAnalysis$.next({
      char,
      choices: this.levelUpUserChoices,
      openModalOnSuccess: true,
    });
  }

  onLevelUpChoicesChange(choices: Record<string, any>): void {
    const oldClass = this.levelUpUserChoices['level_up_class'];
    const newClass = choices['level_up_class'];
    const oldSubclass = extractChosenSubclass(this.levelUpUserChoices);
    const newSubclass = extractChosenSubclass(choices);
    const oldOrder = extractChosenOrder(this.levelUpUserChoices);
    const newOrder = extractChosenOrder(choices);
    const orderChanged = (oldOrder?.value || '') !== (newOrder?.value || '');
    const subclassChanged = oldSubclass !== newSubclass;

    this.levelUpApplyError.set(null);
    if (orderChanged || subclassChanged) {
      const cleaned = { ...choices };
      for (const k of Object.keys(cleaned)) {
        if (/^spell(?:_secret_\d+)?_\d+$/.test(k)) {
          delete cleaned[k];
        } else if (
          subclassChanged &&
          /^(?:maneuver|hunter_choice|fighting_style|pact_boon|eldritch_invocation|metamagic|infusion)(?:_\d+)?$/.test(k)
        ) {
          delete cleaned[k];
        } else if (
          orderChanged &&
          newOrder &&
          k !== newOrder.key &&
          (k === 'divine_order' ||
            k === 'primal_order' ||
            k.startsWith('divine_order_') ||
            k.startsWith('primal_order_'))
        ) {
          delete cleaned[k];
        }
      }
      if (subclassChanged) {
        delete cleaned['spell_swap_out'];
        delete cleaned['spell_swap_in'];
      }
      this.levelUpUserChoices = cleaned;
    } else {
      this.levelUpUserChoices = choices;
    }

    if ((newClass && oldClass !== newClass) || oldSubclass !== newSubclass || orderChanged) {
      const char = this.charState.activeCharacter();
      if (!char) return;
      const baselineChoices: Record<string, any> = {
        level_up_class: newClass || oldClass,
      };
      if (newSubclass) baselineChoices['subclass'] = newSubclass;
      if (newOrder) baselineChoices[newOrder.key] = newOrder.value;
      if (choices['hp_method']) baselineChoices['hp_method'] = choices['hp_method'];
      if (choices['custom_hp_increase'] !== undefined) {
        baselineChoices['custom_hp_increase'] = choices['custom_hp_increase'];
      }
      if (choices['hp_bonus_included'] !== undefined) {
        baselineChoices['hp_bonus_included'] = choices['hp_bonus_included'];
      }
      this.levelUpLoading.set(true);
      this.levelUpAnalysis$.next({
        char,
        choices: baselineChoices,
        openModalOnSuccess: false,
        rollbackChoices:
          newClass && oldClass !== newClass ? { ...choices, level_up_class: oldClass } : undefined,
        failedClassLabel: newClass ? String(newClass) : undefined,
      });
    }
  }

  applyLevelUp(): void {
    const char = this.charState.activeCharacter();
    if (!char || !this.levelUpAnalysis || this.levelUpLoading() || this.isApplyingLevelUp()) return;

    const payload: LevelUpApplyRequest = {
      character_id: char.char_id!,
      analysis: this.levelUpAnalysis,
      user_choices: this.levelUpUserChoices,
    };

    this.levelUpApplyError.set(null);
    this.isApplyingLevelUp.set(true);
    this.http
      .post<CharacterSchema>(`${environment.apiBaseUrl}/forge/level-up-apply`, payload)
      .pipe(
        finalize(() => this.isApplyingLevelUp.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (syncedChar) => {
          this.levelUpApplyError.set(null);
          this.saveCoord.rememberVersion(syncedChar);
          this.charState.activeCharacter.set(syncedChar);
          this.charState.upsertCharacter(syncedChar);
          this.charState.loadCharacters().pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
          this.showLevelUpModal.set(false);
          this.levelUpAnalysis = null;
          this.levelUpUserChoices = {};
          this.rollToast.showMessage(
            `⚡ LEVEL UP: ${syncedChar.char_name}`,
            `Successfully leveled up to ${syncedChar.char_level}!`
          );
        },
        error: (err) => {
          const detail = err?.error?.detail || 'Failed to save leveled up character.';
          this.levelUpApplyError.set(detail);
          this.rollToast.showMessage('⚠️ LEVEL UP FAILED', detail);
        },
      });
  }

  // --- Validation, Strategy, Imports, Portraits & PDFs ---

  onValidateCharacter(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const targetCharId = char.char_id;
    const reqSeq = ++this.validationReqSeq;
    this.isValidating = true;
    this.validationResult = null;
    this.showValidationModal.set(true);

    this.http
      .post<RulesValidationResponse>(`${environment.apiBaseUrl}/rules/validate`, { character: char })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (
            reqSeq !== this.validationReqSeq ||
            this.charState.activeCharacter()?.char_id !== targetCharId
          ) {
            return;
          }
          this.isValidating = false;
          this.validationResult = normalizeRulesValidationResult(res?.validation_result);
        },
        error: (err) => {
          if (
            reqSeq !== this.validationReqSeq ||
            this.charState.activeCharacter()?.char_id !== targetCharId
          ) {
            return;
          }
          this.isValidating = false;
          this.showValidationModal.set(false);
          if (!isReportedGlobally(err)) {
            this.rollToast.showMessage('⚠️ VALIDATION FAILED', 'Failed to validate character build.');
          }
        },
      });
  }

  applyAutoFix(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.isAutoFixing = true;

    this.http
      .post<any>(`${environment.apiBaseUrl}/rules/autofix`, { character: char })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isAutoFixing = false;
          this.showValidationModal.set(false);
          if (res.character) {
            this.charState.activeCharacter.set(res.character);
            this.saveCoord.saveCurrentChar(false);
            this.rollToast.showMessage(
              '✅ HERO AUTO-FIXED',
              `All rule issues for ${res.character.char_name} have been fixed & synchronized!`
            );
          }
        },
        error: () => {
          this.isAutoFixing = false;
          this.rollToast.showMessage('⚠️ AUTO-FIX FAILED', 'Failed to auto-fix character build.');
        },
      });
  }

  onGenerateStrategy(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.isGeneratingStrategy.set(true);
    this.http
      .post<any>(`${environment.apiBaseUrl}/forge/playstyle-guide`, char)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isGeneratingStrategy.set(false);
          this.strategyGuideText = res.guide_markdown;
        },
        error: () => {
          this.isGeneratingStrategy.set(false);
          this.rollToast.showMessage('⚠️ GENERATION FAILED', 'Failed to generate playstyle guide.');
        },
      });
  }

  openImportModal(): void {
    this.importError.set(null);
    this.importWarnings.set([]);
    this.showImportModal.set(true);
  }

  closeImportModal(): void {
    this.showImportModal.set(false);
    this.importResetSeq.update((n) => n + 1);
  }

  onImportPdf(file: File): void {
    this.runImport(this.importer.importPdf(file), '');
  }

  onImportPhotos(payload: PhotoImportPayload): void {
    this.runImport(this.importer.importPhotos(payload.files, payload.edition), 'Paper Photo');
  }

  onImportDndBeyond(urlOrId: string): void {
    this.runImport(this.importer.importDndBeyond(urlOrId), 'D&D Beyond');
  }

  onImportFoundry(file: File): void {
    this.runImport(this.importer.importFoundry(file), 'Foundry VTT');
  }

  private runImport(request: Observable<ImportedCharacter>, sourceName: string): void {
    this.isImporting.set(true);
    this.importError.set(null);
    this.importWarnings.set([]);

    request
      .pipe(
        finalize(() => this.isImporting.set(false)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          this.importResetSeq.update((n) => n + 1);
          if (res.warnings && res.warnings.length > 0) {
            this.importWarnings.set(res.warnings);
          } else {
            this.closeImportModal();
          }
          const from = sourceName ? ` from ${sourceName}` : '';
          this.rollToast.showMessage(
            'CHARACTER IMPORTED',
            `Successfully imported ${res.char_name || 'hero'}${from}.`
          );
        },
        error: (err) => {
          this.importError.set(
            err?.error?.detail || `Failed to import character${sourceName ? ' from ' + sourceName : ''}.`
          );
        },
      });
  }

  generateAiPortrait(): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    this.isUpdatingPortrait.set(true);
    this.http
      .post<any>(`${environment.apiBaseUrl}/forge/portrait`, {
        char_id: char.char_id,
        prompt: this.portraitPrompt,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          this.showPortraitModal.set(false);
          if (res.portrait_url) {
            const copy: CharacterSchema = {
              ...char,
              char_portrait: res.portrait_url,
              ...(typeof res.version === 'number' ? { version: res.version } : {}),
            };
            this.charState.activeCharacter.set(copy);
            this.charState.upsertCharacter(copy);
            this.saveCoord.saveCurrentChar();
            this.rollToast.showMessage('🎨 PORTRAIT GENERATED', `New AI portrait created for ${char.char_name}!`);
          }
        },
        error: (err) => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          const detail = err?.error?.detail || 'Failed to generate AI portrait.';
          this.rollToast.showMessage('⚠️ GENERATION FAILED', detail);
        },
      });
  }

  onSavePortraitUrl(url: string): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    const cleanUrl = url.trim();
    this.isUpdatingPortrait.set(true);

    const copy: CharacterSchema = { ...char, char_portrait: cleanUrl || undefined };
    this.charState.activeCharacter.set(copy);
    this.charState.upsertCharacter(copy);

    this.charState
      .updateCharacter(char.char_id, copy)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          this.showPortraitModal.set(false);
          this.rollToast.showMessage(
            '🖼️ PORTRAIT UPDATED',
            cleanUrl
              ? `Updated portrait for ${char.char_name}.`
              : `Reset portrait for ${char.char_name} to default.`
          );
        },
        error: (err) => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          const detail = err?.error?.detail || 'Could not update portrait.';
          this.rollToast.showMessage('⚠️ SAVE FAILED', detail);
        },
      });
  }

  onUploadPortraitFile(file: File): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;

    this.isUpdatingPortrait.set(true);
    const formData = new FormData();
    formData.append('file', file);

    this.http
      .post<any>(`${environment.apiBaseUrl}/characters/${char.char_id}/portrait-upload`, formData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          if (res?.portrait_url) {
            const copy: CharacterSchema = {
              ...char,
              char_portrait: res.portrait_url,
              ...(typeof res.version === 'number' ? { version: res.version } : {}),
            };
            this.charState.activeCharacter.set(copy);
            this.charState.upsertCharacter(copy);
            this.showPortraitModal.set(false);
            this.rollToast.showMessage('🖼️ PORTRAIT UPLOADED', `Uploaded new portrait for ${char.char_name}!`);
          }
        },
        error: (err) => {
          if (this.charState.activeCharacter()?.char_id !== char.char_id) return;
          this.isUpdatingPortrait.set(false);
          const detail = err?.error?.detail || 'Failed to upload portrait.';
          this.rollToast.showMessage('⚠️ UPLOAD FAILED', detail);
        },
      });
  }

  onExportPdf(): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/export-pdf`,
      'Generating your character sheet...'
    );
  }

  onExportCompanionPdf(comp: Companion): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id || !comp?.id || this.exportingPdfKey()) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/companions/${encodeURIComponent(comp.id)}/export-pdf`,
      `Generating printable sheet for ${comp.name}...`,
      `companion:${comp.id}`
    );
  }

  onExportWildShapePdf(): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.char_id || !char.wild_shape?.active || this.exportingPdfKey()) return;
    this.openPdfFromEndpoint(
      `${environment.apiBaseUrl}/characters/${char.char_id}/wild-shape/export-pdf`,
      `Generating printable sheet for ${char.wild_shape.beast_name}...`,
      'wild-shape'
    );
  }

  private openPdfFromEndpoint(urlPath: string, toastText: string, exportingKey?: string): void {
    if (exportingKey) {
      this.exportingPdfKey.set(exportingKey);
    }
    this.rollToast.showMessage('📄 EXPORTING PDF', toastText);
    this.http
      .post(urlPath, {}, { responseType: 'blob' })
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => {
          if (exportingKey && this.exportingPdfKey() === exportingKey) {
            this.exportingPdfKey.set(null);
          }
        })
      )
      .subscribe({
        next: (blob) => {
          this.closePdfPreview();
          const url = window.URL.createObjectURL(blob);
          this.pdfPreviewBlobUrl = url;
          this.pdfPreviewUrl = url;
        },
        error: () =>
          this.rollToast.showMessage('⚠️ EXPORT FAILED', 'Failed to generate printable sheet.'),
      });
  }

  closePdfPreview(): void {
    if (this.pdfPreviewBlobUrl) {
      window.URL.revokeObjectURL(this.pdfPreviewBlobUrl);
    }
    this.pdfPreviewBlobUrl = null;
    this.pdfPreviewUrl = null;
  }

  // --- Companions & Wild Shape ---

  onCompanionCharPatch(patch: Partial<CharacterSchema>): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const next: CharacterSchema = { ...char, ...patch };
    this.charState.activeCharacter.set(next);
    this.charState.upsertCharacter(next);
    this.saveCoord.saveCurrentChar();
  }

  onCompanionCharPatchDebounced(patch: Partial<CharacterSchema>): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const next: CharacterSchema = { ...char, ...patch };
    this.charState.activeCharacter.set(next);
    this.charState.upsertCharacter(next);
    this.saveCoord.enqueueDebouncedSave(next);
  }

  async onDeleteCompanion(comp: Companion): Promise<void> {
    const char = this.charState.activeCharacter();
    if (!char || !comp) return;
    const targetCharId = char.char_id;
    const confirmed = await this.confirmDialog.ask({
      title: `Remove ${comp.name}?`,
      message: `Remove "${comp.name}" from ${char.char_name}'s companions list?`,
      confirmLabel: 'Remove Companion',
      tone: 'danger',
    });
    if (!confirmed) return;
    const latest = this.charState.activeCharacter();
    if (!latest || latest.char_id !== targetCharId) return;
    const remaining = (latest.companions || []).filter((c) => c.id !== comp.id);
    this.onCompanionCharPatch({ companions: remaining });
  }

  loadWildShapeBeasts(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const edition = is2024Edition(char) ? '2024' : '2014';
    const druidEntry = (char.classes || []).find(
      (c) => (c.class_name || '').toLowerCase() === 'druid'
    );
    const druidLvl = Math.max(1, classLevelFor(char, 'druid') || char.char_level || 2);
    const subclass = druidEntry
      ? druidEntry.subclass || ''
      : (char.char_class || '').toLowerCase() === 'druid'
        ? char.subclass || ''
        : '';
    const seq = ++this.wildShapeReqSeq;
    this.beastsLoading.set(true);
    this.http
      .get<BeastPreset[]>(`${environment.apiBaseUrl}/rules/wild-shape/beasts`, {
        params: {
          edition,
          druid_level: String(druidLvl),
          ...(subclass ? { subclass } : {}),
        },
      })
      .pipe(
        finalize(() => {
          if (seq === this.wildShapeReqSeq) this.beastsLoading.set(false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (beasts) => {
          if (seq === this.wildShapeReqSeq) this.wildShapeBeasts.set(beasts || []);
        },
        error: () => {
          if (seq === this.wildShapeReqSeq) {
            this.rollToast.showMessage('⚠️ LOAD FAILED', 'Could not load eligible Wild Shape beasts.');
          }
        },
      });
  }

  loadBestiaryCreatures(): void {
    const char = this.charState.activeCharacter();
    const edition = char && is2024Edition(char) ? '2024' : '2014';
    const seq = ++this.bestiaryReqSeq;
    this.bestiaryLoading.set(true);
    this.http
      .get<BeastPreset[]>(`${environment.apiBaseUrl}/bestiary`, {
        params: {
          edition,
          include_official: 'true',
          include_mine: 'false',
          include_community: 'false',
        },
      })
      .pipe(
        finalize(() => {
          if (seq === this.bestiaryReqSeq) this.bestiaryLoading.set(false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (creatures) => {
          if (seq === this.bestiaryReqSeq) this.bestiaryCreatures.set(creatures || []);
        },
        error: () => {
          if (seq === this.bestiaryReqSeq) {
            this.rollToast.showMessage('⚠️ LOAD FAILED', 'Could not load SRD Bestiary creatures.');
          }
        },
      });
  }

  loadCompanionCatalog(): void {
    const char = this.charState.activeCharacter();
    const seq = ++this.companionCatalogReqSeq;
    this.companionCatalogLoading.set(true);
    this.companionApi
      .fetchCatalog(char)
      .pipe(
        finalize(() => {
          if (seq === this.companionCatalogReqSeq) this.companionCatalogLoading.set(false);
        }),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe({
        next: (res) => {
          if (seq === this.companionCatalogReqSeq) {
            this.sidekickCatalog.set(res.official_sidekicks || []);
            this.dbCompanionTemplates.set(res.companion_templates || []);
          }
        },
        error: () => {
          if (seq === this.companionCatalogReqSeq) {
            this.rollToast.showMessage('⚠️ LOAD FAILED', 'Could not load Sidekick catalog from MongoDB.');
          }
        },
      });
  }
}
