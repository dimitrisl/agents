import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActionDockComponent } from './action-dock.component';

describe('ActionDockComponent', () => {
  let fixture: ComponentFixture<ActionDockComponent>;
  let component: ActionDockComponent;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [ActionDockComponent],
    }).compileComponents();

    fixture = TestBed.createComponent(ActionDockComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('shows "✦ Level Up" when canLevelUp is true and "★ Max Level (20)" when false', () => {
    const findLevelUpButton = (): HTMLButtonElement | undefined =>
      Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(
        (btn) => btn.textContent?.includes('Level Up') || btn.textContent?.includes('Max Level')
      );

    expect(component.canLevelUp).toBe(true);
    let btn = findLevelUpButton();
    expect(btn).toBeTruthy();
    expect(btn!.textContent).toContain('✦ Level Up');
    expect(btn!.disabled).toBe(false);

    fixture.componentRef.setInput('canLevelUp', false);
    fixture.detectChanges();

    btn = findLevelUpButton();
    expect(btn).toBeTruthy();
    expect(btn!.textContent).toContain('★ Max Level (20)');
    expect(btn!.disabled).toBe(true);
  });

  it('locks Short Rest, Long Rest, and Level Up in campaigns unless DM unlocked, and locks all at Exhaustion 6', () => {
    const findBtn = (needle: string): HTMLButtonElement | undefined =>
      Array.from(fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>).find(
        (btn) => btn.textContent?.includes(needle)
      );

    fixture.componentRef.setInput('isInCampaign', true);
    fixture.detectChanges();

    expect(findBtn('Short Rest')?.disabled).toBe(true);
    expect(findBtn('Short Rest')?.textContent).toContain('🔒');
    expect(findBtn('Long Rest')?.disabled).toBe(true);
    expect(findBtn('Long Rest')?.textContent).toContain('🔒');
    expect(findBtn('Level Up')?.disabled).toBe(true);
    expect(findBtn('Level Up')?.textContent).toContain('🔒');

    fixture.componentRef.setInput('shortRestUnlocked', true);
    fixture.componentRef.setInput('longRestUnlocked', true);
    fixture.componentRef.setInput('levelUpUnlocked', true);
    fixture.detectChanges();

    expect(findBtn('Short Rest')?.disabled).toBe(false);
    expect(findBtn('Short Rest')?.textContent).not.toContain('🔒');
    expect(findBtn('Long Rest')?.disabled).toBe(false);
    expect(findBtn('Level Up')?.disabled).toBe(false);

    fixture.componentRef.setInput('isDeceasedByExhaustion', true);
    fixture.detectChanges();
    expect(findBtn('Short Rest')?.disabled).toBe(true);
    expect(findBtn('Long Rest')?.disabled).toBe(true);
    expect(findBtn('Level Up')?.disabled).toBe(true);
  });

  it('groups Dodge/Dash/Disengage/Help in the Actions menu, keeps Tools usable while generating, and closes on sibling click / hero switch / Escape', () => {
    expect(fixture.nativeElement.querySelector('#action-dock-actions-menu')).toBeNull();
    expect(fixture.nativeElement.querySelector('#action-dock-tools-menu')).toBeNull();

    const dodgeSpy = jest.fn();
    const auditSpy = jest.fn();
    component.dodge.subscribe(dodgeSpy);
    component.audit.subscribe(auditSpy);

    const actionsBtn = fixture.nativeElement.querySelector(
      '[data-testid="action-dock-actions-btn"]'
    ) as HTMLButtonElement;
    actionsBtn.click();
    fixture.detectChanges();

    const actionsMenu = fixture.nativeElement.querySelector('#action-dock-actions-menu') as HTMLElement;
    expect(actionsMenu).not.toBeNull();
    expect(actionsMenu.textContent).toContain('Dodge');
    expect(actionsMenu.textContent).toContain('Dash');
    expect(actionsMenu.textContent).toContain('Disengage');
    expect(actionsMenu.textContent).toContain('Help');

    const dodgeItem = Array.from(actionsMenu.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Dodge')
    ) as HTMLButtonElement;
    dodgeItem.click();
    fixture.detectChanges();
    expect(dodgeSpy).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('#action-dock-actions-menu')).toBeNull();

    // Tools trigger stays clickable even while AI Playstyle Guide is generating
    fixture.componentRef.setInput('isGeneratingStrategy', true);
    fixture.detectChanges();
    const toolsBtn = fixture.nativeElement.querySelector(
      '[data-testid="action-dock-tools-btn"]'
    ) as HTMLButtonElement;
    expect(toolsBtn.disabled).toBe(false);
    toolsBtn.click();
    fixture.detectChanges();

    const toolsMenu = fixture.nativeElement.querySelector('#action-dock-tools-menu') as HTMLElement;
    expect(toolsMenu).not.toBeNull();
    const guideItem = Array.from(toolsMenu.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Generating Guide')
    ) as HTMLButtonElement;
    expect(guideItem.disabled).toBe(true);

    const auditItem = Array.from(toolsMenu.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Audit & Fix')
    ) as HTMLButtonElement;
    auditItem.click();
    fixture.detectChanges();
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('#action-dock-tools-menu')).toBeNull();

    // Clicking a sibling button inside the dock closes an open menu
    toolsBtn.click();
    fixture.detectChanges();
    const shortRestBtn = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>
    ).find((b) => b.textContent?.includes('Short Rest'))!;
    shortRestBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#action-dock-tools-menu')).toBeNull();

    // Switching heroId closes any open menu
    fixture.componentRef.setInput('heroId', 'h1');
    fixture.detectChanges();
    actionsBtn.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#action-dock-actions-menu')).not.toBeNull();
    fixture.componentRef.setInput('heroId', 'h2');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#action-dock-actions-menu')).toBeNull();

    // Escape closes and restores focus to trigger
    const focusSpy = jest.spyOn(toolsBtn, 'focus');
    toolsBtn.click();
    fixture.detectChanges();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#action-dock-tools-menu')).toBeNull();
    expect(focusSpy).toHaveBeenCalledTimes(1);
  });
});
