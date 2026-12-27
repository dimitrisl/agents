import { TestBed } from '@angular/core/testing';
import { NavbarComponent } from './navbar.component';
import { AuthService } from '../../../core/services/auth.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { NavigationEnd, provideRouter, Router } from '@angular/router';
import { ApplicationRef, signal } from '@angular/core';
import { Subject } from 'rxjs';

describe('NavbarComponent', () => {
  let component: NavbarComponent;
  let authServiceMock: { currentUser: ReturnType<typeof signal<any>> };
  let charStateMock: any;
  let routerMock: { url: string };

  beforeEach(() => {
    authServiceMock = {
      currentUser: signal({
        id: 'u1',
        username: 'testuser',
        has_completed_tutorial: true,
      }),
    };

    charStateMock = {
      dndEdition: signal('2024'),
      toggleEdition: jest.fn(),
    };

    routerMock = {
      url: '/player',
    };

    TestBed.configureTestingModule({
      imports: [NavbarComponent],
      providers: [
        { provide: AuthService, useValue: authServiceMock },
        { provide: CharacterStateService, useValue: charStateMock },
        { provide: Router, useValue: routerMock },
      ],
    });

    const fixture = TestBed.createComponent(NavbarComponent);
    component = fixture.componentInstance;
  });

  it('renders "Player" by default for normal players', () => {
    expect(component.userRoleLabel).toBe('Player');
  });

  it('renders "Administrator" when is_admin is true', () => {
    authServiceMock.currentUser.set({
      id: 'u_admin',
      username: 'admin',
      has_completed_tutorial: true,
      is_admin: true,
    });
    expect(component.userRoleLabel).toBe('Administrator');
  });

  it('renders "Dungeon Master" when user role is dm', () => {
    authServiceMock.currentUser.set({
      id: 'u_dm',
      username: 'dungeonmaster',
      has_completed_tutorial: true,
      role: 'dm',
    });
    expect(component.userRoleLabel).toBe('Dungeon Master');
  });

  it('renders "Dungeon Master" when route is inside /dm', () => {
    routerMock.url = '/dm/campaign/test';
    expect(component.userRoleLabel).toBe('Dungeon Master');
  });

  it('repaints userRoleLabel under OnPush when router navigates from /player to /dm', () => {
    const events$ = new Subject<any>();
    const liveRouter = { url: '/player', events: events$.asObservable() };

    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NavbarComponent],
      providers: [
        { provide: AuthService, useValue: authServiceMock },
        { provide: CharacterStateService, useValue: charStateMock },
        { provide: Router, useValue: liveRouter },
      ],
    });

    const fixture = TestBed.createComponent(NavbarComponent);
    fixture.componentInstance.section = 'user';
    const appRef = TestBed.inject(ApplicationRef);
    appRef.attachView(fixture.componentRef.hostView);
    appRef.tick();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Player');

    liveRouter.url = '/dm';
    events$.next(new NavigationEnd(1, '/dm', '/dm'));
    appRef.tick();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Dungeon Master');
    appRef.detachView(fixture.componentRef.hostView);
  });

  it('dispatches Ctrl+K keydown when Quick Jump is clicked', () => {
    const spy = jest.spyOn(window, 'dispatchEvent');
    try {
      component.openCommandPalette();
      expect(spy).toHaveBeenCalledTimes(1);
      const ev = spy.mock.calls[0][0] as KeyboardEvent;
      expect(ev.type).toBe('keydown');
      expect(ev.key).toBe('k');
      expect(ev.ctrlKey).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('hides DM Tools navigation group below lg (< 1024px) mobile breakpoint', () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [NavbarComponent],
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: authServiceMock },
        { provide: CharacterStateService, useValue: charStateMock },
      ],
    });
    const fixture = TestBed.createComponent(NavbarComponent);
    fixture.componentInstance.section = 'nav';
    fixture.detectChanges();

    const dmGroup = fixture.nativeElement.querySelector('[data-testid="navbar-dm-tools-group"]') as HTMLElement;
    expect(dmGroup).not.toBeNull();
    expect(dmGroup.classList.contains('hidden')).toBe(true);
    expect(dmGroup.classList.contains('lg:flex')).toBe(true);
  });
});
