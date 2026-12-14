import {
  ChangeDetectionStrategy,
  Component,
  EventEmitter,
  Input,
  OnChanges,
  Output,
  SimpleChanges,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import type { HealDicePart, HealRollPreset, HealRollRequest } from '../../../core/models/heal-roll.model';
import {
  buildDamageDefensePills,
  computeAdjustedDamage,
  DamageDefensePill,
  DamageMitigationMode,
} from '../../../core/rules';
import { ForgeButtonDirective, ForgeIconComponent, ForgeInputDirective, ForgeModalComponent } from '../../../shared/ui';

@Component({
  selector: 'app-hit-points-control',
  standalone: true,
  imports: [CommonModule, FormsModule, ForgeButtonDirective, ForgeIconComponent, ForgeInputDirective, ForgeModalComponent],
  templateUrl: './hit-points-control.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HitPointsControlComponent implements OnChanges {
  @Input() current = 0;
  @Input() max = 0;
  @Input() temp = 0;
  @Input() deathSaves: { successes: number; failures: number } | undefined;
  @Input() isDeceasedByExhaustion = false;
  @Input() damageResistances: string[] = [];
  @Input() damageImmunities: string[] = [];
  @Input() damageVulnerabilities: string[] = [];
  @Input() activeConditions: string[] = [];
  @Input() edition = '2014 Edition';
  @Input() embedQuickPad = false;

  @Output() hpChange = new EventEmitter<number>();
  @Output() tempChange = new EventEmitter<number>();
  @Output() deathSaveChange = new EventEmitter<{ type: 'successes' | 'failures'; value: number }>();
  @Output() rollDeathSave = new EventEmitter<void>();
  @Output() applyDamage = new EventEmitter<number>();
  @Output() damageImmuneApplied = new EventEmitter<{
    raw: number;
    label?: string | null;
    mode?: DamageMitigationMode;
  }>();
  @Output() applyHeal = new EventEmitter<number>();
  @Output() rollHeal = new EventEmitter<HealRollRequest>();
  @Output() setTempHp = new EventEmitter<number>();
  @Output() applied = new EventEmitter<void>();

  modifierAmount: number | null = null;
  showQuickPad = signal(false);
  quickPadMode = signal<'number' | 'dice'>('number');
  numpadValue = signal<string>('0');
  mitigationMode = signal<DamageMitigationMode>('raw');
  selectedDefenseKey = signal<string | null>(null);
  selectedDefenseLabel = signal<string | null>(null);

  readonly healDiceSides: ReadonlyArray<number> = [4, 6, 8, 10, 12];
  healDicePool = signal<Record<number, number>>({ 4: 0, 6: 0, 8: 0, 10: 0, 12: 0 });
  healDiceModifier = signal<number>(0);
  healPresetLabel = signal<string | null>(null);

  readonly mitigationModes: ReadonlyArray<{ mode: DamageMitigationMode; label: string }> = [
    { mode: 'raw', label: 'Raw' },
    { mode: 'resist', label: '½ Resist' },
    { mode: 'vuln', label: '×2 Vuln' },
    { mode: 'immune', label: '0 Immune' },
  ];

  get percentage(): number {
    if (!this.max) return 0;
    return Math.max(0, Math.min(100, (this.current / this.max) * 100));
  }

  get deathSaveArray(): number[] {
    return [1, 2, 3];
  }

  get defensePills(): DamageDefensePill[] {
    const pills = buildDamageDefensePills(
      this.damageResistances,
      this.damageImmunities,
      this.damageVulnerabilities
    );
    const isPetrified = (this.activeConditions || []).some(
      (c) => String(c || '').trim().toLowerCase() === 'petrified'
    );
    if (isPetrified && !pills.some((p) => p.label.toLowerCase() === 'petrified (all)')) {
      pills.push({ label: 'Petrified (All)', mode: 'resist' });
    }
    return pills;
  }

  defensePillKey(pill: DamageDefensePill): string {
    return `${pill.mode}:${pill.label}`;
  }

  get rawNumpadAmount(): number {
    return Math.max(0, parseInt(this.numpadValue(), 10) || 0);
  }

  get adjustedDamageAmount(): number {
    return computeAdjustedDamage(this.rawNumpadAmount, this.mitigationMode());
  }

  get healPresets(): HealRollPreset[] {
    const is2024 = (this.edition || '').includes('2024');
    return [
      { id: 'potion', label: 'Potion', dice: [{ sides: 4, count: 2 }], modifier: 2, notation: '2d4+2' },
      {
        id: 'greater_potion',
        label: 'Greater Potion',
        dice: [{ sides: 4, count: 4 }],
        modifier: 4,
        notation: '4d4+4',
      },
      {
        id: 'cure_wounds',
        label: 'Cure Wounds',
        dice: [{ sides: 8, count: is2024 ? 2 : 1 }],
        modifier: 0,
        notation: is2024 ? '2d8' : '1d8',
      },
      {
        id: 'healing_word',
        label: 'Healing Word',
        dice: [{ sides: 4, count: is2024 ? 2 : 1 }],
        modifier: 0,
        notation: is2024 ? '2d4' : '1d4',
      },
    ];
  }

  get totalHealDiceCount(): number {
    const pool = this.healDicePool();
    return this.healDiceSides.reduce((sum, sides) => sum + (pool[sides] || 0), 0);
  }

  get healDiceParts(): HealDicePart[] {
    const pool = this.healDicePool();
    const parts: HealDicePart[] = [];
    for (const sides of this.healDiceSides) {
      const count = pool[sides] || 0;
      if (count > 0) {
        parts.push({ sides, count });
      }
    }
    return parts;
  }

  get healDiceExpression(): string {
    const diceTerms = this.healDiceParts.map((part) => `${part.count}d${part.sides}`);
    const mod = this.healDiceModifier();
    if (diceTerms.length === 0) {
      if (mod > 0) return `+${mod}`;
      if (mod < 0) return `${mod}`;
      return '';
    }
    const base = diceTerms.join(' + ');
    if (mod > 0) return `${base} + ${mod}`;
    if (mod < 0) return `${base} - ${Math.abs(mod)}`;
    return base;
  }

  get isHealDiceEmpty(): boolean {
    return this.totalHealDiceCount === 0 && this.healDiceModifier() === 0;
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['isDeceasedByExhaustion'] && this.isDeceasedByExhaustion) {
      this.quickPadMode.set('number');
      this.clearHealDice();
    }
  }

  get canRollHeal(): boolean {
    return this.totalHealDiceCount > 0;
  }

  openQuickPad(initial = 0, mode: 'number' | 'dice' = 'number') {
    const targetMode = mode === 'dice' && !this.isDeceasedByExhaustion ? 'dice' : 'number';
    if (this.embedQuickPad && this.showQuickPad() && this.quickPadMode() === targetMode && initial === 0) {
      this.closeQuickPad();
      return;
    }
    this.numpadValue.set(initial > 0 ? String(initial) : '0');
    this.mitigationMode.set('raw');
    this.selectedDefenseKey.set(null);
    this.selectedDefenseLabel.set(null);
    this.clearHealDice();
    this.quickPadMode.set(targetMode);
    this.showQuickPad.set(true);
  }

  setQuickPadMode(mode: 'number' | 'dice') {
    if (mode === 'dice' && this.isDeceasedByExhaustion) return;
    this.quickPadMode.set(mode);
  }

  addHealDie(sides: number) {
    if (this.isDeceasedByExhaustion || this.totalHealDiceCount >= 50) return;
    const pool = { ...this.healDicePool() };
    const currentCount = pool[sides] || 0;
    if (currentCount >= 20) return;
    if (currentCount === 0 && this.healPresetLabel()) {
      this.healPresetLabel.set(null);
    }
    pool[sides] = currentCount + 1;
    this.healDicePool.set(pool);
  }

  removeHealDie(sides: number, event?: Event) {
    event?.preventDefault();
    event?.stopPropagation();
    const pool = { ...this.healDicePool() };
    const currentCount = pool[sides] || 0;
    if (currentCount > 0) {
      pool[sides] = currentCount - 1;
      this.healDicePool.set(pool);
      if (pool[sides] === 0) {
        this.healPresetLabel.set(null);
      }
    }
  }

  adjustHealModifier(delta: number) {
    if (this.isDeceasedByExhaustion) return;
    const next = Math.max(-99, Math.min(99, this.healDiceModifier() + delta));
    this.healDiceModifier.set(next);
  }

  applyHealPreset(preset: HealRollPreset) {
    if (this.isDeceasedByExhaustion) return;
    const nextPool: Record<number, number> = { 4: 0, 6: 0, 8: 0, 10: 0, 12: 0 };
    for (const part of preset.dice) {
      if (part.sides in nextPool) {
        nextPool[part.sides] = part.count;
      }
    }
    this.healDicePool.set(nextPool);
    this.healDiceModifier.set(preset.modifier);
    this.healPresetLabel.set(preset.label);
  }

  clearHealDice() {
    this.healDicePool.set({ 4: 0, 6: 0, 8: 0, 10: 0, 12: 0 });
    this.healDiceModifier.set(0);
    this.healPresetLabel.set(null);
  }

  executeRollHeal() {
    if (this.isDeceasedByExhaustion || !this.canRollHeal) return;
    const dice = this.healDiceParts;
    const modifier = this.healDiceModifier();
    const expression = this.healDiceExpression;
    const label = this.healPresetLabel() ?? undefined;
    this.rollHeal.emit({ dice, modifier, expression, label });
    this.closeQuickPad();
    this.applied.emit();
  }

  closeQuickPad() {
    this.showQuickPad.set(false);
  }

  selectMitigationMode(mode: DamageMitigationMode) {
    this.mitigationMode.set(mode);
    this.selectedDefenseKey.set(null);
    this.selectedDefenseLabel.set(null);
  }

  toggleDefensePill(pill: DamageDefensePill) {
    const key = this.defensePillKey(pill);
    if (this.selectedDefenseKey() === key) {
      this.selectedDefenseKey.set(null);
      this.selectedDefenseLabel.set(null);
      this.mitigationMode.set('raw');
    } else {
      this.selectedDefenseKey.set(key);
      this.selectedDefenseLabel.set(pill.label);
      this.mitigationMode.set(pill.mode);
    }
  }

  appendDigit(digit: string) {
    const cur = this.numpadValue();
    if (cur === '0') {
      this.numpadValue.set(digit);
    } else if (cur.length < 5) {
      this.numpadValue.set(cur + digit);
    }
  }

  backspace() {
    const cur = this.numpadValue();
    if (cur.length <= 1) {
      this.numpadValue.set('0');
    } else {
      this.numpadValue.set(cur.slice(0, -1));
    }
  }

  clearNumpad() {
    this.numpadValue.set('0');
  }

  addPill(amount: number) {
    const cur = parseInt(this.numpadValue(), 10) || 0;
    this.numpadValue.set(String(cur + amount));
  }

  executeDamage() {
    const raw = this.rawNumpadAmount;
    const adjusted = this.adjustedDamageAmount;
    if (raw > 0) {
      if (adjusted > 0) {
        this.applyDamage.emit(adjusted);
      } else {
        this.damageImmuneApplied.emit({
          raw,
          label: this.selectedDefenseLabel(),
          mode: this.mitigationMode(),
        });
      }
    }
    this.closeQuickPad();
    if (raw > 0) {
      this.applied.emit();
    }
  }

  executeHeal() {
    if (this.isDeceasedByExhaustion) return;
    const amt = parseInt(this.numpadValue(), 10) || 0;
    if (amt > 0) {
      this.applyHeal.emit(amt);
    }
    this.closeQuickPad();
    if (amt > 0) {
      this.applied.emit();
    }
  }

  executeSetTemp() {
    if (this.isDeceasedByExhaustion) return;
    const amt = parseInt(this.numpadValue(), 10) || 0;
    this.setTempHp.emit(amt);
    this.closeQuickPad();
    this.applied.emit();
  }

  applyQuickDelta(delta: number) {
    if (delta === 0) return;
    if (delta > 0) {
      if (this.isDeceasedByExhaustion) return;
      this.applyHeal.emit(delta);
    } else {
      this.applyDamage.emit(Math.abs(delta));
    }
    this.applied.emit();
  }

  applyHpChange(multiplier: number) {
    if (multiplier > 0 && this.isDeceasedByExhaustion) return;
    const parsed = Math.abs(Math.trunc(Number(this.modifierAmount) || 0));
    const hadExplicitAmount = parsed > 0;
    const amount = hadExplicitAmount ? parsed : 1;
    if (multiplier < 0) {
      this.applyDamage.emit(amount);
    } else {
      this.applyHeal.emit(amount);
    }
    this.modifierAmount = null;
    if (hadExplicitAmount) {
      this.applied.emit();
    }
  }

  applyTempHpChange(multiplier: number) {
    if (multiplier > 0 && this.isDeceasedByExhaustion) return;
    const amount = this.modifierAmount || 1;
    this.tempChange.emit(amount * multiplier);
    this.modifierAmount = null;
  }

  toggleDeathSave(type: 'successes' | 'failures', index: number) {
    if (this.isDeceasedByExhaustion) return;
    const currentCount = this.deathSaves ? this.deathSaves[type] : 0;
    const newValue = currentCount === index ? index - 1 : index;
    this.deathSaveChange.emit({ type, value: newValue });
  }

  triggerRollDeathSave() {
    if (this.isDeceasedByExhaustion) return;
    this.rollDeathSave.emit();
  }
}
