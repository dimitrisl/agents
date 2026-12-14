import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

@Component({
  selector: 'app-dice-3d',
  standalone: true,
  template: '',
})
class MockDice3dComponent {}

jest.mock('../dice-3d/dice-3d.component', () => ({
  Dice3dComponent: MockDice3dComponent,
}));

import { RollToastComponent } from './roll-toast.component';
import { RollToastService } from '../../../core/services/roll-toast.service';

describe('RollToastComponent', () => {
  let component: RollToastComponent;
  let fixture: ComponentFixture<RollToastComponent>;
  let rollService: RollToastService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [RollToastComponent],
      providers: [RollToastService],
    });

    fixture = TestBed.createComponent(RollToastComponent);
    component = fixture.componentInstance;
    rollService = TestBed.inject(RollToastService);
    fixture.detectChanges();
  });

  it('should create RollToastComponent', () => {
    expect(component).toBeTruthy();
  });

  it('renders message-only overlay with .message-only class', () => {
    rollService.showMessage('Action', 'Dodge taken');
    fixture.detectChanges();

    const overlay = fixture.nativeElement.querySelector('.roll-toast-overlay');
    expect(overlay).toBeTruthy();
    expect(overlay.classList.contains('message-only')).toBe(true);
  });

  it('dismisses settled roll on backdrop click', () => {
    const dismissSpy = jest.spyOn(rollService, 'dismiss');
    const roll = {
      title: 'D20 Roll',
      expression: '1d20',
      raw: 15,
      modifier: 2,
      total: 17,
    };
    rollService.showRoll(roll);
    fixture.detectChanges();

    const overlay = fixture.nativeElement.querySelector('.roll-toast-overlay');
    expect(overlay).toBeTruthy();

    const mockEvent = {
      target: overlay,
      currentTarget: overlay,
    } as unknown as MouseEvent;

    component.onBackdropClick(mockEvent, roll);
    expect(dismissSpy).toHaveBeenCalled();
  });

  it('does not dismiss on backdrop click when click target is the card itself', () => {
    const dismissSpy = jest.spyOn(rollService, 'dismiss');
    const roll = {
      title: 'D20 Roll',
      expression: '1d20',
      raw: 15,
      modifier: 2,
      total: 17,
    };
    rollService.showRoll(roll);
    fixture.detectChanges();

    const card = fixture.nativeElement.querySelector('.roll-toast-card');
    const overlay = fixture.nativeElement.querySelector('.roll-toast-overlay');

    const mockEvent = {
      target: card,
      currentTarget: overlay,
    } as unknown as MouseEvent;

    component.onBackdropClick(mockEvent, roll);
    expect(dismissSpy).not.toHaveBeenCalled();
  });

  it('dismisses active roll on Escape key and settles animation on skip (#320)', () => {
    const dismissSpy = jest.spyOn(rollService, 'dismiss');
    rollService.showRoll({
      title: 'Perception',
      expression: '1d20+4',
      raw: 16,
      modifier: 4,
      total: 20,
    });
    fixture.detectChanges();

    expect(component.diceSettled()).toBe(false);
    component.skipRollAnimation();
    expect(component.diceSettled()).toBe(true);

    component.onEscapeKey();
    expect(dismissSpy).toHaveBeenCalledTimes(1);
  });

  it('captures Escape ahead of body CDK listeners for blocking roll overlays while deferring message toasts to modals', () => {
    const settleSpy = jest.spyOn(rollService, 'notifySettled');
    const dismissSpy = jest.spyOn(rollService, 'dismiss');
    rollService.showRoll({
      title: 'Stealth',
      expression: '1d20+5',
      raw: 14,
      modifier: 5,
      total: 19,
    });
    fixture.detectChanges();

    component.skipRollAnimation();
    component.onDiceSettled();
    expect(settleSpy).toHaveBeenCalledTimes(1);

    const fakePane = document.createElement('div');
    fakePane.className = 'cdk-overlay-pane';
    const fakeChild = document.createElement('button');
    fakePane.appendChild(fakeChild);
    document.body.appendChild(fakePane);
    const bodyEscapeSpy = jest.fn();
    const onBodyKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') bodyEscapeSpy();
    };
    document.body.addEventListener('keydown', onBodyKeydown);

    try {
      // Real bubbling Escape on a modal child must dismiss the active roll in capture phase
      // BEFORE CDK's body listener receives the event.
      fakeChild.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect(bodyEscapeSpy).not.toHaveBeenCalled();

      // Passive message toast yields Escape to the open modal instead of dismissing early
      rollService.showMessage('SAVED', 'Sheet saved');
      fixture.detectChanges();
      fakeChild.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(dismissSpy).toHaveBeenCalledTimes(1);
      expect(bodyEscapeSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.body.removeEventListener('keydown', onBodyKeydown);
      fakePane.remove();
    }

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dismissSpy).toHaveBeenCalledTimes(2);
  });
});
