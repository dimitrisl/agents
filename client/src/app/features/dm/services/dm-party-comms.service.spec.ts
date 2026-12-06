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
});
