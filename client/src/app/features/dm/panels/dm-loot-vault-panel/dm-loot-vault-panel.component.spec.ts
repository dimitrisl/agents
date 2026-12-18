import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DmLootVaultPanelComponent } from './dm-loot-vault-panel.component';
import { emptyCurrency } from '../../../../core/models/campaign-loot.model';

describe('DmLootVaultPanelComponent', () => {
  let fixture: ComponentFixture<DmLootVaultPanelComponent>;
  let component: DmLootVaultPanelComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [DmLootVaultPanelComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(DmLootVaultPanelComponent);
    component = fixture.componentInstance;
  });

  it('renders Shared Party Treasury and emits reveal toggle for hidden containers', () => {
    component.treasury = {
      campaign_name: 'Ironwood',
      currency: { ...emptyCurrency(), gp: 320, sp: 14 },
      items: [
        {
          item_id: 'i-1',
          name: 'Cloak of Elvenkind',
          item_type: 'equipment',
          quantity: 1,
          rarity: 'Uncommon',
        },
      ],
      allow_player_withdraw: true,
      ledger: [],
    };
    component.containers = [
      {
        container_id: 'c-1',
        campaign_name: 'Ironwood',
        name: 'Vault Chest',
        kind: 'chest',
        is_revealed: false,
        is_locked: false,
        dm_notes: 'Poison needle trap',
        currency: { ...emptyCurrency(), gp: 100 },
        items: [],
      },
    ];
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('320');
    expect(fixture.nativeElement.textContent).toContain('Cloak of Elvenkind');
    expect(fixture.nativeElement.textContent).toContain('Poison needle trap');

    const updateSpy = jest.spyOn(component.updateContainer, 'emit');
    const revealBtn = fixture.nativeElement.querySelector('[data-testid="toggle-reveal-btn-c-1"]');
    revealBtn.click();
    expect(updateSpy).toHaveBeenCalledWith({
      containerId: 'c-1',
      payload: { is_revealed: true },
    });
  });

  it('prefills corpse creation when invoked from an Initiative combatant and preserves modal until saveSuccessSeq', () => {
    fixture.componentRef.setInput('saveSuccessSeq', 0);
    fixture.detectChanges();

    const consumedSpy = jest.spyOn(component.prefillConsumed, 'emit');
    component.openCreateForCombatant('mob-99', 'Goblin Boss');
    expect(component.showContainerModal).toBe(true);
    expect(component.draftKind).toBe('corpse');
    expect(component.draftName).toBe('Goblin Boss Corpse');
    expect(component.draftCombatantId).toBe('mob-99');

    component.submitContainer();
    // Modal stays open until parent signals HTTP save success
    expect(component.showContainerModal).toBe(true);

    fixture.componentRef.setInput('saveSuccessSeq', 1);
    fixture.detectChanges();
    expect(component.showContainerModal).toBe(false);
    expect(consumedSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps prefilled corpse modal open on remount even when saveSuccessSeq > 0 from prior session saves', () => {
    fixture.componentRef.setInput('saveSuccessSeq', 3);
    fixture.componentRef.setInput('prefillCombatant', { id: 'mob-7', name: 'Bugbear' });
    fixture.detectChanges();

    expect(component.showContainerModal).toBe(true);
    expect(component.draftName).toBe('Bugbear Corpse');
  });

  it('supports adding weapon items with damage dice to containers and treasury', () => {
    const depSpy = jest.spyOn(component.depositToTreasury, 'emit');
    component.openTreasuryAdd();
    component.addTreasuryItemName = 'Scimitar +1';
    component.addTreasuryItemType = 'weapon';
    component.addTreasuryWeaponDice = '1d6';
    component.submitTreasuryAdd();

    expect(depSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            name: 'Scimitar +1',
            item_type: 'weapon',
            data: { damage_dice: '1d6' },
          }),
        ],
      })
    );
  });
});
