import { ComponentFixture, TestBed } from '@angular/core/testing';
import { PartyLootPanelComponent } from './party-loot-panel.component';
import { CharacterSchema } from '../../../../core/models/character.model';
import { emptyCurrency } from '../../../../core/models/campaign-loot.model';

function makeHero(): CharacterSchema {
  return {
    char_id: 'hero-1',
    char_name: 'Tharion',
    char_class: 'Paladin',
    char_level: 5,
    race: 'Human',
    background: 'Soldier',
    armor_class: 18,
    hp_max: 48,
    hp_current: 40,
    speed: 30,
    proficiency_bonus: 3,
    active_campaign: 'Ironwood',
    stats: { STR: 18, DEX: 12, CON: 14, INT: 10, WIS: 12, CHA: 16 },
    currency: { pp: 0, gp: 50, ep: 0, sp: 10, cp: 0 },
    equipment: [{ name: 'Torch', quantity: 2, equipped: false }],
    weapons: [],
  };
}

describe('PartyLootPanelComponent', () => {
  let fixture: ComponentFixture<PartyLootPanelComponent>;
  let component: PartyLootPanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PartyLootPanelComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(PartyLootPanelComponent);
    component = fixture.componentInstance;
    component.char = makeHero();
  });

  it('shows revealed containers with Grab & Treasury buttons and disables withdraw/claim when DM locked', () => {
    const item = {
      item_id: 'sword-1',
      name: 'Scimitar +1',
      item_type: 'weapon' as const,
      quantity: 1,
    };
    component.treasury = {
      campaign_name: 'Ironwood',
      currency: { ...emptyCurrency(), gp: 425 },
      items: [{ item_id: 'cloak-1', name: 'Cloak of Elvenkind', item_type: 'equipment', quantity: 1 }],
      allow_player_withdraw: false,
      ledger: [],
    };
    component.containers = [
      {
        container_id: 'c-1',
        campaign_name: 'Ironwood',
        name: 'Goblin Boss Corpse',
        kind: 'corpse',
        is_revealed: true,
        is_locked: false,
        dm_notes: '',
        currency: { ...emptyCurrency(), gp: 18 },
        items: [item],
      },
    ];
    fixture.detectChanges();

    const withdrawBtn: HTMLButtonElement = fixture.nativeElement.querySelector(
      '[data-testid="player-treasury-withdraw-btn"]'
    );
    const claimBtn: HTMLButtonElement = fixture.nativeElement.querySelector(
      '[data-testid="claim-treasury-item-cloak-1"]'
    );
    expect(withdrawBtn.disabled).toBe(true);
    expect(claimBtn.disabled).toBe(true);

    const claimItemSpy = jest.spyOn(component.claimContainerItem, 'emit');
    const grabBtn: HTMLButtonElement = fixture.nativeElement.querySelector(
      '[data-testid="grab-item-btn-sword-1"]'
    );
    grabBtn.click();
    expect(claimItemSpy).toHaveBeenCalledWith({
      container: component.containers[0],
      item,
      target: 'character',
    });
  });

  it('emits depositToTreasury with coins and hero_equipment_index', () => {
    fixture.componentRef.setInput('saveSuccessSeq', 0);
    fixture.detectChanges();
    const depSpy = jest.spyOn(component.depositToTreasury, 'emit');
    component.openDeposit();
    component.depositCoins = { ...emptyCurrency(), gp: 15 };
    component.depositItemSelection = 'eq:0';
    component.submitDeposit();

    expect(depSpy).toHaveBeenCalledWith({
      currency: { ...emptyCurrency(), gp: 15 },
      hero_equipment_index: 0,
      hero_weapon_index: null,
      reason: undefined,
    });
    // Modal stays open until saveSuccessSeq increments
    expect(component.showDepositModal()).toBe(true);
    fixture.componentRef.setInput('saveSuccessSeq', 1);
    fixture.detectChanges();
    expect(component.showDepositModal()).toBe(false);
  });
});
