import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { CharacterSchema, EquipmentItem } from '../../../core/models/character.model';
import { CampaignRollLog, SheetRollVisibility, campaignUrl } from '../../../core/models/campaign.model';
import type { HealRollRequest } from '../../../core/models/heal-roll.model';
import {
  ALL_SKILLS,
  DamageMitigationMode,
  SLOT_CREATION_COST,
  SkillDefinition,
  SpellCastProfile,
  UtilityConsumableAction,
  abilityCheckModifier,
  abilityModifierOf,
  adjustedHp,
  applyWildShapeDamage,
  conModifier,
  convertPointsToSlot,
  convertSlotToPoints,
  diceForCast,
  effectiveSpeed,
  exhaustionD20Penalty,
  hasAthleticsAdvantage,
  hasInitiativeAdvantage,
  hasReliableTalent,
  hasSpellSlotLevel,
  isAutoFailSave,
  isDeceasedByExhaustion,
  isIncapacitated,
  isProficientIn,
  metamagicCost,
  metamagicEdition,
  metamagicOptions,
  proficiencyBonus,
  regainSpellSlot,
  savingThrowModifier,
  skillModifier,
  skillModifierString,
  sorceryPointsPool,
  spendMetamagic,
  spendSpellSlot,
} from '../../../core/rules';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { DamagePart, DiceRoll, DiceService, RollMode } from '../../../core/services/dice.service';
import { HapticsService } from '../../../core/services/haptics.service';
import { ActiveRollEvent, RollToastService, SheetRollCategory } from '../../../core/services/roll-toast.service';
import { SpellRulesService } from '../../../core/services/spell-rules.service';
import { WebSocketService } from '../../../core/services/websocket.service';
import { PlayerSaveCoordinatorService } from './player-save-coordinator.service';
import {
  RollTarget,
  applyExhaustionDelta,
  getConditionAutoFailReason,
  invalidateEquipmentDerivedCache,
  resolveEffectiveRoll,
  resolveRollTarget,
} from './player-sheet.utils';

export interface PlayerCombatRollHost {
  onRollLogPublished: (rollLog: CampaignRollLog) => void;
  closeConditionsModal: () => void;
}

@Injectable()
export class PlayerCombatRollService {
  private readonly destroyRef = inject(DestroyRef);
  private readonly http = inject(HttpClient);
  private readonly charState = inject(CharacterStateService);
  private readonly dice = inject(DiceService);
  private readonly spellRules = inject(SpellRulesService);
  private readonly rollToast = inject(RollToastService);
  private readonly wsService = inject(WebSocketService);
  private readonly haptics = inject(HapticsService);
  private readonly saveCoord = inject(PlayerSaveCoordinatorService);

  private host: Partial<PlayerCombatRollHost> = {};

  readonly allSkills: SkillDefinition[] = [...ALL_SKILLS];
  rollMode: RollMode = 'normal';
  rollVisibility = signal<SheetRollVisibility>('public');
  rollSyncWarning = signal<string | null>(null);
  showConcentrationPrompt = signal(false);
  concentrationDc = signal(10);

  getSpellProfile: (spellName: string) => SpellCastProfile | null = this.createSpellProfileLookup();

  readonly spellCastPreview = (spellName: string, slotLevel: number): string | null => {
    const char = this.charState.activeCharacter();
    if (!char) return null;
    const profile = this.getSpellProfile(spellName);
    return profile?.rollsOnCast ? diceForCast(profile, slotLevel, char.char_level || 1) : null;
  };

  bindHost(host: PlayerCombatRollHost): void {
    this.host = host;
  }

  refreshSpellProfileLookup(): void {
    this.getSpellProfile = this.createSpellProfileLookup();
  }

  private createSpellProfileLookup(): (spellName: string) => SpellCastProfile | null {
    return (spellName: string): SpellCastProfile | null => {
      const char = this.charState.activeCharacter();
      if (!char) return null;
      return this.spellRules.profileNow(spellName, char.dnd_edition || this.charState.dndEdition());
    };
  }

  setRollMode(mode: RollMode): void {
    this.haptics.lightTap();
    this.rollMode = mode;
  }

  setRollVisibility(visibility: SheetRollVisibility): void {
    this.rollVisibility.set(visibility);
  }

  toggleRollVisibility(): void {
    this.rollVisibility.update((current) => (current === 'public' ? 'dm' : 'public'));
  }

  dismissRollSyncWarning(): void {
    this.rollSyncWarning.set(null);
  }

  // --- Roll Broadcasting & D20 Mechanics ---

