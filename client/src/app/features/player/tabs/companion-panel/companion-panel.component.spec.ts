import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { CompanionPanelComponent } from './companion-panel.component';
import { CharacterSchema, Companion } from '../../../../core/models/character.model';
import { ForgeModalComponent } from '../../../../shared/ui';

function makeDruid(overrides: Partial<CharacterSchema> = {}): CharacterSchema {
  return {
    char_id: 'hero-1',
    char_name: 'Sylvanus',
    char_class: 'Druid',
    subclass: 'Circle of the Moon',
    char_level: 4,
    classes: [{ class_name: 'Druid', level: 4, subclass: 'Circle of the Moon' }],
    race: 'Elf',
    background: 'Hermit',
    armor_class: 14,
    hp_max: 30,
    hp_current: 30,
    hp_temp: 0,
    speed: 30,
    proficiency_bonus: 2,
    dnd_edition: '2014 Edition',
    stats: { STR: 10, DEX: 14, CON: 14, INT: 12, WIS: 18, CHA: 10 },
    class_resources: [{ name: 'Wild Shape', current: 2, max: 2, recharge: 'short' }],
    companions: [],
    ...overrides,
  };
}

describe('CompanionPanelComponent', () => {
  let fixture: ComponentFixture<CompanionPanelComponent>;
  let component: CompanionPanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [CompanionPanelComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(CompanionPanelComponent);
    component = fixture.componentInstance;
  });

  it('shows Wild Shape transform prompt for Druid L2+ and emits requestBeasts on click', () => {
    component.char = makeDruid();
    const requestSpy = jest.spyOn(component.requestBeasts, 'emit');
    fixture.detectChanges();

    const transformBtn: HTMLButtonElement | null = fixture.nativeElement.querySelector(
      '[data-testid="wild-shape-transform-btn"]'
    );
    expect(transformBtn).not.toBeNull();
    transformBtn?.click();
    fixture.detectChanges();

    expect(component.showWildShapeModal()).toBe(true);
    expect(requestSpy).toHaveBeenCalled();
  });

  it('hides Wild Shape section for non-Druids while keeping Companions available', () => {
    component.char = makeDruid({
      char_class: 'Ranger',
      subclass: 'Beast Master',
      classes: [{ class_name: 'Ranger', level: 5, subclass: 'Beast Master' }],
    });
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-testid="wild-shape-section"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="companions-section"]')).not.toBeNull();
  });

  it('renders companion cards and emits exportCompanionPdf & rollCompanionAttack', () => {
    const rex: Companion = {
      id: 'rex-1',
      name: 'Rex',
      kind: 'primal_companion',
      auto_scale: true,
      creature_type: 'Beast',
      ac: 16,
      hp_current: 30,
      hp_max: 30,
      speed: '40 ft.',
      stats: { STR: 14, DEX: 14, CON: 15, INT: 8, WIS: 14, CHA: 11 },
      attacks: [{ name: 'Maul', attack_bonus: 6, damage: '1d8+5', damage_type: 'force' }],
      traits: [{ name: 'Charge', description: 'Deals +1d6 damage.' }],
      is_active: true,
    };
    component.char = makeDruid({
      char_class: 'Ranger',
      subclass: 'Beast Master',
      classes: [{ class_name: 'Ranger', level: 5, subclass: 'Beast Master' }],
      companions: [rex],
    });

    const pdfSpy = jest.spyOn(component.exportCompanionPdf, 'emit');
    const rollSpy = jest.spyOn(component.rollCompanionAttack, 'emit');
    fixture.detectChanges();

    const pdfBtn: HTMLButtonElement | null = fixture.nativeElement.querySelector(
      '[data-testid="companion-pdf-btn-rex-1"]'
    );
    expect(pdfBtn).not.toBeNull();
    pdfBtn?.click();
    expect(pdfSpy).toHaveBeenCalledWith(rex);

    const cardText = fixture.nativeElement.querySelector('[data-testid="companion-card-rex-1"]')?.textContent || '';
    expect(cardText).toContain('Rex');
    expect(cardText).toContain('30/30');

    component.triggerRoll(rex.name, rex.attacks[0], 'attack');
    expect(rollSpy).toHaveBeenCalledWith({ sourceName: 'Rex', attack: rex.attacks[0], mode: 'attack' });

    const delSpy = jest.spyOn(component.deleteCompanion, 'emit');
    const delBtn: HTMLButtonElement | null = fixture.nativeElement.querySelector(
      '[data-testid="companion-delete-btn-rex-1"]'
    );
    delBtn?.click();
    expect(delSpy).toHaveBeenCalledWith(rex);
  });

  it('emits requestBestiary even when wildShapeBeasts is populated, closes modals on hero switch, and disables auto_scale on manual edit', () => {
    const rex: Companion = {
      id: 'rex-1',
      name: 'Rex',
      kind: 'primal_companion',
      template_id: 'primal_land',
      auto_scale: true,
      creature_type: 'Beast',
      ac: 16,
      hp_current: 30,
      hp_max: 30,
      speed: '40 ft.',
      stats: { STR: 14, DEX: 14, CON: 15, INT: 8, WIS: 14, CHA: 11 },
      attacks: [{ name: 'Maul', kind: 'attack', attack_bonus: 6, damage: '1d8+5', damage_type: 'slashing' }],
      traits: [],
      is_active: true,
    };
    component.char = makeDruid({ companions: [rex] });
    component.wildShapeBeasts = [{ id: 'w1', name: 'Wolf', cr: '1/4', cr_numeric: 0.25, ac: 13, hp: 11 }];
    fixture.detectChanges();

    const bestiarySpy = jest.spyOn(component.requestBestiary, 'emit');
    component.openAddCompanionModal();
    component.onAddTabChange('bestiary');
    expect(bestiarySpy).toHaveBeenCalledTimes(1);

    // Editing auto_scale companion with draftAutoScale turned off persists auto_scale: false
    const patchSpy = jest.spyOn(component.charPatch, 'emit');
    component.openEditCompanion(rex);
    component.draftAutoScale = false;
    component.draftAc = 19;
    component.saveCustomCompanion();
    expect(patchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        companions: expect.arrayContaining([
          expect.objectContaining({ id: 'rex-1', auto_scale: false, ac: 19 }),
        ]),
      })
    );

    // Switching hero closes open modals cleanly
    component.openWildShapePicker();
    expect(component.showWildShapeModal()).toBe(true);
    const nextHero = makeDruid({ char_id: 'hero-2', char_name: 'Kael' });
    component.char = nextHero;
    component.ngOnChanges({
      char: {
        currentValue: nextHero,
        previousValue: makeDruid(),
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    expect(component.showWildShapeModal()).toBe(false);
  });

  it('adds custom companion via modal and emits charPatch', () => {
    component.char = makeDruid({ char_class: 'Fighter', classes: [{ class_name: 'Fighter', level: 3 }] });
    const patchSpy = jest.spyOn(component.charPatch, 'emit');
    fixture.detectChanges();

    component.openAddCompanionModal();
    component.draftName = 'Shadow Hound';
    component.draftAc = 14;
    component.draftHpMax = 22;
    component.saveCustomCompanion();

    expect(patchSpy).toHaveBeenCalledTimes(1);
    const emitted = patchSpy.mock.calls[0][0];
    expect(emitted.companions?.length).toBe(1);
    expect(emitted.companions?.[0].name).toBe('Shadow Hound');
    expect(emitted.companions?.[0].ac).toBe(14);
  });

  it('resets modal signals when ForgeModalComponent emits closed so modals can always reopen, and enforces 2024 L3 Moon gate', () => {
    component.char = makeDruid({
      char_level: 2,
      subclass: 'Circle of the Moon',
      classes: [{ class_name: 'Druid', level: 2, subclass: 'Circle of the Moon' }],
      dnd_edition: '2024 Revision (5.5e)',
    });
    fixture.detectChanges();

    // 2024 Moon Druid does not unlock until Level 3
    expect(component.isMoon).toBe(false);

    const modals = fixture.debugElement
      .queryAll(By.directive(ForgeModalComponent))
      .map((de) => de.componentInstance as ForgeModalComponent);
    expect(modals.length).toBe(2);

    component.openWildShapePicker();
    expect(component.showWildShapeModal()).toBe(true);
    modals[0].closed.emit();
    expect(component.showWildShapeModal()).toBe(false);

    component.openAddCompanionModal();
    expect(component.showAddModal()).toBe(true);
    modals[1].closed.emit();
    expect(component.showAddModal()).toBe(false);
  });

  it('preserves primary attack notes when disabling auto-scale on edit, supports save action kind, and shows 0-uses notice', () => {
    const seaCompanion = {
      id: 'sea-1',
      name: 'Kraken Pup',
      kind: 'primal_companion' as const,
      template_id: 'primal_sea',
      auto_scale: true,
      creature_type: 'Beast',
      size: 'Medium',
      ac: 16,
      hp_current: 25,
      hp_max: 25,
      speed: '5 ft., swim 60 ft.',
      stats: { STR: 14, DEX: 14, CON: 15, INT: 8, WIS: 14, CHA: 11 },
      senses: [],
      attacks: [
        {
          name: 'Binding Strike',
          kind: 'attack' as const,
          attack_bonus: 6,
          damage: '1d6+4',
          damage_type: 'piercing',
          notes: 'Target is Grappled (escape DC 14).',
        },
      ],
      traits: [],
      is_active: true,
    };
    component.char = makeDruid({
      class_resources: [{ name: 'Wild Shape', current: 0, max: 2, recharge: 'short' }],
      companions: [seaCompanion],
    });
    const patchSpy = jest.spyOn(component.charPatch, 'emit');
    fixture.detectChanges();

    // Zero Wild Shape uses advisory notice renders inside picker (CDK overlay portal)
    component.openWildShapePicker();
    fixture.detectChanges();
    expect(document.querySelector('[data-testid="wild-shape-zero-uses-notice"]')).toBeTruthy();
    component.showWildShapeModal.set(false);
    fixture.detectChanges();

    // Edit companion with auto-scale disabled preserves attack notes and honors draftAttackKind='save'
    component.openEditCompanion(seaCompanion);
    component.draftAutoScale = false;
    component.draftHpMax = 40;
    component.draftAttackKind = 'save';
    component.saveCustomCompanion();

    const updated = patchSpy.mock.calls[0][0].companions?.[0];
    expect(updated?.auto_scale).toBe(false);
    expect(updated?.hp_max).toBe(40);
    expect(updated?.attacks[0].kind).toBe('save');
    expect(updated?.attacks[0].attack_bonus).toBe(0);
    expect(updated?.attacks[0].notes).toBe('Target is Grappled (escape DC 14).');
  });

  it('promotes high-CR Bestiary creatures to Sidekicks, requests catalog, steps levels, and toggles spell slots (#263)', () => {
    const hero = makeDruid({
      char_level: 5,
      dnd_edition: '2024 Revision (5.5e)',
      companions: [],
    });
    component.char = hero;
    component.bestiaryCreatures = [
      {
        id: 'srd_hill_giant',
        name: 'Hill Giant',
        size: 'Huge',
        type: 'Giant',
        cr: '5',
        cr_numeric: 5,
        ac: 13,
        max_hp: 105,
        speed: '40 ft.',
        stats: { STR: 21, DEX: 8, CON: 19, INT: 5, WIS: 14, CHA: 6 },
        actions: [{ name: 'Greatclub', attack_bonus: 8, damage_dice: '3d8+5', damage_type: 'bludgeoning' }],
      },
    ];
    const catalogSpy = jest.spyOn(component.requestSidekickCatalog, 'emit');
    const patchSpy = jest.spyOn(component.charPatch, 'emit');
    const debouncedSpy = jest.spyOn(component.charPatchDebounced, 'emit');
    fixture.detectChanges();

    // Opening Add Companion modal & Sidekicks tab requests catalog from MongoDB
    component.openAddCompanionModal();
    expect(catalogSpy).toHaveBeenCalledTimes(1);
    component.onAddTabChange('sidekicks');
    expect(catalogSpy).toHaveBeenCalledTimes(2);

    // Selecting Tiny / Gargantuan bestiary creatures infers d4 / d20 hit dice cleanly
    component.selectSidekickBeast({ id: 'tiny-1', name: 'Pixie', size: 'Tiny', cr: '1/4', ac: 15, hp: 1 });
    expect(component.skHitDie).toBe(4);
    component.selectSidekickBeast({ id: 'garg-1', name: 'Tarrasque', size: 'Gargantuan', cr: '30', ac: 25, hp: 676 });
    expect(component.skHitDie).toBe(20);

    // Promote CR 5 Hill Giant (no CR limit!) as Spellcaster (Healer) Sidekick
    component.promoteBeastFromBestiary(component.bestiaryCreatures[0]);
    component.selectSidekickClass('spellcaster', false);
    component.skRole = 'healer';
    component.skAutoScale = false;
    component.skLevel = 5;
    component.createSidekickFromBuilder();

    const created = patchSpy.mock.calls[0][0].companions?.[0];
    expect(created).toBeDefined();
    expect(created?.kind).toBe('sidekick');
    expect(created?.cr).toBe('5');
    expect(created?.hit_die).toBe(12);
    expect(created?.spell_slots?.['2']?.max).toBe(2);

    // Render Sidekick card, step manual level up 5 -> 6, and toggle Spellcaster slot pip
    component.char = makeDruid({ char_level: 5, companions: [created!] });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector(`[data-testid="sidekick-details-${created!.id}"]`)).toBeTruthy();

    component.adjustSidekickLevel(created!, 1);
    const leveled = patchSpy.mock.calls[1][0].companions?.[0];
    expect(leveled?.sidekick_level).toBe(6);

    component.toggleSidekickSlot(leveled!, '1', 0);
    const slotted = debouncedSpy.mock.calls[0][0].companions?.[0];
    expect(slotted?.spell_slots?.['1']?.used).toBe(1);
  });
});
