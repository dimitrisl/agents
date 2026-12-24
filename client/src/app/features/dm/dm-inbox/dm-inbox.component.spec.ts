import { TestBed, ComponentFixture } from '@angular/core/testing';
import { DmInboxComponent } from './dm-inbox.component';
import { CampaignRollLog, Whisper } from '../../../core/models/campaign.model';

describe('DmInboxComponent', () => {
  let component: DmInboxComponent;
  let fixture: ComponentFixture<DmInboxComponent>;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [DmInboxComponent],
    });

    fixture = TestBed.createComponent(DmInboxComponent);
    component = fixture.componentInstance;
  });

  it('renders whispers and emits reportWhisper event for player whispers', () => {
    const whisperFromPlayer: Whisper = {
      id: 'w_p1',
      sender: 'Krag',
      recipient: 'DM',
      message: 'Can I roll stealth?',
      timestamp: '2026-10-24 10:00:00',
      has_open_report: false,
      sender_deleted: false,
    };

    component.open = true;
    component.whispers = [whisperFromPlayer];
    component.ngOnChanges();
    fixture.detectChanges();

    const reportSpy = jest.spyOn(component.reportWhisper, 'emit');

    const reportButton: HTMLButtonElement | null = fixture.nativeElement.querySelector('button[title="Report whisper to moderators"]');
    expect(reportButton).toBeTruthy();
    expect(reportButton?.textContent).toContain('Report');

    reportButton?.click();
    expect(reportSpy).toHaveBeenCalledWith(whisperFromPlayer);
  });

  it('displays deleted user badge when sender or recipient is deleted', () => {
    const deletedUserWhisper: Whisper = {
      id: 'w_del',
      sender: 'DeletedHero',
      recipient: 'DM',
      message: 'Goodbye',
      timestamp: '2026-10-24 10:05:00',
      sender_deleted: true,
    };

    component.open = true;
    component.whispers = [deletedUserWhisper];
    component.ngOnChanges();
    fixture.detectChanges();

    const badge: HTMLElement | null = fixture.nativeElement.querySelector('.text-crimson');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toContain('(Deleted user)');
  });

  it('displays Reported badge and suppresses report button when whisper is reported', () => {
    const reportedWhisper: Whisper = {
      id: 'w_rep',
      sender: 'Troublemaker',
      recipient: 'DM',
      message: 'Rude message',
      timestamp: '2026-10-24 10:10:00',
      has_open_report: true,
    };

    component.open = true;
    component.whispers = [reportedWhisper];
    component.ngOnChanges();
    fixture.detectChanges();

    const reportButton: HTMLButtonElement | null = fixture.nativeElement.querySelector('button[title="Report whisper to moderators"]');
    expect(reportButton).toBeNull();

    const reportedBadge: HTMLElement | null = fixture.nativeElement.querySelector('.text-gold');
    expect(reportedBadge).toBeTruthy();
    expect(reportedBadge?.textContent).toContain('Reported');
  });

  it('renders campaign rollLogs chronologically with Public and Whisper DM badges (#197)', () => {
    const rolls: CampaignRollLog[] = [
      {
        id: 'r1',
        campaign_name: 'Curse of Strahd',
        sender_user_id: 'u1',
        char_name: 'Arannis',
        roll_label: '⚔️ LONGSWORD ATTACK',
        roll_type: 'attack',
        formula: '1d20+6',
        natural_roll: 20,
        rolls: [20],
        modifier: 6,
        total: 26,
        mode: 'normal',
        is_crit: true,
        is_fumble: false,
        visibility: 'public',
        created_at: '2026-10-24 10:00:00',
      },
      {
        id: 'r2',
        campaign_name: 'Curse of Strahd',
        sender_user_id: 'u2',
        char_name: 'Lyra',
        roll_label: '🎲 STEALTH CHECK',
        roll_type: 'skill',
        formula: '1d20+5',
        natural_roll: 14,
        rolls: [14],
        modifier: 5,
        total: 19,
        mode: 'normal',
        is_crit: false,
        is_fumble: false,
        visibility: 'dm',
        created_at: '2026-10-24 10:02:00',
      },
    ];

    component.open = true;
    component.rollLogs = rolls;
    component.ngOnChanges();
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent;
    expect(text).toContain('Arannis');
    expect(text).toContain('LONGSWORD ATTACK');
    expect(text).toContain('26');
    expect(text).toContain('CRIT');
    expect(text).toContain('📢 Public');
    expect(text).toContain('Lyra');
    expect(text).toContain('🔒 Whisper DM');
  });

  it('formats initiative roll requests without a spurious ability stat', () => {
    expect(
      component.rollAsk({
        id: 'rr-init-1',
        char_name: 'Elena',
        roll_type: 'initiative',
        stat: 'Initiative',
        status: 'pending',
      })
    ).toBe('Initiative roll');

    expect(
      component.rollAsk({
        id: 'rr-init-legacy',
        char_name: 'Elena',
        roll_type: 'initiative',
        stat: 'DEX',
        status: 'pending',
      })
    ).toBe('Initiative roll');
  });

  it('does not reset scroll position when only composer inputs change and replies directly to sender (#319)', () => {
    const whisper: Whisper = {
      id: 'w-reply-1',
      sender: 'Krag',
      sender_character_id: 'char-krag',
      recipient: 'DM',
      message: 'Check for traps',
      timestamp: '2026-10-24 10:15:00',
    };

    component.open = true;
    component.partyMembers = [
      {
        char_id: 'char-krag',
        name: 'Krag',
        char_class: 'Rogue',
        level: 4,
        hp_current: 24,
        hp_max: 24,
        ac: 15,
        conditions: [],
      },
    ];
    component.whispers = [whisper];
    component.ngOnChanges({
      whispers: {
        previousValue: [],
        currentValue: [whisper],
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    fixture.detectChanges();

    const feedEl = fixture.nativeElement.querySelector('.inbox-list') as HTMLElement;
    feedEl.scrollTop = 10;
    const scrollSetterSpy = jest.spyOn(feedEl, 'scrollTop', 'set');

    component.replyMessage = 'T';
    component.ngOnChanges({
      replyMessage: {
        previousValue: '',
        currentValue: 'T',
        firstChange: false,
        isFirstChange: () => false,
      },
    });
    fixture.detectChanges();
    expect(scrollSetterSpy).not.toHaveBeenCalled();

    let emittedRecipient: string | undefined;
    component.replyRecipientChange.subscribe((r) => (emittedRecipient = r));
    const replyBtn = fixture.nativeElement.querySelector('[data-testid="inbox-reply-btn"]') as HTMLButtonElement;
    replyBtn.click();
    expect(emittedRecipient).toBe('char-krag');

    const sendSpy = jest.spyOn(component.sendReply, 'emit');
    const preventDefault = jest.fn();
    component.replyMessage = 'Looks safe';
    component.onReplyKeydown({
      ctrlKey: true,
      metaKey: false,
      key: 'Enter',
      preventDefault,
    } as unknown as KeyboardEvent);
    expect(preventDefault).toHaveBeenCalled();
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it('filters All/Chat/Rolls in DOM, resets filter on campaign switch, guards Enter, and caps unread at 9+', () => {
    const fixture = TestBed.createComponent(DmInboxComponent);
    const component = fixture.componentInstance;
    component.open = true;
    component.campaignName = 'Keep A';
    component.unreadCount = 12;
    component.whispers = [
      { id: 'w1', sender: 'Lyra', recipient: 'DM', message: 'Hello', timestamp: '2026-01-01T10:00:00Z' },
    ];
    component.rollRequests = [
      {
        id: 'r1',
        char_filename: 'lyra.json',
        char_name: 'Lyra',
        roll_type: 'skill',
        stat: 'Stealth',
        status: 'pending',
        created_at: '2026-01-01T10:01:00Z',
      },
    ];
    component.ngOnChanges();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect((host.querySelector('.inbox-unread') as HTMLElement).textContent?.trim()).toBe('9+');
    expect((host.querySelector('.inbox-toggle') as HTMLElement).getAttribute('aria-label')).toContain('12 new messages');
    expect(host.querySelectorAll('article').length).toBe(2);

    const chatBtn = host.querySelector('[data-testid="dm-inbox-filter-whispers"]') as HTMLButtonElement;
    chatBtn.click();
    fixture.detectChanges();
    expect(chatBtn.getAttribute('aria-pressed')).toBe('true');
    expect(component.filteredFeed.map((e) => e.kind)).toEqual(['whisper']);
    expect(host.querySelectorAll('article').length).toBe(1);

    const allBtn = host.querySelector('[data-testid="dm-inbox-filters"] button') as HTMLButtonElement;
    allBtn.click();
    fixture.detectChanges();
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelectorAll('article').length).toBe(2);

    const rollsBtn = host.querySelector('[data-testid="dm-inbox-filter-rolls"]') as HTMLButtonElement;
    rollsBtn.click();
    fixture.detectChanges();
    expect(rollsBtn.getAttribute('aria-pressed')).toBe('true');
    expect(component.filteredFeed.map((e) => e.kind)).toEqual(['roll']);
    expect(host.querySelectorAll('article').length).toBe(1);

    // Empty-filter state (use setInput so OnPush marks the view dirty like Angular binding does)
    fixture.componentRef.setInput('rollRequests', []);
    fixture.detectChanges();
    expect(host.textContent).toContain('No entries match this filter.');

    fixture.componentRef.setInput('campaignName', 'Keep B');
    fixture.detectChanges();
    expect(component.feedFilter).toBe('all');
    expect(host.querySelectorAll('article').length).toBe(1);

    const sendSpy = jest.spyOn(component.sendReply, 'emit');
    component.replyMessage = 'Whisper text';
    component.onReplyKeydown({ key: 'Enter', shiftKey: true, preventDefault: jest.fn() } as unknown as KeyboardEvent);
    component.onReplyKeydown({ key: 'Enter', altKey: true, preventDefault: jest.fn() } as unknown as KeyboardEvent);
    component.onReplyKeydown({ key: 'Enter', isComposing: true, preventDefault: jest.fn() } as unknown as KeyboardEvent);
    expect(sendSpy).not.toHaveBeenCalled();

    // Whitespace-only Enter prevents newline without emitting send
    component.replyMessage = '   ';
    const blankPrevent = jest.fn();
    component.onReplyKeydown({ key: 'Enter', shiftKey: false, preventDefault: blankPrevent } as unknown as KeyboardEvent);
    expect(blankPrevent).toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();

    component.replyMessage = 'Whisper text';
    component.isSendingReply = true;
    component.onReplyKeydown({ key: 'Enter', shiftKey: false, preventDefault: jest.fn() } as unknown as KeyboardEvent);
    expect(sendSpy).not.toHaveBeenCalled();

    component.isSendingReply = false;
    const enterPrevent = jest.fn();
    component.onReplyKeydown({ key: 'Enter', shiftKey: false, preventDefault: enterPrevent } as unknown as KeyboardEvent);
    expect(enterPrevent).toHaveBeenCalled();
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});
