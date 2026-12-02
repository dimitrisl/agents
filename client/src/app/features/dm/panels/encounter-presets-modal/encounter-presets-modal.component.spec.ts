import { ComponentFixture, TestBed } from '@angular/core/testing';
import { EncounterPresetsModalComponent } from './encounter-presets-modal.component';
import { emptyCurrency } from '../../../../core/models/campaign-loot.model';

describe('EncounterPresetsModalComponent', () => {
  let fixture: ComponentFixture<EncounterPresetsModalComponent>;
  let component: EncounterPresetsModalComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [EncounterPresetsModalComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(EncounterPresetsModalComponent);
    component = fixture.componentInstance;
  });

  it('builds a preset from current non-player combatants and emits savePreset', () => {
    fixture.componentRef.setInput('saveSuccessSeq', 0);
    fixture.detectChanges();
    component.currentCombatants = [
      {
        id: 'p1',
        char_id: 'hero-1',
        name: 'Tharion',
        initiative: 15,
        hp: 40,
        max_hp: 40,
        ac: 18,
        dex: 12,
        is_player: true,
        conditions: [],
      },
      {
        id: 'm1',
        name: 'Goblin Boss',
        initiative: 12,
        hp: 10,
        max_hp: 21,
        ac: 17,
        dex: 14,
        is_player: false,
        conditions: [],
      },
    ];
    const saveSpy = jest.spyOn(component.savePreset, 'emit');

    component.openSaveFromCurrent();
    expect(component.draftCombatants.length).toBe(1);
    expect(component.draftCombatants[0].max_hp).toBe(21);

    component.draftName = 'Road Ambush';
    component.draftLootItemName = 'Silver Key';
    component.addLootItemToCombatant(0);
    expect(component.draftCombatants[0].loot_items?.length).toBe(1);

    component.submitPreset();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    const emitted = saveSpy.mock.calls[0]?.[0];
    expect(emitted).toBeDefined();
    expect(emitted?.name).toBe('Road Ambush');
    expect(emitted?.combatants[0].loot_items?.[0].name).toBe('Silver Key');
    // Editor stays open until saveSuccessSeq increments so errors preserve draft
    expect(component.viewMode).toBe('editor');
    fixture.componentRef.setInput('saveSuccessSeq', 1);
    fixture.detectChanges();
    expect(component.viewMode).toBe('list');
  });

  it('emits loadPreset with chosen replace/append mode and includeParty toggle', () => {
    const loadSpy = jest.spyOn(component.loadPreset, 'emit');
    const preset = {
      preset_id: 'pr-1',
      campaign_name: 'Ironwood',
      name: 'Boss Room',
      description: '',
      combatants: [
        {
          name: 'Wight',
          hp: 45,
          max_hp: 45,
          ac: 14,
          dex: 14,
          initiative: 0,
          loot_currency: { ...emptyCurrency(), gp: 50 },
          loot_items: [],
        },
      ],
    };
    component.loadMode = 'append';
    component.includeParty = false;
    component.triggerLoad(preset);
    expect(loadSpy).toHaveBeenCalledWith({ preset, mode: 'append', includeParty: false });
  });
});
