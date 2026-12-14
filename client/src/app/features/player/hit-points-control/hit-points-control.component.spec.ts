import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HitPointsControlComponent } from './hit-points-control.component';

describe('HitPointsControlComponent', () => {
  let component: HitPointsControlComponent;
  let fixture: ComponentFixture<HitPointsControlComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HitPointsControlComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(HitPointsControlComponent);
    component = fixture.componentInstance;
    component.current = 20;
    component.max = 30;
    component.temp = 5;
    fixture.detectChanges();
  });

  it('should create and calculate percentage correctly', () => {
    expect(component).toBeTruthy();
    expect(component.percentage).toBeCloseTo(66.67, 1);
  });

  it('should open and manipulate quick pad numpad value', () => {
    component.openQuickPad();
    expect(component.showQuickPad()).toBe(true);
    expect(component.numpadValue()).toBe('0');

    component.appendDigit('1');
    component.appendDigit('5');
    expect(component.numpadValue()).toBe('15');

    component.addPill(10);
    expect(component.numpadValue()).toBe('25');

    component.backspace();
    expect(component.numpadValue()).toBe('2');

    component.clearNumpad();
    expect(component.numpadValue()).toBe('0');
  });

  it('should emit applyDamage, applyHeal, and setTempHp from quick pad', () => {
    const damageSpy = jest.spyOn(component.applyDamage, 'emit');
    const healSpy = jest.spyOn(component.applyHeal, 'emit');
    const tempSpy = jest.spyOn(component.setTempHp, 'emit');

    component.openQuickPad();
    component.appendDigit('8');
    component.executeDamage();
    expect(damageSpy).toHaveBeenCalledWith(8);
    expect(component.showQuickPad()).toBe(false);

    component.openQuickPad();
    component.appendDigit('1');
    component.appendDigit('2');
    component.executeHeal();
    expect(healSpy).toHaveBeenCalledWith(12);

    component.openQuickPad();
    component.appendDigit('5');
    component.executeSetTemp();
    expect(tempSpy).toHaveBeenCalledWith(5);
  });

  it('should toggle death saves and emit rollDeathSave', () => {
    const deathSaveSpy = jest.spyOn(component.deathSaveChange, 'emit');
    const rollSpy = jest.spyOn(component.rollDeathSave, 'emit');

    component.deathSaves = { successes: 1, failures: 0 };
    component.toggleDeathSave('successes', 2);
    expect(deathSaveSpy).toHaveBeenCalledWith({ type: 'successes', value: 2 });

    component.triggerRollDeathSave();
    expect(rollSpy).toHaveBeenCalled();
  });

  it('shows Exhaustion 6 deceased notice and blocks heal/temp/death-save inputs when isDeceasedByExhaustion is true', () => {
    fixture.componentRef.setInput('current', 0);
    fixture.componentRef.setInput('max', 30);
    fixture.componentRef.setInput('isDeceasedByExhaustion', true);
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Deceased (Exhaustion 6)');
    const healSpy = jest.spyOn(component.applyHeal, 'emit');
    const tempSpy = jest.spyOn(component.setTempHp, 'emit');
    const rollSpy = jest.spyOn(component.rollDeathSave, 'emit');

    component.appendDigit('9');
    component.executeHeal();
    component.executeSetTemp();
    component.triggerRollDeathSave();

    expect(healSpy).not.toHaveBeenCalled();
    expect(tempSpy).not.toHaveBeenCalled();
    expect(rollSpy).not.toHaveBeenCalled();
  });

  it('supports Raw / ½ Resist / ×2 Vuln / 0 Immune mitigation and matched defense pills', () => {
    fixture.componentRef.setInput('damageResistances', ['Fire']);
    fixture.componentRef.setInput('damageImmunities', ['Poison']);
    fixture.componentRef.setInput('damageVulnerabilities', ['Cold']);
    fixture.detectChanges();

    const damageSpy = jest.spyOn(component.applyDamage, 'emit');
    const immuneSpy = jest.spyOn(component.damageImmuneApplied, 'emit');

    // Resistance halves damage rounding down (25 -> 12)
    component.openQuickPad(25);
    fixture.detectChanges();
    (document.querySelector('[data-testid="hp-defense-pill-Fire"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.adjustedDamageAmount).toBe(12);
    component.executeDamage();
    expect(damageSpy).toHaveBeenCalledWith(12);

    // Vulnerability doubles damage (15 -> 30)
    component.openQuickPad(15);
    fixture.detectChanges();
    (document.querySelector('[data-testid="hp-defense-pill-Cold"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.adjustedDamageAmount).toBe(30);
    component.executeDamage();
    expect(damageSpy).toHaveBeenCalledWith(30);

    // Immunity emits damageImmuneApplied without applying HP loss
    damageSpy.mockClear();
    component.openQuickPad(18);
    fixture.detectChanges();
    (document.querySelector('[data-testid="hp-defense-pill-Poison"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.adjustedDamageAmount).toBe(0);
    component.executeDamage();
    expect(damageSpy).not.toHaveBeenCalled();
    expect(immuneSpy).toHaveBeenCalledWith({ raw: 18, label: 'Poison', mode: 'immune' });

    // Resisted 1 damage rounding down to 0 emits resist mode without firing immune copy
    immuneSpy.mockClear();
    component.openQuickPad(1);
    fixture.detectChanges();
    (document.querySelector('[data-testid="hp-defense-pill-Fire"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    component.executeDamage();
    expect(immuneSpy).toHaveBeenCalledWith({ raw: 1, label: 'Fire', mode: 'resist' });

    // Same-type Resist + Vulnerability pills stay distinct, and Petrified exposes Petrified (All)
    fixture.componentRef.setInput('damageResistances', ['Acid']);
    fixture.componentRef.setInput('damageVulnerabilities', ['Acid']);
    fixture.componentRef.setInput('activeConditions', ['Petrified']);
    fixture.detectChanges();
    component.openQuickPad(20);
    fixture.detectChanges();
    const acidPills = Array.from(document.querySelectorAll('[data-testid="hp-defense-pill-Acid"]')) as HTMLButtonElement[];
    expect(acidPills.length).toBe(2);
    acidPills[0].click(); // vuln Acid
    fixture.detectChanges();
    expect(component.mitigationMode()).toBe('vuln');
    acidPills[1].click(); // resist Acid (switches instead of toggling off!)
    fixture.detectChanges();
    expect(component.mitigationMode()).toBe('resist');
    const petrifiedPill = document.querySelector('[data-testid="hp-defense-pill-Petrified (All)"]') as HTMLButtonElement;
    expect(petrifiedPill).toBeTruthy();
  });

  it('opens dice heal via split trigger, builds mixed pools with modifiers, and emits rollHeal', () => {
    const rollHealSpy = jest.spyOn(component.rollHeal, 'emit');
    const flatHealSpy = jest.spyOn(component.applyHeal, 'emit');

    // Existing + Heal button still emits flat +1
    const flatHealBtn = fixture.nativeElement.querySelector('button[aria-label="Increase hit points"]') as HTMLButtonElement;
    flatHealBtn.click();
    expect(flatHealSpy).toHaveBeenCalledWith(1);

    // Split dice trigger opens Quick Pad directly in dice mode
    const diceTrigger = fixture.nativeElement.querySelector('[data-testid="hp-heal-dice-trigger"]') as HTMLButtonElement;
    diceTrigger.click();
    fixture.detectChanges();

    expect(component.showQuickPad()).toBe(true);
    expect(component.quickPadMode()).toBe('dice');
    expect(component.canRollHeal).toBe(false);

    // Tap d8 twice, d4 once, remove one d8, add +3 bonus -> 1d4 + 1d8 + 3
    (document.querySelector('[data-testid="hp-heal-die-d8"]') as HTMLButtonElement).click();
    (document.querySelector('[data-testid="hp-heal-die-d8"]') as HTMLButtonElement).click();
    (document.querySelector('[data-testid="hp-heal-die-d4"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    (document.querySelector('[data-testid="hp-heal-die-remove-d8"]') as HTMLButtonElement).click();
    component.adjustHealModifier(3);
    fixture.detectChanges();

    expect(component.healDiceExpression).toBe('1d4 + 1d8 + 3');
    expect(component.canRollHeal).toBe(true);

    (document.querySelector('[data-testid="hp-execute-roll-heal"]') as HTMLButtonElement).click();
    expect(rollHealSpy).toHaveBeenCalledWith({
      dice: [
        { sides: 4, count: 1 },
        { sides: 8, count: 1 },
      ],
      modifier: 3,
      expression: '1d4 + 1d8 + 3',
      label: undefined,
    });
    expect(component.showQuickPad()).toBe(false);
  });

  it('provides edition-aware 2014 vs 2024 healing presets and preserves label when adding modifier or upcasting', () => {
    const rollHealSpy = jest.spyOn(component.rollHeal, 'emit');

    // 2014 Edition: Cure Wounds = 1d8, Healing Word = 1d4
    fixture.componentRef.setInput('edition', '2014 Edition');
    fixture.detectChanges();
    component.openQuickPad(0, 'dice');
    fixture.detectChanges();
    expect(component.healPresets.find((p) => p.id === 'cure_wounds')?.notation).toBe('1d8');
    expect(component.healPresets.find((p) => p.id === 'healing_word')?.notation).toBe('1d4');

    // 2024 Revision: Cure Wounds = 2d8, Healing Word = 2d4
    fixture.componentRef.setInput('edition', '2024 Revision (5.5e)');
    fixture.detectChanges();
    expect(component.healPresets.find((p) => p.id === 'cure_wounds')?.notation).toBe('2d8');
    expect(component.healPresets.find((p) => p.id === 'healing_word')?.notation).toBe('2d4');

    // Apply Cure Wounds preset, upcast (+1d8) and add spellcasting mod (+4) -> keeps label
    (document.querySelector('[data-testid="hp-heal-preset-cure_wounds"]') as HTMLButtonElement).click();
    component.addHealDie(8);
    component.adjustHealModifier(4);
    fixture.detectChanges();
    expect(component.healDiceExpression).toBe('3d8 + 4');
    expect(component.healPresetLabel()).toBe('Cure Wounds');

    // Adding a different die size clears the stale preset label
    component.addHealDie(4);
    expect(component.healPresetLabel()).toBeNull();

    // Selecting Potion preset restores label, removing all its dice clears stale label
    (document.querySelector('[data-testid="hp-heal-preset-potion"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(component.healPresetLabel()).toBe('Potion');
    component.removeHealDie(4);
    component.removeHealDie(4);
    expect(component.healPresetLabel()).toBeNull();
    // Modifier-only (+2) without any dice cannot roll in dice mode
    expect(component.canRollHeal).toBe(false);
    component.executeRollHeal();
    expect(rollHealSpy).not.toHaveBeenCalled();

    // Selecting Potion preset again emits cleanly
    (document.querySelector('[data-testid="hp-heal-preset-potion"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    component.executeRollHeal();
    expect(rollHealSpy).toHaveBeenCalledWith({
      dice: [{ sides: 4, count: 2 }],
      modifier: 2,
      expression: '2d4 + 2',
      label: 'Potion',
    });
  });

  it('blocks dice heal trigger, mode switch, and resets active dice tab when deceased at Exhaustion 6', () => {
    // Open in dice mode first, populate dice, then simulate live WebSocket Exhaustion 6 update
    component.openQuickPad(0, 'dice');
    component.addHealDie(8);
    expect(component.quickPadMode()).toBe('dice');
    expect(component.totalHealDiceCount).toBe(1);

    fixture.componentRef.setInput('isDeceasedByExhaustion', true);
    fixture.detectChanges();
    expect(component.quickPadMode()).toBe('number');
    expect(component.totalHealDiceCount).toBe(0);

    const diceTrigger = fixture.nativeElement.querySelector('[data-testid="hp-heal-dice-trigger"]') as HTMLButtonElement;
    expect(diceTrigger.disabled).toBe(true);

    const rollHealSpy = jest.spyOn(component.rollHeal, 'emit');
    component.openQuickPad(0, 'dice');
    expect(component.quickPadMode()).toBe('number');
    component.setQuickPadMode('dice');
    expect(component.quickPadMode()).toBe('number');
    component.addHealDie(4);
    component.executeRollHeal();
    expect(rollHealSpy).not.toHaveBeenCalled();
  });

  it('enforces per-die (20), total pool (50), and modifier (-99..99) boundaries', () => {
    component.openQuickPad(0, 'dice');

    // Per-die cap is 20
    for (let i = 0; i < 25; i++) component.addHealDie(4);
    expect(component.healDicePool()[4]).toBe(20);

    // Cumulative pool cap is 50 across die sizes
    for (let i = 0; i < 25; i++) component.addHealDie(6);
    for (let i = 0; i < 25; i++) component.addHealDie(8);
    expect(component.healDicePool()[6]).toBe(20);
    expect(component.healDicePool()[8]).toBe(10);
    expect(component.totalHealDiceCount).toBe(50);

    // Modifier clamps cleanly to [-99, 99]
    component.adjustHealModifier(150);
    expect(component.healDiceModifier()).toBe(99);
    component.adjustHealModifier(-300);
    expect(component.healDiceModifier()).toBe(-99);
  });

  it('supports inline fast HP steppers and embeds Quick Pad inline without nested modal on mobile', () => {
    const dmgSpy = jest.spyOn(component.applyDamage, 'emit');
    const healSpy = jest.spyOn(component.applyHeal, 'emit');
    const appliedSpy = jest.spyOn(component.applied, 'emit');

    fixture.componentRef.setInput('embedQuickPad', true);
    fixture.detectChanges();

    component.applyQuickDelta(-10);
    expect(dmgSpy).toHaveBeenCalledWith(10);
    expect(appliedSpy).toHaveBeenCalledTimes(1);

    component.modifierAmount = 7;
    component.applyHpChange(1);
    expect(healSpy).toHaveBeenCalledWith(7);
    expect(component.modifierAmount).toBeNull();
    expect(appliedSpy).toHaveBeenCalledTimes(2);

    component.openQuickPad();
    fixture.detectChanges();
    expect(component.showQuickPad()).toBe(true);
    expect(fixture.nativeElement.querySelector('[data-testid="hp-embedded-quick-pad"]')).not.toBeNull();
    expect(document.querySelectorAll('.cdk-dialog-container').length).toBe(0);

    // Tapping Quick Pad toggle again collapses the embedded calculator
    component.openQuickPad();
    fixture.detectChanges();
    expect(component.showQuickPad()).toBe(false);
  });
});
