import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { Subject, of } from 'rxjs';
import { DmChronicleService } from './dm-chronicle.service';
import { DmLootToolkitService } from './dm-loot-toolkit.service';
import { ChronicleService } from '../../../core/services/chronicle.service';
import { CampaignLootService } from '../../../core/services/campaign-loot.service';
import { HomebrewService } from '../../../core/services/homebrew.service';
import { BestiaryService } from '../../../core/services/bestiary.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';

describe('DmChronicleService & DmLootToolkitService finalize campaign guards', () => {
  let activeCampaign = 'CampA';
  let questSubjectA: Subject<any>;
  let questSubjectB: Subject<any>;
  let depositSubjectA: Subject<any>;
  let depositSubjectB: Subject<any>;

  beforeEach(() => {
    activeCampaign = 'CampA';
    questSubjectA = new Subject();
    questSubjectB = new Subject();
    depositSubjectA = new Subject();
    depositSubjectB = new Subject();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        DmChronicleService,
        DmLootToolkitService,
        {
          provide: ChronicleService,
          useValue: {
            reset: jest.fn(),
            createQuest: jest.fn((camp: string) => (camp === 'CampA' ? questSubjectA : questSubjectB)),
          },
        },
        {
          provide: CampaignLootService,
          useValue: {
            reset: jest.fn(),
            depositTreasury: jest.fn((camp: string) => (camp === 'CampA' ? depositSubjectA : depositSubjectB)),
          },
        },
        { provide: HomebrewService, useValue: { loadHomebrew: jest.fn() } },
        { provide: BestiaryService, useValue: { getMonsters: jest.fn().mockReturnValue(of([])) } },
        { provide: RollToastService, useValue: { showMessage: jest.fn() } },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    });
  });

  it('does not let a late Campaign A finalize clear Campaign B active quest busy key', () => {
    const chronicle = TestBed.inject(DmChronicleService);
    chronicle.bindHost({ getCampaignName: () => activeCampaign });

    chronicle.onDmCreateQuest({ title: 'Quest A' } as any);
    expect(chronicle.chronicleBusyKeys.has('save-quest')).toBe(true);

    activeCampaign = 'CampB';
    chronicle.reset('CampB');
    chronicle.onDmCreateQuest({ title: 'Quest B' } as any);
    expect(chronicle.chronicleBusyKeys.has('save-quest')).toBe(true);

    questSubjectA.complete();
    expect(chronicle.chronicleBusyKeys.has('save-quest')).toBe(true);

    questSubjectB.next({ title: 'Quest B' });
    questSubjectB.complete();
    expect(chronicle.chronicleBusyKeys.has('save-quest')).toBe(false);
  });

  it('does not let a late Campaign A finalize clear Campaign B active lootVaultBusyKey', () => {
    const loot = TestBed.inject(DmLootToolkitService);
    loot.bindHost({
      getCampaignName: () => activeCampaign,
      getEditionShort: () => '2024',
      loadParty: () => {},
      onPresetEncounterBeforeLoad: () => {},
      onPresetEncounterLoaded: () => {},
    });

    loot.onDmDepositTreasury({ currency: { gp: 10 } } as any);
    expect(loot.lootVaultBusyKey).toBe('treasury-add');

    activeCampaign = 'CampB';
    loot.reset('CampB');
    loot.onDmDepositTreasury({ currency: { gp: 20 } } as any);
    expect(loot.lootVaultBusyKey).toBe('treasury-add');

    depositSubjectA.complete();
    expect(loot.lootVaultBusyKey).toBe('treasury-add');

    depositSubjectB.next({});
    depositSubjectB.complete();
    expect(loot.lootVaultBusyKey).toBeNull();
  });
});
