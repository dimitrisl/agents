import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import type { CharacterSchema } from '../../../core/models/character.model';
import { AssetService } from '../../../core/services/asset.service';
import { CampaignLootService } from '../../../core/services/campaign-loot.service';
import { CharacterStateService } from '../../../core/services/character-state.service';
import { ChronicleService } from '../../../core/services/chronicle.service';
import { RollToastService } from '../../../core/services/roll-toast.service';
import { ForgeConfirmService } from '../../../shared/ui';
import { PlayerLootChronicleService } from './player-loot-chronicle.service';

describe('PlayerLootChronicleService', () => {
  let service: PlayerLootChronicleService;
  let activeCharacter: ReturnType<typeof signal<CharacterSchema | null>>;
  let lootServiceSpy: {
    reset: jest.Mock;
    claimTreasuryItem: jest.Mock;
    loadTreasury: jest.Mock;
    loadContainers: jest.Mock;
  };
  let toastSpy: { showMessage: jest.Mock };

  beforeEach(() => {
    activeCharacter = signal<CharacterSchema | null>({
      char_id: 'hero-1',
      char_name: 'Aria',
      char_class: 'Rogue',
      char_level: 4,
      armor_class: 15,
      hp_max: 28,
      hp_current: 28,
      speed: 30,
      proficiency_bonus: 2,
      race: 'Elf',
      background: 'Criminal',
      active_campaign: 'Waterdeep',
      stats: { STR: 10, DEX: 18, CON: 12, INT: 12, WIS: 10, CHA: 14 },
    });
    lootServiceSpy = {
      reset: jest.fn(),
      claimTreasuryItem: jest.fn().mockReturnValue(throwError(() => ({ status: 409, error: { detail: 'Already claimed' } }))),
      loadTreasury: jest.fn().mockReturnValue(of({})),
      loadContainers: jest.fn().mockReturnValue(of([])),
    };
    toastSpy = { showMessage: jest.fn() };

    TestBed.configureTestingModule({
      providers: [
        PlayerLootChronicleService,
        { provide: CharacterStateService, useValue: { activeCharacter, loadCharacters: jest.fn().mockReturnValue(of([])) } },
        { provide: CampaignLootService, useValue: lootServiceSpy },
        {
          provide: ChronicleService,
          useValue: {
            reset: jest.fn(),
            loadSessions: jest.fn().mockReturnValue(of([])),
            loadEntities: jest.fn().mockReturnValue(of([{ id: 'e1', image_url: '/api/v1/campaigns/Waterdeep/assets/npc.png' }])),
            loadQuests: jest.fn().mockReturnValue(of([])),
            loadNotes: jest.fn().mockReturnValue(of([])),
          },
        },
        {
          provide: AssetService,
          useValue: {
            isProtectedCampaignAssetUrl: jest.fn(() => true),
            resolveDisplayImage: jest.fn(() => of({ src: 'blob:http://localhost/chronicle-e1', isObjectUrl: true })),
          },
        },
        { provide: RollToastService, useValue: toastSpy },
        { provide: ForgeConfirmService, useValue: { ask: jest.fn().mockResolvedValue(true) } },
      ],
    });
    service = TestBed.inject(PlayerLootChronicleService);
  });

  it('refreshes treasury and clears busy key on HTTP 409 claim conflict', () => {
    service.onPlayerClaimTreasuryItem({ item_id: 'it-1', name: 'Potion of Healing' } as any);

    expect(lootServiceSpy.claimTreasuryItem).toHaveBeenCalledWith('Waterdeep', 'it-1', 'hero-1');
    expect(lootServiceSpy.loadTreasury).toHaveBeenCalledWith('Waterdeep');
    expect(service.partyLootBusyKey()).toBeNull();
    expect(toastSpy.showMessage).toHaveBeenCalledWith('⚠️ CLAIM FAILED', 'Already claimed');
  });

  it('revokes resolved chronicle entity blob object URLs on cleanup/destroy', () => {
    const origRevoke = URL.revokeObjectURL;
    (URL as any).revokeObjectURL = jest.fn();

    try {
      service.ensurePlayerChronicleLoaded('Waterdeep', true);
      expect(service.resolvedChronicleEntityImages()['e1']).toBe('blob:http://localhost/chronicle-e1');

      service.clearResolvedChronicleEntityImages();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/chronicle-e1');
      expect(service.resolvedChronicleEntityImages()).toEqual({});
    } finally {
      (URL as any).revokeObjectURL = origRevoke;
    }
  });
});
