import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { DmPartyCommsService, DmPartyCommsHost } from './dm-party-comms.service';
import { DiceService } from '../../../core/services/dice.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';

describe('DmPartyCommsService', () => {
  let service: DmPartyCommsService;
  let http: HttpTestingController;
  let toastSpy: { showMessage: jest.Mock; showRoll: jest.Mock };
  let activeCampaign = 'CurseOfStrahd';

  const makeHost = (): DmPartyCommsHost => ({
    getCampaignName: () => activeCampaign,
    getActiveEdition: () => '2024 Revision (5.5e)',
    handleAuthFailure: () => false,
    onPartyLoaded: () => {},
    onPartyLoadError: () => {},
    onCustomMemberAdded: () => {},
    projectMemberOntoCombatants: () => {},
    dropConditionFromCombatants: () => {},
    addConditionToCombatants: () => {},
    ensurePartyMembersInCombat: () => {},
  });

  beforeEach(() => {
    activeCampaign = 'CurseOfStrahd';
    toastSpy = { showMessage: jest.fn(), showRoll: jest.fn() };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        DmPartyCommsService,
        { provide: DiceService, useValue: { rollD20: jest.fn() } },
        { provide: RollToastService, useValue: toastSpy },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true), askPrompt: jest.fn() } },
      ],
    });
    service = TestBed.inject(DmPartyCommsService);
    http = TestBed.inject(HttpTestingController);
    service.bindHost(makeHost());
  });

  afterEach(() => {
    http.verify();
  });

  it('resets isSendingInboxReply on campaign switch and ignores stale whisper responses', () => {
    service.inboxReplyMessage = 'Roll for stealth!';
    service.sendInboxReply();
    expect(service.isSendingInboxReply).toBe(true);

    const req = http.expectOne((r) => r.method === 'POST' && r.url.includes('/campaigns/CurseOfStrahd/whisper'));

    activeCampaign = 'IcewindDale';
    service.resetForCampaignSwitch();
    expect(service.isSendingInboxReply).toBe(false);

    req.flush({
      whisper: { id: 'w1', sender: 'DM', recipient: 'All', message: 'Roll for stealth!', timestamp: new Date().toISOString() },
    });
    expect(service.inboxWhispers.length).toBe(0);
  });

  it('formats FastAPI 422 array errors via formatApiError in unlockPartyAction', () => {
    service.unlockPartyAction('short_rest', true);
    const req = http.expectOne((r) => r.method === 'POST' && r.url.includes('/party/action-unlock'));
    req.flush(
      { detail: [{ msg: 'Invalid action type' }] },
      { status: 422, statusText: 'Unprocessable Entity' }
    );
    expect(toastSpy.showMessage).toHaveBeenCalledWith('❌ ERROR', 'Invalid action type');
  });

  it('resets stale roll modal state cleanly on open and keeps rollReason blank instead of prefilling examples (#319)', () => {
    service.partyMembers = [
      {
        char_id: 'c1',
        name: 'Lyra',
        char_class: 'Bard',
        level: 4,
        hp_current: 28,
        hp_max: 28,
        ac: 14,
        conditions: [],
      },
      {
        char_id: 'c2',
        name: 'Bram',
        char_class: 'Fighter',
        level: 4,
        hp_current: 36,
        hp_max: 36,
        ac: 18,
        conditions: [],
      },
    ];

    service.rollType = 'skill_check';
    service.rollStat = 'Stealth';
    service.rollReason = 'Stale reason from earlier';
    service.isSecretRoll = true;
    service.manualRoll = 19;

    service.openSingleRollModal(service.partyMembers[0]);
    expect(service.rollTargetMember).toBe('c1');
    expect(service.rollType).toBe('saving_throw');
    expect(service.rollStat).toBe('DEX');
    expect(service.rollReason).toBe('');
    expect(service.isSecretRoll).toBe(false);
    expect(service.manualRoll).toBeNull();

    service.isSecretRoll = true;
    service.rollReason = 'Temporary note';
    service.openGlobalRollModal();
    expect(service.rollTargetMember).toBe('ALL');
    expect(service.rollType).toBe('saving_throw');
    expect(service.rollReason).toBe('');
    expect(service.isSecretRoll).toBe(false);

    service.onRollTypeChange('initiative');
    expect(service.rollStat).toBe('Initiative');
    expect(service.rollReason).toBe('');
  });
});