  broadcastRollEvent(event: ActiveRollEvent): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign || event.skipBroadcast) return;

    const isD20Roll =
      !event.damageParts?.length &&
      (event.sides === 20 ||
        (event.diceSides?.length === 1 && event.diceSides[0] === 20) ||
        (!event.sides && event.expression.toLowerCase().includes('d20')));
    const rolls = event.rolls && event.rolls.length ? event.rolls : [event.raw];
    const isCrit = Boolean(
      event.isNat20 ||
        event.isCritHit ||
        (isD20Roll && (event.raw === 20 || event.title.includes('CRITICAL')))
    );
    const isFumble = Boolean(event.isNat1 || (isD20Roll && event.raw === 1));

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: event.title,
      rollType: event.rollType ?? 'custom',
      formula: event.expression,
      naturalRoll: isD20Roll ? event.raw : null,
      rolls,
      modifier: event.modifier,
      total: event.total,
      mode: event.mode ?? 'normal',
      isCrit,
      isFumble,
    });
  }

  publishSheetRoll(params: {
    charName: string;
    rollLabel: string;
    rollType: SheetRollCategory;
    formula: string;
    naturalRoll: number | null;
    rolls: number[];
    modifier: number;
    total: number;
    mode: RollMode;
    isCrit: boolean;
    isFumble: boolean;
  }): void {
    const char = this.charState.activeCharacter();
    if (!char?.active_campaign) return;

    this.http
      .post<{ roll: CampaignRollLog }>(campaignUrl(char.active_campaign, 'rolls'), {
        char_id: char.char_id,
        char_name: params.charName,
        roll_label: params.rollLabel,
        roll_type: params.rollType,
        formula: params.formula,
        natural_roll: params.naturalRoll,
        rolls: params.rolls,
        modifier: params.modifier,
        total: params.total,
        mode: params.mode,
        is_crit: params.isCrit,
        is_fumble: params.isFumble,
        visibility: this.rollVisibility(),
        dnd_edition: char.dnd_edition || this.charState.dndEdition(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rollSyncWarning.set(null);
          if (res?.roll) {
            this.host.onRollLogPublished?.(res.roll);
          }
        },
        error: () => {
          this.rollSyncWarning.set(
            'Roll completed locally, but failed to sync to the campaign roll log.'
          );
        },
      });
  }

  private showD20Roll(
    title: string,
    modifier: number,
    mode: RollMode = this.rollMode,
    options?: { rollType?: SheetRollCategory; skipBroadcast?: boolean; minD20?: number }
  ): DiceRoll {
    const roll = this.dice.rollD20(modifier, mode, options?.minD20);

    this.rollToast.showRoll({
      title: `${title}${this.dice.modeLabel(roll.mode)}`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      rollType: options?.rollType,
      skipBroadcast: options?.skipBroadcast,
    });

    return roll;
  }

  private buildAutoFailSaveRoll(
    char: CharacterSchema | null | undefined,
    title: string,
    modifier: number,
    stat: string,
    skipBroadcast = false
  ): DiceRoll {
    const reason = getConditionAutoFailReason(char);
    const statLabel = (stat || 'Save').toUpperCase();
    const roll: DiceRoll = {
      total: 0,
      expression: 'AUTO-FAIL (Condition)',
      raw: 0,
      rolls: [],
      sides: 20,
      numDice: 1,
      modifier,
      mode: 'normal',
      isNat20: false,
      isNat1: false,
    };
    this.rollToast.showMessage(
      title,
      `Automatically fails ${statLabel} saving throw (${reason}) — Total: 0.`
    );
    if (!skipBroadcast && char?.active_campaign) {
      this.publishSheetRoll({
        charName: char.char_name,
        rollLabel: title,
        rollType: 'save',
        formula: 'AUTO-FAIL (Condition)',
        naturalRoll: null,
        rolls: [],
        modifier,
        total: 0,
        mode: 'normal',
        isCrit: false,
        isFumble: false,
      });
    }
    return roll;
  }

  resolveTarget(rollType: string, stat: string): RollTarget | null {
    return resolveRollTarget(this.charState.activeCharacter(), this.allSkills, rollType, stat);
  }

  getSkillModifier(skill: SkillDefinition): number {
    return skillModifier(this.charState.activeCharacter(), skill);
  }

  getSkillModString(skill: SkillDefinition): string {
    return skillModifierString(this.charState.activeCharacter(), skill);
  }

  rollSkillCheck(skill: SkillDefinition) {
    const char = this.charState.activeCharacter();
    const autoAdv = skill.name.toLowerCase() === 'athletics' && hasAthleticsAdvantage(char);
    const { resolved, noteSuffix } = resolveEffectiveRoll(char, 'check', this.rollMode, skill.ability, autoAdv);
    const reliableMin = isProficientIn(char, skill.name) && hasReliableTalent(char) ? 10 : undefined;
    const noteParts: string[] = [];
    if (noteSuffix.trim()) noteParts.push(noteSuffix.trim());
    if (reliableMin) noteParts.push('[RELIABLE 10+]');
    const note = noteParts.length ? ` ${noteParts.join(' ')}` : '';
    return this.showD20Roll(`🎲 ${skill.name.toUpperCase()} CHECK${note}`, this.getSkillModifier(skill), resolved.mode, {
      rollType: 'skill',
      minD20: reliableMin,
    });
  }

  rollAbilityCheck(stat: string) {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;

    const { resolved, noteSuffix } = resolveEffectiveRoll(char, 'check', this.rollMode, stat);
    return this.showD20Roll(`🎲 ${stat} CHECK${noteSuffix}`, abilityCheckModifier(char, stat), resolved.mode, {
      rollType: 'ability',
    });
  }

  rollSavingThrow(stat: string) {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;

    const mod = savingThrowModifier(char, stat);
    if (isAutoFailSave(char, stat)) {
      return this.buildAutoFailSaveRoll(char, `🛡️ ${stat} SAVING THROW [AUTO-FAIL CONDITION]`, mod, stat);
    }
    const { resolved, noteSuffix } = resolveEffectiveRoll(char, 'save', this.rollMode, stat);
    return this.showD20Roll(`🛡️ ${stat} SAVING THROW${noteSuffix}`, mod, resolved.mode, {
      rollType: 'save',
    });
  }

  rollInitiative() {
    const char = this.charState.activeCharacter();
    if (!char || !char.stats) return;
    const mod = char.initiative_modifier ?? abilityCheckModifier(char, 'DEX');
    const { resolved, noteSuffix } = resolveEffectiveRoll(
      char,
      'initiative',
      this.rollMode,
      'Initiative',
      hasInitiativeAdvantage(char)
    );
    const roll = this.showD20Roll(`⚔️ INITIATIVE ROLL${noteSuffix}`, mod, resolved.mode, { skipBroadcast: true });
    if (char.active_campaign) {
      this.wsService.sendMessage({
        type: 'roll_result',
        payload: {
          char_name: char.char_name,
          roll_type: 'initiative',
          stat: 'DEX',
          result: {
            total: roll.total,
            expression: roll.expression,
            raw: roll.raw,
            rolls: roll.rolls,
            modifier: roll.modifier,
            mode: roll.mode,
            situational_bonus: 0,
          },
        },
      });
    }
    return roll;
  }

  executeRollRequest(
    rollType: string,
    stat: string,
    mode: RollMode,
    situationalBonus: number
  ): DiceRoll | undefined {
    const target = this.resolveTarget(rollType, stat);
    if (!target) return undefined;

    const char = this.charState.activeCharacter();
    const norm = rollType.toLowerCase().replace(/[\s-]+/g, '_');
    const isSave =
      norm === 'save' ||
      norm === 'saving_throw' ||
      norm === 'savingthrow' ||
      norm === 'death' ||
      norm === 'death_save' ||
      stat.toLowerCase() === 'death' ||
      norm === 'concentration' ||
      stat.toLowerCase() === 'concentration';
    const isAttack =
      norm === 'attack' ||
      norm === 'attack_roll' ||
      norm === 'weapon_attack' ||
      norm === 'spell_attack';
    const isInit = norm === 'initiative' || stat.toLowerCase() === 'initiative';
    const isAthletics = norm.includes('skill') && stat.toLowerCase() === 'athletics';
    const extraAutoAdv = (isInit && hasInitiativeAdvantage(char)) || (isAthletics && hasAthleticsAdvantage(char));
    const kind = isSave ? 'save' : isAttack ? 'attack' : isInit ? 'initiative' : 'check';
    if (kind === 'save' && isAutoFailSave(char, stat)) {
      return this.buildAutoFailSaveRoll(
        char,
        `${target.title} [AUTO-FAIL CONDITION]`,
        target.modifier + situationalBonus,
        stat,
        true
      );
    }
    const { resolved, noteSuffix } = resolveEffectiveRoll(char, kind, mode, stat, extraAutoAdv);

    return this.showD20Roll(`${target.title}${noteSuffix}`, target.modifier + situationalBonus, resolved.mode, {
      skipBroadcast: true,
    });
  }

  onCustomRoll(event: {
    title: string;
    expression: string;
    total: number;
    rolls: number[];
    modifier: number;
    broadcast: boolean;
    mode?: RollMode;
    naturalRoll?: number | null;
    isCrit?: boolean;
    isFumble?: boolean;
  }): void {
    const char = this.charState.activeCharacter();
    if (!event.broadcast || !char?.active_campaign) return;

    const inferredSingleD20 = event.rolls.length === 1 && event.expression.toLowerCase().includes('d20');
    const naturalRoll =
      event.naturalRoll !== undefined
        ? event.naturalRoll
        : inferredSingleD20
          ? event.rolls[0]
          : null;
    const isCrit = event.isCrit ?? naturalRoll === 20;
    const isFumble = event.isFumble ?? naturalRoll === 1;

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: event.title,
      rollType: 'custom',
      formula: event.expression,
      naturalRoll,
      rolls: event.rolls,
      modifier: event.modifier,
      total: event.total,
      mode: event.mode ?? 'normal',
      isCrit,
      isFumble,
    });
  }

  // --- HP, Damage, Healing, Death Saves & Concentration ---

  private captureHpSnapshot(char: CharacterSchema) {
    return {
      charId: char.char_id,
      hpCurrent: char.hp_current,
      hpMax: char.hp_max,
      hpTemp: char.hp_temp,
      deathSaves: char.death_saves ? { ...char.death_saves } : undefined,
      concentratingOn: char.concentrating_on,
      wildShape: char.wild_shape ? JSON.parse(JSON.stringify(char.wild_shape)) : char.wild_shape,
    };
  }

  private restoreHpSnapshot(snapshot: ReturnType<PlayerCombatRollService['captureHpSnapshot']>): void {
    const current = this.charState.activeCharacter();
    if (!current || current.char_id !== snapshot.charId) return;
    const restored: CharacterSchema = {
      ...current,
      hp_current: snapshot.hpCurrent,
      hp_temp: snapshot.hpTemp,
      death_saves: snapshot.deathSaves,
      concentrating_on: snapshot.concentratingOn,
      wild_shape: snapshot.wildShape,
    };
    this.showConcentrationPrompt.set(false);
    this.charState.activeCharacter.set(restored);
    this.saveCoord.enqueueDebouncedSave(restored);
    this.rollToast.showMessage(
      '↩️ HP RESTORED',
      `${restored.char_name}: ${restored.hp_current ?? restored.hp_max}/${restored.hp_max} HP` +
        (restored.hp_temp ? ` (+${restored.hp_temp} Temp)` : '') +
        '.'
    );
  }

  private undoActionFor(snapshot: ReturnType<PlayerCombatRollService['captureHpSnapshot']>) {
    return {
      label: 'Undo',
      callback: () => this.restoreHpSnapshot(snapshot),
    };
  }

  applyDamage(amount: number): void {
    const char = this.charState.activeCharacter();
    if (!char || amount <= 0) return;
    this.haptics.damageTaken();
    const snapshot = this.captureHpSnapshot(char);

    if (char.wild_shape?.active) {
      const wsResult = applyWildShapeDamage(char, amount);
      const heroHpAfter = wsResult.char.hp_current ?? wsResult.char.hp_max;
      const droppedToZero = heroHpAfter <= 0;
      const brokeConcentration = droppedToZero && !!wsResult.char.concentrating_on;
      const prevSpell = wsResult.char.concentrating_on;
      const finalWildChar = brokeConcentration
        ? { ...wsResult.char, concentrating_on: undefined }
        : wsResult.char;
      this.charState.activeCharacter.set(finalWildChar);
      this.saveCoord.enqueueDebouncedSave(finalWildChar);
      if (wsResult.reverted) {
        const msg =
          wsResult.excessCarriedOver > 0
            ? `Beast form dropped to 0 HP — ${wsResult.excessCarriedOver} excess damage carried over to hero.`
            : droppedToZero
              ? 'Returned to normal form at 0 HP.'
              : 'Beast form dropped to 0 HP — reverted to normal form.';
        this.rollToast.showMessage('🐻 WILD SHAPE REVERTED', msg, this.undoActionFor(snapshot));
      }
      if (brokeConcentration) {
        this.showConcentrationPrompt.set(false);
        this.rollToast.showMessage(
          '💫 CONCENTRATION BROKEN',
          `Dropped to 0 HP — automatically lost concentration on ${prevSpell}.`,
          this.undoActionFor(snapshot)
        );
      } else {
        if (!wsResult.reverted) {
          this.rollToast.showMessage(
            `🩸 -${amount} BEAST HP`,
            `${finalWildChar.wild_shape?.beast_name || 'Wild Shape'}: ${finalWildChar.wild_shape?.beast_hp_current ?? 0}/${finalWildChar.wild_shape?.beast_hp_max ?? 0} HP.`,
            this.undoActionFor(snapshot)
          );
        }
        if (finalWildChar.concentrating_on && amount > 0) {
          const dc = Math.max(10, Math.floor(amount / 2));
          this.concentrationDc.set(dc);
          this.showConcentrationPrompt.set(true);
        }
      }
      return;
    }

    const currentTemp = char.hp_temp || 0;
    let remainingDamage = amount;
    let newTemp = currentTemp;

    if (currentTemp > 0) {
      if (remainingDamage >= currentTemp) {
        remainingDamage -= currentTemp;
        newTemp = 0;
      } else {
        newTemp = currentTemp - remainingDamage;
        remainingDamage = 0;
      }
    }

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.max(0, currentHp - remainingDamage);
    const brokeConcentration = newHp <= 0 && !!char.concentrating_on;
    const updated: CharacterSchema = {
      ...char,
      hp_current: newHp,
      hp_temp: newTemp,
      ...(brokeConcentration ? { concentrating_on: undefined } : {}),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);

    if (brokeConcentration) {
      this.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '💫 CONCENTRATION BROKEN',
        `Dropped to 0 HP — automatically lost concentration on ${char.concentrating_on}.`,
        this.undoActionFor(snapshot)
      );
    } else {
      this.rollToast.showMessage(
        `🩸 -${amount} HP`,
        `${updated.char_name}: ${newHp}/${updated.hp_max} HP` + (newTemp > 0 ? ` (+${newTemp} Temp).` : '.'),
        this.undoActionFor(snapshot)
      );
      if (newHp > 0 && char.concentrating_on && amount > 0) {
        const dc = Math.max(10, Math.floor(amount / 2));
        this.concentrationDc.set(dc);
        this.showConcentrationPrompt.set(true);
      }
    }
  }

  onDamageImmuneApplied(event: { raw: number; label?: string | null; mode?: DamageMitigationMode }): void {
    const typeLabel = event.label ? ` (${event.label})` : '';
    if (event.mode === 'resist') {
      this.rollToast.showMessage(
        '🛡️ DAMAGE RESISTED TO 0',
        `0 HP damage taken from ${event.raw} incoming damage${typeLabel} (halved, rounded down) — Concentration undisturbed.`
      );
      return;
    }
    this.rollToast.showMessage(
      '🛡️ DAMAGE NEGATED (IMMUNE)',
      `0 HP damage taken from ${event.raw} incoming damage${typeLabel} — Concentration undisturbed.`
    );
  }

  applyHeal(amount: number, suppressUndoToast = false): void {
    const char = this.charState.activeCharacter();
    if (!char || amount <= 0 || isDeceasedByExhaustion(char)) return;
    this.haptics.lightTap();
    const snapshot = this.captureHpSnapshot(char);

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.min(char.hp_max, currentHp + amount);
    const updated = {
      ...char,
      hp_current: newHp,
      death_saves: currentHp === 0 ? { successes: 0, failures: 0 } : char.death_saves,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);
    if (!suppressUndoToast && newHp !== currentHp) {
      this.rollToast.showMessage(
        `💚 +${newHp - currentHp} HP`,
        `${updated.char_name}: ${newHp}/${updated.hp_max} HP.`,
        this.undoActionFor(snapshot)
      );
    }
  }

  rollAndApplyHeal(request: HealRollRequest): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;

    let remainingDice = 50;
    const validParts: Array<{ sides: number; count: number }> = [];
    for (const part of request.dice || []) {
      const sides = Math.floor(Number(part.sides) || 0);
      const count = Math.min(remainingDice, Math.floor(Number(part.count) || 0));
      if (sides >= 2 && count > 0) {
        validParts.push({ sides, count });
        remainingDice -= count;
      }
      if (remainingDice <= 0) break;
    }

    if (validParts.length === 0) return;
    const modifier = Math.max(-99, Math.min(99, Math.trunc(Number(request.modifier) || 0)));

    const allRolls: number[] = [];
    const allDiceSides: number[] = [];
    const partStrings: string[] = [];
    let raw = 0;

    for (const part of validParts) {
      const rolled = this.dice.roll({ numDice: part.count, sides: part.sides });
      allRolls.push(...rolled.rolls);
      for (let i = 0; i < rolled.rolls.length; i++) {
        allDiceSides.push(part.sides);
      }
      raw += rolled.raw;
      partStrings.push(`${part.count}d${part.sides} (${rolled.rolls.join('+')})`);
    }

    const total = Math.max(0, raw + modifier);
    if (total > 0) {
      this.applyHeal(total, true);
    } else {
      this.haptics.lightTap();
    }

    const modExpr = modifier !== 0 ? this.dice.signed(modifier) : '';
    const detailedExpr = `${partStrings.join(' + ')}${modExpr ? ' ' + modExpr : ''}`;
    const compactExpr = `${validParts.map((part) => `${part.count}d${part.sides}`).join(' + ')}${modExpr ? ' ' + modExpr : ''}`;
    const expression = (detailedExpr.length <= 120 ? detailedExpr : compactExpr).slice(0, 120);

    const cleanLabel = request.label?.trim().toUpperCase();
    const rawTitle = cleanLabel
      ? total > 0
        ? `💚 ${cleanLabel} · HEALED`
        : `💚 ${cleanLabel} · 0 HEALED`
      : '💚 HEAL ROLL';

    this.rollToast.showRoll({
      title: rawTitle.slice(0, 200),
      expression,
      raw,
      rolls: allRolls,
      sides: allDiceSides[0],
      diceSides: allDiceSides,
      modifier,
      total,
      mode: 'normal',
      rollType: 'healing',
    });
  }

  setTempHp(amount: number): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    this.haptics.lightTap();
    const updated = { ...char, hp_temp: Math.max(0, amount) };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);
  }

  adjustHp(delta: number): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    if (delta > 0 && isDeceasedByExhaustion(char)) return;
    const snapshot = this.captureHpSnapshot(char);
    const prevHp = char.hp_current ?? char.hp_max;
    const nextHp = adjustedHp(char, delta);
    const brokeConcentration = nextHp <= 0 && !!char.concentrating_on;
    const updated: CharacterSchema = {
      ...char,
      hp_current: nextHp,
      ...(brokeConcentration ? { concentrating_on: undefined } : {}),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);
    if (brokeConcentration) {
      this.showConcentrationPrompt.set(false);
      this.rollToast.showMessage(
        '💫 CONCENTRATION BROKEN',
        `Dropped to 0 HP — automatically lost concentration on ${char.concentrating_on}.`,
        this.undoActionFor(snapshot)
      );
    } else if (nextHp !== prevHp && Math.abs(nextHp - prevHp) >= 5) {
      const diff = nextHp - prevHp;
      this.rollToast.showMessage(
        diff > 0 ? `💚 +${diff} HP` : `🩸 ${diff} HP`,
        `${updated.char_name}: ${nextHp}/${updated.hp_max} HP.`,
        this.undoActionFor(snapshot)
      );
    }
  }

  adjustTempHp(delta: number): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    const newTemp = Math.max(0, (char.hp_temp || 0) + delta);
    const updated = { ...char, hp_temp: newTemp };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);
  }

  setDeathSave(type: 'successes' | 'failures', value: number): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated = {
      ...char,
      death_saves: { ...(char.death_saves || { successes: 0, failures: 0 }) },
    };
    updated.death_saves[type] = Math.max(0, Math.min(3, value));
    this.charState.activeCharacter.set(updated);
    this.saveCoord.enqueueDebouncedSave(updated);
  }

  rollDeathSave(): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) return;
    const exhPenalty = exhaustionD20Penalty(char);
    const dmSaveBonus = char.dm_modifiers?.saving_throws_bonus ?? 0;
    const deathMod = dmSaveBonus - exhPenalty;
    const { resolved, noteSuffix } = resolveEffectiveRoll(char, 'save', this.rollMode, 'Death');
    const roll = this.dice.rollD20(deathMod, resolved.mode);
    const currentSaves = { ...(char.death_saves || { successes: 0, failures: 0 }) };
    let newHp = char.hp_current;
    const modeTag = noteSuffix ? noteSuffix : this.dice.modeLabel(roll.mode);

    if (roll.raw === 20) {
      this.haptics.critSuccess();
      newHp = 1;
      currentSaves.successes = 0;
      currentSaves.failures = 0;
      this.rollToast.showMessage('🌟 NATURAL 20 ON DEATH SAVE!', 'You regain consciousness with 1 HP!');
    } else if (roll.raw === 1) {
      this.haptics.critFail();
      currentSaves.failures = Math.min(3, currentSaves.failures + 2);
      this.rollToast.showMessage('💀 CRITICAL FAILURE!', `Natural 1${modeTag}: You take 2 Death Save Failures!`);
    } else if (roll.total >= 10) {
      this.haptics.lightTap();
      currentSaves.successes = Math.min(3, currentSaves.successes + 1);
      const rollDetail = deathMod !== 0 || roll.rolls.length > 1 ? `${roll.total} (${roll.expression}${modeTag})` : `${roll.raw}`;
      this.rollToast.showMessage('✨ DEATH SAVE SUCCESS!', `Rolled ${rollDetail} (Successes: ${currentSaves.successes}/3)`);
    } else {
      this.haptics.critFail();
      currentSaves.failures = Math.min(3, currentSaves.failures + 1);
      const rollDetail = deathMod !== 0 || roll.rolls.length > 1 ? `${roll.total} (${roll.expression}${modeTag})` : `${roll.raw}`;
      this.rollToast.showMessage('❌ DEATH SAVE FAILURE!', `Rolled ${rollDetail} (Failures: ${currentSaves.failures}/3)`);
    }

    const updated: CharacterSchema = {
      ...char,
      hp_current: newHp,
      death_saves: currentSaves,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: '💀 Death Saving Throw',
      rollType: 'death_save',
      formula: roll.expression,
      naturalRoll: roll.raw,
      rolls: roll.rolls,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      isCrit: roll.raw === 20,
      isFumble: roll.raw === 1,
    });
  }

  rollConcentrationSave(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const saveMod = char.stats ? savingThrowModifier(char, 'CON') : conModifier(char);
    const { resolved, noteSuffix: cancelNote } = resolveEffectiveRoll(char, 'save', this.rollMode, 'CON');
    const roll = this.dice.rollD20(saveMod, resolved.mode);
    const dc = this.concentrationDc();

    if (roll.total >= dc) {
      this.haptics.critSuccess();
      this.rollToast.showMessage('🧠 CONCENTRATION MAINTAINED', `Rolled ${roll.total} vs DC ${dc}${cancelNote} — concentration held!`);
      this.showConcentrationPrompt.set(false);
    } else {
      this.haptics.critFail();
      this.rollToast.showMessage('💥 CONCENTRATION BROKEN', `Rolled ${roll.total} vs DC ${dc}${cancelNote} — concentration dropped.`);
      this.dropConcentration();
    }

    this.publishSheetRoll({
      charName: char.char_name,
      rollLabel: `🧠 Concentration Check (DC ${dc})`,
      rollType: 'concentration',
      formula: roll.expression,
      naturalRoll: roll.raw,
      rolls: roll.rolls,
      modifier: roll.modifier,
      total: roll.total,
      mode: roll.mode,
      isCrit: roll.raw === 20,
      isFumble: roll.raw === 1,
    });
  }

  dropConcentration(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = { ...char, concentrating_on: undefined };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.showConcentrationPrompt.set(false);
  }

  keepConcentration(): void {
    this.showConcentrationPrompt.set(false);
    this.rollToast.showMessage('🧠 CONCENTRATION MAINTAINED', 'Concentration retained successfully.');
  }

  // --- Conditions, Status & Combat Actions ---

  saveConditions(data: { conditions: string[]; concentratingOn: string }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const nextBase: CharacterSchema = {
      ...char,
      base_speed: char.base_speed ?? char.speed,
      conditions: data.conditions,
      concentrating_on: data.concentratingOn,
    };
    nextBase.speed = effectiveSpeed(nextBase);
    this.charState.activeCharacter.set(nextBase);
    this.saveCoord.enqueueDebouncedSave(nextBase);
    this.host.closeConditionsModal?.();
  }

  removeCondition(condition: string): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.saveConditions({
      conditions: (char.conditions || []).filter((c) => c !== condition),
      concentratingOn: char.concentrating_on || '',
    });
  }

  endConcentration(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.saveConditions({ conditions: char.conditions || [], concentratingOn: '' });
  }

  onCombatAction(action: 'Dodge' | 'Dash' | 'Disengage' | 'Help'): void {
    const char = this.charState.activeCharacter();
    if (char && isIncapacitated(char)) {
      this.rollToast.showMessage('⚠️ INCAPACITATED', `You cannot take the ${action} action while incapacitated.`);
      return;
    }
    const descriptions: Record<string, string> = {
      Dodge: 'Until the start of your next turn, attacks against you have disadvantage if you can see the attacker, and you make DEX saves with advantage.',
      Dash: 'You gain extra movement equal to your speed for the current turn.',
      Disengage: 'Your movement does not provoke opportunity attacks for the rest of the turn.',
      Help: 'You feint, distract the target, or help an ally, giving them advantage on their next ability check or attack roll.',
    };
    this.rollToast.showMessage(`⚔️ ACTION: ${action.toUpperCase()}`, descriptions[action] || `Took the ${action} action.`);
  }

  onUpdateHeroStatus(patch: { inspiration?: boolean; exhaustion_level?: number }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    let updated: CharacterSchema = { ...char };
    if (patch.inspiration !== undefined) {
      updated.inspiration = patch.inspiration;
    }
    if (patch.exhaustion_level !== undefined && !char.active_campaign?.trim()) {
      updated = applyExhaustionDelta(updated, patch.exhaustion_level);
    }
    this.charState.activeCharacter.set(updated);
    this.saveCoord.queueCharSave();
  }

  toggleMobileInspiration(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.haptics.lightTap();
    this.onUpdateHeroStatus({ inspiration: !char.inspiration });
  }

  adjustMobileExhaustion(delta: number): void {
    const char = this.charState.activeCharacter();
    if (!char || char.active_campaign?.trim()) return;
    const current = char.exhaustion_level ?? 0;
    const next = Math.max(0, Math.min(6, current + delta));
    if (next !== current) {
      this.onUpdateHeroStatus({ exhaustion_level: next });
    }
  }

  // --- Spellcasting, Slots, Metamagic & Consumables ---

  useSpellSlot(lvl: number): void {
    const char = this.charState.activeCharacter();
    if (!char || !hasSpellSlotLevel(char, lvl)) return;

    const updated: CharacterSchema = {
      ...char,
      spell_slots: spendSpellSlot(char.spell_slots, lvl),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.queueCharSave();
  }

  restoreSpellSlot(lvl: number): void {
    const char = this.charState.activeCharacter();
    if (!char || !hasSpellSlotLevel(char, lvl)) return;

    const updated: CharacterSchema = {
      ...char,
      spell_slots: regainSpellSlot(char.spell_slots, lvl),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.queueCharSave();
  }

  onFlexibleCasting(event: { direction: 'create' | 'points'; level: number }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const result =
      event.direction === 'create'
        ? convertPointsToSlot(char, event.level)
        : convertSlotToPoints(char, event.level);
    if (!result) return;

    const before = sorceryPointsPool(char)?.current ?? 0;
    const updated: CharacterSchema = {
      ...char,
      spell_slots: result.spell_slots,
      class_resources: result.class_resources,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.queueCharSave();

    const points = `${before} ➡️ ${sorceryPointsPool(updated)?.current ?? 0}`;
    this.rollToast.showMessage(
      '✨ FLEXIBLE CASTING',
      event.direction === 'create'
        ? `Spent ${SLOT_CREATION_COST[event.level]} sorcery points for a level ${event.level} slot (${points} SP). It vanishes on a long rest.`
        : `Expended a level ${event.level} slot for sorcery points (${points} SP).`
    );
  }

  onMetamagic(event: { optionId: string; spellLevel: number }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const option = metamagicOptions(metamagicEdition(char.dnd_edition || this.charState.dndEdition())).find(
      (o) => o.id === event.optionId
    );
    const resources = option && spendMetamagic(char, option, event.spellLevel);
    if (!option || !resources) return;

    const updated: CharacterSchema = {
      ...char,
      class_resources: resources,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.queueCharSave();
    this.rollToast.showMessage(
      `✨ ${option.name.toUpperCase()}`,
      `${option.summary} (−${metamagicCost(option, event.spellLevel)} SP, ${sorceryPointsPool(updated)?.current ?? 0} left)`
    );
  }

  onCastSpell(event: { spellName: string; level: number; isRitual: boolean; metamagic?: string[] }): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    this.haptics.lightTap();
    const edition = char.dnd_edition || this.charState.dndEdition();
    const metamagicUsed = this.payCastMetamagic(char, event.metamagic ?? [], event.level, edition);
    const castEvent = { ...event, metamagic: metamagicUsed };
    this.spellRules
      .profile(castEvent.spellName, edition)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((profile) => {
        const latestChar = this.charState.activeCharacter();
        if (!latestChar || latestChar.char_id !== char.char_id) return;
        let endedConcentration: string | null = null;
        if (profile?.concentration) {
          endedConcentration = this.startConcentration(castEvent.spellName);
        } else if (castEvent.isRitual && latestChar.concentrating_on) {
          // PHB 2014 p. 203 / PHB 2024 p. 236: longer casting times (+10 min ritual)
          // require concentration while casting and end any prior active spell.
          endedConcentration = latestChar.concentrating_on;
          this.saveConditions({ conditions: latestChar.conditions || [], concentratingOn: '' });
        }
        this.showCast(latestChar, castEvent, profile, endedConcentration);
      });
  }

  private payCastMetamagic(char: CharacterSchema, ids: string[], level: number, edition: string): string[] {
    if (!ids.length) return [];
    const options = metamagicOptions(metamagicEdition(edition));
    const used: string[] = [];
    let current = char;
    for (const id of ids) {
      const option = options.find((o) => o.id === id);
      const resources = option && spendMetamagic(current, option, level);
      if (!option || !resources) continue;
      current = { ...current, class_resources: resources };
      used.push(option.name);
    }
    if (used.length) {
      this.charState.activeCharacter.set(current);
      this.saveCoord.queueCharSave();
    }
    return used;
  }

  private startConcentration(spellName: string): string | null {
    const char = this.charState.activeCharacter();
    if (!char) return null;
    const active = (char.concentrating_on || '').trim();
    const previous = active && active.toLowerCase() !== spellName.trim().toLowerCase() ? active : null;
    this.saveConditions({ conditions: char.conditions || [], concentratingOn: spellName });
    return previous;
  }

  private showCast(
    char: CharacterSchema,
    event: { spellName: string; level: number; isRitual: boolean; metamagic?: string[] },
    profile: SpellCastProfile | null,
    endedConcentration: string | null = null
  ): void {
    const slotText = event.level === 0 ? 'Cantrip' : event.isRitual ? 'Ritual · +10 min · 0 Slots' : `Level ${event.level}`;
    const concentrationText = profile?.concentration
      ? ` 🧠 Concentrating${endedConcentration ? ` — ${endedConcentration} ended` : ''}.`
      : endedConcentration
        ? ` 🧠 Concentration on ${endedConcentration} ended (longer cast).`
        : '';
    const metamagicText = event.metamagic?.length
      ? ` 🔮 ${event.metamagic.map((name) => name.replace(' Spell', '')).join(' + ')}`
      : '';
    const castLevel = event.level || profile?.baseLevel || 0;
    const dice = profile?.rollsOnCast ? diceForCast(profile, castLevel, char.char_level || 1) : null;

    if (!profile || !dice) {
      this.rollToast.showMessage(
        '✨ CAST SPELL',
        `${char.char_name} cast ${event.spellName} (${slotText}).${metamagicText}${concentrationText}`
      );
      return;
    }

    const saveDc = char.spell_save_dc;
    const saveText = profile.save ? `${saveDc ? 'DC ' + saveDc + ' ' : ''}${profile.save.ability}` : '';
    const saveHalf = profile.save?.halfOnSuccess ? { dc: saveText } : undefined;

    const parts: DamagePart[] = dice.split(' + ').map((notation, i) => ({
      label: i === 0 ? `${event.spellName}${profile.damageType ? ' · ' + profile.damageType : ''}` : 'Upcast',
      notation,
      saveHalf,
    }));
    if (profile.healing && profile.addsAbilityModifier && (char.spell_ability || saveDc)) {
      const abilityMod =
        char.spell_ability && char.spell_ability !== 'None'
          ? abilityModifierOf(char, char.spell_ability as any)
          : (saveDc ?? 0) - 8 - proficiencyBonus(char);
      if (abilityMod) parts.push({ label: 'Spellcasting modifier', notation: this.dice.signed(abilityMod) });
    }
    let titleExtra = '';
    let crit = false;
    if (profile.spellAttack) {
      const attackBonus = parseInt((char.spell_attack_bonus || '+0').replace('+', ''), 10) || 0;
      const { resolved: resolvedAtk, noteSuffix: atkNoteSuffix } = resolveEffectiveRoll(
        char,
        'attack',
        this.rollMode,
        'spell'
      );
      const attack = this.dice.rollD20(attackBonus, resolvedAtk.mode);
      crit = attack.raw === 20;
      const cancelNote = atkNoteSuffix || this.dice.modeLabel(attack.mode);
      titleExtra = ` · TO HIT ${attack.total}${cancelNote}${crit ? ' (NAT 20!)' : attack.raw === 1 ? ' (NAT 1)' : ''}`;
    } else if (profile.save && !profile.save.halfOnSuccess) {
      titleExtra = ` · ${saveText} SAVE`;
    }
    const damage = this.dice.rollDamage(parts, { crit });

    const rolled = damage.rolls.reduce((sum, value) => sum + value, 0);
    this.rollToast.showRoll({
      title: `${profile.healing ? '💚' : '✨'} ${event.spellName.toUpperCase()} · ${slotText.toUpperCase()}${titleExtra}${
        metamagicText ? ' ·' + metamagicText.toUpperCase() : ''
      }${profile.concentration ? ' · 🧠' : ''}`,
      expression: damage.expression,
      raw: rolled,
      rolls: damage.rolls.length ? damage.rolls : [0],
      sides: damage.parts[0]?.sides || 6,
      diceSides: damage.parts.flatMap((part) => part.rolls.map(() => part.sides)),
      modifier: damage.total - rolled,
      total: damage.total,
      mode: 'normal',
      rollType: 'spell',
      isCritHit: crit,
      damageParts: damage.parts.map((part) => ({
        label: part.label,
        detail: this.dice.describePartDice(part),
        total: part.total,
        saveHalf: part.saveHalf,
      })),
    });
  }

  onConsumePotion(event: { item: EquipmentItem; dice: string; bonus: number; name: string }): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) {
      if (char) {
        this.rollToast.showMessage('💀 DECEASED', 'Cannot consume healing potions while at Exhaustion Level 6.');
      }
      return;
    }
    this.haptics.lightTap();
    const [numText, sidesText] = event.dice.split('d');
    const numDice = parseInt(numText, 10) || 2;
    const sides = parseInt(sidesText, 10) || 4;
    const roll = this.dice.roll({ numDice, sides, modifier: event.bonus });

    const currentHp = char.hp_current ?? char.hp_max;
    const newHp = Math.min(char.hp_max, currentHp + roll.total);

    const currentEquipment = char.equipment || [];
    const currentQty = event.item.quantity ?? 1;
    const updatedEquipment =
      currentQty <= 1
        ? currentEquipment.filter((eq) => eq !== event.item)
        : currentEquipment.map((eq) => (eq === event.item ? { ...eq, quantity: currentQty - 1 } : eq));

    const updated: CharacterSchema = {
      ...char,
      hp_current: newHp,
      death_saves: currentHp === 0 ? { successes: 0, failures: 0 } : char.death_saves,
      equipment: updatedEquipment,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.rollToast.showRoll({
      title: `🧪 ${event.name.toUpperCase()} · HEALED`,
      expression: roll.expression,
      raw: roll.raw,
      rolls: roll.rolls,
      sides: roll.sides,
      modifier: roll.modifier,
      total: roll.total,
      mode: 'normal',
      rollType: 'healing',
    });
  }

  onUseConsumable(event: { item: EquipmentItem; action: UtilityConsumableAction }): void {
    const char = this.charState.activeCharacter();
    if (!char || isDeceasedByExhaustion(char)) {
      if (char) {
        this.rollToast.showMessage('💀 DECEASED', 'Cannot use consumables while at Exhaustion Level 6.');
      }
      return;
    }
    this.haptics.lightTap();
    const { item, action } = event;
    const currentEquipment = char.equipment || [];
    const currentQty = item.quantity ?? 1;
    let updatedEquipment: EquipmentItem[];

    if (action.kind === 'charges') {
      const maxUses = item.uses_max ?? action.maxUses ?? 10;
      const curUses = item.uses_current ?? maxUses;
      if (curUses > 1) {
        updatedEquipment = currentEquipment.map((eq) =>
          eq === item ? { ...eq, uses_current: curUses - 1, uses_max: maxUses } : eq
        );
      } else if (currentQty > 1) {
        updatedEquipment = currentEquipment.map((eq) =>
          eq === item ? { ...eq, quantity: currentQty - 1, uses_current: maxUses, uses_max: maxUses } : eq
        );
      } else {
        updatedEquipment = currentEquipment.filter((eq) => eq !== item);
      }
    } else {
      updatedEquipment =
        currentQty <= 1
          ? currentEquipment.filter((eq) => eq !== item)
          : currentEquipment.map((eq) => (eq === item ? { ...eq, quantity: currentQty - 1 } : eq));
    }

    let nextTempHp = char.hp_temp ?? 0;
    if (action.kind === 'temp_hp' && action.tempHp) {
      nextTempHp = Math.max(nextTempHp, action.tempHp);
    }

    const updated: CharacterSchema = {
      ...char,
      hp_temp: nextTempHp,
      equipment: updatedEquipment,
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
    this.rollToast.showMessage(action.toastTitle, `${item.name}: ${action.effectNote}`);
  }

  // --- Skills & Equipment Mutations ---

  toggleSkillProficiency(skillName: string): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const profs = [...(char.skill_proficiencies || [])];
    const exps = [...(char.skill_expertise || [])];
    const index = profs.indexOf(skillName);
    if (index > -1) {
      profs.splice(index, 1);
      const expIdx = exps.indexOf(skillName);
      if (expIdx > -1) exps.splice(expIdx, 1);
      this.rollToast.showMessage('⚪ PROFICIENCY REMOVED', `${skillName} is no longer proficient.`);
    } else {
      profs.push(skillName);
      this.rollToast.showMessage('⭐ PROFICIENCY ADDED', `${skillName} is now proficient.`);
    }

    this.commitSkillProficiencies(char, profs, exps, skillName);
  }

  toggleSkillExpertise(skillName: string): void {
    const char = this.charState.activeCharacter();
    if (!char) return;

    const profs = [...(char.skill_proficiencies || [])];
    const exps = [...(char.skill_expertise || [])];
    const expIndex = exps.indexOf(skillName);
    if (expIndex > -1) {
      exps.splice(expIndex, 1);
      this.rollToast.showMessage('⚪ EXPERTISE REMOVED', `${skillName} expertise removed.`);
    } else {
      exps.push(skillName);
      if (!profs.includes(skillName)) profs.push(skillName);
      this.rollToast.showMessage('🌟 EXPERTISE ADDED', `${skillName} now has Expertise.`);
    }

    this.commitSkillProficiencies(char, profs, exps, skillName);
  }

  private commitSkillProficiencies(
    char: CharacterSchema,
    profs: string[],
    exps: string[],
    skillName: string
  ): void {
    let nextSkills = char.skills;
    if (nextSkills) {
      const skillDef = ALL_SKILLS.find((s) => s.name === skillName);
      if (skillDef) {
        const clonedSkills = { ...nextSkills };
        delete clonedSkills[skillName];
        const recomputeChar: CharacterSchema = {
          ...char,
          skill_proficiencies: profs,
          skill_expertise: exps,
          skills: clonedSkills,
        };
        clonedSkills[skillName] = skillModifier(recomputeChar, skillDef);
        nextSkills = clonedSkills;
      }
    }
    this.charState.activeCharacter.set({
      ...char,
      skill_proficiencies: profs,
      skill_expertise: exps,
      skills: nextSkills,
    });
    this.saveCoord.saveCurrentChar();
  }

  addWeapon(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = {
      ...char,
      weapons: [
        ...(char.weapons || []),
        {
          name: 'New Weapon',
          attack_bonus: '+5',
          damage_dice: '1d8',
          damage_bonus: '+3',
          is_custom: true,
        },
      ],
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
  }

  deleteWeapon(index: number): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.weapons) return;
    const updated: CharacterSchema = {
      ...char,
      weapons: char.weapons.filter((_, idx) => idx !== index),
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
  }

  addEquipment(): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = {
      ...char,
      equipment: [...(char.equipment || []), { name: 'New Item', equipped: false }],
    };
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
  }

  deleteEquipment(index: number): void {
    const char = this.charState.activeCharacter();
    if (!char || !char.equipment) return;
    const updated: CharacterSchema = {
      ...char,
      equipment: char.equipment.filter((_, idx) => idx !== index),
    };
    invalidateEquipmentDerivedCache(updated);
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
  }

  toggleEquipped(item: EquipmentItem): void {
    const char = this.charState.activeCharacter();
    if (!char) return;
    const updated: CharacterSchema = {
      ...char,
      equipment: (char.equipment || []).map((eq) =>
        eq === item ? { ...eq, equipped: !eq.equipped } : eq
      ),
    };
    invalidateEquipmentDerivedCache(updated);
    this.charState.activeCharacter.set(updated);
    this.saveCoord.saveCurrentChar();
  }
}
