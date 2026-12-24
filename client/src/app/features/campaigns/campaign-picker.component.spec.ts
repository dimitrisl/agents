import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Router, provideRouter } from '@angular/router';
import { CampaignPickerComponent } from './campaign-picker.component';
import { CharacterStateService } from '../../core/services/character-state.service';
import { RollToastService } from '../../core/services/roll-toast.service';
import { AuthService } from '../../core/services/auth.service';
import { signal } from '@angular/core';

describe('CampaignPickerComponent', () => {
  it('loads heroes, includes selected character_id on join, and navigates with ?campaign= on click', () => {
    TestBed.configureTestingModule({
      imports: [CampaignPickerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AuthService, useValue: { logout: jest.fn(), currentUser: signal({ id: 'u1' }) } },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const charState = TestBed.inject(CharacterStateService);
    const router = TestBed.inject(Router);
    const toastSpy = jest.spyOn(TestBed.inject(RollToastService), 'showMessage');
    const navSpy = jest.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture = TestBed.createComponent(CampaignPickerComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();

    http.expectOne((r) => r.url.endsWith('/campaigns/')).flush([
      { campaign_name: 'Curse of Strahd', role: 'player', party: ['lyra_c1.json'], member_count: 2 },
    ]);
    http.expectOne((r) => r.url.endsWith('/characters')).flush({
      characters: [
        { char_id: 'c1', char_name: 'Lyra Starwind', char_class: 'Wizard', char_level: 3 },
      ],
    });

    expect(comp.selectedHeroId()).toBe('c1');

    comp.onCampaignClick({ campaign_name: 'Curse of Strahd', role: 'player' } as any);
    expect(navSpy).toHaveBeenCalledWith(['/player'], { queryParams: { campaign: 'Curse of Strahd' } });

    comp.inviteCode.set('INV123');
    comp.onJoinCampaign();

    const joinReq = http.expectOne((r) => r.method === 'POST' && r.url.endsWith('/campaigns/join'));
    expect(joinReq.request.body).toEqual({
      invite_code: 'INV123',
      character_id: 'c1',
      char_filename: 'lyra_starwind_c1.json',
    });
    joinReq.flush({ success: true, campaign_name: 'Red Hand' });
    http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [] });
    http.expectOne((r) => r.url.endsWith('/campaigns/')).flush([]);
    expect(toastSpy).toHaveBeenCalledWith('🏰 CAMPAIGN JOINED', 'Lyra Starwind joined "Red Hand"!');
    fixture.destroy();
  });

  it('shows a retryable error state on fetch failure and keeps DM role visible on mobile', () => {
    TestBed.configureTestingModule({
      imports: [CampaignPickerComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: AuthService, useValue: { logout: jest.fn(), currentUser: signal({ id: 'u1' }) } },
      ],
    });

    const http = TestBed.inject(HttpTestingController);
    const fixture = TestBed.createComponent(CampaignPickerComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();

    http.expectOne((r) => r.url.endsWith('/campaigns/')).flush({}, { status: 500, statusText: 'Error' });
    http.expectOne((r) => r.url.endsWith('/characters')).flush({ characters: [] });
    fixture.detectChanges();

    expect(comp.loadError()).toBe(true);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Could Not Load Campaigns');

    const retryBtn = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('button')
    ).find((b) => (b.textContent || '').includes('Try Again')) as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    retryBtn.click();
    http.expectOne((r) => r.url.endsWith('/campaigns/')).flush([
      { campaign_name: 'Obsidian Keep', role: 'dm', party: [], member_count: 1 },
    ]);
    comp.isMobile.set(true);
    fixture.detectChanges();

    expect(comp.loadError()).toBe(false);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('DM · Mobile');
    http.verify();
    fixture.destroy();
  });
});
