import { ComponentFixture, TestBed } from '@angular/core/testing';
import { PlayerDashboardHeaderComponent } from './player-dashboard-header.component';
import { CharacterSchema } from '../../../core/models/character.model';

describe('PlayerDashboardHeaderComponent', () => {
  let fixture: ComponentFixture<PlayerDashboardHeaderComponent>;
  let component: PlayerDashboardHeaderComponent;

  const sampleHero: CharacterSchema = {
    char_id: 'h-1',
    char_name: 'Kaelen Vane',
    char_class: 'Fighter',
    char_level: 5,
    race: 'Human',
    background: 'Soldier',
    armor_class: 18,
    hp_max: 44,
    hp_current: 44,
    speed: 30,
    proficiency_bonus: 3,
    stats: { STR: 16, DEX: 14, CON: 14, INT: 10, WIS: 12, CHA: 10 },
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlayerDashboardHeaderComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(PlayerDashboardHeaderComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('activeCharacter', sampleHero);
    fixture.componentRef.setInput('activeCharacterId', sampleHero.char_id);
    fixture.componentRef.setInput('characters', [sampleHero]);
    fixture.detectChanges();
  });

  it('tucks Join Campaign and Delete Hero inside the overflow menu and closes on Escape', () => {
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).toBeNull();

    const joinSpy = jest.fn();
    const deleteSpy = jest.fn();
    component.joinCampaign.subscribe(joinSpy);
    component.deleteHero.subscribe(deleteSpy);

    const moreBtn = fixture.nativeElement.querySelector(
      '[data-testid="player-header-more-btn"]'
    ) as HTMLButtonElement;
    moreBtn.click();
    fixture.detectChanges();

    const joinBtn = fixture.nativeElement.querySelector(
      '[data-testid="player-header-join-campaign-item"]'
    ) as HTMLButtonElement;
    expect(joinBtn).not.toBeNull();
    joinBtn.click();
    fixture.detectChanges();

    expect(joinSpy).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).toBeNull();

    moreBtn.click();
    fixture.detectChanges();
    const deleteBtn = fixture.nativeElement.querySelector(
      '[data-testid="player-header-delete-hero-item"]'
    ) as HTMLButtonElement;
    deleteBtn.click();
    fixture.detectChanges();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    const focusSpy = jest.spyOn(moreBtn, 'focus');
    moreBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).toBeNull();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Sibling click inside header closes menu
    moreBtn.click();
    fixture.detectChanges();
    const editBtn = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>
    ).find((b) => b.textContent?.includes('Edit Details'))!;
    editBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).toBeNull();

    // Switching activeCharacterId resets open menu
    moreBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).not.toBeNull();
    fixture.componentRef.setInput('activeCharacterId', 'h-2');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#player-header-more-menu')).toBeNull();
  });
});
