import { ComponentFixture, TestBed } from '@angular/core/testing';
import { CampaignHeaderComponent } from './campaign-header.component';

describe('CampaignHeaderComponent campaign switcher', () => {
  let fixture: ComponentFixture<CampaignHeaderComponent>;
  let component: CampaignHeaderComponent;

  beforeEach(() => {
    fixture = TestBed.createComponent(CampaignHeaderComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('campaignName', 'Test');
    fixture.componentRef.setInput('userCampaigns', [{ campaign_name: 'Test' }, { campaign_name: 'Curse of Strahd' }]);
    fixture.componentRef.setInput('inviteCode', 'Na6Mq_XKN7h6Z91N');
    fixture.detectChanges();
  });

  it('shows the open campaign with its invite code, in a header-height button', () => {
    const button = fixture.nativeElement.querySelector('forge-switcher button') as HTMLButtonElement;
    expect(button.className).toContain('h-11');
    expect(button.textContent).toContain('Test');
    expect(button.textContent).toContain('Invite code · Na6Mq_XKN7h6Z91N');
  });

  it('lists every campaign; only the open one carries the invite code', () => {
    expect(component.campaignOptions).toEqual([
      { id: 'Test', title: 'Test', badge: '🏰', subtitle: 'Invite code · Na6Mq_XKN7h6Z91N' },
      { id: 'Curse of Strahd', title: 'Curse of Strahd', badge: '🏰', subtitle: undefined },
    ]);
  });

  it('falls back to the open campaign when the list has not loaded', () => {
    fixture.componentRef.setInput('userCampaigns', []);
    expect(component.campaignOptions.map((o) => o.id)).toEqual(['Test']);
  });

  it('a pick updates the name first, then asks the workspace to load it', () => {
    const events: string[] = [];
    component.campaignNameChange.subscribe((name) => events.push(`name:${name}`));
    component.campaignSelected.subscribe(() => events.push('selected'));

    component.onCampaignPicked('Curse of Strahd');
    expect(events).toEqual(['name:Curse of Strahd', 'selected']);
  });

  it('emits copyInvite on primary invite click and keeps regenerate/new/delete inside overflow menu (#319)', () => {
    fixture.componentRef.setInput('hasParty', true);
    fixture.detectChanges();

    const copySpy = jest.spyOn(component.copyInvite, 'emit');
    const regenSpy = jest.spyOn(component.generateInvite, 'emit');
    const rollSpy = jest.spyOn(component.requestRoll, 'emit');

    const copyBtn = fixture.nativeElement.querySelector('[data-testid="header-invite-btn"]') as HTMLButtonElement;
    expect(copyBtn.textContent).toContain('Copy Invite');
    copyBtn.click();
    expect(copySpy).toHaveBeenCalledTimes(1);

    const rollBtn = fixture.nativeElement.querySelector('[data-testid="header-request-roll-btn"]') as HTMLButtonElement;
    rollBtn.click();
    expect(rollSpy).toHaveBeenCalledTimes(1);

    const menuToggle = fixture.nativeElement.querySelector('[data-testid="campaign-overflow-menu-btn"]') as HTMLButtonElement;
    menuToggle.click();
    fixture.detectChanges();

    const regenBtn = fixture.nativeElement.querySelector('[data-testid="menu-regenerate-invite-btn"]') as HTMLButtonElement;
    expect(regenBtn).toBeTruthy();
    regenBtn.click();
    expect(regenSpy).toHaveBeenCalledTimes(1);
    expect(component.isCampaignMenuOpen).toBe(false);

    // Cast Scene Pop-up item emits castScene and closes menu
    const castSpy = jest.spyOn(component.castScene, 'emit');
    menuToggle.click();
    fixture.detectChanges();
    const castBtn = fixture.nativeElement.querySelector('[data-testid="menu-cast-scene-btn"]') as HTMLButtonElement;
    expect(castBtn).toBeTruthy();
    castBtn.click();
    expect(castSpy).toHaveBeenCalledTimes(1);
    expect(component.isCampaignMenuOpen).toBe(false);

    // Clicking a sibling header button or switching campaigns closes the overflow menu
    menuToggle.click();
    fixture.detectChanges();
    expect(component.isCampaignMenuOpen).toBe(true);
    rollBtn.click();
    fixture.detectChanges();
    expect(component.isCampaignMenuOpen).toBe(false);

    menuToggle.click();
    fixture.detectChanges();
    component.onCampaignPicked('Curse of Strahd');
    expect(component.isCampaignMenuOpen).toBe(false);
  });
});
